import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  apply,
  domainOf,
  internalBackends,
  normalizeEnv,
  plan,
  previewActions,
  STATEFUL,
  type ComponentSpec,
  type Credential,
  type Outputs,
  type ProviderAdapter,
} from "@freeweave/core";
import { bundleWorker } from "./bundle.js";
import { literalSecrets, resolveUserEnv } from "./userenv.js";
import { describeMesh, loadMesh, masterKeyName, meshIssues, reportMeshIssues } from "./mesh.js";
import { formatProbes, isBroken, probeMesh, probeRecord } from "./meshprobe.js";
import { listFilesUnder, loadStackOrError } from "./files.js";
import { checkResources } from "./existence.js";
import { connectDomains } from "./domains.js";
import { renderPlan, table } from "./format.js";
import { resolveToken, type SecretStore } from "./secrets.js";
import { deployedMap, loadState, projectMismatch, saveState } from "./state.js";
import { collectSnapshots } from "./status.js";
import { blocksDeploy, renderPreflight, runPreflight } from "./preflight.js";
import { blocks, checkSpendGuards, LAG_NOTE, renderSpendGuards } from "./spendguard.js";

export interface UpDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Ask the user; return true to proceed. Undefined = not interactive. */
  confirm?: (question: string) => Promise<boolean>;
  log?: (s: string) => void;
  error?: (s: string) => void;
  /** For the mesh probe after deploying. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** Keychain key for a component's secret outputs (optionally scoped by environment). */
export const secretKey = (project: string, component: string, env?: string) => {
  const clean = normalizeEnv(env);
  return clean ? `output:${project}/${clean}/${component}` : `output:${project}/${component}`;
};

const VERB: Record<string, string> = {
  create: "create",
  update: "redeploy",
  reuse: "keep (exists)",
  "skip-only": "skip",
  "skip-unplaced": "skip",
  "skip-unsupported": "skip",
  "skip-dependency": "skip",
  "blocked-moved": "blocked",
};

export async function upCommand(args: string[], deps: UpDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const { values } = parseArgs({
    args,
    options: {
      file: { type: "string", short: "f", default: "stack.yaml" },
      env: { type: "string" },
      yes: { type: "boolean", short: "y" },
      offline: { type: "boolean" },
      force: { type: "boolean" },
      only: { type: "string", multiple: true },
      recreate: { type: "string", multiple: true },
      "allow-unguarded": { type: "string", multiple: true },
      "domain-wait": { type: "string", default: "10" },
      "no-dns": { type: "boolean" },
    },
  });
  let envName: string | undefined;
  try {
    envName = normalizeEnv(values.env);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const allowUnguarded = new Set(values["allow-unguarded"] ?? []);
  for (const p of allowUnguarded) {
    if (!deps.adapters.some((a) => a.meta.id === p)) {
      error(`--allow-unguarded ${p}: no such provider.`);
      return 1;
    }
  }
  const domainWait = Number(values["domain-wait"]);
  if (!Number.isFinite(domainWait) || domainWait < 0) {
    error(`--domain-wait takes minutes (0 or more), not ${values["domain-wait"]}`);
    return 1;
  }

  const file = resolve(deps.cwd, values.file!);
  const stack = loadStackOrError(deps.cwd, values.file!, error, envName);
  if (!stack) return 1;
  const only = values.only ?? [];
  for (const name of only) {
    if (!(name in stack.components)) {
      error(`--only ${name}: no such component in ${values.file}.`);
      return 1;
    }
  }
  const baseDir = dirname(file);
  const state = loadState(deps.cwd, envName);
  if (!state.tosAcceptedAt) {
    error("Run `freeweave init` and accept the ToS notice first.");
    return 1;
  }
  const registered = new Set(Object.keys(state.accounts));
  if (registered.size === 0) {
    error("No providers registered. Use `freeweave keys add <provider>`.");
    return 1;
  }
  const mismatch = projectMismatch(state, stack.project, envName);
  if (mismatch) {
    error(mismatch);
    return 1;
  }
  const moving = Object.keys(state.relocations);
  if (moving.length) {
    error(`A relocation is under way (${moving.join(", ")}). Finish it first: \`freeweave relocate ${moving[0]} --finish\` or \`--rollback\`.`);
    return 1;
  }

  // Real usage by default: `up` creates real resources, so it should not plan on an empty guess.
  let snapshots = {};
  let failedSnapshots: Set<string> | undefined;
  if (!values.offline) {
    const live = await collectSnapshots(state, deps.adapters, deps.store, env);
    snapshots = live.snapshots;
    failedSnapshots = live.failed;
    for (const p of live.problems) log(`- ${p}`);
  }

  // state.json only says what `up` once made; it may have been deleted at the provider since.
  const recreate = new Set(values.recreate ?? []);
  if (recreate.size && values.offline) {
    error("--recreate needs to ask the provider that the resource is really gone, so it can't be used with --offline.");
    return 1;
  }
  const checks = values.offline ? [] : await checkResources(state, deps.adapters, deps.store, env, (c) => c in stack.components);
  for (const c of checks) {
    if (c.status === "unknown") log(`- ${c.component}: couldn't check that it still exists on ${c.record.provider}: ${c.reason}`);
  }
  const missing = new Map(checks.filter((c) => c.status === "missing").map((c) => [c.component, c]));
  for (const name of recreate) {
    if (missing.has(name)) continue;
    const c = checks.find((x) => x.component === name);
    error(
      !c
        ? `--recreate ${name}: this stack has no deployed component of that name.`
        : c.status === "ok"
          ? `--recreate ${name}: it still exists on ${c.record.provider}, so there is nothing to recreate.`
          : `--recreate ${name}: couldn't confirm that it is gone from ${c.record.provider} (${c.reason}).`,
    );
    return 1;
  }
  // Code can be deployed again. Data is gone: starting over with an empty database must be the user's call.
  const lost = [...missing.values()].filter((c) => STATEFUL.has(c.record.layer) && !recreate.has(c.component));
  if (lost.length) {
    for (const c of lost) error(`✗ ${c.component}: ${c.record.layer} ${c.record.resourceId} no longer exists on ${c.record.provider}. Was it deleted there?`);
    const where = [...new Set(lost.map((c) => c.record.provider))].join(" or ");
    error(`Nothing was deployed. If ${where} can restore it, do that first. To start over EMPTY: freeweave up ${lost.map((c) => `--recreate ${c.component}`).join(" ")}`);
    return 1;
  }
  const existing = Object.fromEntries(Object.entries(state.resources).filter(([c]) => !missing.has(c)));

  const result = plan({
    stack,
    adapters: deps.adapters.map((a) => a.meta),
    registered,
    snapshots,
    failedSnapshots,
    history: state.history,
    deployed: deployedMap(state),
  });
  log(renderPlan(result, false));
  for (const line of describeMesh(stack)) log(line);
  const placedOn = new Map(result.placements.map((p) => [p.component, p.provider]));
  if (reportMeshIssues(meshIssues(stack, (c) => placedOn.get(c) ?? state.resources[c]?.provider), log, error)) {
    error("Nothing was deployed. Fix the mesh errors above, or set mesh.mode: report while you do.");
    return 1;
  }

  const userEnv = await resolveUserEnv(stack, baseDir, env, deps.store, envName);
  if (userEnv.sources.size) {
    log("\nValues for ${env.NAME} (never shown):");
    const envFlag = envName ? ` --env ${envName}` : "";
    for (const [name, source] of userEnv.sources) log(`  ${name.padEnd(20)} ${source ?? "missing — `freeweave secrets set " + name + envFlag + "`"}`);
  }
  const literals = literalSecrets(stack);
  for (const l of literals) log(`Warning: ${l.component}.env.${l.key} is written in stack.yaml and ${l.why}. It would end up in Git: \`freeweave secrets set ${l.key}\` and use \`\${env.${l.key}}\`.`);

  const actions = previewActions(stack, result.placements, deps.adapters, existing, { only });
  const note = (a: (typeof actions)[number]) => {
    const gone = missing.get(a.component);
    if (a.reason || !gone) return a.reason ?? "";
    return `deleted on ${gone.record.provider}${STATEFUL.has(a.layer) ? ": the new one starts EMPTY" : ""}`;
  };
  log(
    "\n" +
      table(
        ["component", "provider", "action", "note"],
        actions.map((a) => [a.component, a.provider ?? "-", VERB[a.kind] ?? a.kind, note(a)]),
      ),
  );

  const work = actions.filter((a) => a.kind === "create" || a.kind === "update");
  if (work.length === 0) {
    log("\nNothing to deploy.");
    const skippedOnlyDep = only.length > 0 && actions.some((a) => only.includes(a.component) && a.kind === "skip-dependency");
    return skippedOnlyDep || actions.some((a) => a.kind === "blocked-moved" || a.kind === "skip-unplaced") ? 1 : 0;
  }

  // Every provider we will touch needs a token before anything is created.
  const creds = new Map<string, Credential>();
  for (const provider of new Set(work.map((a) => a.provider!))) {
    const tok = await resolveToken(provider, deps.store, env).catch(() => null);
    if (!tok) {
      error(`No token for ${provider}. Run \`freeweave keys add ${provider}\`.`);
      return 1;
    }
    creds.set(provider, { provider, token: tok.token, accountId: state.accounts[provider] });
  }
  // If any component has a custom domain and a DNS manager (Cloudflare) is registered, load its credential for automatic DNS upsert.
  const hasDomains = Object.values(stack.components).some((c) => domainOf(c) !== undefined);
  if (hasDomains && !values["no-dns"]) {
    for (const a of deps.adapters) {
      if (!a.dns || creds.has(a.meta.id) || !state.accounts[a.meta.id]) continue;
      const tok = await resolveToken(a.meta.id, deps.store, env).catch(() => null);
      if (tok) creds.set(a.meta.id, { provider: a.meta.id, token: tok.token, accountId: state.accounts[a.meta.id] });
    }
  }

  // A missing role found now costs nothing; found by the deploy, it leaves a stack half made.
  if (!values.offline) {
    const specs = new Map<string, ComponentSpec[]>();
    for (const a of work) specs.set(a.provider!, [...(specs.get(a.provider!) ?? []), stack.components[a.component]!]);
    const outcomes = await runPreflight(specs, state, deps.adapters, deps.store, env);
    const lines = renderPreflight(outcomes.filter((o) => o.error || o.report!.gaps.length || o.report!.notes.length));
    if (lines.length) log(`\nPermissions\n${lines.join("\n")}`);
    const blocked = outcomes.filter(blocksDeploy).map((o) => o.provider);
    if (blocked.length) {
      error(`Nothing was deployed: the ${blocked.join(" and ")} credential is missing the permissions above. Grant them, then run \`freeweave up\` again.`);
      return 1;
    }
  }

  // A provider that can bill the account gets nothing until its spend guard is in place. Checked even --offline:
  // the guard is what keeps a free stack free.
  const guards = await checkSpendGuards(state, deps.adapters, deps.store, env, creds.keys());
  if (guards.length) {
    log(`\nSpend guards (providers that can bill you):\n${renderSpendGuards(guards)}`);
    const unguarded = guards.filter(blocks);
    const refused = unguarded.filter((c) => !allowUnguarded.has(c.provider));
    if (refused.length) {
      const names = refused.map((c) => c.provider);
      error(
        `\nNothing was deployed: ${names.join(" and ")} can bill you and ${names.length === 1 ? "its spend guard isn't" : "their spend guards aren't"} known to be in place. ` +
          `Follow the steps above, or deploy anyway, knowing nothing stops the charges: freeweave up ${names.map((n) => `--allow-unguarded ${n}`).join(" ")}`,
      );
      return 1;
    }
    for (const c of unguarded) log(`Warning: deploying to ${c.provider} without its ${c.guard} (--allow-unguarded). Nothing stops it from billing you.`);
    log(LAG_NOTE);
  }

  // Without a keychain (CI reading FREEWEAVE_SECRETS) a new secret would last only for this run.
  if (deps.store.ephemeral) {
    const stateful = work.filter((a) => a.kind === "create" && STATEFUL.has(a.layer)).map((a) => a.component);
    if (stateful.length) {
      error(
        `Refusing to create ${stateful.join(", ")} from FREEWEAVE_SECRETS: there is no keychain here, so its password ` +
          "would have nowhere safe to go. Create it once with `freeweave up` on your machine, then `freeweave secrets export` again.",
      );
      return 1;
    }
    if (internalBackends(stack).length > 0 && (await deps.store.get(masterKeyName(stack.project, envName))) === null) {
      error("Refusing to deploy: the stack has internal backends and FREEWEAVE_SECRETS has no master key. Export again from the machine that holds it.");
      return 1;
    }
  }

  // Secret outputs (database passwords) must have a safe home before we create anything.
  try {
    const probe = `output:${stack.project}/__probe__`;
    await deps.store.set(probe, "ok");
    await deps.store.delete(probe);
  } catch (e) {
    error(`Refusing to deploy: ${e instanceof Error ? e.message : String(e)} Database passwords would have nowhere safe to go.`);
    return 1;
  }

  const creates = work.filter((a) => a.kind === "create").length;
  const updates = work.length - creates;
  const question = values.force
    ? `\nThis creates ${creates} new resource(s) and redeploys ${updates} on your accounts. Continue? [y/N] `
    : `\nThis creates ${creates} new resource(s) and redeploys up to ${updates} (unchanged ones are skipped) on your accounts. Continue? [y/N] `;
  if (!values.yes) {
    if (!deps.confirm) {
      error("Not interactive: re-run with --yes to deploy.");
      return 1;
    }
    if (!(await deps.confirm(question))) {
      log("Cancelled.");
      return 1;
    }
  }

  let mesh;
  try {
    mesh = await loadMesh(stack, state, deps.store, log, envName);
  } catch (e) {
    error(`Refusing to deploy: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }

  let storedSecrets = false;
  const { ok, results } = await apply({
    mesh,
    envName,
    stack,
    placements: result.placements,
    adapters: deps.adapters,
    credentialFor: (p) => creds.get(p)!,
    existing,
    loadSecrets: async (c) => {
      const raw = await deps.store.get(secretKey(stack.project, c, envName));
      return raw ? (JSON.parse(raw) as Outputs) : {};
    },
    onDeployed: async (c, record, secrets) => {
      if (Object.keys(secrets).length > 0) {
        await deps.store.set(secretKey(stack.project, c, envName), JSON.stringify(secrets));
        storedSecrets = true;
      }
      state.resources[c] = record;
      state.project = stack.project;
      saveState(deps.cwd, state, envName);
    },
    baseDir,
    readFile: (p) => readFile(resolve(baseDir, p)),
    bundle: (entry, opts) => bundleWorker(baseDir, entry, opts),
    listFiles: (dir) => listFilesUnder(baseDir, dir),
    userEnv: userEnv.values,
    force: values.force,
    only: only.length ? only : undefined,
    log,
  });

  log("");
  for (const r of results) {
    const mark = r.status === "done" ? "✓" : r.status === "failed" ? "✗" : "-";
    log(`${mark} ${r.component}: ${r.status}${r.detail ? ` — ${r.detail}` : ""}`);
    for (const [k, v] of Object.entries(r.outputs ?? {})) log(`    ${k}: ${v}`);
  }
  const unsaved = deps.store.ephemeral && "changed" in deps.store ? [...(deps.store.changed as Set<string>)] : [];
  if (unsaved.length) {
    log(
      `\nChanged in this run but not saved anywhere (no keychain): ${unsaved.join(", ")}. ` +
        "Run `freeweave up` on your machine and `freeweave secrets export` again so the next run has them.",
    );
  } else if (storedSecrets && !deps.store.ephemeral) log("\nSecret outputs (passwords, connection strings) are in the OS keychain, never in state.json.");

  // Prove the private wiring holds: a backend marked internal without the middleware is still open.
  if (mesh && !values.offline) {
    const probes = await probeMesh(stack, state, mesh, { fetch: deps.fetch, retries: 6, sleep: deps.sleep });
    if (probes.length > 0) {
      log("\nMesh check (/__freeweave/mesh):");
      for (const line of formatProbes(probes)) log(line);
      if (probes.some(isBroken)) log("An internal backend is open or refuses its callers: see the lines above. `freeweave mesh status` checks again.");
      else if (probes.some((p) => p.status === "unverified")) log("Some edges didn't answer (a sleeping free service?): `freeweave mesh status` checks again later.");
      state.meshProbe = probeRecord(probes);
      saveState(deps.cwd, state, envName);
    }
  }

  // Custom domains: attach, auto-upsert DNS if Cloudflare manages the zone (unless --no-dns), wait (bounded) for the certificate.
  const domainsOk = await connectDomains(
    stack,
    state.resources,
    results.filter((r) => r.status === "done" && (!only.length || only.includes(r.component))).map((r) => r.component),
    {
      adapters: deps.adapters,
      credentialFor: (p) => creds.get(p),
      log,
      error,
      sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      waitMs: domainWait * 60_000,
      autoDns: !values["no-dns"],
    },
  );
  return ok && domainsOk ? 0 : 1;
}

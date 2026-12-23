import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  advanceRelocation,
  finishRelocation,
  normalizeEnv,
  planRelocation,
  rollbackRelocation,
  startRun,
  type Credential,
  type Outputs,
  type ProviderAdapter,
  type QuotaSnapshot,
  type RelocationIO,
  type RelocationPlan,
  type RelocationRun,
  type SecretSlot,
  type Stack,
} from "@freeweave/core";
import { bundleWorker } from "./bundle.js";
import { loadMesh } from "./mesh.js";
import { resolveUserEnv } from "./userenv.js";
import { listFilesUnder, loadStackOrError } from "./files.js";
import { checkTools, copyDatabase, execTool, freeze, unfreeze, type Exec } from "./pgcopy.js";
import { resolveToken, type SecretStore } from "./secrets.js";
import { loadState, projectMismatch, saveState, type State } from "./state.js";
import { collectSnapshots } from "./status.js";
import { secretKey } from "./up.js";

export interface RelocateDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /** Ask the user; return their answer. Undefined = not interactive. */
  ask?: (question: string) => Promise<string>;
  /** HTTP status of a GET (health check). Defaults to fetch. */
  check?: (url: string) => Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  /** Runs pg_dump / pg_restore / psql. Defaults to the installed client tools. */
  pg?: Exec;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

const USAGE = `Usage:
  freeweave relocate <component> --to <provider> [--offline]   plan only (dry run)
  freeweave relocate <component> --to <provider> --apply [--yes] [--no-freeze]
  freeweave relocate <component> --resume [--no-freeze] | --rollback | --finish [--yes]

  --no-freeze   databases: do not make the source read-only (you stopped writes yourself)`;

/** Human-readable relocation plan. */
export function renderRelocation(p: RelocationPlan, names: (id: string) => string): string {
  const lines: string[] = [];
  const route = p.from ? `${names(p.from)} → ${names(p.to)}` : `→ ${names(p.to)}`;
  lines.push(`Relocate ${p.component}${p.layer ? ` (${p.layer})` : ""}: ${route}`);
  if (p.steps.length) {
    lines.push("", "Steps");
    p.steps.forEach((s, i) => lines.push(`  ${i + 1}. ${s.description}`));
    lines.push(
      "",
      p.approval === "type-name"
        ? `Approval: you will type "${p.component}" (data is copied; the original is kept until --finish)`
        : "Approval: yes/no (the original is kept until --finish)",
    );
  }
  if (p.warnings.length) {
    lines.push("", "Warnings");
    for (const w of p.warnings) lines.push(`  ! ${w}`);
  }
  if (p.blockers.length) {
    lines.push("", "Blocked");
    for (const b of p.blockers) lines.push(`  ✗ ${b.reason} [${b.guard}]`);
  }
  return lines.join("\n");
}

/** Keychain key for a secret slot: the live set keeps up's key; the others get a suffix. */
const slotKey = (project: string, component: string, slot: SecretSlot, env?: string) =>
  slot === "current" ? secretKey(project, component, env) : `${secretKey(project, component, env)}.${slot}`;

/**
 * `freeweave relocate`: plan a move (default, changes nothing), run it (--apply),
 * continue it (--resume), undo it (--rollback) or complete it (--finish).
 */
export async function relocateCommand(args: string[], deps: RelocateDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      to: { type: "string" },
      file: { type: "string", short: "f", default: "stack.yaml" },
      env: { type: "string" },
      offline: { type: "boolean" },
      apply: { type: "boolean" },
      resume: { type: "boolean" },
      rollback: { type: "boolean" },
      finish: { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      "no-freeze": { type: "boolean" },
    },
  });
  let envName: string | undefined;
  try {
    envName = normalizeEnv(values.env);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const [component] = positionals;
  const modes = [values.apply, values.resume, values.rollback, values.finish].filter(Boolean).length;
  if (!component || positionals.length > 1 || modes > 1 || ((!modes || values.apply) && !values.to)) {
    error(USAGE);
    return 1;
  }

  const file = resolve(deps.cwd, values.file!);
  const stack = loadStackOrError(deps.cwd, values.file!, error, envName);
  if (!stack) return 1;
  const state = loadState(deps.cwd, envName);
  const mismatch = projectMismatch(state, stack.project, envName);
  if (mismatch) {
    error(mismatch);
    return 1;
  }
  const names = (id: string) => deps.adapters.find((a) => a.meta.id === id)?.meta.displayName ?? id;

  // --resume / --rollback / --finish work on the saved run.
  if (values.resume || values.rollback || values.finish) {
    const saved = state.relocations[component];
    if (!saved) {
      error(`No relocation of ${component} is under way.`);
      return 1;
    }
    const run: RelocationRun = values["no-freeze"] ? { ...saved, freeze: false } : saved;
    const io = await makeIO(stack, file, state, run, deps, envName);
    if ("problem" in io) return fail(error, io.problem);
    if (values.finish) {
      if (!(await approve(deps, values.yes, `Delete ${component} on ${names(run.from)} (${run.old.resourceId}) for good? [y/N] `))) return cancelled(log);
      return report(log, error, async () => {
        const { deleted } = await finishRelocation(run, io);
        log(`\n✓ ${component} now lives on ${names(run.to)}${deleted ? `; deleted on ${names(run.from)}` : ""}.`);
        log(`It cannot return to ${names(run.from)} for 30 days.`);
      });
    }
    if (values.rollback) {
      const what = run.new ? `delete ${component} on ${names(run.to)} and go back to ${names(run.from)}` : "forget this relocation";
      if (!(await approve(deps, values.yes, `Roll back: ${what}? [y/N] `))) return cancelled(log);
      return report(log, error, async () => {
        await rollbackRelocation(run, io);
        log(`\n✓ ${component} is back on ${names(run.from)}.`);
      });
    }
    return advance(run, io, names, log, error);
  }

  // Plan (and, with --apply, start).
  let snapshots: Record<string, QuotaSnapshot> = {};
  const to = values.to!;
  if (!values.offline && state.accounts[to]) {
    const live = await collectSnapshots({ ...state, accounts: { [to]: state.accounts[to]! } }, deps.adapters, deps.store, deps.env);
    snapshots = live.snapshots;
    for (const p of live.problems) log(`- ${p}`);
  }
  const result = planRelocation({
    stack,
    component,
    to,
    adapters: deps.adapters,
    registered: new Set(Object.keys(state.accounts)),
    resources: state.resources,
    snapshots,
    history: state.history,
    inProgress: Object.keys(state.relocations),
    now: deps.now,
  });
  log(renderRelocation(result, names));
  log("");
  if (!result.ok) {
    log("Nothing changed.");
    return 2;
  }
  if (!values.apply) {
    log(`Dry run: nothing changed. Run it with \`freeweave relocate ${component} --to ${to} --apply\`.`);
    return 0;
  }
  const others = Object.keys(state.relocations).filter((c) => c !== component);
  if (others.length) {
    error(`Finish the relocation of ${others.join(", ")} first (--finish or --rollback).`);
    return 1;
  }

  const started = startRun(component, result.layer!, state.resources[component]!, to, result.redeploy, deps.now ?? new Date());
  const run: RelocationRun = values["no-freeze"] ? { ...started, freeze: false } : started;
  const io = await makeIO(stack, file, state, run, deps, envName);
  if ("problem" in io) return fail(error, io.problem);
  if (run.layer === "database") {
    // The copy needs the client tools and the source's address before anything is created.
    const source = (await io.loadSecrets(component, "current")).url;
    if (!source) return fail(error, `No connection string for ${component} in the keychain; cannot copy its data.`);
    try {
      await checkTools(deps.pg ?? execTool, source);
    } catch (e) {
      return fail(error, e instanceof Error ? e.message : String(e));
    }
    const what = run.freeze === false ? "copy its data" : `make it read-only on ${names(run.from)} and copy its data`;
    if (!(await approveTyped(deps, values.yes, component, `Type "${component}" to ${what} to ${names(to)} (the original is kept until --finish): `))) {
      return cancelled(log);
    }
  } else if (!(await approve(deps, values.yes, `Create ${component} on ${names(to)} and switch to it? The original stays until --finish. [y/N] `))) {
    return cancelled(log);
  }
  await io.saveRun(run);
  return advance(run, io, names, log, error);
}

type RunIO = RelocationIO & { stage(): string };

async function advance(
  run: RelocationRun,
  io: RunIO,
  names: (id: string) => string,
  log: (s: string) => void,
  error: (s: string) => void,
): Promise<number> {
  try {
    const done = await advanceRelocation(run, io);
    log(`\n✓ ${done.component} switched to ${names(done.to)}${done.new?.outputs.url ? `: ${done.new.outputs.url}` : ""}`);
    if (done.redeploy.length) log(`  ${done.redeploy.join(", ")} now use${done.redeploy.length > 1 ? "" : "s"} it.`);
    log(`  The original on ${names(done.from)} is still there. When you are happy:`);
    log(`    freeweave relocate ${done.component} --finish     delete the original`);
    log(`    freeweave relocate ${done.component} --rollback   go back`);
    return 0;
  } catch (e) {
    const saved = io.stage();
    error(`\n✗ ${e instanceof Error ? e.message : String(e)}`);
    error(`Stopped at "${saved}". The original is untouched: \`--resume\` to try again, \`--rollback\` to undo.`);
    return 1;
  }
}

async function report(log: (s: string) => void, error: (s: string) => void, work: () => Promise<void>): Promise<number> {
  try {
    await work();
    return 0;
  } catch (e) {
    error(`✗ ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

async function approve(deps: RelocateDeps, yes: boolean | undefined, question: string): Promise<boolean> {
  if (yes) return true;
  if (!deps.ask) {
    (deps.error ?? console.error)("Not interactive: re-run with --yes.");
    return false;
  }
  return /^y(es)?$/i.test((await deps.ask(question)).trim());
}

/** Data moves: the component's name typed, like `down` for data. --yes counts for scripts. */
async function approveTyped(deps: RelocateDeps, yes: boolean | undefined, name: string, question: string): Promise<boolean> {
  if (yes) return true;
  if (!deps.ask) {
    (deps.error ?? console.error)("Not interactive: re-run with --yes.");
    return false;
  }
  return (await deps.ask(question)).trim() === name;
}

const cancelled = (log: (s: string) => void) => {
  log("Cancelled. Nothing changed.");
  return 1;
};

const fail = (error: (s: string) => void, message: string) => {
  error(message);
  return 1;
};

/**
 * Tokens for every provider the run touches, a working keychain, and the state
 * callbacks that persist each step. Returns { problem } when something is missing.
 */
async function makeIO(
  stack: Stack,
  file: string,
  state: State,
  run: RelocationRun,
  deps: RelocateDeps,
  envName?: string,
): Promise<RunIO | { problem: string }> {
  const env = deps.env ?? process.env;
  if (deps.store.ephemeral) {
    return { problem: "Refusing to relocate from FREEWEAVE_SECRETS: there is no keychain here for the new copy's secrets. Run it on your machine." };
  }
  const providers = new Set([run.from, run.to, ...run.redeploy.map((c) => state.resources[c]?.provider).filter((p): p is string => !!p)]);
  const creds = new Map<string, Credential>();
  for (const provider of providers) {
    const tok = await resolveToken(provider, deps.store, env).catch(() => null);
    if (!tok) return { problem: `No token for ${provider}. Run \`freeweave keys add ${provider}\`.` };
    creds.set(provider, { provider, token: tok.token, accountId: state.accounts[provider] });
  }
  try {
    const probe = `output:${stack.project}/__probe__`;
    await deps.store.set(probe, "ok");
    await deps.store.delete(probe);
  } catch (e) {
    return { problem: `Refusing to relocate: ${e instanceof Error ? e.message : String(e)}` };
  }
  // Internal backends and their callers must keep their mesh keys when they are redeployed elsewhere.
  let mesh;
  try {
    mesh = await loadMesh(stack, state, deps.store, deps.log ?? console.log, envName);
  } catch (e) {
    return { problem: `Refusing to relocate: ${e instanceof Error ? e.message : String(e)}` };
  }

  const baseDir = dirname(file);
  let stage: string = run.stage;
  const pg = deps.pg ?? execTool;
  const secretUrl = async (c: string, slot: SecretSlot) => {
    const raw = await deps.store.get(slotKey(stack.project, c, slot, envName));
    const url = raw ? (JSON.parse(raw) as Outputs).url : undefined;
    if (!url) throw new Error(`no ${slot === "next" ? "new" : "current"} connection string for ${c} in the keychain`);
    return url;
  };
  const persist = () => saveState(deps.cwd, state, envName);
  return {
    stack,
    envName,
    adapters: deps.adapters,
    credentialFor: (p) => {
      const c = creds.get(p);
      if (!c) throw new Error(`no token loaded for ${p}`);
      return c;
    },
    baseDir,
    readFile: (p) => readFile(resolve(baseDir, p)),
    listFiles: (dir) => listFilesUnder(baseDir, dir),
    bundle: (entry) => bundleWorker(baseDir, entry),
    userEnv: (await resolveUserEnv(stack, baseDir, deps.env ?? process.env, deps.store, envName)).values,
    mesh,
    log: deps.log ?? console.log,
    records: () => state.resources,
    setRecord: async (c, r) => {
      state.resources[c] = r;
      persist();
    },
    saveRun: async (r) => {
      if (r) {
        state.relocations[r.component] = r;
        stage = r.stage;
      } else {
        delete state.relocations[run.component];
        stage = "done";
      }
      persist();
    },
    loadSecrets: async (c, slot) => {
      const raw = await deps.store.get(slotKey(stack.project, c, slot, envName));
      return raw ? (JSON.parse(raw) as Outputs) : {};
    },
    saveSecrets: async (c, slot, secrets) => {
      if (Object.keys(secrets).length) await deps.store.set(slotKey(stack.project, c, slot, envName), JSON.stringify(secrets));
      else await deps.store.delete(slotKey(stack.project, c, slot, envName)).catch(() => false);
    },
    dropSecrets: async (c, slot) => {
      await deps.store.delete(slotKey(stack.project, c, slot, envName)).catch(() => false);
    },
    addHistory: async (h) => {
      state.history.push(h);
      persist();
    },
    check: deps.check ?? (async (url) => (await fetch(url, { method: "GET" })).status),
    freezeSource: async (r) => freeze(pg, await secretUrl(r.component, "current")),
    unfreezeSource: async (r) => unfreeze(pg, await secretUrl(r.component, "current")),
    copyData: async (r) =>
      copyDatabase(pg, await secretUrl(r.component, "current"), await secretUrl(r.component, "next"), {
        // Supabase keeps auth/storage/realtime in their own schemas; only the app's tables move.
        schemas: r.from === "supabase" ? ["public"] : undefined,
      }),
    sleep: deps.sleep,
    now: deps.now ? () => deps.now! : undefined,
    stage: () => stage,
  };
}

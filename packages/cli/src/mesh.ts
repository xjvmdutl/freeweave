import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  apply,
  finishMeshRotation,
  internalBackends,
  meshEdgeId,
  meshEdges,
  meshIssues,
  meshMaterial,
  normalizeEnv,
  plan,
  rollbackMeshRotation,
  stageMeshRotation,
  type Credential,
  type MeshIssue,
  type MeshMaterial,
  type Outputs,
  type ProviderAdapter,
  type Stack,
} from "@freeweave/core";
import { bundleWorker } from "./bundle.js";
import { listFilesUnder, loadStackOrError } from "./files.js";
import { formatProbes, isBroken, probeMesh, probeRecord } from "./meshprobe.js";
import { resolveToken, type SecretStore } from "./secrets.js";
import { deployedMap, loadState, projectMismatch, saveState, type State } from "./state.js";
import { secretKey } from "./up.js";
import { resolveUserEnv } from "./userenv.js";

/** Keychain key of a project's master key, which every mesh key is derived from. */
export const masterKeyName = (project: string, env?: string) => {
  const clean = normalizeEnv(env);
  return clean ? `master:${project}/${clean}` : `master:${project}`;
};

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/**
 * The project's master key from the keychain, created on first use (256 random bits).
 * It never leaves the keychain: only keys derived from it are deployed.
 */
export async function masterKey(store: SecretStore, project: string, env?: string): Promise<{ key: Uint8Array; created: boolean }> {
  const keyName = masterKeyName(project, env);
  const raw = await store.get(keyName);
  if (raw) {
    const key = new Uint8Array(Buffer.from(raw, "base64url"));
    if (key.length !== 32) throw new Error(`The master key for ${project} in the keychain is damaged (${key.length} bytes, not 32).`);
    return { key, created: false };
  }
  const key = globalThis.crypto.getRandomValues(new Uint8Array(32));
  await store.set(keyName, toBase64Url(key));
  return { key, created: true };
}

/** Keys for this run, or undefined when no backend is internal. */
export async function loadMesh(stack: Stack, state: State, store: SecretStore, log: (s: string) => void, env?: string): Promise<MeshMaterial | undefined> {
  if (internalBackends(stack).length === 0) return undefined;
  const cleanEnv = normalizeEnv(env);
  const { key, created } = await masterKey(store, stack.project, cleanEnv);
  if (created) log(`Created the mesh master key for ${stack.project}${cleanEnv ? ` (${cleanEnv})` : ""} in the OS keychain.`);
  return meshMaterial(stack, key, state.meshEpochs ?? {});
}

/** One line for the plan output: "Mesh (report): web → api (proxy), worker → api (env)". */
export function describeMesh(stack: Stack): string[] {
  if (internalBackends(stack).length === 0) return [];
  const edges = meshEdges(stack);
  return [`Mesh (${stack.mesh.mode}): ${edges.length ? edges.map((e) => `${e.caller} → ${e.callee} (${e.via.join(", ")})`).join(", ") : "no wired callers"}`];
}

/** Print issues; true when one of them must stop the deploy. */
export function reportMeshIssues(issues: readonly MeshIssue[], log: (s: string) => void, error: (s: string) => void): boolean {
  for (const i of issues) (i.level === "error" ? error : log)(`${i.level === "error" ? "Mesh error" : "Mesh warning"}: ${i.message}`);
  return issues.some((i) => i.level === "error");
}

export { meshIssues };

export interface MeshDeps {
  adapters?: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  confirm?: (question: string) => Promise<boolean>;
  fetch?: typeof fetch;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

const MESH_USAGE = `Usage:
  freeweave mesh status [-f stack.yaml] [--env <name>]
  freeweave mesh rotate <caller>callee | --all> [-f stack.yaml] [--env <name>] [--apply [--yes] [--offline]]
  freeweave mesh rotate <caller>callee | --all> --finish | --rollback [-f stack.yaml] [--env <name>] [--apply [--yes] [--offline]]`;

/** `freeweave mesh status | rotate`: inspect or rotate private wiring keys. */
export async function meshCommand(args: string[], deps: MeshDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const [sub, ...rest] = args;
  if (sub === "status") return meshStatus(rest, deps, log, error);
  if (sub === "rotate") return meshRotate(rest, deps, log, error);
  error(MESH_USAGE);
  return 1;
}

async function meshStatus(args: string[], deps: MeshDeps, log: (s: string) => void, error: (s: string) => void): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      file: { type: "string", short: "f", default: "stack.yaml" },
      env: { type: "string" },
    },
  });
  let envName: string | undefined;
  try {
    envName = normalizeEnv(values.env);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const stack = loadStackOrError(deps.cwd, values.file!, error, envName);
  if (!stack) return 1;
  if (internalBackends(stack).length === 0) {
    log("No backend has ingress: internal, so there is no mesh to check.");
    return 0;
  }
  const raw = await deps.store.get(masterKeyName(stack.project, envName));
  if (!raw) {
    error(`No mesh master key for ${stack.project}${envName ? ` (${envName})` : ""} in the keychain: run \`freeweave up${envName ? ` --env ${envName}` : ""}\` first.`);
    return 1;
  }
  const state = loadState(deps.cwd, envName);
  const material = await meshMaterial(stack, new Uint8Array(Buffer.from(raw, "base64url")), state.meshEpochs ?? {});
  const probes = await probeMesh(stack, state, material, { fetch: deps.fetch, retries: deps.retries ?? 2, sleep: deps.sleep });
  log(`Mesh (${stack.mesh.mode}) — /__freeweave/mesh on each internal backend:`);
  for (const line of formatProbes(probes)) log(line);
  state.meshProbe = probeRecord(probes);
  saveState(deps.cwd, state, envName);
  return probes.some(isBroken) ? 1 : 0;
}

async function redeployMeshTargets(
  stack: Stack,
  file: string,
  state: State,
  components: readonly string[],
  material: MeshMaterial,
  deps: MeshDeps,
  envName: string | undefined,
  log: (s: string) => void,
  error: (s: string) => void,
): Promise<boolean> {
  const adapters = deps.adapters ?? [];
  const env = deps.env ?? process.env;
  const baseDir = dirname(file);
  const registered = new Set(Object.keys(state.accounts));
  const planned = plan({
    stack,
    adapters: adapters.map((a) => a.meta),
    registered,
    snapshots: {},
    history: state.history,
    deployed: deployedMap(state),
  });
  const providers = new Set<string>();
  for (const c of components) {
    const rec = state.resources[c];
    if (!rec) {
      error(`Cannot rotate: ${c} is not deployed yet. Run \`freeweave up${envName ? ` --env ${envName}` : ""}\` first.`);
      return false;
    }
    providers.add(rec.provider);
  }
  const creds = new Map<string, Credential>();
  for (const provider of providers) {
    const tok = await resolveToken(provider, deps.store, env).catch(() => null);
    if (!tok) {
      error(`No token for ${provider}. Run \`freeweave keys add ${provider}\`.`);
      return false;
    }
    creds.set(provider, { provider, token: tok.token, accountId: state.accounts[provider] });
  }
  const userEnv = await resolveUserEnv(stack, baseDir, env, deps.store, envName);
  const { ok, results } = await apply({
    mesh: material,
    envName,
    stack,
    placements: planned.placements,
    adapters,
    credentialFor: (p) => creds.get(p)!,
    existing: state.resources,
    loadSecrets: async (c) => {
      const raw = await deps.store.get(secretKey(stack.project, c, envName));
      return raw ? (JSON.parse(raw) as Outputs) : {};
    },
    onDeployed: async (c, record, secrets) => {
      if (Object.keys(secrets).length > 0) {
        await deps.store.set(secretKey(stack.project, c, envName), JSON.stringify(secrets));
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
    only: components,
    log,
  });
  for (const r of results) {
    if (!components.includes(r.component)) continue;
    const mark = r.status === "done" ? "✓" : r.status === "failed" ? "✗" : "-";
    log(`  ${mark} ${r.component}: ${r.status}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  return ok;
}

async function meshRotate(args: string[], deps: MeshDeps, log: (s: string) => void, error: (s: string) => void): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      file: { type: "string", short: "f", default: "stack.yaml" },
      env: { type: "string" },
      all: { type: "boolean" },
      apply: { type: "boolean" },
      finish: { type: "boolean" },
      rollback: { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      offline: { type: "boolean" },
    },
  });
  if (values.finish && values.rollback) {
    error("Pass either --finish or --rollback, not both.");
    return 1;
  }
  if (!values.all && positionals.length === 0) {
    error(MESH_USAGE);
    return 1;
  }
  let envName: string | undefined;
  try {
    envName = normalizeEnv(values.env);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const file = resolve(deps.cwd, values.file!);
  const stack = loadStackOrError(deps.cwd, values.file!, error, envName);
  if (!stack) return 1;
  const edges = meshEdges(stack);
  if (edges.length === 0) {
    log("No mesh edges in stack.yaml to rotate.");
    return 0;
  }
  const allEdgeIds = edges.map((e) => meshEdgeId(e.caller, e.callee));
  const validSet = new Set(allEdgeIds);
  const targets = values.all ? allEdgeIds : [...new Set(positionals)];
  for (const id of targets) {
    if (!validSet.has(id)) {
      error(`Unknown mesh edge "${id}". Available edges: ${allEdgeIds.join(", ")}.`);
      return 1;
    }
  }
  const state = loadState(deps.cwd, envName);
  const mismatch = projectMismatch(state, stack.project, envName);
  if (mismatch) {
    error(mismatch);
    return 1;
  }
  const envFlag = envName ? ` --env ${envName}` : "";
  const targetLabel = values.all ? "--all" : targets.join(" ");
  const targetEdges = edges.filter((e) => targets.includes(meshEdgeId(e.caller, e.callee)));
  const affectedReceivers = [...new Set(targetEdges.map((e) => e.callee))];
  const affectedAll = [...new Set([...affectedReceivers, ...targetEdges.map((e) => e.caller)])];

  const loadMaster = async (): Promise<Uint8Array | null> => {
    const raw = await deps.store.get(masterKeyName(stack.project, envName));
    if (!raw) {
      error(`No mesh master key for ${stack.project}${envName ? ` (${envName})` : ""} in the keychain: run \`freeweave up${envFlag}\` first.`);
      return null;
    }
    const key = new Uint8Array(Buffer.from(raw, "base64url"));
    if (key.length !== 32) {
      error(`The master key for ${stack.project} in the keychain is damaged (${key.length} bytes, not 32).`);
      return null;
    }
    return key;
  };

  // --rollback: abort an in-progress rotation
  if (values.rollback) {
    const { epochs, steps } = rollbackMeshRotation(state.meshEpochs ?? {}, targets);
    if (steps.length === 0) {
      error(`No rotation in progress for ${targets.join(", ")}.`);
      return 1;
    }
    state.meshEpochs = epochs;
    saveState(deps.cwd, state, envName);
    for (const s of steps) log(`Rolled back ${s.edge}: keeping epoch ${s.to} (cancelled pending epoch ${s.from}).`);
    if (values.apply) {
      const master = await loadMaster();
      if (!master) return 1;
      const material = await meshMaterial(stack, master, state.meshEpochs);
      log("\nRedeploying callers and receivers with restored epoch…");
      const ok = await redeployMeshTargets(stack, file, state, affectedAll, material, deps, envName, log, error);
      if (!ok) return 1;
    } else {
      log(`Next: run \`freeweave up${envFlag}\` to redeploy components with epoch ${steps[0]!.to}.`);
    }
    return 0;
  }

  // --finish: finalize an in-progress rotation (revoke old key)
  if (values.finish) {
    const { epochs, steps } = finishMeshRotation(state.meshEpochs ?? {}, targets);
    if (steps.length === 0) {
      error(`No rotation in progress for ${targets.join(", ")}. Run \`freeweave mesh rotate ${targetLabel}${envFlag}\` first.`);
      return 1;
    }
    state.meshEpochs = epochs;
    saveState(deps.cwd, state, envName);
    for (const s of steps) log(`Finalized ${s.edge}: epoch ${s.from} → ${s.to} (old key will be dropped).`);
    if (values.apply) {
      const master = await loadMaster();
      if (!master) return 1;
      const material = await meshMaterial(stack, master, state.meshEpochs);
      log("\nRedeploying receivers to revoke old key…");
      const ok = await redeployMeshTargets(stack, file, state, affectedReceivers, material, deps, envName, log, error);
      if (!ok) return 1;
      if (!values.offline) {
        const probes = await probeMesh(stack, state, material, { fetch: deps.fetch, retries: deps.retries ?? 2, sleep: deps.sleep });
        for (const line of formatProbes(probes)) log(line);
        state.meshProbe = probeRecord(probes);
        saveState(deps.cwd, state, envName);
        if (probes.some((p) => targets.includes(meshEdgeId(p.caller, p.callee)) && isBroken(p))) return 1;
      }
      log(`\n✓ Rotation finished for ${targets.join(", ")}; old key revoked.`);
    } else {
      log(`Next: run \`freeweave up${envFlag}\` so receivers drop the old key.`);
    }
    return 0;
  }

  // Stage-only (default without --apply): two-phase manual workflow
  if (!values.apply) {
    const { epochs, steps } = stageMeshRotation(state.meshEpochs ?? {}, targets);
    state.meshEpochs = epochs;
    saveState(deps.cwd, state, envName);
    for (const s of steps) {
      log(
        s.alreadyRotating
          ? `${s.edge}: already rotating (epoch ${s.from} → ${s.to}, dual-key staged)`
          : `Staged ${s.edge}: epoch ${s.from} → ${s.to} (receivers will accept both keys; callers will sign with epoch ${s.to})`,
      );
    }
    log(`\nNext (two-phase zero-downtime):`);
    log(`  1. freeweave up${envFlag}                              deploy receivers [new, old], then callers [new]`);
    log(`  2. freeweave mesh rotate ${targetLabel} --finish${envFlag} && freeweave up${envFlag}   revoke old key`);
    log(`Or run all steps automatically: freeweave mesh rotate ${targetLabel} --apply${envFlag}`);
    return 0;
  }

  // Full automated zero-downtime rotation (--apply)
  if (!deps.adapters?.length) {
    error("No provider adapters available to apply rotation.");
    return 1;
  }
  const master = await loadMaster();
  if (!master) return 1;
  for (const c of affectedAll) {
    if (!state.resources[c]) {
      error(`Cannot rotate: ${c} is not deployed yet. Run \`freeweave up${envFlag}\` first.`);
      return 1;
    }
  }
  if (!values.yes) {
    if (!deps.confirm) {
      error("Not interactive: re-run with --yes to rotate automatically.");
      return 1;
    }
    const ok = await deps.confirm(
      `Rotate ${targets.join(", ")} with zero downtime (1. deploy dual-key receivers & callers, 2. verify probe, 3. revoke old key)? [y/N] `,
    );
    if (!ok) {
      log("Cancelled.");
      return 1;
    }
  }

  // Step 1: stage dual-key epoch and deploy receivers first, then callers.
  const staged = stageMeshRotation(state.meshEpochs ?? {}, targets);
  state.meshEpochs = staged.epochs;
  saveState(deps.cwd, state, envName);
  log("Phase 1/3 — deploying receivers with [new, old] keys, then callers with [new]:");
  const materialDual = await meshMaterial(stack, master, state.meshEpochs);
  const phase1Ok = await redeployMeshTargets(stack, file, state, affectedAll, materialDual, deps, envName, log, error);
  if (!phase1Ok) {
    error(
      `Phase 1 failed. Rotation remains staged in dual-key mode; retry with \`freeweave mesh rotate ${targetLabel} --apply${envFlag}\` or undo with \`--rollback\`.`,
    );
    return 1;
  }

  // Step 2: verify receivers accept the new key before revoking the old key.
  if (!values.offline) {
    log("\nPhase 2/3 — verifying receivers accept the new key (/__freeweave/mesh):");
    const probes = await probeMesh(stack, state, materialDual, { fetch: deps.fetch, retries: deps.retries ?? 3, sleep: deps.sleep });
    for (const line of formatProbes(probes)) log(line);
    state.meshProbe = probeRecord(probes);
    saveState(deps.cwd, state, envName);
    const broken = probes.filter((p) => targets.includes(meshEdgeId(p.caller, p.callee)) && isBroken(p));
    if (broken.length > 0) {
      error(
        `Stopping before revoking the old key: ${broken.map((b) => `${b.caller}→${b.callee} (${b.status})`).join(", ")}. ` +
          `Old key is still active; fix and run \`freeweave mesh rotate ${targetLabel} --finish --apply${envFlag}\` or \`--rollback --apply\`.`,
      );
      return 1;
    }
  } else {
    log("\nPhase 2/3 — skipping live probe (--offline).");
  }

  // Step 3: promote epoch and redeploy receivers with [new] only (revokes old key).
  log("\nPhase 3/3 — revoking old key on receivers:");
  const finished = finishMeshRotation(state.meshEpochs ?? {}, targets);
  state.meshEpochs = finished.epochs;
  saveState(deps.cwd, state, envName);
  const materialFinal = await meshMaterial(stack, master, state.meshEpochs);
  const phase3Ok = await redeployMeshTargets(stack, file, state, affectedReceivers, materialFinal, deps, envName, log, error);
  if (!phase3Ok) {
    error(`Phase 3 failed while revoking old key on receivers. Re-run \`freeweave up${envFlag}\` to finish revoking it.`);
    return 1;
  }

  if (!values.offline) {
    const probes = await probeMesh(stack, state, materialFinal, { fetch: deps.fetch, retries: deps.retries ?? 2, sleep: deps.sleep });
    state.meshProbe = probeRecord(probes);
    saveState(deps.cwd, state, envName);
  }
  for (const s of finished.steps) log(`✓ Rotated ${s.edge} (epoch ${s.from} → ${s.to}); old key revoked.`);
  return 0;
}

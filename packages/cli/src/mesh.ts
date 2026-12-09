import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { internalBackends, meshEdges, meshIssues, meshMaterial, parseStack, type MeshIssue, type MeshMaterial, type Stack } from "@freeweave/core";
import { formatProbes, isBroken, probeMesh, probeRecord } from "./meshprobe.js";
import type { SecretStore } from "./secrets.js";
import { loadState, saveState, type State } from "./state.js";

/** Keychain key of a project's master key, which every mesh key is derived from. */
export const masterKeyName = (project: string) => `master:${project}`;

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/**
 * The project's master key from the keychain, created on first use (256 random bits).
 * It never leaves the keychain: only keys derived from it are deployed.
 */
export async function masterKey(store: SecretStore, project: string): Promise<{ key: Uint8Array; created: boolean }> {
  const raw = await store.get(masterKeyName(project));
  if (raw) {
    const key = new Uint8Array(Buffer.from(raw, "base64url"));
    if (key.length !== 32) throw new Error(`The master key for ${project} in the keychain is damaged (${key.length} bytes, not 32).`);
    return { key, created: false };
  }
  const key = globalThis.crypto.getRandomValues(new Uint8Array(32));
  await store.set(masterKeyName(project), toBase64Url(key));
  return { key, created: true };
}

/** Keys for this run, or undefined when no backend is internal. */
export async function loadMesh(stack: Stack, state: State, store: SecretStore, log: (s: string) => void): Promise<MeshMaterial | undefined> {
  if (internalBackends(stack).length === 0) return undefined;
  const { key, created } = await masterKey(store, stack.project);
  if (created) log(`Created the mesh master key for ${stack.project} in the OS keychain.`);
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
  store: SecretStore;
  cwd: string;
  fetch?: typeof fetch;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

/** `freeweave mesh status [-f stack.yaml]`: probe every edge live and save the result for the graph. */
export async function meshCommand(args: string[], deps: MeshDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const [sub, ...rest] = args;
  if (sub !== "status") {
    error("Usage: freeweave mesh status [-f stack.yaml]");
    return 1;
  }
  const { values } = parseArgs({ args: rest, options: { file: { type: "string", short: "f", default: "stack.yaml" } } });
  const stack = parseStack(readFileSync(resolve(deps.cwd, values.file!), "utf8"));
  if (internalBackends(stack).length === 0) {
    log("No backend has ingress: internal, so there is no mesh to check.");
    return 0;
  }
  const raw = await deps.store.get(masterKeyName(stack.project));
  if (!raw) {
    error(`No mesh master key for ${stack.project} in the keychain: run \`freeweave up\` first.`);
    return 1;
  }
  const state = loadState(deps.cwd);
  const material = await meshMaterial(stack, new Uint8Array(Buffer.from(raw, "base64url")), state.meshEpochs ?? {});
  const probes = await probeMesh(stack, state, material, { fetch: deps.fetch, retries: deps.retries ?? 2, sleep: deps.sleep });
  log(`Mesh (${stack.mesh.mode}) — /__freeweave/mesh on each internal backend:`);
  for (const line of formatProbes(probes)) log(line);
  state.meshProbe = probeRecord(probes);
  saveState(deps.cwd, state);
  return probes.some(isBroken) ? 1 : 0;
}

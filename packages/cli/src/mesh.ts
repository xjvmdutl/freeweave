import { internalBackends, meshEdges, meshIssues, meshMaterial, type MeshIssue, type MeshMaterial, type Stack } from "@freeweave/core";
import type { SecretStore } from "./secrets.js";
import type { State } from "./state.js";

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

import type { Stack } from "./stack.js";
import type { Outputs } from "./types.js";
import { referencedComponents } from "./wiring.js";

/**
 * Private wiring (docs/guide/mesh.md): a backend with `ingress: internal` may only be called by the
 * components wired to it in stack.yaml. Each edge gets a key derived from the project's master key;
 * callers sign with it and the receiver checks. This module is pure apart from key derivation.
 */

/** Env FreeWeave injects; stack.yaml can't set these itself. */
export const MESH_ENV = {
  keys: "FREEWEAVE_MESH_KEYS",
  mode: "FREEWEAVE_MESH_MODE",
  publicPaths: "FREEWEAVE_MESH_PUBLIC_PATHS",
  caller: "FREEWEAVE_MESH",
} as const;

export type MeshVia = "proxy" | "env";

/** One wired call to an internal backend. */
export interface MeshEdge {
  caller: string;
  callee: string;
  /** How the caller reaches it: a frontend's proxy, and/or a ${callee.…} reference in env. */
  via: MeshVia[];
}

export const meshEdgeId = (caller: string, callee: string) => `${caller}>${callee}`;

export const internalBackends = (stack: Stack): string[] =>
  Object.entries(stack.components)
    .filter(([, s]) => s.layer === "backend" && s.ingress === "internal")
    .map(([n]) => n);

/** Every caller → internal backend edge, in stack order. */
export function meshEdges(stack: Stack): MeshEdge[] {
  const internal = new Set(internalBackends(stack));
  const edges: MeshEdge[] = [];
  for (const [caller, spec] of Object.entries(stack.components)) {
    const viaEnv = new Set(referencedComponents(spec.env));
    const viaProxy = new Set(spec.layer === "frontend" ? referencedComponents(spec.proxy) : []);
    for (const callee of internal) {
      if (callee === caller) continue;
      const via: MeshVia[] = [...(viaProxy.has(callee) ? (["proxy"] as const) : []), ...(viaEnv.has(callee) ? (["env"] as const) : [])];
      if (via.length) edges.push({ caller, callee, via });
    }
  }
  return edges;
}

/** Providers whose frontend proxy can sign calls: a Worker can, static rewrites and redirects can't. */
export const proxyCanSign = (provider: string): boolean => provider === "cloudflare";

export interface MeshIssue {
  /** error: `up` stops before touching anything. */
  level: "error" | "warning";
  component: string;
  message: string;
}

/**
 * What can't work as wired, before anything is deployed. In report mode the would-be errors are warnings,
 * so the mesh can be turned on before everything is fixed.
 */
export function meshIssues(stack: Stack, providerOf: (component: string) => string | null | undefined): MeshIssue[] {
  const issues: MeshIssue[] = [];
  const strict = stack.mesh.mode === "enforce" ? "error" : "warning";
  const edges = meshEdges(stack);
  const reserved = Object.values(MESH_ENV) as string[];

  for (const [name, spec] of Object.entries(stack.components)) {
    for (const key of Object.keys(spec.env)) {
      if (reserved.includes(key)) issues.push({ level: "error", component: name, message: `${name}.env sets ${key}, which FreeWeave injects for the mesh` });
    }
    if (spec.layer === "backend" && spec.ingress === "public" && spec.publicPaths.length) {
      issues.push({ level: "warning", component: name, message: `${name}.publicPaths has no effect: ${name} is ingress: public` });
    }
  }

  for (const callee of internalBackends(stack)) {
    const spec = stack.components[callee]!;
    if (!edges.some((e) => e.callee === callee)) {
      issues.push({ level: "warning", component: callee, message: `${callee} is ingress: internal but nothing in stack.yaml calls it; only its publicPaths are reachable` });
    }
    if (spec.layer === "backend" && spec.runtime === "python") {
      issues.push({
        level: "warning",
        component: callee,
        message: `${callee} runs Python: mount the freeweave_mesh ASGI/WSGI/Django middleware, or it stays open`,
      });
    }
    if (spec.layer === "backend" && spec.runtime === "docker") {
      issues.push({
        level: "warning",
        component: callee,
        message: `${callee} is built from a Dockerfile: it must check signatures itself (@freeweave/mesh, freeweave_mesh, or FreeWeaveMeshFilter), or it stays open`,
      });
    }
  }

  for (const e of edges) {
    const spec = stack.components[e.caller]!;
    if (spec.layer === "frontend") {
      if (e.via.includes("env")) {
        issues.push({
          level: strict,
          component: e.caller,
          message: `${e.caller}.env references ${e.callee}, which is internal: a browser can't sign its calls. Reach it through proxy (one origin, no CORS)`,
        });
      }
      const provider = providerOf(e.caller);
      if (e.via.includes("proxy") && provider && !proxyCanSign(provider)) {
        issues.push({ level: strict, component: e.caller, message: `${e.caller} proxies to ${e.callee}, which is internal, but its proxy on ${provider} can't sign calls; put ${e.caller} on Cloudflare` });
      }
      continue;
    }
    if (spec.layer === "backend" && spec.runtime === "python") {
      issues.push({
        level: "warning",
        component: e.caller,
        message: `${e.caller} calls ${e.callee}, which is internal: sign calls with freeweave_mesh (mesh_fetch / sign_headers)`,
      });
    } else if (spec.layer === "backend" && spec.runtime === "docker") {
      issues.push({
        level: "warning",
        component: e.caller,
        message: `${e.caller} calls ${e.callee}, which is internal: it must sign the calls (@freeweave/mesh, freeweave_mesh, or FreeWeaveMesh)`,
      });
    } else if (spec.layer === "backend" && !["node", "node-edge"].includes(spec.runtime)) {
      issues.push({
        level: strict,
        component: e.caller,
        message: `${e.caller} calls ${e.callee}, which is internal, but runtime "${spec.runtime}" has no mesh helper yet to sign the calls`,
      });
    } else if (spec.layer !== "backend") {
      issues.push({ level: strict, component: e.caller, message: `${e.caller} is a ${spec.layer} and can't sign calls to ${e.callee}, which is internal` });
    }
  }
  return issues;
}

/** Keys for this run, from the CLI: edge id → accepted keys, newest first (callers sign with the first). */
export interface MeshMaterial {
  mode: "report" | "enforce";
  keys: Record<string, string[]>;
}

const enc = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** HKDF-SHA256(master, salt "freeweave-mesh", info "v1|project|caller|callee|epoch") → 32 bytes, base64url. */
export async function deriveMeshKey(master: Uint8Array, project: string, caller: string, callee: string, epoch: number): Promise<string> {
  const ikm = await globalThis.crypto.subtle.importKey("raw", new Uint8Array(master), "HKDF", false, ["deriveBits"]);
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("freeweave-mesh"), info: enc.encode(`v1|${project}|${caller}|${callee}|${epoch}`) },
    ikm,
    256,
  );
  return base64url(new Uint8Array(bits));
}

/** Key epoch state for one edge (stored in .freeweave/state.json; not secret). */
export interface MeshEpochEntry {
  current: number;
  next?: number;
}

/** One edge transition produced by staging, finishing, or rolling back a key rotation. */
export interface MeshRotationStep {
  edge: string;
  from: number;
  to: number;
  alreadyRotating?: boolean;
}

/** Edges currently in the middle of a two-phase rotation (`next` is set). */
export function rotatingEdges(epochs: Readonly<Record<string, MeshEpochEntry>> = {}): string[] {
  return Object.entries(epochs)
    .filter(([, e]) => e.next !== undefined)
    .map(([id]) => id);
}

/**
 * Phase 1 of key rotation: set `next = current + 1` on each edge so receivers accept `[new, old]`
 * and callers switch to signing with `new`. Idempotent for edges already mid-rotation.
 */
export function stageMeshRotation(
  epochs: Readonly<Record<string, MeshEpochEntry>>,
  edgeIds: readonly string[],
): { epochs: Record<string, MeshEpochEntry>; steps: MeshRotationStep[] } {
  const updated: Record<string, MeshEpochEntry> = {};
  for (const [k, v] of Object.entries(epochs)) updated[k] = { ...v };
  const steps: MeshRotationStep[] = [];
  for (const edge of edgeIds) {
    const cur = updated[edge] ?? { current: 1 };
    if (cur.next !== undefined) {
      steps.push({ edge, from: cur.current, to: cur.next, alreadyRotating: true });
    } else {
      const next = cur.current + 1;
      updated[edge] = { current: cur.current, next };
      steps.push({ edge, from: cur.current, to: next });
    }
  }
  return { epochs: updated, steps };
}

/**
 * Phase 2 of key rotation: promote `next` → `current` and clear `next` so receivers drop the old key.
 */
export function finishMeshRotation(
  epochs: Readonly<Record<string, MeshEpochEntry>>,
  edgeIds: readonly string[],
): { epochs: Record<string, MeshEpochEntry>; steps: MeshRotationStep[] } {
  const updated: Record<string, MeshEpochEntry> = {};
  for (const [k, v] of Object.entries(epochs)) updated[k] = { ...v };
  const steps: MeshRotationStep[] = [];
  for (const edge of edgeIds) {
    const cur = updated[edge];
    if (!cur || cur.next === undefined) continue;
    steps.push({ edge, from: cur.current, to: cur.next });
    updated[edge] = { current: cur.next };
  }
  return { epochs: updated, steps };
}

/**
 * Abort an in-progress rotation: drop `next` and keep `current`.
 */
export function rollbackMeshRotation(
  epochs: Readonly<Record<string, MeshEpochEntry>>,
  edgeIds: readonly string[],
): { epochs: Record<string, MeshEpochEntry>; steps: MeshRotationStep[] } {
  const updated: Record<string, MeshEpochEntry> = {};
  for (const [k, v] of Object.entries(epochs)) updated[k] = { ...v };
  const steps: MeshRotationStep[] = [];
  for (const edge of edgeIds) {
    const cur = updated[edge];
    if (!cur || cur.next === undefined) continue;
    steps.push({ edge, from: cur.next, to: cur.current });
    updated[edge] = { current: cur.current };
  }
  return { epochs: updated, steps };
}

/** Derive every edge's key. `epochs` (edge id → epoch, default 1) comes from state; `next` holds rotations under way. */
export async function meshMaterial(
  stack: Stack,
  master: Uint8Array,
  epochs: Readonly<Record<string, MeshEpochEntry>> = {},
): Promise<MeshMaterial> {
  const keys: Record<string, string[]> = {};
  for (const e of meshEdges(stack)) {
    const id = meshEdgeId(e.caller, e.callee);
    const ep = epochs[id] ?? { current: 1 };
    const list = [ep.next, ep.current].filter((n): n is number => n !== undefined);
    keys[id] = await Promise.all(list.map((n) => deriveMeshKey(master, stack.project, e.caller, e.callee, n)));
  }
  return { mode: stack.mesh.mode, keys };
}

/** What one component gets from the mesh when it deploys. */
export interface MeshInjection {
  env: Record<string, string>;
  /** Keys of `env` to pass as secrets. */
  secretEnvKeys: string[];
  /** For a frontend: its name and the key for each proxied prefix that points at an internal backend. */
  proxy?: { caller: string; keys: Record<string, string> };
}

/**
 * Env (and proxy keys) for `name`: a receiver gets its callers' keys, mode and public paths; a backend
 * caller gets its peers' URLs and keys; a frontend's proxy gets the keys for its prefixes.
 * `values` holds deployed outputs (a callee's `url`).
 */
export function meshInjection(stack: Stack, name: string, material: MeshMaterial | undefined, values: Readonly<Record<string, Outputs>>): MeshInjection {
  const out: MeshInjection = { env: {}, secretEnvKeys: [] };
  const edges = meshEdges(stack);
  const spec = stack.components[name]!;
  const mine = edges.filter((e) => e.callee === name || e.caller === name);
  const isReceiver = spec.layer === "backend" && spec.ingress === "internal";
  if (!isReceiver && mine.length === 0) return out;
  if (!material) throw new Error(`${name} is on the mesh, but its keys weren't loaded`);
  const key = (caller: string, callee: string) => {
    const k = material.keys[meshEdgeId(caller, callee)];
    if (!k?.length) throw new Error(`no mesh key for ${meshEdgeId(caller, callee)}`);
    return k;
  };

  if (isReceiver && spec.layer === "backend") {
    const keys = Object.fromEntries(edges.filter((e) => e.callee === name).map((e) => [e.caller, key(e.caller, name)]));
    out.env[MESH_ENV.keys] = JSON.stringify(keys);
    out.env[MESH_ENV.mode] = material.mode;
    out.env[MESH_ENV.publicPaths] = JSON.stringify(spec.publicPaths);
    out.secretEnvKeys.push(MESH_ENV.keys);
  }

  const outgoing = edges.filter((e) => e.caller === name);
  if (spec.layer === "frontend") {
    const keys: Record<string, string> = {};
    for (const [prefix, target] of Object.entries(spec.proxy)) {
      const callee = referencedComponents({ target })[0];
      const e = callee ? outgoing.find((x) => x.callee === callee) : undefined;
      if (e) keys[prefix] = key(name, e.callee)[0]!;
    }
    if (Object.keys(keys).length) out.proxy = { caller: name, keys };
  } else {
    const peers: Record<string, { url: string; key: string }> = {};
    for (const e of outgoing.filter((x) => x.via.includes("env"))) {
      const url = values[e.callee]?.url;
      if (!url) throw new Error(`${name} calls ${e.callee} on the mesh, but ${e.callee} has no url yet`);
      peers[e.callee] = { url, key: key(name, e.callee)[0]! };
    }
    if (Object.keys(peers).length) {
      out.env[MESH_ENV.caller] = JSON.stringify({ caller: name, peers });
      out.secretEnvKeys.push(MESH_ENV.caller);
    }
  }
  return out;
}

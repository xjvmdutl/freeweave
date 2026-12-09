import { internalBackends, meshEdgeId, meshEdges, type MeshMaterial, type Stack } from "@freeweave/core";
import { PROBE_PATH, signRequest } from "@freeweave/mesh";
import type { State } from "./state.js";

/**
 * What a live probe of a receiver says about one edge:
 * - verified: unsigned calls are refused and this caller's key is accepted (enforce)
 * - report: unsigned calls get through (report mode), this caller's key is accepted
 * - unprotected: the middleware didn't answer the probe, so the backend is open to anyone
 * - rejected: the receiver refused this caller's signed probe (keys don't match what is deployed)
 * - unverified: no clear answer (timeout, network error, 5xx: a sleeping free service, say)
 * - not-deployed: the receiver has no URL yet
 */
export type ProbeStatus = "verified" | "report" | "unprotected" | "rejected" | "unverified" | "not-deployed";

export interface EdgeProbe {
  caller: string;
  callee: string;
  status: ProbeStatus;
  detail: string;
}

/** Saved in state so the graph can draw locks without probing again. */
export interface ProbeRecord {
  at: string;
  edges: Record<string, { status: ProbeStatus; detail: string }>;
}

type Answer = { status: number; body: string } | { error: string };

async function ask(fetchFn: typeof fetch, request: Request, timeoutMs: number): Promise<Answer> {
  try {
    const res = await fetchFn(request, { signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, body: (await res.text()).trim().slice(0, 200) };
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    return { error: name === "TimeoutError" || name === "AbortError" ? `no answer in ${timeoutMs / 1000}s` : e instanceof Error ? e.message : String(e) };
  }
}

const describe = (a: Answer) => ("error" in a ? a.error : `${a.status}${a.body ? ` ${JSON.stringify(a.body.slice(0, 40))}` : ""}`);

/**
 * Probe every internal backend at /__freeweave/mesh: once unsigned, then signed with each wired caller's key.
 * Callers that only read deployed URLs from state: nothing is redeployed and no key leaves this process.
 */
export interface ProbeOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /**
   * Ask again this many times while a receiver looks open or doesn't answer: a Worker that was just
   * created answers with the provider's 404 page until its URL has spread, and a free service may be asleep.
   */
  retries?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const settled = (p: EdgeProbe) => p.status !== "unprotected" && p.status !== "unverified";

export async function probeMesh(stack: Stack, state: Pick<State, "resources">, material: MeshMaterial, opts: ProbeOptions = {}): Promise<EdgeProbe[]> {
  const { retries = 0, retryDelayMs = 5_000 } = opts;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const out: EdgeProbe[] = [];
  for (const callee of internalBackends(stack)) {
    let result = await probeCallee(stack, state, material, callee, opts);
    for (let i = 0; i < retries && !result.every(settled); i++) {
      await sleep(retryDelayMs);
      result = await probeCallee(stack, state, material, callee, opts);
    }
    out.push(...result);
  }
  return out;
}

async function probeCallee(stack: Stack, state: Pick<State, "resources">, material: MeshMaterial, callee: string, opts: ProbeOptions): Promise<EdgeProbe[]> {
  const fetchFn = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const out: EdgeProbe[] = [];
  const edges = meshEdges(stack);
  {
    const callers = edges.filter((e) => e.callee === callee).map((e) => e.caller);
    const url = state.resources[callee]?.outputs.url;
    if (!url) {
      for (const caller of callers) out.push({ caller, callee, status: "not-deployed", detail: "no URL yet" });
      return out;
    }
    const target = new URL(PROBE_PATH, url).href;
    const unsigned = await ask(fetchFn, new Request(target), timeoutMs);

    let openReason: string | null = null;
    let mode: "enforce" | "report" | null = null;
    if (!("error" in unsigned)) {
      if (unsigned.status === 401) mode = "enforce";
      else if (unsigned.status === 200 && unsigned.body === "report") mode = "report";
      else if (unsigned.status === 404 || (unsigned.status >= 200 && unsigned.status < 300))
        openReason = `the probe got ${describe(unsigned)}: the mesh middleware isn't installed in ${callee}, so it answers anyone`;
    }

    for (const caller of callers) {
      if (openReason) {
        out.push({ caller, callee, status: "unprotected", detail: openReason });
        continue;
      }
      if (mode === null) {
        out.push({ caller, callee, status: "unverified", detail: `unsigned probe: ${describe(unsigned)}` });
        continue;
      }
      const key = material.keys[meshEdgeId(caller, callee)]?.at(-1);
      if (!key) {
        out.push({ caller, callee, status: "unverified", detail: "no key for this edge" });
        continue;
      }
      const signed = await ask(fetchFn, await signRequest(new Request(target), caller, key), timeoutMs);
      if ("error" in signed || (signed.status !== 204 && signed.status !== 401 && signed.status !== 403)) {
        out.push({ caller, callee, status: "unverified", detail: `signed probe: ${describe(signed)}` });
      } else if (signed.status !== 204) {
        out.push({
          caller,
          callee,
          status: "rejected",
          detail: `signed probe got ${describe(signed)}: ${callee} doesn't accept ${caller}'s key (redeploy with \`freeweave up --force\`)`,
        });
      } else if (mode === "enforce") {
        out.push({ caller, callee, status: "verified", detail: "unsigned 401, signed 204" });
      } else {
        const stale = stack.mesh.mode === "enforce" ? `; the stack says enforce, so ${callee} still runs an older deploy` : "";
        out.push({ caller, callee, status: "report", detail: `unsigned calls get through (report), signed 204${stale}` });
      }
    }
  }
  return out;
}

const MARK: Record<ProbeStatus, string> = {
  verified: "🔒",
  report: "🔓",
  unprotected: "⚠",
  rejected: "✗",
  unverified: "?",
  "not-deployed": "-",
};

export function formatProbes(probes: readonly EdgeProbe[]): string[] {
  return probes.map((p) => `  ${MARK[p.status]} ${p.caller} → ${p.callee}: ${p.status} (${p.detail})`);
}

export function probeRecord(probes: readonly EdgeProbe[], now = new Date()): ProbeRecord {
  return {
    at: now.toISOString(),
    edges: Object.fromEntries(probes.map((p) => [meshEdgeId(p.caller, p.callee), { status: p.status, detail: p.detail }])),
  };
}

/** A probe result that should fail `mesh status`: the stack says the edge is private, and it isn't. */
export const isBroken = (p: EdgeProbe) => p.status === "unprotected" || p.status === "rejected";

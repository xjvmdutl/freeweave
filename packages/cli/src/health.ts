import { parseArgs } from "node:util";
import { internalBackends, normalizeEnv, type ProviderAdapter } from "@freeweave/core";
import { checkResources, renderResources } from "./existence.js";
import { loadStackOrError } from "./files.js";
import { table } from "./format.js";
import { meshCommand } from "./mesh.js";
import type { SecretStore } from "./secrets.js";
import { loadState, projectMismatch } from "./state.js";

export interface HealthDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

const PROBE_TIMEOUT_MS = 8_000;

export interface EndpointProbe {
  component: string;
  url: string;
  status: number | null;
  ms: number;
  ok: boolean;
  detail: string;
}

/** Probe a single public https:// URL without following redirects. */
export async function probeUrl(component: string, url: string, fetchImpl: typeof fetch): Promise<EndpointProbe> {
  const started = Date.now();
  try {
    const res = await fetchImpl(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    const ms = Date.now() - started;
    const ok = res.status < 500;
    return { component, url, status: res.status, ms, ok, detail: `HTTP ${res.status} (${ms} ms)` };
  } catch (e) {
    const ms = Date.now() - started;
    return { component, url, status: null, ms, ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * `freeweave health` — check that deployed resources still exist, probe public https:// endpoints,
 * and verify internal mesh links when present.
 */
export async function healthCommand(args: string[], deps: HealthDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? globalThis.fetch;

  const noProbe = args.includes("--no-probe");
  const { values } = parseArgs({
    args: args.filter((a) => a !== "--no-probe"),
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
  const state = loadState(deps.cwd, envName);
  const mismatch = projectMismatch(state, stack.project, envName);
  if (mismatch) {
    error(mismatch);
    return 1;
  }

  const deployed = Object.keys(state.resources).filter((c) => c in stack.components);
  if (deployed.length === 0) {
    log("No deployed components in this directory. Run `freeweave up` first.");
    return 0;
  }

  let unhealthy = false;

  const checks = await checkResources(state, deps.adapters, deps.store, env, (c) => c in stack.components);
  log("Resources");
  log(renderResources(checks));
  if (checks.some((c) => c.status === "missing")) unhealthy = true;

  if (!noProbe) {
    const probes: EndpointProbe[] = [];
    for (const name of deployed) {
      const spec = stack.components[name]!;
      const rec = state.resources[name]!;
      if (spec.layer !== "frontend" && spec.layer !== "backend") continue;
      if (spec.layer === "backend" && spec.ingress === "internal") continue;
      const url = (spec.domain ? `https://${spec.domain}` : undefined) ?? rec.outputs.url;
      if (!url || !url.startsWith("https://")) continue;
      probes.push(await probeUrl(name, url, fetchImpl));
    }
    if (probes.length) {
      log("\nEndpoints");
      log(
        table(
          ["component", "url", "result"],
          probes.map((p) => [p.component, p.url, p.ok ? `✓ ${p.detail}` : `✗ ${p.detail}`]),
        ),
      );
      if (probes.some((p) => !p.ok)) unhealthy = true;
    }
  }

  if (internalBackends(stack).length > 0) {
    log("\nPrivate links (mesh)");
    const meshArgs = ["status", "-f", values.file!, ...(envName ? ["--env", envName] : [])];
    const meshCode = await meshCommand(meshArgs, {
      store: deps.store,
      cwd: deps.cwd,
      fetch: fetchImpl,
      log,
      error,
    });
    if (meshCode !== 0) unhealthy = true;
  }

  return unhealthy ? 1 : 0;
}

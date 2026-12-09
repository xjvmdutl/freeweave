import { createHash } from "node:crypto";
import { FRONTEND_ENV_PATH, ProviderApiError, type DeployInput, type DeployResult, type FetchLike } from "@freeweave/core";

export const VERCEL_API = "https://api.vercel.com";

/** Vercel Hobby deployment limits (https://vercel.com/docs/limits). */
export const MAX_FILES = 15_000;
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

const SPA_CONFIG = { rewrites: [{ source: "/(.*)", destination: "/index.html" }] };

export const sha1 = (data: Uint8Array) => createHash("sha1").update(data).digest("hex");

export interface VercelDeployment {
  id: string;
  url: string;
  projectId: string;
  readyState?: string;
  alias?: string[];
  errorMessage?: string;
}

/** Raw Vercel REST call: JSON bodies, or bytes for /v2/files. Returns the parsed body; throws on non-2xx. */
export function vercelApi(token: string, fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike) {
  return async function call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const bytes = body instanceof Uint8Array;
    const res = await fetchImpl(`${VERCEL_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": bytes ? "application/octet-stream" : "application/json",
        ...headers,
      },
      body: body === undefined ? undefined : bytes ? body : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => undefined)) as { error?: { code?: string; message?: string; missing?: string[] } } | undefined;
    if (!res.ok) {
      const err = new ProviderApiError("Vercel", res.status, data?.error?.message ?? "");
      Object.assign(err, { code: data?.error?.code, missing: data?.error?.missing });
      throw err;
    }
    return data as T;
  };
}

export interface FrontendOptions {
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for the deployment to become READY. */
  timeoutMs?: number;
}

/**
 * Static site on Vercel: create a production deployment from file SHAs, upload only
 * the files Vercel reports missing, retry, then wait for READY. The frontend's env is
 * public, so it is published as /__freeweave/env.json (same as Cloudflare); env built
 * from secrets is refused. The project is created by the first deployment.
 */
export async function deployFrontend(input: DeployInput, token: string, opts: FrontendOptions = {}): Promise<DeployResult> {
  if (input.spec.layer !== "frontend") throw new Error("Vercel can only deploy frontends so far");
  if (!input.spec.dist) {
    throw new Error(`Set components.${input.component}.dist to the static build folder (e.g. ./apps/web/dist).`);
  }
  if (input.secretEnvKeys.length) {
    throw new Error(
      `${input.component} would publish secrets (${input.secretEnvKeys.join(", ")}): a frontend's env is public. Pass them through a backend instead.`,
    );
  }
  const call = vercelApi(token, opts.fetch);
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  const dist = input.spec.dist.replace(/\/$/, "");
  const files = new Map<string, Uint8Array>();
  for (const rel of await input.listFiles(dist)) files.set(rel, await input.readFile(`${dist}/${rel}`));
  if (files.size === 0) throw new Error(`${dist} has no files. Build the frontend first.`);
  files.set(FRONTEND_ENV_PATH.slice(1), new TextEncoder().encode(JSON.stringify(input.env, null, 2) + "\n"));
  if (input.meshProxy && Object.keys(input.meshProxy.keys).length) {
    throw new Error(
      `${input.component} proxies to an internal backend (${Object.keys(input.meshProxy.keys).join(", ")}), but Vercel rewrites can't sign calls. Put ${input.component} on Cloudflare, or make the backend ingress: public.`,
    );
  }
  const proxy = Object.entries(input.proxy ?? {}).sort(([a], [b]) => b.length - a.length);
  for (const [prefix, target] of proxy) {
    if (!/^https:\/\//.test(target)) throw new Error(`${input.component}.proxy ${prefix} must point to an https:// URL, not ${target}`);
  }
  if (proxy.length || input.spec.spa) {
    if (files.has("vercel.json")) {
      if (proxy.length) throw new Error(`dist has its own vercel.json; put the proxy rewrites there or remove it so FreeWeave can write one`);
      input.log("dist has its own vercel.json; leaving SPA routing to it");
    } else {
      // External rewrites: Vercel forwards the request, so the browser stays on one origin.
      const rewrites = [
        ...proxy.flatMap(([prefix, target]) => [
          { source: prefix, destination: `${target.replace(/\/+$/, "")}${prefix}` },
          { source: `${prefix}/:path*`, destination: `${target.replace(/\/+$/, "")}${prefix}/:path*` },
        ]),
        ...(input.spec.spa ? SPA_CONFIG.rewrites : []),
      ];
      files.set("vercel.json", new TextEncoder().encode(JSON.stringify({ rewrites }, null, 2) + "\n"));
    }
    if (proxy.length) input.log(`proxying ${proxy.map(([p, t]) => `${p} → ${t}`).join(", ")}`);
  }
  if (files.size > MAX_FILES) throw new Error(`${files.size} files; a Vercel Hobby deployment allows ${MAX_FILES}.`);

  const entries: { file: string; sha: string; size: number }[] = [];
  const bySha = new Map<string, Uint8Array>();
  for (const [file, data] of files) {
    if (data.byteLength > MAX_FILE_BYTES) throw new Error(`${file} is larger than 100 MB.`);
    const sha = sha1(data);
    entries.push({ file, sha, size: data.byteLength });
    bySha.set(sha, data);
  }

  const body = {
    name: input.resourceName,
    target: "production",
    files: entries,
    // Plain static files: no framework detection, no build on Vercel's side.
    projectSettings: { framework: null, buildCommand: null, installCommand: null, outputDirectory: null },
  };
  const create = () => call<VercelDeployment>("POST", "/v13/deployments?skipAutoDetectionConfirmation=1", body);

  let deployment: VercelDeployment;
  let uploaded = 0;
  try {
    deployment = await create();
  } catch (e) {
    const missing = (e as { code?: string; missing?: string[] }).code === "missing_files" ? (e as { missing?: string[] }).missing : undefined;
    if (!missing) throw e;
    for (const sha of missing) {
      const data = bySha.get(sha);
      if (!data) throw new Error(`Vercel asked for an unknown file ${sha}.`);
      await call("POST", "/v2/files", data, { "x-vercel-digest": sha });
      uploaded++;
    }
    deployment = await create();
  }
  input.log(`${files.size} files (${uploaded} uploaded, the rest unchanged)`);

  const deadline = Date.now() + (opts.timeoutMs ?? 120_000);
  while (deployment.readyState !== "READY") {
    if (deployment.readyState === "ERROR" || deployment.readyState === "CANCELED") {
      throw new Error(`Vercel deployment ${deployment.id} ${deployment.readyState.toLowerCase()}${deployment.errorMessage ? `: ${deployment.errorMessage}` : ""}`);
    }
    if (Date.now() > deadline) throw new Error(`Vercel deployment ${deployment.id} is not ready yet; check https://${deployment.url}`);
    await sleep(2000);
    deployment = await call<VercelDeployment>("GET", `/v13/deployments/${deployment.id}`);
  }

  // The production alias (<project>.vercel.app, or a scoped variant when taken) beats the per-deployment URL.
  const host = deployment.alias?.find((a) => a.endsWith(".vercel.app")) ?? deployment.alias?.[0] ?? deployment.url;
  return {
    resourceId: deployment.projectId,
    outputs: { url: `https://${host}`, project: input.resourceName },
    secrets: {},
  };
}

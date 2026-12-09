import { createHash, randomBytes } from "node:crypto";
import { FRONTEND_ENV_PATH, ProviderApiError, type DeployInput, type DeployResult, type FetchLike } from "@freeweave/core";

export const NETLIFY_API = "https://api.netlify.com/api/v1";

export const sha1 = (data: Uint8Array) => createHash("sha1").update(data).digest("hex");

export interface NetlifySite {
  id: string;
  name: string;
  ssl_url?: string;
  url?: string;
}

export interface NetlifyDeploy {
  id: string;
  state: string;
  required?: string[];
  error_message?: string;
  ssl_url?: string;
}

/** Raw Netlify REST call: JSON, or bytes for file uploads. Returns the parsed body (undefined when empty); throws on non-2xx. */
export function netlifyApi(token: string, fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike) {
  return async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const bytes = body instanceof Uint8Array;
    const res = await fetchImpl(`${NETLIFY_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": bytes ? "application/octet-stream" : "application/json",
      },
      body: body === undefined ? undefined : bytes ? body : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => undefined)) as { message?: string; errors?: unknown } | undefined;
    if (!res.ok) throw new ProviderApiError("Netlify", res.status, data?.message ?? (data?.errors ? JSON.stringify(data.errors) : ""));
    return data as T;
  };
}

/** Upload paths: each segment encoded, slashes kept. */
const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

export interface FrontendOptions {
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for the deploy to become ready. */
  timeoutMs?: number;
  /** Suffix for a site name someone else already took (tests). */
  suffix?: () => string;
}

/**
 * The site this component deploys to: the one named `<resourceName>`, or `<resourceName>-xxxxxx` when the
 * plain name (a global *.netlify.app subdomain) belonged to someone else. Created on the first deploy.
 */
async function findOrCreateSite(call: ReturnType<typeof netlifyApi>, name: string, suffix: () => string): Promise<{ site: NetlifySite; created: boolean }> {
  const mine = await call<NetlifySite[]>("GET", `/sites?filter=all&name=${encodeURIComponent(name)}`);
  const ours = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(-[a-z0-9]{6})?$`);
  const found = (mine ?? []).find((s) => s.name === name) ?? (mine ?? []).find((s) => ours.test(s.name));
  if (found) return { site: found, created: false };
  try {
    return { site: await call<NetlifySite>("POST", "/sites", { name }), created: true };
  } catch (e) {
    // 422: the subdomain is taken by another Netlify account.
    if (!(e instanceof ProviderApiError) || e.status !== 422) throw e;
    return { site: await call<NetlifySite>("POST", "/sites", { name: `${name}-${suffix()}` }), created: true };
  }
}

/** Status of an anonymous GET, or null when the site can't be reached in time. No token: it is what a visitor sees. */
async function visitorStatus(url: string, fetchImpl: FetchLike): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((r) => (timer = setTimeout(() => r(null), 10_000)));
  try {
    return await Promise.race([fetchImpl(url, { method: "GET", headers: {} }).then((r) => r.status), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Static site on Netlify with the file-digest deploy API: send path → SHA-1, upload only the files Netlify
 * reports as required, then wait for the deploy to be ready. The frontend's env is public, so it is
 * published as /__freeweave/env.json (as on Cloudflare and Vercel); env built from secrets is refused.
 * `proxy` and `spa` become a `_redirects` file (rewrites with status 200).
 */
export async function deployFrontend(input: DeployInput, token: string, opts: FrontendOptions = {}): Promise<DeployResult> {
  if (input.spec.layer !== "frontend") throw new Error("Netlify can only deploy frontends");
  if (!input.spec.dist) throw new Error(`Set components.${input.component}.dist to the static build folder (e.g. ./apps/web/dist).`);
  if (input.secretEnvKeys.length) {
    throw new Error(
      `${input.component} would publish secrets (${input.secretEnvKeys.join(", ")}): a frontend's env is public. Pass them through a backend instead.`,
    );
  }
  if (input.meshProxy && Object.keys(input.meshProxy.keys).length) {
    throw new Error(
      `${input.component} proxies to an internal backend (${Object.keys(input.meshProxy.keys).join(", ")}), but Netlify redirects can't sign calls. Put ${input.component} on Cloudflare, or make the backend ingress: public.`,
    );
  }
  const call = netlifyApi(token, opts.fetch);
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const suffix = opts.suffix ?? (() => randomBytes(3).toString("hex"));

  const dist = input.spec.dist.replace(/\/$/, "");
  const files = new Map<string, Uint8Array>();
  for (const rel of await input.listFiles(dist)) files.set(rel, await input.readFile(`${dist}/${rel}`));
  if (files.size === 0) throw new Error(`${dist} has no files. Build the frontend first.`);
  files.set(FRONTEND_ENV_PATH.slice(1), new TextEncoder().encode(JSON.stringify(input.env, null, 2) + "\n"));

  const proxy = Object.entries(input.proxy ?? {}).sort(([a], [b]) => b.length - a.length);
  for (const [prefix, target] of proxy) {
    if (!/^https:\/\//.test(target)) throw new Error(`${input.component}.proxy ${prefix} must point to an https:// URL, not ${target}`);
  }
  if (proxy.length || input.spec.spa) {
    if (files.has("_redirects")) {
      if (proxy.length) throw new Error("dist has its own _redirects; put the proxy rules there or remove it so FreeWeave can write one");
      input.log("dist has its own _redirects; leaving SPA routing to it");
    } else {
      // Status 200 on an absolute URL is a proxy: Netlify forwards the request and the browser stays on one origin.
      const lines = [
        ...proxy.flatMap(([prefix, target]) => {
          const base = `${target.replace(/\/+$/, "")}${prefix}`;
          return [`${prefix}  ${base}  200`, `${prefix}/*  ${base}/:splat  200`];
        }),
        ...(input.spec.spa ? ["/*  /index.html  200"] : []),
      ];
      files.set("_redirects", new TextEncoder().encode(lines.join("\n") + "\n"));
    }
    if (proxy.length) input.log(`proxying ${proxy.map(([p, t]) => `${p} → ${t}`).join(", ")}`);
  }

  const digests: Record<string, string> = {};
  const bySha = new Map<string, { path: string; data: Uint8Array }>();
  for (const [file, data] of files) {
    const sha = sha1(data);
    digests[`/${file}`] = sha;
    bySha.set(sha, { path: file, data });
  }

  const { site, created } = await findOrCreateSite(call, input.resourceName, suffix);
  if (created) input.log(`created site ${site.name}`);
  input.log("a production deploy costs 15 of the 300 monthly credits on Netlify Free");
  let deploy = await call<NetlifyDeploy>("POST", `/sites/${encodeURIComponent(site.id)}/deploys`, { files: digests, async: false });
  const required = deploy.required ?? [];
  for (const sha of required) {
    const file = bySha.get(sha);
    if (!file) throw new Error(`Netlify asked for an unknown file ${sha}.`);
    await call("PUT", `/deploys/${encodeURIComponent(deploy.id)}/files/${encodePath(file.path)}`, file.data);
  }
  input.log(`${files.size} files (${required.length} uploaded, the rest unchanged)`);

  const deadline = Date.now() + (opts.timeoutMs ?? 120_000);
  while (deploy.state !== "ready") {
    if (deploy.state === "error") throw new Error(`Netlify deploy ${deploy.id} failed${deploy.error_message ? `: ${deploy.error_message}` : ""}`);
    if (Date.now() > deadline) throw new Error(`Netlify deploy ${deploy.id} is not ready yet (${deploy.state}); check https://app.netlify.com/sites/${site.name}/deploys`);
    await sleep(2000);
    deploy = await call<NetlifyDeploy>("GET", `/deploys/${encodeURIComponent(deploy.id)}`);
  }

  const url = site.ssl_url ?? `https://${site.name}.netlify.app`;
  // Netlify makes new projects private on teams created since 2026-07-28, and its API has no documented way to change that.
  if ((await visitorStatus(url, opts.fetch ?? (globalThis.fetch as unknown as FetchLike))) === 401) {
    input.log(
      `Warning: visitors can't open ${url} (401): Netlify projects on newer teams start private. ` +
        `Set it to Public at https://app.netlify.com/projects/${site.name}/configuration/general#visitor-access`,
    );
  }

  return {
    resourceId: site.id,
    outputs: { url, site: site.name },
    secrets: {},
  };
}

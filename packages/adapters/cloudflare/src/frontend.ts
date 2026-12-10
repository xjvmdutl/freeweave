import { createHash } from "node:crypto";
import { FRONTEND_ENV_PATH, type Credential, type DeployInput, type DeployResult, type FetchLike } from "@freeweave/core";
import { CloudflareClient } from "./api.js";
import { COMPATIBILITY_DATE } from "./deploy.js";
import { enableWorkersDev, ensureWorkersSubdomain } from "./subdomain.js";

/** Public env for the static site, served next to its files. */
export const ENV_PATH = FRONTEND_ENV_PATH;

/** Workers Free static-asset limits. */
export const MAX_FILES = 20_000;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

const MIME: Record<string, string> = {
  html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript",
  json: "application/json", map: "application/json", txt: "text/plain", xml: "application/xml",
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2",
  ttf: "font/ttf", otf: "font/otf", wasm: "application/wasm", pdf: "application/pdf", webmanifest: "application/manifest+json",
};

export const mimeOf = (path: string) => MIME[path.split(".").pop()!.toLowerCase()] ?? "application/octet-stream";

/** 32 hex characters identifying the content (SHA-256, truncated). */
export const assetHash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex").slice(0, 32);

/** Passthrough Worker: assets are served first; this only runs for paths with no asset. */
const WORKER = `export default { fetch(request, env) { return env.ASSETS.fetch(request); } };\n`;

/** Secret binding holding the proxy's mesh keys: path prefix → key (docs/guide/mesh.md). */
export const MESH_PROXY_BINDING = "FREEWEAVE_MESH_PROXY";

/**
 * Worker for a frontend with a proxy: paths under a prefix go to its URL (path and query unchanged),
 * everything else to the static assets. The browser sees one origin, so cookies the backend sets
 * are first-party.
 *
 * With `meshCaller`, calls to prefixes that have a key in the FREEWEAVE_MESH_PROXY binding are signed
 * (X-FreeWeave-Mesh v1, over method, host, path and query, and X-FreeWeave-Client-IP). Signature and
 * client IP headers sent by the browser are always dropped. X-Forwarded-* are sent but not signed: a load
 * balancer in front of the backend may append to or replace them, which would break the signature.
 */
export function proxyWorker(
  proxy: Readonly<Record<string, string>>,
  meshCaller?: string,
  services: Readonly<Record<string, string>> = {},
): string {
  const routes = Object.entries(proxy)
    .sort(([a], [b]) => b.length - a.length)
    .map(([prefix, target]) => [prefix, target.replace(/\/+$/, ""), services[prefix] ?? null]);
  return `const ROUTES = ${JSON.stringify(routes)};
const CALLER = ${JSON.stringify(meshCaller ?? null)};
const SIGNED = ["x-freeweave-client-ip"];
const enc = new TextEncoder();
let keysText, keys, cryptoKeys = new Map();
function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
}
function unb64url(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
async function keyFor(env, prefix) {
  if (!CALLER) return null;
  const text = env.${MESH_PROXY_BINDING} || "{}";
  if (text !== keysText) { keysText = text; keys = JSON.parse(text); cryptoKeys = new Map(); }
  const raw = keys[prefix];
  if (!raw) return null;
  if (!cryptoKeys.has(prefix)) {
    cryptoKeys.set(prefix, crypto.subtle.importKey("raw", unb64url(raw), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]));
  }
  return cryptoKeys.get(prefix);
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    for (const [prefix, target, service] of ROUTES) {
      if (url.pathname === prefix || url.pathname.startsWith(prefix + "/")) {
        const dest = target + url.pathname + url.search;
        const headers = new Headers(request.headers);
        headers.delete("x-freeweave-mesh");
        headers.delete("x-freeweave-client-ip");
        headers.set("X-Forwarded-Host", url.host);
        headers.set("X-Forwarded-Proto", url.protocol.slice(0, -1));
        const key = await keyFor(env, prefix);
        if (key) {
          const ip = request.headers.get("CF-Connecting-IP") || "";
          headers.set("X-Forwarded-For", ip);
          headers.set("X-FreeWeave-Client-IP", ip);
          const to = new URL(dest);
          const ts = Math.floor(Date.now() / 1000);
          const host = to.host.toLowerCase().replace(/:(443|80)$/, "");
          const lines = ["v1", CALLER, String(ts), request.method.toUpperCase(), host, to.pathname + to.search, ...SIGNED.map((h) => headers.get(h) || "")];
          const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await key, enc.encode(lines.join("\\n"))));
          headers.set("X-FreeWeave-Mesh", "v1;caller=" + CALLER + ";ts=" + ts + ";h=" + SIGNED.join(",") + ";sig=" + b64url(sig));
        }
        // A Worker on the same account is reached through its service binding (workers.dev would answer 1042).
        const via = service && env[service] ? env[service] : null;
        return (via ? via.fetch.bind(via) : fetch)(dest, {
          method: request.method,
          headers,
          body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
          redirect: "manual",
        });
      }
    }
    return env.ASSETS.fetch(request);
  },
};
`;
}

/**
 * Static site on Workers static assets: upload session → upload the missing files
 * → Worker with an ASSETS binding. The frontend's env is public, so it is published
 * as /__freeweave/env.json; env built from secrets is refused.
 */
export async function deployFrontend(
  api: CloudflareClient,
  input: DeployInput,
  cred: Credential,
  fetchImpl?: FetchLike,
): Promise<DeployResult> {
  if (input.spec.layer !== "frontend") throw new Error("deployFrontend only handles frontends");
  if (!input.spec.dist) {
    throw new Error(`Set components.${input.component}.dist to the static build folder (e.g. ./apps/web/dist).`);
  }
  if (input.secretEnvKeys.length) {
    throw new Error(
      `${input.component} would publish secrets (${input.secretEnvKeys.join(", ")}): a frontend's env is public. Pass them through a backend instead.`,
    );
  }

  const dist = input.spec.dist;
  const files = new Map<string, Uint8Array>();
  for (const rel of await input.listFiles(dist)) {
    files.set(`/${rel}`, await input.readFile(`${dist.replace(/\/$/, "")}/${rel}`));
  }
  if (files.size === 0) throw new Error(`${dist} has no files. Build the frontend first.`);
  files.set(ENV_PATH, new TextEncoder().encode(JSON.stringify(input.env, null, 2) + "\n"));
  if (files.size > MAX_FILES) throw new Error(`${files.size} files; Workers static assets allow ${MAX_FILES}.`);

  const manifest: Record<string, { hash: string; size: number }> = {};
  const byHash = new Map<string, { path: string; data: Uint8Array }>();
  for (const [path, data] of files) {
    if (data.byteLength > MAX_FILE_BYTES) throw new Error(`${path} is larger than 25 MiB.`);
    const hash = assetHash(data);
    manifest[path] = { hash, size: data.byteLength };
    byHash.set(hash, { path, data });
  }

  // Before uploading: without a workers.dev subdomain the site would have no URL.
  const subdomain = await ensureWorkersSubdomain(api, cred.accountId!, input.log);
  const account = `/accounts/${cred.accountId}/workers`;
  const session = await api.post<{ jwt: string; buckets?: string[][] }>(`${account}/scripts/${input.resourceName}/assets-upload-session`, {
    manifest,
  });
  let completion = session.jwt;
  const buckets = session.buckets ?? [];
  if (buckets.length) {
    // Uploads authenticate with the session token, not the API token.
    const uploader = new CloudflareClient(session.jwt, fetchImpl);
    for (const bucket of buckets) {
      const form = new FormData();
      for (const hash of bucket) {
        const file = byHash.get(hash);
        if (!file) throw new Error(`Cloudflare asked for an unknown asset ${hash}.`);
        form.append(hash, new Blob([Buffer.from(file.data).toString("base64")], { type: mimeOf(file.path) }), hash);
      }
      const res = await uploader.post<{ jwt?: string } | null>(`${account}/assets/upload?base64=true`, form);
      if (res?.jwt) completion = res.jwt;
    }
  }
  input.log(`${files.size} files (${buckets.flat().length} uploaded, the rest unchanged)`);

  const proxy = input.proxy ?? {};
  const proxied = Object.keys(proxy);
  for (const [prefix, target] of Object.entries(proxy)) {
    if (!/^https:\/\//.test(target)) throw new Error(`${input.component}.proxy ${prefix} must point to an https:// URL, not ${target}`);
  }
  if (proxied.length) input.log(`proxying ${proxied.map((p) => `${p} → ${proxy[p]}`).join(", ")}`);
  const mesh = input.meshProxy && Object.keys(input.meshProxy.keys).length ? input.meshProxy : undefined;
  // Proxy targets that are Workers of this stack: bound as services, named after the component.
  const services: Record<string, string> = {};
  const serviceBindings: { type: "service"; name: string; service: string }[] = [];
  for (const [prefix, target] of Object.entries(proxy)) {
    const dep = input.dependencies.find(
      (d) => d.provider === "cloudflare" && d.layer === "backend" && d.outputs.url && new URL(d.outputs.url).origin === new URL(target).origin,
    );
    if (!dep) continue;
    const name = dep.component.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    services[prefix] = name;
    if (!serviceBindings.some((b) => b.name === name)) serviceBindings.push({ type: "service", name, service: dep.resourceId });
  }
  if (mesh) input.log(`signing calls to ${Object.keys(mesh.keys).join(", ")} as ${mesh.caller} (mesh)`);
  const metadata = {
    main_module: "index.js",
    compatibility_date: COMPATIBILITY_DATE,
    assets: {
      jwt: completion,
      config: {
        html_handling: "auto-trailing-slash",
        not_found_handling: input.spec.spa ? "single-page-application" : "404-page",
        // Without this a single-page app would answer /api/... with index.html before the Worker runs.
        ...(proxied.length ? { run_worker_first: proxied.flatMap((p) => [p, `${p}/*`]) } : {}),
      },
    },
    bindings: [
      { type: "assets", name: "ASSETS" },
      ...(mesh ? [{ type: "secret_text", name: MESH_PROXY_BINDING, text: JSON.stringify(mesh.keys) }] : []),
      ...serviceBindings,
    ],
  };
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append("index.js", new Blob([proxied.length ? proxyWorker(proxy, mesh?.caller, services) : WORKER], { type: "application/javascript+module" }), "index.js");
  await api.put(`${account}/scripts/${input.resourceName}`, form);

  const outputs: Record<string, string> = { script: input.resourceName };
  outputs.url = await enableWorkersDev(api, cred.accountId!, input.resourceName, subdomain);
  return { resourceId: input.resourceName, outputs, secrets: {} };
}

import { createHash } from "node:crypto";
import { FRONTEND_ENV_PATH, type Credential, type DeployInput, type DeployResult, type FetchLike } from "@freeweave/core";
import { CloudflareApiError, CloudflareClient } from "./api.js";
import { COMPATIBILITY_DATE } from "./deploy.js";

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

  const metadata = {
    main_module: "index.js",
    compatibility_date: COMPATIBILITY_DATE,
    assets: {
      jwt: completion,
      config: { html_handling: "auto-trailing-slash", not_found_handling: input.spec.spa ? "single-page-application" : "404-page" },
    },
    bindings: [{ type: "assets", name: "ASSETS" }],
  };
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append("index.js", new Blob([WORKER], { type: "application/javascript+module" }), "index.js");
  await api.put(`${account}/scripts/${input.resourceName}`, form);

  const outputs: Record<string, string> = { script: input.resourceName };
  try {
    const { subdomain } = await api.get<{ subdomain: string }>(`${account}/subdomain`);
    await api.post(`${account}/scripts/${input.resourceName}/subdomain`, { enabled: true });
    outputs.url = `https://${input.resourceName}.${subdomain}.workers.dev`;
  } catch (e) {
    if (!(e instanceof CloudflareApiError)) throw e;
    input.log("no workers.dev subdomain on this account yet — open Workers & Pages once in the dashboard to create one");
  }
  return { resourceId: input.resourceName, outputs, secrets: {} };
}

import { stackSchema, type DeployInput, type FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createCloudflareAdapter } from "./adapter.js";
import { assetHash, ENV_PATH, mimeOf, proxyWorker } from "./frontend.js";

type Call = { method: string; url: string; auth: string; body?: string | FormData | Uint8Array };

const files: Record<string, string> = {
  "index.html": "<!doctype html><h1>hi</h1>",
  "assets/app.js": "console.log(1)",
};

function input(extra: Partial<DeployInput> = {}, spec: Record<string, unknown> = { layer: "frontend", dist: "./web/dist", spa: true }): DeployInput {
  const stack = stackSchema.parse({ project: "p", usage: "personal", components: { web: spec } });
  return {
    project: "p",
    component: "web",
    spec: stack.components.web!,
    resourceName: "p-web",
    env: { API_URL: "https://p-api.junho.workers.dev" },
    secretEnvKeys: [],
    dependencies: [],
    baseDir: "/tmp",
    readFile: async (path) => new TextEncoder().encode(files[path.replace("./web/dist/", "")] ?? ""),
    listFiles: async () => Object.keys(files),
    log: () => {},
    ...extra,
  };
}

const cred = { provider: "cloudflare", token: "api-token", accountId: "acc1" };

function fake(needUpload: (hashes: string[]) => string[][]) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ method: init.method, url, auth: init.headers.Authorization ?? "", body: init.body });
    const ok = (result: unknown, status = 200) => ({ ok: true, status, json: async () => ({ success: true, errors: [], result }) });
    if (url.endsWith("/assets-upload-session")) {
      const manifest = JSON.parse(init.body as string).manifest as Record<string, { hash: string }>;
      const buckets = needUpload(Object.values(manifest).map((m) => m.hash));
      return ok({ jwt: buckets.length ? "upload-jwt" : "completion-from-session", buckets });
    }
    if (url.includes("/assets/upload?base64=true")) return ok({ jwt: "completion-jwt" }, 201);
    if (url.endsWith("/workers/subdomain")) return ok({ subdomain: "junho" });
    return ok({});
  };
  return { fetch, calls };
}

describe("cloudflare frontend deploy", () => {
  it("uploads missing files with the session token, publishes env.json, and attaches the assets", async () => {
    const { fetch, calls } = fake((hashes) => [hashes]);
    const res = await createCloudflareAdapter({ fetch }).deploy(input(), cred);

    const session = calls.find((c) => c.url.endsWith("/assets-upload-session"))!;
    expect(session.url).toMatch(/\/accounts\/acc1\/workers\/scripts\/p-web\/assets-upload-session$/);
    const manifest = JSON.parse(session.body as string).manifest;
    expect(Object.keys(manifest).sort()).toEqual(["/__freeweave/env.json", "/assets/app.js", "/index.html"]);
    expect(manifest["/index.html"]).toEqual({ hash: assetHash(new TextEncoder().encode(files["index.html"]!)), size: 26 });

    const upload = calls.find((c) => c.url.includes("/assets/upload"))!;
    expect(upload.auth).toBe("Bearer upload-jwt");
    const part = (upload.body as FormData).get(manifest[ENV_PATH].hash) as Blob;
    expect(JSON.parse(Buffer.from(await part.text(), "base64").toString())).toEqual({ API_URL: "https://p-api.junho.workers.dev" });
    expect(part.type).toBe("application/json");

    const script = calls.find((c) => c.method === "PUT")!;
    expect(script.auth).toBe("Bearer api-token");
    const metadata = JSON.parse(await ((script.body as FormData).get("metadata") as Blob).text());
    expect(metadata).toMatchObject({
      main_module: "index.js",
      assets: { jwt: "completion-jwt", config: { html_handling: "auto-trailing-slash", not_found_handling: "single-page-application" } },
      bindings: [{ type: "assets", name: "ASSETS" }],
    });
    expect(res).toEqual({ resourceId: "p-web", outputs: { script: "p-web", url: "https://p-web.junho.workers.dev" }, secrets: {} });
  });

  it("routes proxied paths through the Worker first, ahead of SPA fallback", async () => {
    const { fetch, calls } = fake(() => []);
    const logs: string[] = [];
    await createCloudflareAdapter({ fetch }).deploy(input({ proxy: { "/api": "https://api.onrender.com/" }, log: (m) => logs.push(m) }), cred);
    const script = calls.find((c) => c.method === "PUT")!;
    const form = script.body as FormData;
    const metadata = JSON.parse(await (form.get("metadata") as Blob).text());
    expect(metadata.assets.config.run_worker_first).toEqual(["/api", "/api/*"]);
    const code = await (form.get("index.js") as Blob).text();
    expect(code).toContain(`["/api","https://api.onrender.com"]`);
    expect(logs.join("\n")).toMatch(/proxying \/api → https:\/\/api.onrender.com/);
  });

  it("refuses a proxy target that isn't https", async () => {
    const { fetch } = fake(() => []);
    await expect(createCloudflareAdapter({ fetch }).deploy(input({ proxy: { "/api": "http://x.test" } }), cred)).rejects.toThrow(/https:\/\//);
  });

  it("the proxy Worker forwards path, query, method, body and cookies, and serves the rest from assets", async () => {
    const code = proxyWorker({ "/api": "https://api.example.com/", "/api/v2": "https://v2.example.com" });
    const mod = await import(`data:text/javascript,${encodeURIComponent(code)}`);
    const seen: { url: string; init: RequestInit }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response("ok", { headers: { "Set-Cookie": "t=1; Path=/; HttpOnly" } });
    }) as typeof fetch;
    try {
      const env = { ASSETS: { fetch: async () => new Response("asset") } };
      const res = await mod.default.fetch(
        new Request("https://web.example/api/auth/login?x=1", { method: "POST", body: "{}", headers: { Cookie: "a=b" } }),
        env,
      );
      expect(res.headers.get("Set-Cookie")).toBe("t=1; Path=/; HttpOnly");
      expect(seen[0]!.url).toBe("https://api.example.com/api/auth/login?x=1");
      expect(seen[0]!.init.method).toBe("POST");
      expect(new Headers(seen[0]!.init.headers).get("Cookie")).toBe("a=b");
      expect(new Headers(seen[0]!.init.headers).get("X-Forwarded-Host")).toBe("web.example");

      await mod.default.fetch(new Request("https://web.example/api/v2/me"), env);
      expect(seen[1]!.url).toBe("https://v2.example.com/api/v2/me");
      expect(await (await mod.default.fetch(new Request("https://web.example/apis"), env)).text()).toBe("asset");
      expect(await (await mod.default.fetch(new Request("https://web.example/"), env)).text()).toBe("asset");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("skips the upload when every file is already there", async () => {
    const { fetch, calls } = fake(() => []);
    await createCloudflareAdapter({ fetch }).deploy(input(), cred);
    expect(calls.some((c) => c.url.includes("/assets/upload"))).toBe(false);
    const metadata = JSON.parse(await ((calls.find((c) => c.method === "PUT")!.body as FormData).get("metadata") as Blob).text());
    expect(metadata.assets.jwt).toBe("completion-from-session");
  });

  it("refuses to publish secrets, needs dist, and needs files", async () => {
    const { fetch } = fake(() => []);
    const cf = createCloudflareAdapter({ fetch });
    await expect(cf.deploy(input({ secretEnvKeys: ["DATABASE_URL"] }), cred)).rejects.toThrow(/would publish secrets \(DATABASE_URL\)/);
    await expect(cf.deploy(input({}, { layer: "frontend" }), cred)).rejects.toThrow(/components\.web\.dist/);
    await expect(cf.deploy(input({ listFiles: async () => [] }), cred)).rejects.toThrow(/Build the frontend first/);
  });

  it("knows common MIME types", () => {
    expect(mimeOf("a/b.html")).toBe("text/html");
    expect(mimeOf("x.WOFF2")).toBe("font/woff2");
    expect(mimeOf("blob.bin")).toBe("application/octet-stream");
  });
});

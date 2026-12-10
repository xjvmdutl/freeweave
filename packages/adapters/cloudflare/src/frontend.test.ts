import { stackSchema, type DeployInput, type FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createCloudflareAdapter } from "./adapter.js";
import { verifyRequest } from "@freeweave/mesh";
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
    expect(code).toContain(`["/api","https://api.onrender.com",null]`);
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

  it("the proxy Worker signs mesh calls that the receiver's middleware accepts, and drops forged headers", async () => {
    const key = Buffer.alloc(32, 9).toString("base64url");
    const code = proxyWorker({ "/api": "https://api.example.com", "/pub": "https://pub.example.com" }, "web");
    const mod = await import(`data:text/javascript,${encodeURIComponent(code)}`);
    const seen: Request[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push(new Request(url, { ...init, duplex: "half" } as RequestInit));
      return new Response("ok");
    }) as typeof fetch;
    try {
      const env = { ASSETS: { fetch: async () => new Response("asset") }, FREEWEAVE_MESH_PROXY: JSON.stringify({ "/api": key }) };
      const forged = { "X-FreeWeave-Mesh": "v1;caller=web;ts=1;sig=AAAA", "CF-Connecting-IP": "203.0.113.9", "X-Forwarded-For": "1.2.3.4", "X-FreeWeave-Client-IP": "1.2.3.4" };
      await mod.default.fetch(new Request("https://web.example/api/orders?id=7", { method: "POST", body: "{}", headers: forged }), env);
      await mod.default.fetch(new Request("https://web.example/pub/feed", { headers: forged }), env);

      const signed = seen[0]!;
      expect(signed.headers.get("X-Forwarded-For")).toBe("203.0.113.9");
      expect(signed.headers.get("X-FreeWeave-Client-IP")).toBe("203.0.113.9");
      const cfg = { mode: "enforce" as const, keys: { web: [key] }, publicPaths: [], log: () => {} };
      const url = new URL(signed.url);
      const check = (r: Request, over: Partial<{ target: string }> = {}) =>
        verifyRequest(cfg, { method: r.method, host: url.host, target: over.target ?? url.pathname + url.search, header: (n) => r.headers.get(n) });
      expect(await check(signed)).toEqual({ kind: "signed", caller: "web" });
      expect((await check(signed, { target: "/api/admin" })).kind).toBe("unsigned");
      const spoofed = new Request(signed, { headers: { ...Object.fromEntries(signed.headers), "x-freeweave-client-ip": "198.51.100.1" } });
      expect((await check(spoofed)).kind).toBe("unsigned");
      // A load balancer in front of the backend may rewrite the forwarding headers: the call must still verify.
      const balanced = { "x-forwarded-for": "203.0.113.9, 10.0.0.1", "x-forwarded-host": "lb.internal", "x-forwarded-proto": "https,http" };
      const viaLb = new Request(signed.url, { method: signed.method, headers: { ...Object.fromEntries(signed.headers), ...balanced } });
      expect(await check(viaLb)).toEqual({ kind: "signed", caller: "web" });

      expect(seen[1]!.headers.get("X-FreeWeave-Mesh")).toBeNull(); // not internal: no key, and the forged one is gone
      expect(seen[1]!.headers.get("X-FreeWeave-Client-IP")).toBeNull();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("reaches a Worker of the same stack through a service binding, not workers.dev (error 1042)", async () => {
    const code = proxyWorker({ "/api": "https://p-api.junho.workers.dev", "/ext": "https://ext.example" }, undefined, { "/api": "API" });
    const mod = await import(`data:text/javascript,${encodeURIComponent(code)}`);
    const bound: string[] = [];
    const publicCalls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => (publicCalls.push(url), new Response("public"))) as typeof fetch;
    try {
      const env = { ASSETS: { fetch: async () => new Response("asset") }, API: { fetch: async (url: string) => (bound.push(url), new Response("bound")) } };
      expect(await (await mod.default.fetch(new Request("https://web.example/api/me"), env)).text()).toBe("bound");
      expect(await (await mod.default.fetch(new Request("https://web.example/ext/a"), env)).text()).toBe("public");
      expect(bound).toEqual(["https://p-api.junho.workers.dev/api/me"]);
      expect(publicCalls).toEqual(["https://ext.example/ext/a"]);
    } finally {
      globalThis.fetch = realFetch;
    }

    const { fetch: cfFetch, calls } = fake(() => []);
    await createCloudflareAdapter({ fetch: cfFetch }).deploy(
      input({
        proxy: { "/api": "https://p-api.junho.workers.dev" },
        dependencies: [{ component: "api", layer: "backend", provider: "cloudflare", resourceId: "p-api", outputs: { url: "https://p-api.junho.workers.dev" }, secrets: {} }],
      }),
      cred,
    );
    const form = calls.find((c) => c.method === "PUT")!.body as FormData;
    const metadata = JSON.parse(await (form.get("metadata") as Blob).text());
    expect(metadata.bindings).toContainEqual({ type: "service", name: "API", service: "p-api" });
    expect(await (form.get("index.js") as Blob).text()).toContain(`["/api","https://p-api.junho.workers.dev","API"]`);
  });

  it("binds the mesh keys as a secret and names the caller in the code", async () => {
    const { fetch, calls } = fake(() => []);
    await createCloudflareAdapter({ fetch }).deploy(
      input({ proxy: { "/api": "https://api.onrender.com" }, meshProxy: { caller: "web", keys: { "/api": "k" } } }),
      cred,
    );
    const form = calls.find((c) => c.method === "PUT")!.body as FormData;
    const metadata = JSON.parse(await (form.get("metadata") as Blob).text());
    expect(metadata.bindings).toContainEqual({ type: "secret_text", name: "FREEWEAVE_MESH_PROXY", text: '{"/api":"k"}' });
    const code = await (form.get("index.js") as Blob).text();
    expect(code).toContain('const CALLER = "web";');
    expect(code).not.toContain('"k"');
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

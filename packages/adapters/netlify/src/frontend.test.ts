import { stackSchema, type DeployInput, type FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createNetlifyAdapter } from "./adapter.js";
import { sha1 } from "./frontend.js";

type Call = { method: string; path: string; body?: unknown; headers?: Record<string, string> };

const files: Record<string, string> = {
  "index.html": "<!doctype html><h1>hi</h1>",
  "assets/app v2.js": "console.log(1)",
};
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: unknown) => new TextDecoder().decode(b as Uint8Array);

function input(extra: Partial<DeployInput> = {}, spec: Record<string, unknown> = { layer: "frontend", dist: "./web/dist", spa: true }): DeployInput {
  const stack = stackSchema.parse({ project: "p", usage: "personal", components: { web: spec } });
  return {
    project: "p",
    component: "web",
    spec: stack.components.web!,
    resourceName: "p-web",
    env: { API_URL: "https://p-api.example.dev" },
    secretEnvKeys: [],
    dependencies: [],
    baseDir: "/tmp",
    readFile: async (path) => enc(files[path.replace("./web/dist/", "")] ?? ""),
    listFiles: async () => Object.keys(files),
    log: () => {},
    ...extra,
  };
}

const cred = { provider: "netlify", token: "nfp_secret" };
const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });

/** Fake Netlify. `sites` already on the account; `taken` names belong to someone else. */
function fake(opts: { sites?: { id: string; name: string }[]; taken?: string[]; states?: string[]; visitor?: number | "unreachable" } = {}) {
  const calls: Call[] = [];
  const states = [...(opts.states ?? ["uploading", "ready"])];
  let digests: Record<string, string> = {};
  const fetch: FetchLike = async (url, init) => {
    if (url.startsWith("https://p-web")) {
      calls.push({ method: init.method, path: url, headers: init.headers });
      if (opts.visitor === "unreachable") throw new Error("ECONNRESET");
      return json(opts.visitor ?? 200, {});
    }
    const path = url.replace("https://api.netlify.com/api/v1", "");
    const method = init.method ?? "GET";
    const body = init.body instanceof Uint8Array ? init.body : init.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, path, body });
    if (method === "GET" && path.startsWith("/sites?")) return json(200, opts.sites ?? []);
    if (method === "POST" && path === "/sites") {
      const name = (body as { name: string }).name;
      if (opts.taken?.includes(name)) return json(422, { errors: { subdomain: ["must be unique"] } });
      return json(201, { id: `site-${name}`, name, ssl_url: `https://${name}.netlify.app` });
    }
    if (method === "POST" && /\/deploys$/.test(path)) {
      digests = (body as { files: Record<string, string> }).files;
      const required = Object.entries(digests).filter(([p]) => p !== "/index.html").map(([, s]) => s);
      return json(200, { id: "d1", state: "uploading", required });
    }
    if (method === "PUT") return json(200, {});
    if (method === "GET" && path === "/deploys/d1") return json(200, { id: "d1", state: states.shift() ?? "ready" });
    return json(404, { message: `unexpected ${method} ${path}` });
  };
  return { calls, fetch, digests: () => digests };
}

const deploy = (f: ReturnType<typeof fake>, i = input()) =>
  createNetlifyAdapter({ fetch: f.fetch, sleep: async () => {}, suffix: () => "abc123" }).deploy(i, cred);

describe("netlify frontend", () => {
  it("creates the site, sends digests, uploads only what Netlify asks for, waits for ready", async () => {
    const f = fake();
    const res = await deploy(f);
    expect(res).toEqual({ resourceId: "site-p-web", outputs: { url: "https://p-web.netlify.app", site: "p-web" }, secrets: {} });
    const digests = f.digests();
    expect(Object.keys(digests).sort()).toEqual(["/__freeweave/env.json", "/_redirects", "/assets/app v2.js", "/index.html"]);
    expect(digests["/index.html"]).toBe(sha1(enc(files["index.html"]!)));
    const puts = f.calls.filter((c) => c.method === "PUT");
    expect(puts.map((c) => c.path).sort()).toEqual(["/deploys/d1/files/__freeweave/env.json", "/deploys/d1/files/_redirects", "/deploys/d1/files/assets/app%20v2.js"]);
    expect(JSON.parse(dec(puts.find((c) => c.path.includes("env.json"))!.body))).toEqual({ API_URL: "https://p-api.example.dev" });
    expect(dec(puts.find((c) => c.path.includes("_redirects"))!.body)).toBe("/*  /index.html  200\n");
    expect(f.calls.filter((c) => c.path === "/deploys/d1")).toHaveLength(2);
  });

  it("redeploys to the existing site, including one renamed because the name was taken", async () => {
    const f = fake({ sites: [{ id: "s9", name: "p-web-9f8e7d" }] });
    expect((await deploy(f)).resourceId).toBe("s9");
    expect(f.calls.some((c) => c.method === "POST" && c.path === "/sites")).toBe(false);
  });

  it("picks a suffixed name when another account owns the subdomain", async () => {
    const f = fake({ taken: ["p-web"] });
    expect((await deploy(f)).outputs).toEqual({ url: "https://p-web-abc123.netlify.app", site: "p-web-abc123" });
  });

  it("writes proxy rules before the SPA fallback, longest prefix first", async () => {
    const f = fake();
    await deploy(f, input({ proxy: { "/api": "https://api.example.dev", "/api/v2": "https://v2.example.dev/" } }));
    const redirects = dec(f.calls.find((c) => c.path.endsWith("_redirects"))!.body);
    expect(redirects.split("\n")).toEqual([
      "/api/v2  https://v2.example.dev/api/v2  200",
      "/api/v2/*  https://v2.example.dev/api/v2/:splat  200",
      "/api  https://api.example.dev/api  200",
      "/api/*  https://api.example.dev/api/:splat  200",
      "/*  /index.html  200",
      "",
    ]);
  });

  it("refuses secrets, signed proxies, http targets and empty builds", async () => {
    await expect(deploy(fake(), input({ secretEnvKeys: ["DB_URL"] }))).rejects.toThrow(/would publish secrets \(DB_URL\)/);
    await expect(deploy(fake(), input({ meshProxy: { caller: "web", keys: { api: "k" } } }))).rejects.toThrow(/can't sign calls/);
    await expect(deploy(fake(), input({ proxy: { "/api": "http://plain.example" } }))).rejects.toThrow(/must point to an https:\/\/ URL/);
    await expect(deploy(fake(), input({ listFiles: async () => [] }))).rejects.toThrow(/has no files/);
  });

  it("warns when the site is private, without sending the token to it", async () => {
    const logs: string[] = [];
    const f = fake({ visitor: 401 });
    const res = await deploy(f, input({ log: (m) => logs.push(m) }));
    expect(res.outputs.url).toBe("https://p-web.netlify.app");
    expect(logs.join("\n")).toMatch(/visitors can't open https:\/\/p-web\.netlify\.app \(401\).*projects\/p-web\/configuration\/general#visitor-access/);
    expect(f.calls.find((c) => c.path === "https://p-web.netlify.app")!.headers).toEqual({});
  });

  it("stays quiet when the site is public or can't be reached", async () => {
    for (const visitor of [200, 404, "unreachable"] as const) {
      const logs: string[] = [];
      await deploy(fake({ visitor }), input({ log: (m) => logs.push(m) }));
      expect(logs.join("\n")).not.toMatch(/Warning/);
    }
  });

  it("reports a failed deploy", async () => {
    await expect(deploy(fake({ states: ["error"] }))).rejects.toThrow(/Netlify deploy d1 failed/);
  });
});

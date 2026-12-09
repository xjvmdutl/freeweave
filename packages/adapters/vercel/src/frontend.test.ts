import { stackSchema, type DeployInput, type FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createVercelAdapter } from "./adapter.js";
import { sha1 } from "./frontend.js";

type Call = { method: string; url: string; headers: Record<string, string>; body?: unknown };

const files: Record<string, string> = {
  "index.html": "<!doctype html><h1>hi</h1>",
  "assets/app.js": "console.log(1)",
};
const enc = (s: string) => new TextEncoder().encode(s);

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
    readFile: async (path) => enc(files[path.replace("./web/dist/", "")] ?? ""),
    listFiles: async () => Object.keys(files),
    log: () => {},
    ...extra,
  };
}

const cred = { provider: "vercel", token: "vc_secret" };
const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });

/** Fake Vercel: first create reports `missing` SHAs, then states run through `states`. */
function fake(missing: (shas: string[]) => string[], states = ["BUILDING", "READY"]) {
  const calls: Call[] = [];
  let created = 0;
  let polled = 0;
  const fetch: FetchLike = async (url, init) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    calls.push({ method: init.method, url, headers: init.headers, body });
    if (url.includes("/v13/deployments?")) {
      const want = created++ === 0 ? missing((body as { files: { sha: string }[] }).files.map((f) => f.sha)) : [];
      if (want.length) return json(400, { error: { code: "missing_files", message: "Missing files", missing: want } });
      return json(200, { id: "dpl_1", url: "p-web-abc123.vercel.app", projectId: "prj_1", readyState: "QUEUED" });
    }
    if (url.endsWith("/v2/files")) return json(200, {});
    if (url.endsWith("/v13/deployments/dpl_1")) {
      const readyState = states[Math.min(polled++, states.length - 1)];
      return json(200, { id: "dpl_1", url: "p-web-abc123.vercel.app", projectId: "prj_1", readyState, alias: readyState === "READY" ? ["p-web.vercel.app"] : [] });
    }
    if (url.includes("/v9/projects/")) return json(204, undefined);
    return json(404, { error: { message: `unexpected ${url}` } });
  };
  return { fetch, calls };
}

const adapter = (fetch: FetchLike) => createVercelAdapter({ fetch, sleep: async () => {} });

describe("vercel frontend deploy", () => {
  it("uploads only the missing files, waits for READY and returns the production alias", async () => {
    const { fetch, calls } = fake((shas) => shas.slice(0, 2));
    const result = await adapter(fetch).deploy(input(), cred);

    expect(result).toEqual({ resourceId: "prj_1", outputs: { url: "https://p-web.vercel.app", project: "p-web" }, secrets: {} });
    const uploads = calls.filter((c) => c.url.endsWith("/v2/files"));
    expect(uploads).toHaveLength(2);
    expect(uploads[0]!.headers["x-vercel-digest"]).toBe(sha1(uploads[0]!.body as Uint8Array));
    expect(uploads[0]!.headers["Content-Type"]).toBe("application/octet-stream");
    expect(calls.filter((c) => c.url.includes("/v13/deployments?"))).toHaveLength(2);
    expect(calls.every((c) => c.headers.Authorization === "Bearer vc_secret")).toBe(true);
  });

  it("publishes the env as /__freeweave/env.json and adds SPA rewrites", async () => {
    const { fetch, calls } = fake(() => []);
    await adapter(fetch).deploy(input(), cred);
    const create = calls.find((c) => c.url.includes("/v13/deployments?"))!.body as {
      name: string;
      target: string;
      files: { file: string; sha: string; size: number }[];
      projectSettings: { framework: null };
    };
    expect(create).toMatchObject({ name: "p-web", target: "production", projectSettings: { framework: null } });
    const env = create.files.find((f) => f.file === "__freeweave/env.json")!;
    const envBody = JSON.stringify({ API_URL: "https://p-api.junho.workers.dev" }, null, 2) + "\n";
    expect(env.sha).toBe(sha1(enc(envBody)));
    expect(create.files.map((f) => f.file).sort()).toEqual(["__freeweave/env.json", "assets/app.js", "index.html", "vercel.json"]);
  });

  it("writes proxy rewrites ahead of the SPA fallback, and refuses them next to the site's own vercel.json", async () => {
    const { fetch, calls } = fake((shas) => shas);
    await adapter(fetch).deploy(input({ proxy: { "/api": "https://api.onrender.com/" } }), cred);
    const upload = calls.filter((c) => c.url.endsWith("/v2/files")).map((c) => new TextDecoder().decode(c.body as Uint8Array));
    const config = JSON.parse(upload.find((b) => b.includes("rewrites"))!);
    expect(config.rewrites).toEqual([
      { source: "/api", destination: "https://api.onrender.com/api" },
      { source: "/api/:path*", destination: "https://api.onrender.com/api/:path*" },
      { source: "/(.*)", destination: "/index.html" },
    ]);
  });

  it("refuses to proxy to an internal backend: rewrites can't sign", async () => {
    const { fetch, calls } = fake(() => []);
    await expect(
      adapter(fetch).deploy(input({ proxy: { "/api": "https://api.onrender.com" }, meshProxy: { caller: "web", keys: { "/api": "k" } } }), cred),
    ).rejects.toThrow(/Vercel rewrites can't sign/);
    expect(calls).toEqual([]);
  });

  it("keeps the site's own vercel.json and skips rewrites when spa is off", async () => {
    const { fetch, calls } = fake(() => []);
    await adapter(fetch).deploy(input({}, { layer: "frontend", dist: "./web/dist" }), cred);
    const create = calls.find((c) => c.url.includes("/v13/deployments?"))!.body as { files: { file: string }[] };
    expect(create.files.map((f) => f.file)).not.toContain("vercel.json");
  });

  it("refuses secret env and a missing dist", async () => {
    const { fetch } = fake(() => []);
    await expect(adapter(fetch).deploy(input({ secretEnvKeys: ["DB_URL"] }), cred)).rejects.toThrow(/would publish secrets \(DB_URL\)/);
    await expect(adapter(fetch).deploy(input({}, { layer: "frontend" }), cred)).rejects.toThrow(/Set components\.web\.dist/);
  });

  it("surfaces a failed build", async () => {
    const { fetch } = fake(() => [], ["BUILDING", "ERROR"]);
    await expect(adapter(fetch).deploy(input(), cred)).rejects.toThrow(/dpl_1 error/);
  });

  it("destroy deletes the project", async () => {
    const { fetch, calls } = fake(() => []);
    await adapter(fetch).destroy({ resourceId: "prj_1", layer: "frontend" }, cred);
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", url: "https://api.vercel.com/v9/projects/prj_1" });
  });
});

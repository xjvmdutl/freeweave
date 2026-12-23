import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  canonical,
  createMeshFetch,
  decide,
  freeweaveMesh,
  isPublic,
  meshConfigFromEnv,
  meshGuard,
  parseHeader,
  resolvePeer,
  routedPath,
  signatureHeader,
  verifyRequest,
  withMesh,
  type Decision,
  type MeshConfig,
  type MeshMode,
} from "./index.js";

interface Vector {
  name: string;
  caller: string;
  ts: number;
  method: string;
  host: string;
  target: string;
  headers: [string, string][];
  canonical: string;
  header: string;
}
interface PublicPathCase {
  name: string;
  target: string;
  publicPaths: string[];
  routedPath: string;
  public: boolean;
}
interface VerifyCase {
  name: string;
  mode: MeshMode;
  keys: Record<string, string[]>;
  publicPaths: string[];
  now: number;
  method: string;
  host: string;
  target: string;
  header: string | null;
  expected: Decision;
}
const spec = JSON.parse(readFileSync(new URL("../spec/mesh-v1.json", import.meta.url), "utf8")) as {
  key: string;
  cases: Vector[];
  parseInvalid: string[];
  publicPathCases: PublicPathCase[];
  verifyCases: VerifyCase[];
};
const KEY = spec.key;
const T = 1765180800;
const cfg = (over: Partial<MeshConfig> = {}): MeshConfig => ({
  mode: "enforce",
  keys: { web: [KEY] },
  publicPaths: ["/health", "/webhooks/*"],
  now: () => T * 1000,
  log: () => {},
  ...over,
});

describe("signature (test vectors)", () => {
  for (const v of spec.cases) {
    it(v.name, async () => {
      expect(canonical(v)).toBe(v.canonical);
      expect(await signatureHeader(KEY, v)).toBe(v.header);
    });
  }

  it("verifies every vector and rejects any change", async () => {
    for (const v of spec.cases) {
      const req = (over: Partial<Vector> = {}) => {
        const r = { ...v, ...over };
        const hs = new Map(r.headers);
        return { method: r.method, host: r.host, target: r.target, header: (n: string) => (n === "x-freeweave-mesh" ? v.header : (hs.get(n) ?? null)) };
      };
      const c = cfg({ keys: { [v.caller]: [KEY] }, now: () => v.ts * 1000, publicPaths: [] });
      expect(await verifyRequest(c, req())).toEqual({ kind: "signed", caller: v.caller });
      expect((await verifyRequest(c, req({ target: v.target + "x" }))).kind).toBe("unsigned");
      expect((await verifyRequest(c, req({ method: "PUT" }))).kind).toBe("unsigned");
      expect((await verifyRequest(c, req({ host: "evil.example" }))).kind).toBe("unsigned");
      if (v.headers.length) {
        const changed = v.headers.map(([n]) => [n, "198.51.100.1"] as [string, string]);
        expect((await verifyRequest(c, req({ headers: changed }))).kind).toBe("unsigned");
      }
    }
  });

  it("parses strictly", () => {
    expect(parseHeader(spec.cases[0]!.header)?.caller).toBe("web");
    for (const bad of spec.parseInvalid) {
      expect(parseHeader(bad)).toBeNull();
    }
  });

  it("matches every publicPath and routedPath conformance vector", () => {
    for (const c of spec.publicPathCases) {
      const rp = routedPath(c.target);
      expect(rp, c.name).toBe(c.routedPath);
      expect(isPublic(rp, c.publicPaths), c.name).toBe(c.public);
    }
  });

  it("matches every receiver decision conformance vector", async () => {
    for (const c of spec.verifyCases) {
      const decision = await decide(
        { mode: c.mode, keys: c.keys, publicPaths: c.publicPaths, now: () => c.now * 1000, log: () => {} },
        { method: c.method, host: c.host, target: c.target, header: (n) => (n === "x-freeweave-mesh" ? c.header : null) },
      );
      expect(decision, c.name).toEqual(c.expected);
    }
  });
});

describe("receiver", () => {
  const signed = async (target: string, over: { caller?: string; ts?: number; key?: string } = {}) => {
    const header = await signatureHeader(over.key ?? KEY, { caller: over.caller ?? "web", ts: over.ts ?? T, method: "GET", host: "api.example", target, headers: [] });
    return { method: "GET", host: "api.example", target, header: (n: string) => (n === "x-freeweave-mesh" ? header : null) };
  };
  const unsigned = (target: string) => ({ method: "GET", host: "api.example", target, header: () => null });

  it("lets signed requests through with the caller, and rejects the rest in enforce", async () => {
    expect(await decide(cfg(), await signed("/users"))).toEqual({ kind: "pass", caller: "web" });
    expect(await decide(cfg(), unsigned("/users"))).toEqual({ kind: "respond", status: 401, body: "unauthorized" });
    expect((await decide(cfg(), await signed("/users", { ts: T - 61 }))).kind).toBe("respond");
    expect((await decide(cfg(), await signed("/users", { caller: "other" }))).kind).toBe("respond");
    expect((await decide(cfg(), await signed("/users", { key: "A".repeat(43) }))).kind).toBe("respond");
  });

  it("accepts either key while one is being rotated", async () => {
    const next = "B".repeat(43);
    expect((await decide(cfg({ keys: { web: [next, KEY] } }), await signed("/users"))).kind).toBe("pass");
  });

  it("logs and lets through in report mode, without the query or the header", async () => {
    const lines: string[] = [];
    expect(await decide(cfg({ mode: "report", log: (l) => lines.push(l) }), unsigned("/users?token=secret"))).toEqual({ kind: "pass" });
    expect(lines).toEqual(["freeweave-mesh: no signature: GET /users (report mode, let through)"]);
  });

  it("keeps public paths open, matched after resolving dot segments", async () => {
    expect(await decide(cfg(), unsigned("/health"))).toEqual({ kind: "pass" });
    expect(await decide(cfg(), unsigned("/webhooks/stripe?x=1"))).toEqual({ kind: "pass" });
    expect((await decide(cfg(), unsigned("/health/../admin"))).kind).toBe("respond");
    expect((await decide(cfg(), unsigned("/healthz"))).kind).toBe("respond");
    expect((await decide(cfg(), unsigned("/webhooks"))).kind).toBe("respond");
  });

  it("answers the probe itself", async () => {
    expect(await decide(cfg(), await signed("/__freeweave/mesh"))).toEqual({ kind: "respond", status: 204, body: "" });
    expect(await decide(cfg(), unsigned("/__freeweave/mesh"))).toMatchObject({ status: 401 });
    expect(await decide(cfg({ mode: "report" }), unsigned("/__freeweave/mesh"))).toMatchObject({ status: 200, body: "report" });
    expect((await decide(cfg({ publicPaths: ["/__freeweave/*"] }), unsigned("/__freeweave/mesh"))).kind).toBe("respond");
  });

  it("reads its config from env: off without a mode, closed when keys are missing", async () => {
    expect(meshConfigFromEnv({}).mode).toBe("off");
    expect(await decide(meshConfigFromEnv({}), unsigned("/x"))).toEqual({ kind: "pass" });
    const broken = { ...meshConfigFromEnv({ FREEWEAVE_MESH_MODE: "enforce", FREEWEAVE_MESH_KEYS: "not json" }), now: () => T * 1000 };
    expect((await decide(broken, await signed("/x"))).kind).toBe("respond");
    expect(meshConfigFromEnv({ FREEWEAVE_MESH_MODE: "typo" }).mode).toBe("enforce");
    expect(
      meshConfigFromEnv({ FREEWEAVE_MESH_MODE: "report", FREEWEAVE_MESH_KEYS: JSON.stringify({ web: [KEY] }), FREEWEAVE_MESH_PUBLIC_PATHS: '["/health"]' }),
    ).toEqual({ mode: "report", keys: { web: [KEY] }, publicPaths: ["/health"] });
  });
});

describe("callers and servers end to end", () => {
  const env = (url: string) => ({ FREEWEAVE_MESH: JSON.stringify({ caller: "web", peers: { api: { url, key: KEY } } }) });

  it("resolves peers by component name or by origin", () => {
    const c = { caller: "web", peers: { api: { url: "https://api-x.onrender.com", key: KEY } } };
    expect(resolvePeer(c, new URL("http://api/users?x=1"))?.url.href).toBe("https://api-x.onrender.com/users?x=1");
    expect(resolvePeer(c, new URL("https://api-x.onrender.com/a"))?.url.href).toBe("https://api-x.onrender.com/a");
    expect(resolvePeer(c, new URL("https://example.com/a"))).toBeNull();
    expect(resolvePeer(c, new URL("http://api:8080/a"))).toBeNull();
    const peer = (host: string) => ({ url: `https://${host}.example`, key: "k" });
    const upper = { caller: "web", peers: { Api: peer("one") } };
    expect(resolvePeer(upper, new URL("http://Api/a"))).toMatchObject({ name: "Api", url: new URL("https://one.example/a") });
    const exact = { caller: "web", peers: { Api: peer("one"), api: peer("two") } };
    expect(resolvePeer(exact, new URL("http://api/a"))?.name).toBe("api");
    expect(resolvePeer({ caller: "web", peers: { Api: peer("one"), API: peer("two") } }, new URL("http://api/a"))).toBeNull();
  });

  it("meshFetch → Express-style middleware on a real HTTP server", async () => {
    const server: Server = createServer((req, res) => {
      const mw = freeweaveMesh({ ...cfg(), now: Date.now });
      mw(req as never, res as never, () => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => res.end(`${(req as { freeweaveCaller?: string }).freeweaveCaller}:${req.method}:${body}`));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const mf = createMeshFetch(env(url));
      const ok = await mf("http://api/orders?id=1", { method: "POST", body: "hello" });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("web:POST:hello");
      const probe = await mf("http://api/__freeweave/mesh");
      expect(probe.status).toBe(204);
      expect((await fetch(`${url}/orders`)).status).toBe(401);
      expect((await fetch(`${url}/health`)).status).toBe(200);
    } finally {
      server.close();
    }
  });

  it("withMesh guards a Worker handler with its env bindings", async () => {
    const handler = vi.fn(async () => new Response("ok"));
    const worker = withMesh(handler);
    const bindings = { FREEWEAVE_MESH_MODE: "enforce", FREEWEAVE_MESH_KEYS: JSON.stringify({ web: [KEY] }) };
    expect((await worker(new Request("https://api.example/x"), bindings, {})).status).toBe(401);
    const sent: Request[] = [];
    const mf = createMeshFetch(env("https://api.example"), async (r) => {
      sent.push(r as Request);
      return worker(r as Request, bindings, {});
    });
    expect(await (await mf("http://api/x")).text()).toBe("ok");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await meshGuard(new Request("https://api.example/x"), {})).toBeNull(); // no config: off
  });

  it("goes through a Cloudflare service binding named after the peer when the Worker has one", async () => {
    const viaBinding: Request[] = [];
    const base = vi.fn(async () => new Response("public"));
    const mf = createMeshFetch(
      { ...env("https://api.example"), API: { fetch: async (r: Request) => (viaBinding.push(r), new Response("bound")) } },
      base,
    );
    expect(await (await mf("http://api/x")).text()).toBe("bound");
    expect(viaBinding[0]!.url).toBe("https://api.example/x");
    expect(viaBinding[0]!.headers.get("x-freeweave-mesh")).toMatch(/^v1;caller=web;/);
    expect(base).not.toHaveBeenCalled();
  });

  it("is plain fetch for anything that isn't a peer, and strips a forged header", async () => {
    const seen: Request[] = [];
    const mf = createMeshFetch(env("https://api.example"), async (r) => {
      seen.push(r as Request);
      return new Response("");
    });
    await mf("https://example.com/", { headers: { "x-freeweave-mesh": "v1;forged" } });
    await mf("http://api/y", { headers: { "x-freeweave-mesh": "v1;forged" } });
    expect(seen[0]!.headers.get("x-freeweave-mesh")).toBe("v1;forged"); // not ours to touch
    expect(seen[1]!.headers.get("x-freeweave-mesh")).toMatch(/^v1;caller=web;ts=\d+;sig=/);
  });
});

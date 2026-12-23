import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  deriveMeshKey,
  finishMeshRotation,
  meshEdges,
  meshInjection,
  meshIssues,
  meshMaterial,
  rollbackMeshRotation,
  rotatingEdges,
  stageMeshRotation,
} from "./mesh.js";
import { stackSchema } from "./stack.js";

const base = {
  project: "shop",
  usage: "personal",
  components: {
    web: { layer: "frontend", proxy: { "/api": "${api.url}", "/pub": "${feed.url}" } },
    worker: { layer: "backend", runtime: "node-edge", env: { API: "${api.url}", FEED: "${feed.url}" } },
    api: { layer: "backend", runtime: "node", ingress: "internal", publicPaths: ["/health"], env: { DB: "${db.url}" } },
    feed: { layer: "backend", runtime: "node" },
    db: { layer: "database", engine: "postgres" },
  },
};
const stack = stackSchema.parse(base);
const master = new Uint8Array(32).fill(1);

describe("meshEdges", () => {
  it("finds every caller of an internal backend and how it reaches it", () => {
    expect(meshEdges(stack)).toEqual([
      { caller: "web", callee: "api", via: ["proxy"] },
      { caller: "worker", callee: "api", via: ["env"] },
    ]);
    expect(stack.mesh.mode).toBe("report");
  });
});

describe("deriveMeshKey", () => {
  it("is HKDF-SHA256 over the edge, stable, and different per edge and epoch", async () => {
    const k = await deriveMeshKey(master, "shop", "web", "api", 1);
    // RFC 5869 by hand with node:crypto: extract, then one expand block.
    const prk = createHmac("sha256", "freeweave-mesh").update(master).digest();
    const okm = createHmac("sha256", prk).update(Buffer.concat([Buffer.from("v1|shop|web|api|1"), Buffer.from([1])])).digest();
    expect(k).toBe(okm.toString("base64url"));
    expect(await deriveMeshKey(master, "shop", "web", "api", 1)).toBe(k);
    expect(await deriveMeshKey(master, "shop", "worker", "api", 1)).not.toBe(k);
    expect(await deriveMeshKey(master, "shop", "web", "api", 2)).not.toBe(k);
    expect(await deriveMeshKey(master, "other", "web", "api", 1)).not.toBe(k);
  });

  it("holds the next key first during a rotation", async () => {
    const m = await meshMaterial(stack, master, { "web>api": { current: 1, next: 2 } });
    expect(m.keys["web>api"]).toEqual([await deriveMeshKey(master, "shop", "web", "api", 2), await deriveMeshKey(master, "shop", "web", "api", 1)]);
    expect(m.keys["worker>api"]).toHaveLength(1);
  });
});

describe("meshInjection", () => {
  it("gives the receiver its callers' keys, mode and public paths as env", async () => {
    const m = await meshMaterial(stack, master);
    const r = meshInjection(stack, "api", m, {});
    expect(JSON.parse(r.env.FREEWEAVE_MESH_KEYS!)).toEqual({ web: m.keys["web>api"], worker: m.keys["worker>api"] });
    expect(r.env.FREEWEAVE_MESH_MODE).toBe("report");
    expect(r.env.FREEWEAVE_MESH_PUBLIC_PATHS).toBe('["/health"]');
    expect(r.secretEnvKeys).toEqual(["FREEWEAVE_MESH_KEYS"]);
  });

  it("gives a backend caller its peers by name, and a frontend's proxy only its internal prefixes", async () => {
    const m = await meshMaterial(stack, master);
    const w = meshInjection(stack, "worker", m, { api: { url: "https://api-x.onrender.com" } });
    expect(JSON.parse(w.env.FREEWEAVE_MESH!)).toEqual({ caller: "worker", peers: { api: { url: "https://api-x.onrender.com", key: m.keys["worker>api"]![0] } } });
    expect(w.secretEnvKeys).toEqual(["FREEWEAVE_MESH"]);
    const f = meshInjection(stack, "web", m, {});
    expect(f.env).toEqual({});
    expect(f.proxy).toEqual({ caller: "web", keys: { "/api": m.keys["web>api"]![0] } });
  });

  it("leaves components off the mesh alone, and refuses to deploy one on it without keys", () => {
    expect(meshInjection(stack, "feed", undefined, {})).toEqual({ env: {}, secretEnvKeys: [] });
    expect(meshInjection(stack, "db", undefined, {})).toEqual({ env: {}, secretEnvKeys: [] });
    expect(() => meshInjection(stack, "api", undefined, {})).toThrow(/keys weren't loaded/);
  });
});

describe("meshIssues", () => {
  const issues = (over: Record<string, unknown>, mode = "enforce", provider = "cloudflare") =>
    meshIssues(stackSchema.parse({ ...base, mesh: { mode }, components: { ...base.components, ...over } }), () => provider);

  it("blocks what can't sign in enforce, and only warns in report", () => {
    const browser = { web: { layer: "frontend", env: { API_URL: "${api.url}" } } };
    expect(issues(browser)).toContainEqual(expect.objectContaining({ level: "error", component: "web", message: expect.stringMatching(/browser can't sign/) }));
    expect(issues(browser, "report").filter((i) => i.level === "error")).toEqual([]);
    expect(issues({}, "enforce", "vercel")).toContainEqual(expect.objectContaining({ level: "error", message: expect.stringMatching(/on vercel can't sign/) }));
    const ruby = { worker: { layer: "backend", runtime: "ruby", env: { API: "${api.url}" } } };
    expect(issues(ruby)).toContainEqual(expect.objectContaining({ level: "error", component: "worker" }));
    const py = { worker: { layer: "backend", runtime: "python", env: { API: "${api.url}" } } };
    expect(issues(py)).toContainEqual(expect.objectContaining({ level: "warning", component: "worker", message: expect.stringMatching(/freeweave_mesh/) }));
  });

  it("stages, finishes, and rolls back edge key rotations cleanly", () => {
    const staged = stageMeshRotation({}, ["web>api"]);
    expect(staged.epochs).toEqual({ "web>api": { current: 1, next: 2 } });
    expect(staged.steps).toEqual([{ edge: "web>api", from: 1, to: 2 }]);
    expect(rotatingEdges(staged.epochs)).toEqual(["web>api"]);

    // Idempotent when already rotating.
    const again = stageMeshRotation(staged.epochs, ["web>api"]);
    expect(again.epochs).toEqual({ "web>api": { current: 1, next: 2 } });
    expect(again.steps[0]?.alreadyRotating).toBe(true);

    const rolled = rollbackMeshRotation(staged.epochs, ["web>api"]);
    expect(rolled.epochs).toEqual({ "web>api": { current: 1 } });
    expect(rotatingEdges(rolled.epochs)).toEqual([]);

    const finished = finishMeshRotation(staged.epochs, ["web>api"]);
    expect(finished.epochs).toEqual({ "web>api": { current: 2 } });
    expect(finished.steps).toEqual([{ edge: "web>api", from: 1, to: 2 }]);
  });

  it("warns about receivers that stay open and settings that do nothing", () => {
    const msgs = issues({
      api: { layer: "backend", runtime: "docker", ingress: "internal" },
      lone: { layer: "backend", runtime: "node", ingress: "internal" },
      feed: { layer: "backend", runtime: "node", publicPaths: ["/x"] },
    }).map((i) => `${i.level} ${i.message}`);
    expect(msgs).toContainEqual(expect.stringMatching(/^warning api is built from a Dockerfile/));
    expect(msgs).toContainEqual(expect.stringMatching(/^warning lone is ingress: internal but nothing/));
    expect(msgs).toContainEqual(expect.stringMatching(/^warning feed.publicPaths has no effect/));
  });

  it("refuses env names it injects", () => {
    expect(issues({ feed: { layer: "backend", runtime: "node", env: { FREEWEAVE_MESH: "x" } } })).toContainEqual(expect.objectContaining({ level: "error", component: "feed" }));
  });

  it("is quiet for a correct stack", () => {
    expect(issues({})).toEqual([]);
  });
});

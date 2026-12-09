import { describe, expect, it } from "vitest";
import { all } from "./fixtures.test-helpers.js";
import { plan } from "./planner.js";
import { stackSchema } from "./stack.js";
import { buildTopology } from "./topology.js";

const stack = stackSchema.parse({
  project: "demo",
  usage: "personal",
  regionHint: "ap-northeast",
  components: {
    web: { layer: "frontend", env: { API_URL: "${api.url}" } },
    api: { layer: "backend", runtime: "node-edge", env: { DATABASE_URL: "${db.url}", DB_HOST: "${db.host}", FILES: "${files.endpoint}" } },
    db: { layer: "database", engine: "postgres" },
    files: { layer: "storage" },
    mail: { layer: "backend", runtime: "python" },
  },
});

describe("buildTopology", () => {
  const { placements } = plan({ stack, adapters: all, registered: new Set(all.map((a) => a.id)) });
  const resources = {
    db: { provider: "pg", layer: "database" as const, resourceId: "pg-1", outputs: { host: "h" }, at: "2026-12-04T00:00:00Z" },
  };
  const snapshots = {
    pg: { provider: "pg", takenAt: "x", confidence: "official" as const, usages: [{ key: "storageMB", used: 250, limit: 500 }] },
  };
  const topo = buildTopology({ stack, adapters: all, resources, placements, snapshots });

  it("groups components into one cluster per provider, front of the stack first", () => {
    expect(topo.clusters.map((c) => [c.provider, c.components])).toEqual([
      ["edge", ["web", "api", "files"]],
      ["pg", ["db"]],
    ]);
    expect(topo.clusters[1]?.usages).toEqual([{ key: "storageMB", used: 250, limit: 500, ratio: 0.5, estimated: false, relevant: true }]);
  });

  it("flags estimates and quotas for layers the cluster doesn't run", () => {
    const t = buildTopology({
      stack,
      adapters: all,
      resources,
      placements,
      snapshots: {
        edge: {
          provider: "edge",
          takenAt: "x",
          confidence: "estimated",
          usages: [
            { key: "requests", used: 0, limit: 100 },
            { key: "storageMB", used: 0, limit: 100 },
            { key: "storageMB[old-db]", used: 2, limit: 10 },
          ],
        },
      },
    });
    const edge = t.clusters.find((c) => c.provider === "edge")!;
    expect(edge.usages.map((u) => [u.key, u.relevant, u.estimated])).toEqual([
      ["requests", true, true], // limits the backend this cluster runs
      ["storageMB", false, true], // database layer, none here, nothing used
      ["storageMB[old-db]", true, true], // already in use
    ]);
  });

  it("marks deployed, planned and unplaced components", () => {
    expect(topo.nodes.db).toMatchObject({ status: "deployed", resourceId: "pg-1", outputs: { host: "h" } });
    expect(topo.nodes.api?.status).toBe("planned");
    expect(topo.nodes.mail).toMatchObject({ status: "unplaced", provider: null });
    expect(topo.unplaced).toEqual(["mail"]);
  });

  it("merges env keys per dependency and flags cross-cloud wiring", () => {
    expect(topo.edges).toEqual([
      { from: "web", to: "api", keys: ["API_URL"], crossCloud: false },
      { from: "api", to: "db", keys: ["DATABASE_URL", "DB_HOST"], crossCloud: true },
      { from: "api", to: "files", keys: ["FILES"], crossCloud: false },
    ]);
    expect(topo.summary).toEqual({ deployed: 1, planned: 3, unplaced: 1, crossCloudEdges: 1, meshEdges: 0, meshVerified: 0 });
  });

  it("labels a frontend's proxy link with its path prefix", () => {
    const proxied = stackSchema.parse({
      project: "demo",
      usage: "personal",
      components: { web: { layer: "frontend", proxy: { "/api": "${api.url}" } }, api: { layer: "backend", runtime: "node-edge" } },
    });
    const t = buildTopology({ stack: proxied, adapters: all, resources: {}, placements: plan({ stack: proxied, adapters: all, registered: new Set(all.map((a) => a.id)) }).placements, snapshots: {} });
    expect(t.edges.find((e) => e.from === "web")?.keys).toEqual(["proxy /api"]);
  });

  it("marks internal backends and how each call into them is protected", () => {
    const meshed = stackSchema.parse({
      project: "demo",
      usage: "personal",
      mesh: { mode: "enforce" },
      components: {
        web: { layer: "frontend", proxy: { "/api": "${api.url}" } },
        worker: { layer: "backend", runtime: "node-edge", env: { API: "${api.url}" } },
        api: { layer: "backend", runtime: "node-edge", ingress: "internal", env: { DATABASE_URL: "${db.url}" } },
        db: { layer: "database", engine: "postgres" },
      },
    });
    const t = buildTopology({ stack: meshed, adapters: all, resources: {}, meshProbe: { "web>api": { status: "verified" }, "worker>api": { status: "bogus" } } });
    expect(t.nodes.api?.internal).toBe(true);
    expect(t.nodes.worker?.internal).toBeUndefined();
    const mesh = Object.fromEntries(t.edges.map((e) => [`${e.from}>${e.to}`, e.mesh]));
    expect(mesh).toEqual({ "web>api": "verified", "worker>api": "unchecked", "api>db": undefined });
    expect(t.summary).toMatchObject({ meshEdges: 2, meshVerified: 1 });
  });
});


import { describe, expect, it } from "vitest";
import { previewActions, type ResourceRecord } from "./executor.js";
import { edge, hobby } from "./fixtures.test-helpers.js";
import { plan } from "./planner.js";
import { planRelocation } from "./relocate.js";
import { expectedUsageOf, parseStack } from "./stack.js";
import { buildTopology } from "./topology.js";
import type { AdapterMeta, ProviderAdapter } from "./types.js";
import { dependencies, deployOrder } from "./wiring.js";

/** Edge Co with queues: 10 queues, 10,000 operations a day. */
const edgeQ: AdapterMeta = {
  ...edge,
  layers: [...edge.layers, "queue"],
  quotas: [
    ...edge.quotas,
    { key: "queues", unit: "count", period: "none", limit: 10, layers: ["queue"], perComponent: 1 },
    { key: "queueOps", unit: "ops", period: "day", limit: 10_000, layers: ["queue"] },
  ],
};
/** Another host that runs edge backends but has no queues. */
const other: AdapterMeta = { ...hobby, id: "other", network: "othernet", tos: { ...hobby.tos, commercialAllowed: true } };
const metas = [edgeQ, other];
const registered = new Set(metas.map((m) => m.id));

const yaml = (extra = "") => `
project: shop
usage: personal
components:
  api:
    layer: backend
    runtime: node-edge
    env:
      JOBS_QUEUE: \${jobs.name}
  worker:
    layer: backend
    runtime: node-edge
    consumes: [jobs]${extra}
  jobs:
    layer: queue
    expectedMessagesPerDay: 1000
`;

describe("queue layer", () => {
  it("parses, and counts three operations per expected message", () => {
    const s = parseStack(yaml());
    expect(s.components.jobs).toMatchObject({ layer: "queue", expectedMessagesPerDay: 1000 });
    expect(s.components.worker).toMatchObject({ layer: "backend", consumes: ["jobs"] });
    expect(s.components.api).toMatchObject({ consumes: [] });
    expect(expectedUsageOf(s.components.jobs!)).toEqual({ queueOps: 3000, queueMessages: 1000 });
  });

  it("makes producers and consumers depend on the queue", () => {
    const s = parseStack(yaml());
    expect(dependencies(s)).toEqual({ api: ["jobs"], worker: ["jobs"], jobs: [] });
    expect(deployOrder(s).indexOf("jobs")).toBe(0);
  });

  it("refuses consumes of a missing or non-queue component", () => {
    expect(() => dependencies(parseStack(yaml().replace("consumes: [jobs]", "consumes: [nope]")))).toThrow(/worker.consumes references unknown component "nope"/);
    expect(() => dependencies(parseStack(yaml().replace("consumes: [jobs]", "consumes: [api]")))).toThrow(/api, which is a backend, not a queue/);
  });

  it("places the queue on a provider that has queues, and its consumer next to it", () => {
    const res = plan({ stack: parseStack(yaml()), adapters: metas, registered });
    const at = Object.fromEntries(res.placements.map((p) => [p.component, p.provider]));
    expect(at.jobs).toBe("edge");
    expect(at.worker).toBe("edge");
    expect(res.placements.find((p) => p.component === "jobs")!.rejected).toContainEqual({ provider: "other", reason: "does not offer queue" });
    expect(res.placements.find((p) => p.component === "worker")!.rejected).toContainEqual({ provider: "other", reason: "consumes jobs, which is on Edge Co" });
    // Queues are placed before backends.
    expect(res.placements.map((p) => p.component).indexOf("jobs")).toBeLessThan(res.placements.map((p) => p.component).indexOf("worker"));
  });

  it("keeps a consumed queue off providers that deliver to URLs, but lets them take one nobody consumes", () => {
    const urlQ: AdapterMeta = { ...edgeQ, id: "pushq", network: "pushnet", layers: ["queue"], queueDelivery: "url", quotas: [{ key: "queueMessages", unit: "messages", period: "day", limit: 1000, layers: ["queue"] }] };
    const adapters = [urlQ, edgeQ, other];
    const reg = new Set(adapters.map((m) => m.id));
    const consumed = plan({ stack: parseStack(yaml()), adapters, registered: reg });
    expect(consumed.placements.find((p) => p.component === "jobs")!.provider).toBe("edge");
    expect(consumed.placements.find((p) => p.component === "jobs")!.rejected).toContainEqual({
      provider: "pushq",
      reason: "delivers messages to a URL, so worker can't consume jobs with consumes (send to its URL instead)",
    });
    const free = plan({ stack: parseStack(yaml().replace("consumes: [jobs]", "consumes: []")), adapters: [urlQ, other], registered: new Set(["pushq", "other"]) });
    expect(free.placements.find((p) => p.component === "jobs")!.provider).toBe("pushq");
  });

  it("never marks a consumer for automatic relocation", () => {
    const s = parseStack(yaml().replace("project: shop", "project: shop\npolicy:\n  autoRelocate: stateless"));
    const free = { ...edgeQ, tos: { ...edgeQ.tos, intentClause: false } };
    const at = Object.fromEntries(plan({ stack: s, adapters: [free], registered: new Set(["edge"]) }).placements.map((p) => [p.component, p.autoRelocatable]));
    expect(at).toMatchObject({ api: true, worker: false, jobs: false });
  });

  it("rejects a queue whose expected operations exceed the daily allowance", () => {
    const res = plan({ stack: parseStack(yaml().replace("expectedMessagesPerDay: 1000", "expectedMessagesPerDay: 4000")), adapters: metas, registered });
    expect(res.unplaced.find((u) => u.component === "jobs")?.rejected).toContainEqual({ provider: "edge", reason: "not enough free-tier quota left (queueOps 12000/10000)" });
    // With no queue placed, its consumer has nothing to follow, and the dependency is skipped at up.
    expect(res.placements.find((p) => p.component === "worker")).toBeDefined();
  });

  it("reuses a deployed queue instead of recreating it", () => {
    const s = parseStack(yaml());
    const { placements } = plan({ stack: s, adapters: metas, registered });
    const adapters = [{ meta: edgeQ, implemented: { verify: true, quota: true, deploy: edgeQ.layers } }] as unknown as ProviderAdapter[];
    const existing: Record<string, ResourceRecord> = { jobs: { provider: "edge", layer: "queue", resourceId: "q-1", outputs: { name: "shop-jobs" }, at: "2026-12-07T00:00:00Z" } };
    expect(previewActions(s, placements, adapters, existing).find((a) => a.component === "jobs")?.kind).toBe("reuse");
  });

  it("draws a consumes edge in the topology", () => {
    const s = parseStack(yaml());
    const t = buildTopology({ stack: s, adapters: metas, resources: {}, placements: plan({ stack: s, adapters: metas, registered }).placements });
    expect(t.edges).toEqual([
      { from: "api", to: "jobs", keys: ["JOBS_QUEUE"], crossCloud: false },
      { from: "worker", to: "jobs", keys: ["consumes"], crossCloud: false },
    ]);
    expect(t.clusters[0]!.components).toEqual(["api", "worker", "jobs"]);
  });

  it("will not relocate a queue, or move its consumer away from it", () => {
    const s = parseStack(yaml());
    const rec = (provider: string, layer: ResourceRecord["layer"]): ResourceRecord => ({ provider, layer, resourceId: "x", outputs: {}, at: "2026-12-07T00:00:00Z" });
    const resources = { jobs: rec("edge", "queue"), worker: rec("edge", "backend"), api: rec("edge", "backend") };
    const adapters = metas.map((meta) => ({ meta, implemented: { verify: true, quota: true, deploy: meta.layers } }));
    const q = planRelocation({ stack: s, component: "jobs", to: "other", adapters, registered, resources });
    expect(q.blockers.map((b) => b.reason)).toContain("moving a queue is not supported: messages not yet delivered would be lost");
    const w = planRelocation({ stack: s, component: "worker", to: "other", adapters, registered, resources });
    expect(w.blockers).toContainEqual({ guard: "capability", reason: "worker consumes jobs on edge; a consumer runs on its queue's provider" });
    // A producer can still move: it only holds the queue's name.
    expect(planRelocation({ stack: s, component: "api", to: "other", adapters, registered, resources }).ok).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { previewActions, type ResourceRecord } from "./executor.js";
import { edge, hobby } from "./fixtures.test-helpers.js";
import { plan } from "./planner.js";
import { planRelocation } from "./relocate.js";
import { expectedUsageOf, parseStack } from "./stack.js";
import { buildTopology } from "./topology.js";
import type { AdapterMeta, ProviderAdapter } from "./types.js";
import { dependencies, deployOrder } from "./wiring.js";

/** Obs Co: one stack, 10,000 active series, 50 GB of logs and of traces a month. */
const obs: AdapterMeta = {
  id: "obs",
  displayName: "Obs Co",
  network: "obsnet",
  layers: ["observability"],
  regions: ["us-east", "eu-west"],
  quotas: [
    { key: "stacks", unit: "count", period: "none", limit: 1, layers: ["observability"], perComponent: 1 },
    { key: "activeSeries", unit: "series", period: "none", limit: 10_000, layers: ["observability"] },
    { key: "logsGB", unit: "GB", period: "month", limit: 50, layers: ["observability"] },
    { key: "tracesGB", unit: "GB", period: "month", limit: 50, layers: ["observability"] },
  ],
  limitsVerified: true,
  tos: { ...edge.tos, commercialAllowed: true },
  usageApi: "official",
};
const metas = [edge, hobby, obs];
const registered = new Set(metas.map((m) => m.id));

const yaml = (obsExtra = "") => `
project: shop
usage: personal
components:
  api:
    layer: backend
    runtime: node-edge
    env:
      OTEL_EXPORTER_OTLP_ENDPOINT: \${obs.otlpUrl}
      OTEL_EXPORTER_OTLP_HEADERS: \${obs.otlpHeaders}
  obs:
    layer: observability
    expectedLogsGBPerMonth: 5
    expectedTracesGBPerMonth: 2
    expectedActiveSeries: 3000${obsExtra}
`;

describe("observability layer", () => {
  it("parses, and maps volumes onto logsGB, tracesGB and activeSeries", () => {
    const s = parseStack(yaml());
    expect(s.components.obs).toMatchObject({ layer: "observability", expectedLogsGBPerMonth: 5, expectedTracesGBPerMonth: 2, expectedActiveSeries: 3000 });
    expect(expectedUsageOf(s.components.obs!)).toEqual({ logsGB: 5, tracesGB: 2, activeSeries: 3000 });
    const bare = parseStack("project: p\nusage: personal\ncomponents:\n  obs:\n    layer: observability\n");
    expect(expectedUsageOf(bare.components.obs!)).toEqual({});
  });

  it("deploys the stack before the components that export to it", () => {
    const s = parseStack(yaml());
    expect(dependencies(s)).toEqual({ api: ["obs"], obs: [] });
    expect(deployOrder(s)).toEqual(["obs", "api"]);
  });

  it("places it only on a provider with observability, and checks the monthly volumes", () => {
    const res = plan({ stack: parseStack(yaml()), adapters: metas, registered });
    const at = Object.fromEntries(res.placements.map((p) => [p.component, p.provider]));
    expect(at.obs).toBe("obs");
    expect(res.placements.find((p) => p.component === "obs")!.rejected).toContainEqual({ provider: "edge", reason: "does not offer observability" });

    const big = plan({ stack: parseStack(yaml().replace("expectedLogsGBPerMonth: 5", "expectedLogsGBPerMonth: 80")), adapters: metas, registered });
    expect(big.unplaced.find((u) => u.component === "obs")?.rejected).toContainEqual({ provider: "obs", reason: "not enough free-tier quota left (logsGB 80/50)" });
  });

  it("reuses a deployed stack instead of making another token", () => {
    const s = parseStack(yaml());
    const { placements } = plan({ stack: s, adapters: metas, registered });
    const adapters = [{ meta: obs, implemented: { verify: true, quota: true, deploy: obs.layers } }] as unknown as ProviderAdapter[];
    const existing: Record<string, ResourceRecord> = { obs: { provider: "obs", layer: "observability", resourceId: "x", outputs: { otlpUrl: "https://otlp" }, at: "2026-12-07T00:00:00Z" } };
    expect(previewActions(s, placements, adapters, existing).find((a) => a.component === "obs")?.kind).toBe("reuse");
  });

  it("draws the OTLP edge and the observability node last in the topology", () => {
    const s = parseStack(yaml());
    const t = buildTopology({ stack: s, adapters: metas, resources: {}, placements: plan({ stack: s, adapters: metas, registered }).placements });
    expect(t.edges).toContainEqual({ from: "api", to: "obs", keys: ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS"], crossCloud: true });
  });

  it("will not relocate an observability stack", () => {
    const s = parseStack(yaml());
    const other: AdapterMeta = { ...obs, id: "obs2", network: "obs2net" };
    const all = [...metas, other];
    const rec: ResourceRecord = { provider: "obs", layer: "observability", resourceId: "x", outputs: {}, at: "2026-12-07T00:00:00Z" };
    const r = planRelocation({
      stack: s,
      component: "obs",
      to: "obs2",
      adapters: all.map((meta) => ({ meta, implemented: { verify: true, quota: true, deploy: meta.layers } })),
      registered: new Set(all.map((m) => m.id)),
      resources: { obs: rec },
    });
    expect(r.blockers.map((b) => b.reason)).toContain("moving an observability stack is not supported: its logs, metrics and traces stay behind");
  });
});

import { describe, expect, it } from "vitest";
import { analyzeCapacity } from "./capacity.js";
import { plan } from "./planner.js";
import { parseStack } from "./stack.js";
import type { AdapterMeta, QuotaSnapshot } from "./types.js";

const neon: AdapterMeta = {
  id: "neon",
  displayName: "Neon",
  network: "neon",
  layers: ["database"],
  engines: ["postgres"],
  regions: ["us-east"],
  quotas: [{ key: "storageGB", unit: "GB", period: "none", limit: 0.5 }],
  limitsVerified: true,
  tos: { url: "https://neon.tech/terms", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-01" },
  usageApi: "official",
  sources: { limits: ["https://neon.tech/pricing"], terms: ["https://neon.tech/terms"] },
};

const supabase: AdapterMeta = {
  id: "supabase",
  displayName: "Supabase",
  network: "supabase",
  layers: ["database"],
  engines: ["postgres"],
  regions: ["us-east"],
  quotas: [{ key: "storageGB", unit: "GB", period: "none", limit: 0.5 }],
  limitsVerified: true,
  tos: { url: "https://supabase.com/terms", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-01" },
  usageApi: "official",
  sources: { limits: ["https://supabase.com/pricing"], terms: ["https://supabase.com/terms"] },
};

const cloudflare: AdapterMeta = {
  id: "cloudflare",
  displayName: "Cloudflare",
  network: "cloudflare",
  layers: ["frontend", "backend"],
  runtimes: ["node-edge"],
  regions: ["global-edge"],
  quotas: [{ key: "workerRequests", unit: "requests", period: "day", limit: 100_000, layers: ["backend"] }],
  limitsVerified: true,
  tos: { url: "https://cloudflare.com/terms", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-01" },
  usageApi: "official",
  sources: { limits: ["https://developers.cloudflare.com/workers/platform/limits/"], terms: ["https://cloudflare.com/terms"] },
};

const stack = parseStack(`
project: shop
usage: commercial
components:
  api:
    layer: backend
    runtime: node-edge
  db:
    layer: database
    engine: postgres
`);

describe("analyzeCapacity", () => {
  it("ranks the tightest live quota first, computes growth headroom, and suggests relocation + pricing link", () => {
    const snapshots: Record<string, QuotaSnapshot> = {
      neon: { provider: "neon", takenAt: "2026-12-22T12:00:00Z", confidence: "official", usages: [{ key: "storageGB", used: 0.34, limit: 0.5 }] },
      cloudflare: { provider: "cloudflare", takenAt: "2026-12-22T12:00:00Z", confidence: "official", usages: [{ key: "workerRequests", used: 20_000, limit: 100_000 }] },
    };
    const result = plan({
      stack,
      adapters: [neon, supabase, cloudflare],
      registered: new Set(["neon", "cloudflare"]),
      snapshots,
    });
    const report = analyzeCapacity({
      stack,
      placements: result.placements,
      adapters: [neon, supabase, cloudflare],
      snapshots,
    });

    expect(report.firstWall?.component).toBe("db");
    expect(report.firstWall?.provider).toBe("neon");
    expect(report.firstWall?.ratio).toBeCloseTo(0.68, 2);
    expect(report.firstWall?.growthMultiple).toBeCloseTo(0.5 / 0.34, 2);
    expect(report.firstWall?.otherProviders).toContain("supabase");
    expect(report.firstWall?.limitsUrl).toBe("https://neon.tech/pricing");
    expect(report.bottlenecks[1]?.component).toBe("api");
    expect(report.bottlenecks[1]?.growthMultiple).toBe(5);
  });

  it("uses expectedUsage when offline and notes offline assumptions", () => {
    const withExpected = parseStack(`
project: shop
usage: commercial
components:
  db:
    layer: database
    engine: postgres
    expectedUsage:
      storageGB: 0.25
`);
    const result = plan({
      stack: withExpected,
      adapters: [neon, supabase],
      registered: new Set(["neon", "supabase"]),
    });
    const report = analyzeCapacity({
      stack: withExpected,
      placements: result.placements,
      adapters: [neon, supabase],
    });
    expect(report.firstWall?.source).toBe("expected");
    expect(report.firstWall?.growthMultiple).toBe(2);
    expect(report.firstWall?.relocateTo).toBeDefined();
    expect(report.assumptions.some((a) => a.includes("Offline mode"))).toBe(true);
  });

  it("marks failed --live quotas as usageUnavailable and reports live failure instead of offline mode", () => {
    const result = plan({
      stack,
      adapters: [neon, cloudflare],
      registered: new Set(["neon", "cloudflare"]),
      failedSnapshots: new Set(["neon", "cloudflare"]),
    });
    const report = analyzeCapacity({
      stack,
      placements: result.placements,
      adapters: [neon, cloudflare],
      live: true,
      failedSnapshots: new Set(["neon", "cloudflare"]),
    });
    expect(report.bottlenecks.every((b) => b.usageUnavailable === true)).toBe(true);
    expect(report.assumptions.some((a) => a.includes("Offline mode"))).toBe(false);
    expect(report.assumptions.some((a) => a.includes("Live usage could not be read"))).toBe(true);
  });

  it("notes failed providers when another provider returned live usage", () => {
    const snapshots: Record<string, QuotaSnapshot> = {
      cloudflare: { provider: "cloudflare", takenAt: "2026-12-22T12:00:00Z", confidence: "official", usages: [{ key: "workerRequests", used: 10_000, limit: 100_000 }] },
    };
    const result = plan({
      stack,
      adapters: [neon, cloudflare],
      registered: new Set(["neon", "cloudflare"]),
      snapshots,
      failedSnapshots: new Set(["neon"]),
    });
    const report = analyzeCapacity({
      stack,
      placements: result.placements,
      adapters: [neon, cloudflare],
      snapshots,
      live: true,
      failedSnapshots: new Set(["neon"]),
    });
    expect(report.bottlenecks.find((b) => b.provider === "neon")?.usageUnavailable).toBe(true);
    expect(report.bottlenecks.find((b) => b.provider === "cloudflare")?.usageUnavailable).toBeUndefined();
    expect(report.assumptions.some((a) => a.includes("Live usage could not be read for Neon"))).toBe(true);
  });
});

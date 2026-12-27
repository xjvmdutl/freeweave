import { describe, expect, it } from "vitest";
import { all, edge, hobby, pg } from "./fixtures.test-helpers.js";
import { headroomOf, latencyOf, plan } from "./planner.js";
import { stackSchema, type Stack } from "./stack.js";

const stack = (over: Partial<Record<string, unknown>> = {}): Stack =>
  stackSchema.parse({
    project: "demo",
    usage: "personal",
    regionHint: "ap-northeast",
    components: {
      web: { layer: "frontend", env: { API_URL: "${api.url}" } },
      api: { layer: "backend", runtime: "node-edge", env: { DATABASE_URL: "${db.url}" } },
      db: { layer: "database", engine: "postgres", expectedSizeMB: 100 },
    },
    ...over,
  });

const everyone = new Set(all.map((a) => a.id));

describe("plan", () => {
  it("places stateful layers first and is deterministic", () => {
    const a = plan({ stack: stack(), adapters: all, registered: everyone });
    const b = plan({ stack: stack(), adapters: all, registered: everyone });
    expect(a).toEqual(b);
    expect(a.placements.map((p) => p.component)).toEqual(["db", "api", "web"]);
    expect(a.unplaced).toEqual([]);
  });

  it("puts postgres on the only provider that has it", () => {
    const { placements } = plan({ stack: stack(), adapters: all, registered: everyone });
    expect(placements.find((p) => p.component === "db")?.provider).toBe("pg");
  });

  it("skips providers without a registered key", () => {
    const { placements } = plan({ stack: stack(), adapters: all, registered: new Set(["pg", "edge"]) });
    const web = placements.find((p) => p.component === "web")!;
    expect(web.provider).toBe("edge");
    expect(web.rejected).toContainEqual({ provider: "hobby", reason: "no key registered" });
  });

  it("excludes non-commercial providers for commercial stacks", () => {
    const { placements } = plan({ stack: stack({ usage: "commercial" }), adapters: all, registered: everyone });
    for (const p of placements) expect(p.provider).not.toBe("hobby");
  });

  it("rewards colocation with a dependency on the same network", () => {
    const s = stack({
      components: {
        api: { layer: "backend", runtime: "node-edge", env: { DB: "${db.url}" } },
        db: { layer: "database", engine: "sqlite" },
      },
    });
    const { placements } = plan({ stack: s, adapters: all, registered: everyone });
    const api = placements.find((p) => p.component === "api")!;
    expect(api.provider).toBe("edge");
    expect(api.breakdown.colocation).toBe(1);
  });

  it("places a backend with schedules only where scheduled jobs exist, and counts them", () => {
    const s = stack({ components: { api: { layer: "backend", runtime: "node-edge", schedules: [{ cron: "*/5 * * * *", path: "/tick" }] } } });
    const none = plan({ stack: s, adapters: all, registered: everyone });
    expect(none.unplaced[0]?.rejected).toContainEqual({ provider: "edge", reason: "no scheduled jobs" });
    const cron = { ...edge, quotas: [...edge.quotas, { key: "scheduledJobs", unit: "jobs", period: "none" as const, limit: 1 }] };
    expect(plan({ stack: s, adapters: [cron], registered: everyone }).placements[0]?.provider).toBe("edge");
    const two = stack({ components: { api: { layer: "backend", runtime: "node-edge", schedules: [{ cron: "* * * * *", path: "/a" }, { cron: "* * * * *", path: "/b" }] } } });
    expect(plan({ stack: two, adapters: [cron], registered: everyone }).unplaced[0]?.rejected[0]?.reason).toMatch(/not enough free-tier quota left \(scheduledJobs/);
  });

  it("refuses a provider whose quota would overflow", () => {
    const s = stack({
      components: { db: { layer: "database", engine: "postgres", expectedSizeMB: 600 } },
    });
    const { unplaced } = plan({ stack: s, adapters: all, registered: everyone });
    expect(unplaced[0]?.rejected).toContainEqual({ provider: "pg", reason: "not enough free-tier quota left (storageMB 600/500)" });
  });

  it("counts earlier placements in the same plan against the quota", () => {
    const s = stack({
      components: {
        a: { layer: "database", engine: "postgres", expectedSizeMB: 300 },
        b: { layer: "database", engine: "postgres", expectedSizeMB: 300 },
      },
    });
    const { placements, unplaced } = plan({ stack: s, adapters: all, registered: everyone });
    expect(placements).toHaveLength(1);
    expect(unplaced).toHaveLength(1);
  });

  describe("per-component quotas (Supabase: one free project per database, two at most)", () => {
    const projects = {
      ...pg,
      quotas: [{ key: "activeProjects", unit: "count", period: "none" as const, limit: 2, layers: ["database" as const], perComponent: 1 }],
    };
    const snap = (used: number) => ({
      pg: { provider: "pg", takenAt: "x", confidence: "official" as const, usages: [{ key: "activeProjects", used, limit: 2 }] },
    });
    const one = stack({ components: { db: { layer: "database", engine: "postgres" } } });

    it("rejects a new database when both projects are used, naming the quota", () => {
      const { unplaced } = plan({ stack: one, adapters: [projects], registered: new Set(["pg"]), snapshots: snap(2) });
      expect(unplaced[0]?.rejected).toEqual([{ provider: "pg", reason: "not enough free-tier quota left (activeProjects 3/2)" }]);
    });

    it("does not count a database that is already deployed there twice", () => {
      const { placements } = plan({ stack: one, adapters: [projects], registered: new Set(["pg"]), snapshots: snap(2), deployed: { db: "pg" } });
      expect(placements[0]?.provider).toBe("pg");
    });

    it("counts earlier new databases in the same plan", () => {
      const two = stack({ components: { a: { layer: "database", engine: "postgres" }, b: { layer: "database", engine: "postgres" } } });
      const { placements, unplaced } = plan({ stack: two, adapters: [projects], registered: new Set(["pg"]), snapshots: snap(1) });
      expect(placements.map((p) => p.component)).toEqual(["a"]);
      expect(unplaced.map((u) => u.component)).toEqual(["b"]);
    });
  });

  it("blocks a return to a provider left within 30 days (ping-pong)", () => {
    const s = stack({ components: { db: { layer: "database", engine: "postgres" } } });
    const now = new Date("2026-12-10T00:00:00Z");
    const history = [{ component: "db", from: "pg", to: "other", at: "2026-12-01T00:00:00Z" }];
    const { unplaced } = plan({ stack: s, adapters: all, registered: everyone, history, now });
    const pgReason = unplaced[0]?.rejected.find((r) => r.provider === "pg")?.reason;
    expect(pgReason).toMatch(/cannot return within 30 days/);
  });

  it("honours pin", () => {
    const s = stack({ components: { web: { layer: "frontend", pin: "hobby" } } });
    const { placements } = plan({ stack: s, adapters: all, registered: everyone });
    expect(placements[0]?.provider).toBe("hobby");
    expect(placements[0]?.alternatives).toEqual([]);
  });

  it("never auto-relocates providers with an intent clause", () => {
    const s = stack({
      policy: { autoRelocate: "stateless" },
      components: { web: { layer: "frontend", pin: "hobby" } },
    });
    const { placements } = plan({ stack: s, adapters: all, registered: everyone });
    expect(placements[0]?.autoRelocatable).toBe(false);
  });

  it("warns about unverified limits", () => {
    const { placements } = plan({ stack: stack(), adapters: all, registered: everyone });
    const db = placements.find((p) => p.component === "db")!;
    expect(db.warnings.some((w) => w.includes("unverified"))).toBe(true);
  });
});

describe("headroomOf", () => {
  it("uses the live snapshot and the tightest quota", () => {
    const snap = {
      provider: "edge",
      takenAt: "2026-12-03T00:00:00Z",
      confidence: "official" as const,
      usages: [{ key: "storageMB", used: 4000, limit: 5000 }],
    };
    expect(headroomOf(edge, "database", { storageMB: 500 }, snap, {})).toBeCloseTo(0.1);
  });

  it("checks resource-scoped caps against the component alone", () => {
    const capped = {
      ...pg,
      quotas: [
        { key: "storageMB", unit: "MB", period: "none" as const, limit: 500, scope: "resource" as const },
        { key: "storageMB", unit: "MB", period: "none" as const, limit: 5000 },
      ],
    };
    // 300 MB already planned on the account: account quota fine, per-db cap judged on own 400 MB.
    expect(headroomOf(capped, "database", { storageMB: 400 }, undefined, { storageMB: 300 })).toBeCloseTo(0.2);
    expect(headroomOf(capped, "database", { storageMB: 600 }, undefined, {})).toBeLessThan(0);
  });

  it("ignores quotas scoped to other layers", () => {
    expect(headroomOf(edge, "frontend", {}, undefined, {})).toBe(1);
  });
});

describe("latencyOf", () => {
  it("scores exact, continent and far regions", () => {
    expect(latencyOf(pg, "ap-northeast")).toBe(1);
    expect(latencyOf(pg, "ap-southeast")).toBe(0.6);
    expect(latencyOf(pg, "eu-west")).toBe(0.2);
    expect(latencyOf(edge, "eu-west")).toBe(1);
  });
});

describe("custom domains", () => {
  const withDomain = stack({
    components: { web: { layer: "frontend", domain: "app.example.com" } },
    policy: { autoRelocate: "stateless" },
  });

  it("places a component with a domain only where the adapter can attach one, and never auto-relocates it", () => {
    const adapters = [{ ...edge, customDomains: ["frontend" as const] }, hobby];
    const { placements } = plan({ stack: withDomain, adapters, registered: everyone });
    expect(placements[0]).toMatchObject({ component: "web", provider: "edge", autoRelocatable: false });
    expect(placements[0]!.rejected).toContainEqual({ provider: "hobby", reason: "no custom domains for a frontend" });
    const without = stack({ components: { web: { layer: "frontend" } }, policy: { autoRelocate: "stateless" } });
    expect(plan({ stack: without, adapters, registered: everyone }).placements[0]!.autoRelocatable).toBe(true);
  });

  it("leaves it unplaced when no provider can", () => {
    const { unplaced } = plan({ stack: withDomain, adapters: all, registered: everyone });
    expect(unplaced.map((u) => u.component)).toEqual(["web"]);
  });
});

describe("failed live usage snapshots", () => {
  const oneDb = stack({ components: { db: { layer: "database", engine: "postgres", expectedSizeMB: 100 } } });
  const pgVerified = { ...pg, limitsVerified: true };
  const pgAlt = { ...pgVerified, id: "pg-alt", displayName: "PG Alt", network: "pg-alt" };

  it("marks headroom unknown with a warning and scores 0 headroom instead of assuming 100% free", () => {
    const { placements } = plan({
      stack: oneDb,
      adapters: [pgVerified],
      registered: new Set(["pg"]),
      failedSnapshots: new Set(["pg"]),
    });
    expect(placements[0]?.usageUnknown).toBe(true);
    expect(placements[0]?.breakdown.headroom).toBe(0);
    expect(placements[0]?.warnings).toContain("PG Cloud live usage could not be read; remaining quota is unknown");
  });

  it("prefers a provider with verified remaining quota over one whose usage check failed", () => {
    const snapshots = {
      "pg-alt": {
        provider: "pg-alt",
        takenAt: "2026-12-26T00:00:00Z",
        confidence: "official" as const,
        usages: [{ key: "storageMB", used: 250, limit: 500 }],
      },
    };
    const { placements } = plan({
      stack: oneDb,
      adapters: [pgVerified, pgAlt],
      registered: new Set(["pg", "pg-alt"]),
      snapshots,
      failedSnapshots: new Set(["pg"]),
    });
    expect(placements[0]?.provider).toBe("pg-alt");
    expect(placements[0]?.usageUnknown).toBeUndefined();
    expect(placements[0]?.alternatives[0]).toMatchObject({ provider: "pg", usageUnknown: true });
  });

  it("still rejects static/expected overflows even when live usage failed", () => {
    const tooBig = stack({ components: { db: { layer: "database", engine: "postgres", expectedSizeMB: 600 } } });
    const { unplaced } = plan({
      stack: tooBig,
      adapters: [pgVerified],
      registered: new Set(["pg"]),
      failedSnapshots: new Set(["pg"]),
    });
    expect(unplaced[0]?.rejected[0]?.reason).toContain("storageMB 600/500");
  });

  it("treats a snapshot with warnings and zero measured quotas for the layer as unknown usage", () => {
    const emptyWarnSnap = {
      pg: {
        provider: "pg",
        takenAt: "2026-12-26T00:00:00Z",
        confidence: "official" as const,
        usages: [],
        warnings: ["permission denied"],
      },
    };
    const { placements } = plan({
      stack: oneDb,
      adapters: [pgVerified],
      registered: new Set(["pg"]),
      snapshots: emptyWarnSnap,
    });
    expect(placements[0]?.usageUnknown).toBe(true);
    expect(placements[0]?.breakdown.headroom).toBe(0);
  });
});

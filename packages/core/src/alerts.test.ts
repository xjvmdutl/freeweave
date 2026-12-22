import { describe, expect, it } from "vitest";
import { dedupeAlerts, evaluateAlerts, evaluateInactivityAlerts, toRecords, type UsageRecord } from "./alerts.js";
import type { QuotaSnapshot } from "./types.js";

const now = new Date("2026-12-04T12:00:00Z");
const reset = "2026-12-05T00:00:00.000Z";
const snap = (usages: QuotaSnapshot["usages"], warnings?: string[]): Record<string, QuotaSnapshot> => ({
  cloudflare: { provider: "cloudflare", takenAt: now.toISOString(), confidence: "official", usages, warnings },
});

describe("evaluateAlerts", () => {
  it("warns at the line and flags a quota at its limit", () => {
    const a = evaluateAlerts(
      snap([
        { key: "workerRequests", used: 85_000, limit: 100_000, resetsAt: reset },
        { key: "storageGB", used: 10, limit: 10 },
      ]),
      [],
      { warnAt: 0.8, now, displayName: () => "Cloudflare" },
    );
    expect(a.map((x) => [x.id, x.message])).toEqual([
      ["cloudflare:workerRequests:warn", "Cloudflare · workerRequests is at 85% (85,000 / 100,000)."],
      ["cloudflare:storageGB:over", "Cloudflare · storageGB is at its free-tier limit (10 / 10)."],
    ]);
  });

  it("forecasts from samples of the current period only", () => {
    const history: UsageRecord[] = [
      // Yesterday's period: must be ignored.
      { at: "2026-12-03T20:00:00Z", provider: "cloudflare", key: "workerRequests", used: 99_000, limit: 100_000, resetsAt: "2026-12-04T00:00:00.000Z" },
      { at: "2026-12-04T06:00:00Z", provider: "cloudflare", key: "workerRequests", used: 20_000, limit: 100_000, resetsAt: reset },
      { at: "2026-12-04T09:00:00Z", provider: "cloudflare", key: "workerRequests", used: 40_000, limit: 100_000, resetsAt: reset },
    ];
    // 20k per 3h, 60k at 12:00 → hits 100k at 18:00, before the midnight reset.
    const a = evaluateAlerts(snap([{ key: "workerRequests", used: 60_000, limit: 100_000, resetsAt: reset }]), history, { warnAt: 0.8, now });
    expect(a).toEqual([
      {
        id: "cloudflare:workerRequests:forecast",
        kind: "forecast",
        provider: "cloudflare",
        key: "workerRequests",
        message: "cloudflare · workerRequests is at 60% and on track to run out around 2026-12-04 18:00 UTC, before the 2026-12-05 00:00 UTC reset.",
      },
    ]);
  });

  it("stays quiet when the trend resets first, and passes adapter warnings on", () => {
    const history: UsageRecord[] = [{ at: "2026-12-04T00:00:00Z", provider: "cloudflare", key: "workerRequests", used: 0, limit: 100_000, resetsAt: reset }];
    const a = evaluateAlerts(snap([{ key: "workerRequests", used: 10_000, limit: 100_000, resetsAt: reset }], ['D1 database "main" is at 450 MB']), history, {
      warnAt: 0.8,
      now,
    });
    expect(a.map((x) => x.kind)).toEqual(["note"]);
  });

  it("flattens snapshots into log records", () => {
    expect(toRecords(snap([{ key: "storageGB", used: 1, limit: 10 }]))).toEqual([
      { at: now.toISOString(), provider: "cloudflare", key: "storageGB", used: 1, limit: 10 },
    ]);
  });
});

describe("dedupeAlerts", () => {
  const alert = { id: "a", kind: "warn" as const, provider: "p", message: "m" };

  it("sends once per quiet window and again after it", () => {
    const first = dedupeAlerts([alert], {}, now);
    expect(first.toSend).toHaveLength(1);
    expect(dedupeAlerts([alert], first.sent, new Date(now.getTime() + 3_600_000)).toSend).toHaveLength(0);
    expect(dedupeAlerts([alert], first.sent, new Date(now.getTime() + 7 * 3_600_000)).toSend).toHaveLength(1);
  });
});

describe("evaluateInactivityAlerts", () => {
  const adapter = {
    id: "supabase",
    displayName: "Supabase",
    network: "supabase",
    layers: ["database" as const],
    regions: ["us-east"],
    quotas: [],
    limitsVerified: true,
    tos: { url: "https://supabase.com/terms", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-01" },
    usageApi: "official" as const,
    freeTier: [{ layers: ["database" as const], pausedAfterIdleDays: 7 }],
  };
  const resources = {
    db: { provider: "supabase", layer: "database" as const, resourceId: "ref-1", outputs: {}, at: "2026-12-01T00:00:00Z" },
  };

  it("alerts when usage stays flat across the inactivity warning window (5d of 7d)", () => {
    const t0 = new Date(now.getTime() - 6 * 86_400_000).toISOString();
    const t1 = new Date(now.getTime() - 2 * 86_400_000).toISOString();
    const alerts = evaluateInactivityAlerts({
      adapters: [adapter],
      resources,
      history: [
        { at: t0, provider: "supabase", key: "storageGB", used: 0.1, limit: 0.5 },
        { at: t1, provider: "supabase", key: "storageGB", used: 0.1, limit: 0.5 },
      ],
      snapshots: {
        supabase: { provider: "supabase", takenAt: now.toISOString(), confidence: "official", usages: [{ key: "storageGB", used: 0.1, limit: 0.5 }] },
      },
      now,
    });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.id).toBe("supabase:db:idle");
    expect(alerts[0]!.message).toContain("5d");
    expect(alerts[0]!.message).toContain("7d");
  });

  it("stays silent when usage increased during the window", () => {
    const t0 = new Date(now.getTime() - 6 * 86_400_000).toISOString();
    const t1 = new Date(now.getTime() - 2 * 86_400_000).toISOString();
    const alerts = evaluateInactivityAlerts({
      adapters: [adapter],
      resources,
      history: [
        { at: t0, provider: "supabase", key: "storageGB", used: 0.1, limit: 0.5 },
        { at: t1, provider: "supabase", key: "storageGB", used: 0.15, limit: 0.5 },
      ],
      snapshots: {
        supabase: { provider: "supabase", takenAt: now.toISOString(), confidence: "official", usages: [{ key: "storageGB", used: 0.15, limit: 0.5 }] },
      },
      now,
    });
    expect(alerts).toHaveLength(0);
  });
});

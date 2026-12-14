import { describe, expect, it } from "vitest";
import { edge } from "./fixtures.test-helpers.js";
import { ASSUMED_CALL_SECONDS, computeReadings, freeTierWarnings, parseCron, wakeUpCost } from "./freetier.js";
import { stackSchema, type Stack } from "./stack.js";
import type { AdapterMeta, FreeTierBehavior } from "./types.js";

/** Shaped like Cloud Run as FreeWeave deploys it. */
const run: AdapterMeta = {
  id: "run",
  displayName: "Run Co",
  network: "runnet",
  layers: ["backend"],
  runtimes: ["docker"],
  regions: ["us-west"],
  quotas: [
    { key: "vcpuSeconds", unit: "vCPU-s", period: "month", limit: 180_000, layers: ["backend"] },
    { key: "gibSeconds", unit: "GiB-s", period: "month", limit: 360_000, layers: ["backend"] },
    { key: "scheduledJobs", unit: "jobs", period: "none", limit: 3, layers: ["backend"] },
  ],
  limitsVerified: true,
  tos: { url: "https://example.com/terms", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-01" },
  usageApi: "estimated",
  freeTier: [
    {
      layers: ["backend"],
      idleStopMinutes: 15,
      appStartOnWake: true,
      cpuOnlyDuringRequests: true,
      instance: { vcpu: 1, memoryGiB: 1, billed: "requests", quotaKeys: { vcpuSeconds: "vcpuSeconds", gibSeconds: "gibSeconds" } },
    },
  ],
};

const sleepyDb: AdapterMeta = {
  ...edge,
  id: "sleepy",
  displayName: "Sleepy DB",
  layers: ["database"],
  freeTier: [{ layers: ["database"], idleStopMinutes: 5, pausedAfterIdleDays: 30 }],
};

const stack = (api: Record<string, unknown>): Stack =>
  stackSchema.parse({
    project: "demo",
    usage: "personal",
    components: { api: { layer: "backend", runtime: "docker", ...api }, db: { layer: "database", engine: "postgres" } },
  });

const placed = [
  { component: "api", provider: "run" },
  { component: "db", provider: "sleepy" },
];

const perMonth = (perYear: number) => perYear / 12;

describe("parseCron and wakeUpCost", () => {
  const b = run.freeTier![0]!;

  it("counts runs a month and keeps an instance warm when calls are closer than the idle stop", () => {
    const c = wakeUpCost([{ cron: "*/5 * * * *" }], b, 10)!;
    expect(c.runs).toBeCloseTo(perMonth(365 * 288));
    expect(c.coldWakes).toBe(0);
    // 1 s a call, 1 vCPU, 1 GiB: 8,760 vCPU-s and GiB-s.
    expect(c.vcpuSeconds).toBeCloseTo(8_760 * ASSUMED_CALL_SECONDS);
    expect(c.gibSeconds).toBeCloseTo(8_760);
  });

  it("bills the app's start on every call that finds the instance stopped", () => {
    const c = wakeUpCost([{ cron: "0 * * * *", expectedSeconds: 2 }], b, 66)!;
    expect(c.runs).toBeCloseTo(730);
    expect(c.coldWakes).toBeCloseTo(730);
    expect(c.vcpuSeconds).toBeCloseTo(730 * (2 + 66));
  });

  it("merges schedules: a second cron can keep the first one warm", () => {
    const alone = wakeUpCost([{ cron: "0 * * * *" }], b, 10)!;
    const both = wakeUpCost([{ cron: "0 * * * *" }, { cron: "10,20,30,40,50 * * * *" }], b, 10)!;
    expect(alone.coldWakes).toBeCloseTo(730);
    expect(both.coldWakes).toBe(0);
    expect(both.runs).toBeCloseTo(730 * 6);
  });

  it("bills uptime until the idle stop when the provider charges for running time", () => {
    const uptime: FreeTierBehavior = { idleStopMinutes: 15, instance: { vcpu: 0.1, memoryGiB: 0.5, billed: "uptime", quotaKeys: { instanceHours: "h" } } };
    // Hourly: up 15 min after each call. Every minute: up all the time.
    expect(wakeUpCost([{ cron: "0 * * * *" }], uptime, 10)!.instanceHours).toBeCloseTo((365 * 24 * 0.25) / 12);
    expect(wakeUpCost([{ cron: "* * * * *" }], uptime, 10)!.instanceHours).toBeCloseTo((365 * 24) / 12);
  });

  it("reads ranges, steps, lists, names, and day-of-month OR day-of-week", () => {
    // 2025 has 261 weekdays.
    expect(wakeUpCost([{ cron: "0 9 * * MON-FRI" }], b, 0)!.runs).toBeCloseTo(perMonth(261));
    expect(wakeUpCost([{ cron: "0 9 * * 1-5" }], b, 0)!.runs).toBeCloseTo(perMonth(261));
    // The 1st of each month or any Monday: 12 + 52 − 2 (September 1 and December 1 are Mondays).
    expect(wakeUpCost([{ cron: "0 0 1 * MON" }], b, 0)!.runs).toBeCloseTo(perMonth(62));
    expect(wakeUpCost([{ cron: "30 6 * JAN,jul 0" }], b, 0)!.runs).toBeCloseTo(perMonth(4 + 4));
    expect(wakeUpCost([{ cron: "5/20 * * * 7" }], b, 0)!.runs).toBeCloseTo(perMonth(52 * 24 * 3));
    expect(parseCron("*/0 * * * *")).toBeNull();
    expect(parseCron("61 * * * *")).toBeNull();
    expect(parseCron("@hourly")).toBeNull();
    expect(wakeUpCost([{ cron: "0 25 * * *" }], b, 0)).toBeNull();
  });
});

describe("freeTierWarnings", () => {
  it("warns per component about cold starts, throttled CPU, wake-ups and pauses, and states its assumptions", () => {
    const s = stack({ expectedStartSeconds: 66, schedules: [{ cron: "*/5 * * * *", path: "/internal/tick" }] });
    const r = freeTierWarnings(s, placed, [run, sleepyDb]);
    expect(r.warnings.map((w) => `${w.component}:${w.kind}`)).toEqual(["api:cold-start", "api:cpu-throttled", "api:wake-ups", "db:cold-start", "db:paused"]);
    const text = (kind: string, c = "api") => r.warnings.find((w) => w.kind === kind && w.component === c)!.message;
    expect(text("cold-start")).toContain("after about 15 min without requests");
    expect(text("cold-start")).toContain("~66 s, expectedStartSeconds");
    expect(text("cpu-throttled")).toContain("readiness check");
    expect(text("cpu-throttled")).not.toContain("Move timed jobs");
    expect(text("wake-ups")).toBe(
      "schedules wake it about 8,760 times a month: ≈ 8,760 vCPU-s (4.9% of the 180,000 free) and 8,760 GiB-s (2.4% of the 360,000 free), before any real traffic; calls come within 15 min of each other, so it stays warm.",
    );
    expect(text("cold-start", "db")).toContain("the next connection waits");
    expect(text("paused", "db")).toBe("paused after 30 days without connections; it stays down until someone resumes it in Sleepy DB.");
    expect(r.assumptions).toEqual([
      "a scheduled call runs 1 s (set schedules[].expectedSeconds)",
      "Run Co instance: 1 vCPU, 1 GiB, billed only while starting or serving",
      "cron runs counted over a year in UTC, averaged to a month of 30.4 days",
    ]);
    // Pure and deterministic.
    expect(freeTierWarnings(s, placed, [run, sleepyDb])).toEqual(r);
  });

  it("assumes a start time when none is given, and suggests schedules when there are none", () => {
    const r = freeTierWarnings(stack({}), placed.slice(0, 1), [run]);
    expect(r.warnings.find((w) => w.kind === "cold-start")!.message).toContain("~10 s assumed");
    expect(r.warnings.find((w) => w.kind === "cpu-throttled")!.message).toContain("Move timed jobs to `schedules`.");
    expect(r.warnings.some((w) => w.kind === "wake-ups")).toBe(false);
    expect(r.assumptions).toEqual(["the app starts in 10 s (set expectedStartSeconds on the backend)"]);
  });

  it("counts cold wake-ups and their start time when calls are further apart than the idle stop", () => {
    const s = stack({ expectedStartSeconds: 60, schedules: [{ cron: "0 * * * *", path: "/tick", expectedSeconds: 5 }] });
    const w = freeTierWarnings(s, placed.slice(0, 1), [run]).warnings.find((x) => x.kind === "wake-ups")!;
    // 730 × (5 + 60) = 47,450 vCPU-s.
    expect(w.message).toContain("≈ 47,450 vCPU-s (26% of the 180,000 free)");
    expect(w.message).toContain("730 of them come over 15 min after the last call and start it cold, billing the start too");
  });

  it("says so when a cron can't be read, and is silent for providers that declare nothing", () => {
    const s = stack({ schedules: [{ cron: "0 25 * * *", path: "/tick" }] });
    const r = freeTierWarnings(s, placed.slice(0, 1), [run]);
    expect(r.warnings.find((w) => w.kind === "wake-ups")!.message).toContain("could not be read");
    expect(freeTierWarnings(s, [{ component: "api", provider: "edge" }], [edge])).toEqual({ warnings: [], assumptions: [] });
  });
});

describe("computeReadings", () => {
  const snapshot = (used: number) => ({
    provider: "run",
    takenAt: "2026-12-11T00:00:00.000Z",
    confidence: "estimated" as const,
    usages: [
      { key: "vcpuSeconds", used, limit: 180_000, resetsAt: "2027-01-01T00:00:00.000Z" },
      { key: "gibSeconds", used, limit: 360_000, resetsAt: "2027-01-01T00:00:00.000Z" },
      { key: "scheduledJobs", used: 1, limit: 3 },
    ],
  });

  it("reads the compute quotas a provider declares and projects them to the end of the month", () => {
    const r = computeReadings({ run: snapshot(60_000) }, [run, edge], new Date("2026-12-11T00:00:00.000Z"));
    expect(r.map((x) => x.key)).toEqual(["vcpuSeconds", "gibSeconds"]);
    // 10 of 31 days gone: 60,000 → 186,000.
    expect(r[0]).toMatchObject({ provider: "run", unit: "vCPU-s", used: 60_000, limit: 180_000, confidence: "estimated" });
    expect(r[0]!.ratio).toBeCloseTo(1 / 3);
    expect(r[0]!.projected).toBeCloseTo(186_000);
  });

  it("doesn't project on the first day of the month", () => {
    const r = computeReadings({ run: snapshot(500) }, [run], new Date("2026-12-01T06:00:00.000Z"));
    expect(r[0]!.projected).toBeUndefined();
  });
});

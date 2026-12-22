import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type FetchLike, type ProviderAdapter } from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";
import { renderCompute, watchCommand, webhookBody } from "./watch.js";

const meta: AdapterMeta = {
  id: "cf",
  displayName: "CF",
  network: "cf",
  layers: ["backend"],
  runtimes: ["node-edge"],
  regions: ["global-edge"],
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-04" },
  usageApi: "official",
};

/** Usage climbs 30k per tick; a fake clock moves an hour per tick. */
function setup() {
  let tick = 0;
  const clock = () => new Date(Date.UTC(2026, 11, 4, 1 + tick, 0, 0));
  const adapter: ProviderAdapter = {
    ...createStubAdapter(meta),
    implemented: { verify: true, quota: true, deploy: [] },
    verify: async () => ({ provider: "cf", accountId: "acc-from-verify" }),
    quota: async (cred) => ({
      provider: "cf",
      takenAt: clock().toISOString(),
      confidence: "official",
      usages: [{ key: "workerRequests", used: 30_000 * (tick + 1), limit: 100_000, resetsAt: "2026-12-05T00:00:00.000Z" }],
      warnings: cred.accountId === "acc-from-verify" ? [] : [],
    }),
  };
  const posts: { url: string; body: unknown }[] = [];
  const fetch: FetchLike = async (url, init) => {
    posts.push({ url, body: JSON.parse(init.body as string) });
    return { ok: true, status: 204, json: async () => ({}) };
  };
  return { adapter, posts, fetch, clock, advance: () => tick++ };
}

describe("watch", () => {
  let cwd: string;
  let out: string[];
  const env = { FREEWEAVE_CF_TOKEN: "t" };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "fw-watch-"));
    out = [];
  });

  it("logs readings, forecasts, alerts once, and posts to Discord", async () => {
    saveState(cwd, { ...loadState(cwd), accounts: { cf: "acc1" } });
    const s = setup();
    const run = () =>
      watchCommand(["--once", "--webhook", "https://discord.com/api/webhooks/1/x"], {
        adapters: [s.adapter],
        store: new MemoryStore(),
        cwd,
        env,
        fetch: s.fetch,
        now: s.clock,
        log: (m) => out.push(m),
        error: (m) => out.push(m),
      });

    expect(await run()).toBe(0); // 30k at 01:00: one reading, no trend yet
    s.advance();
    expect(await run()).toBe(0); // 60k at 02:00, +30k/h: trend → out at 03:20, before midnight
    s.advance();
    expect(await run()).toBe(0); // 90k at 03:00: over the 80% line

    const log = readFileSync(join(cwd, ".freeweave", "usage.jsonl"), "utf8").trim().split("\n");
    expect(log).toHaveLength(3);
    expect(s.posts.map((p) => (p.body as { content: string }).content)).toEqual([
      "FreeWeave · freeweave\n• CF · workerRequests is at 60% and on track to run out around 2026-12-04 03:20 UTC, before the 2026-12-05 00:00 UTC reset.",
      "FreeWeave · freeweave\n• CF · workerRequests is at 90% (90,000 / 100,000).",
    ]);

    // Same alert again within the quiet window: printed in the count, not re-sent.
    await run();
    expect(s.posts).toHaveLength(2);
  });

  it("looks up accounts for --providers when there is no state (CI)", async () => {
    const s = setup();
    const code = await watchCommand(["--once", "--providers", "cf"], {
      adapters: [s.adapter],
      store: new MemoryStore(),
      cwd,
      env,
      now: s.clock,
      log: (m) => out.push(m),
      error: (m) => out.push(m),
    });
    expect(code).toBe(0);
    expect(out[0]).toMatch(/1 readings/);
    expect(existsSync(join(cwd, ".freeweave", "usage.jsonl"))).toBe(true);
  });

  it("runs on an interval and refuses intervals under 5 minutes", async () => {
    saveState(cwd, { ...loadState(cwd), accounts: { cf: "acc1" } });
    const s = setup();
    const sleeps: number[] = [];
    const deps = {
      adapters: [s.adapter],
      store: new MemoryStore(),
      cwd,
      env,
      now: s.clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        s.advance();
      },
      maxTicks: 3,
      log: (m: string) => out.push(m),
      error: (m: string) => out.push(m),
    };
    expect(await watchCommand(["--interval", "15"], deps)).toBe(0);
    expect(sleeps).toEqual([900_000, 900_000]);
    expect(await watchCommand(["--interval", "1"], deps)).toBe(1);
  });

  it("shows compute time against the free tier for providers that declare it, measured or estimated", async () => {
    saveState(cwd, { ...loadState(cwd), accounts: { run: "billing-1" } });
    const runMeta: AdapterMeta = {
      ...meta,
      id: "run",
      displayName: "Run Co",
      quotas: [
        { key: "vcpuSeconds", unit: "vCPU-s", period: "month", limit: 180_000 },
        { key: "gibSeconds", unit: "GiB-s", period: "month", limit: 360_000 },
      ],
      freeTier: [{ instance: { vcpu: 1, memoryGiB: 1, billed: "requests", quotaKeys: { vcpuSeconds: "vcpuSeconds", gibSeconds: "gibSeconds" } } }],
    };
    const adapter: ProviderAdapter = {
      ...createStubAdapter(runMeta),
      implemented: { verify: true, quota: true, deploy: [] },
      quota: async () => ({
        provider: "run",
        takenAt: "2026-12-11T00:00:00.000Z",
        confidence: "estimated",
        usages: [
          { key: "vcpuSeconds", used: 60_000, limit: 180_000, resetsAt: "2027-01-01T00:00:00.000Z" },
          { key: "gibSeconds", used: 60_000, limit: 360_000, resetsAt: "2027-01-01T00:00:00.000Z" },
        ],
      }),
    };
    await watchCommand(["--once", "--no-metrics"], {
      adapters: [adapter],
      store: new MemoryStore(),
      cwd,
      env: { FREEWEAVE_RUN_TOKEN: "t" },
      now: () => new Date("2026-12-11T00:00:00.000Z"),
      log: (m) => out.push(m),
      error: (m) => out.push(m),
    });
    expect(out).toContain(
      "  compute · Run Co: 60,000 / 180,000 vCPU-s (33%, on pace for 186,000 this month — over the free tier) · 60,000 / 360,000 GiB-s (17%, on pace for 186,000 this month) · estimated",
    );
  });

  it("renders compute readings without a pace on the first day", () => {
    expect(
      renderCompute([{ provider: "r", key: "instanceHours", unit: "hours", used: 5, limit: 750, ratio: 5 / 750, confidence: "official" }], (id) => id.toUpperCase()),
    ).toEqual(["  compute · R: 5 / 750 hours (0.7%) · official"]);
  });

  it("uses the stack's warnAt and project name when stack.yaml is there", async () => {
    writeFileSync(join(cwd, "stack.yaml"), "project: shop\nusage: personal\npolicy: { warnAt: 0.25 }\ncomponents:\n  api: { layer: backend }\n");
    saveState(cwd, { ...loadState(cwd), accounts: { cf: "acc1" } });
    const s = setup();
    await watchCommand(["--once", "--webhook", "https://hooks.slack.com/services/x"], {
      adapters: [s.adapter],
      store: new MemoryStore(),
      cwd,
      env,
      fetch: s.fetch,
      now: s.clock,
      log: () => {},
      error: () => {},
    });
    expect((s.posts[0]?.body as { text: string }).text).toBe("FreeWeave · shop\n• CF · workerRequests is at 30% (30,000 / 100,000).");
  });
});

describe("webhookBody", () => {
  const alerts = [{ id: "a", kind: "warn" as const, provider: "p", message: "m" }];
  it("speaks Discord, Slack, and generic JSON", () => {
    expect(webhookBody("https://discord.com/api/webhooks/1/x", alerts, "p")).toEqual({ content: "FreeWeave · p\n• m" });
    expect(webhookBody("https://hooks.slack.com/services/x", alerts, "p")).toEqual({ text: "FreeWeave · p\n• m" });
    expect(webhookBody("https://example.com/hook", alerts, "p")).toMatchObject({ text: "FreeWeave · p\n• m", alerts });
  });
});

describe("watch: metrics to the stack's observability component", () => {
  let cwd: string;
  let out: string[];
  const env = { FREEWEAVE_CF_TOKEN: "t" };
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "fw-watch-"));
    out = [];
  });

    const STACK = "project: shop\nusage: personal\ncomponents:\n  api: { layer: backend }\n  obs: { layer: observability }\n";
    const deploy = (store: MemoryStore) => {
      writeFileSync(join(cwd, "stack.yaml"), STACK);
      saveState(cwd, {
        ...loadState(cwd),
        accounts: { cf: "acc1" },
        resources: { obs: { provider: "grafana", layer: "observability", resourceId: "x", outputs: { otlpUrl: "https://otlp.example/otlp" }, at: "x" } },
      });
      return store.set("output:shop/obs", JSON.stringify({ otlpHeaders: "Authorization=Basic%20abc" }));
    };
    const runWith = (args: string[], store: MemoryStore, s: ReturnType<typeof setup>, extraEnv = {}) =>
      watchCommand(args, { adapters: [s.adapter], store, cwd, env: { ...env, ...extraEnv }, fetch: s.fetch, now: s.clock, log: (m) => out.push(m), error: (m) => out.push(m) });

    it("pushes used, limit and ratio gauges over OTLP/JSON", async () => {
      const store = new MemoryStore();
      await deploy(store);
      const s = setup();
      const sent: { url: string; headers: Record<string, string> }[] = [];
      const fetch: FetchLike = async (url, init) => {
        sent.push({ url, headers: init.headers as Record<string, string> });
        return s.fetch(url, init);
      };
      expect(await watchCommand(["--once"], { adapters: [s.adapter], store, cwd, env, fetch, now: s.clock, log: (m) => out.push(m), error: (m) => out.push(m) })).toBe(0);
      expect(sent[0]).toEqual({ url: "https://otlp.example/otlp/v1/metrics", headers: { Authorization: "Basic abc", "Content-Type": "application/json" } });
      const body = s.posts[0]!.body as { resourceMetrics: { resource: { attributes: unknown[] }; scopeMetrics: { metrics: { name: string; gauge: { dataPoints: { asDouble: number; attributes: { key: string; value: { stringValue: string } }[] }[] } }[] }[] }[] };
      const metrics = body.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
      expect(metrics.map((m) => [m.name, m.gauge.dataPoints[0]!.asDouble])).toEqual([
        ["freeweave_quota_used", 30_000],
        ["freeweave_quota_limit", 100_000],
        ["freeweave_quota_ratio", 0.3],
      ]);
      expect(Object.fromEntries(metrics[0]!.gauge.dataPoints[0]!.attributes.map((a) => [a.key, a.value.stringValue]))).toEqual({ provider: "cf", key: "workerRequests", confidence: "official" });
      expect(body.resourceMetrics[0]!.resource.attributes).toContainEqual({ key: "freeweave.project", value: { stringValue: "shop" } });
      expect(out.join("\n")).toContain("3 series to obs (OTLP)");
      expect(out.join("\n")).not.toContain("abc");
    });

    it("is off with --no-metrics, or when nothing was deployed", async () => {
      const store = new MemoryStore();
      await deploy(store);
      const s = setup();
      await runWith(["--once", "--no-metrics"], store, s);
      expect(s.posts).toHaveLength(0);
      saveState(cwd, { ...loadState(cwd), resources: {} });
      await runWith(["--once"], new MemoryStore(), s);
      expect(s.posts).toHaveLength(0);
    });

    it("takes the endpoint from OTEL_EXPORTER_OTLP_* in CI, and reports a failed push", async () => {
      writeFileSync(join(cwd, "stack.yaml"), STACK);
      saveState(cwd, { ...loadState(cwd), accounts: { cf: "acc1" } });
      const s = setup();
      const failing: FetchLike = async (url, init) => (await s.fetch(url, init), { ok: false, status: 401, json: async () => ({}) });
      const code = await watchCommand(["--once"], {
        adapters: [s.adapter],
        store: new MemoryStore(),
        cwd,
        env: { ...env, OTEL_EXPORTER_OTLP_ENDPOINT: "https://ci.example/otlp", OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic%20ci" },
        fetch: failing,
        now: s.clock,
        log: (m) => out.push(m),
        error: (m) => out.push(m),
      });
      expect(code).toBe(0);
      expect(s.posts).toHaveLength(1);
      expect(out.join("\n")).toContain("metrics to obs failed: the OTLP endpoint answered 401");
    });
  });

  describe("health probes (--health)", () => {
    it("alerts when a deployed public https:// endpoint returns 5xx", async () => {
      const dir = mkdtempSync(join(tmpdir(), "fw-watch-health-"));
      const out: string[] = [];
      writeFileSync(join(dir, "stack.yaml"), "project: shop\nusage: personal\ncomponents:\n  api: { layer: backend }\n");
      saveState(dir, {
        ...loadState(dir),
        accounts: { cf: "acc1" },
        resources: { api: { provider: "cf", layer: "backend", resourceId: "w-1", outputs: { url: "https://api.example.com" }, at: "2026-12-01T00:00:00Z" } },
      });
      const s = setup();
      const probeFetch: FetchLike = async (url, init) => {
        if (String(url) === "https://api.example.com") return { ok: false, status: 503, json: async () => ({}) };
        return s.fetch(url, init);
      };
      const code = await watchCommand(["--once", "--health", "--no-metrics"], {
        adapters: [s.adapter],
        store: new MemoryStore(),
        cwd: dir,
        env: { FREEWEAVE_CF_TOKEN: "tok" },
        fetch: probeFetch,
        now: s.clock,
        log: (m) => out.push(m),
        error: (m) => out.push(m),
      });
      expect(code).toBe(0);
      expect(out.join("\n")).toContain("api (https://api.example.com) returned HTTP 503");
    });
  });

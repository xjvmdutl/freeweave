import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type FetchLike, type ProviderAdapter } from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";
import { watchCommand, webhookBody } from "./watch.js";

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

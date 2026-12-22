import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type ProviderAdapter } from "@freeweave/core";
import { createRenderAdapter } from "@freeweave/adapter-render";
import { beforeEach, describe, expect, it } from "vitest";
import { logsCommand, parseSince } from "./logs.js";
import { MemoryStore } from "./secrets.js";
import { saveState } from "./state.js";

const meta = (id: string, displayName = id): AdapterMeta => ({
  id,
  displayName,
  network: id,
  layers: ["backend"],
  runtimes: ["node"],
  regions: ["us-west"],
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-01" },
  usageApi: "official",
});

describe("parseSince", () => {
  const now = new Date("2026-12-22T12:00:00.000Z");
  it("parses relative durations and ISO timestamps", () => {
    expect(parseSince("15m", now)?.toISOString()).toBe("2026-12-22T11:45:00.000Z");
    expect(parseSince("2h", now)?.toISOString()).toBe("2026-12-22T10:00:00.000Z");
    expect(parseSince("1d", now)?.toISOString()).toBe("2026-12-21T12:00:00.000Z");
    expect(parseSince("2026-12-20T00:00:00Z", now)?.toISOString()).toBe("2026-12-20T00:00:00.000Z");
    expect(parseSince("not-a-time", now)).toBeNull();
  });
});

describe("freeweave logs", () => {
  let cwd: string;
  let store: MemoryStore;
  let out: string[];
  let err: string[];

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "fw-logs-"));
    store = new MemoryStore();
    out = [];
    err = [];
    writeFileSync(
      join(cwd, "stack.yaml"),
      `project: shop\nusage: personal\ncomponents:\n  api: { layer: backend, runtime: node }\n`,
    );
    saveState(cwd, {
      tosAcceptedAt: "2026-12-01T00:00:00Z",
      project: "shop",
      accounts: { render: "own-1" },
      resources: {
        api: { provider: "render", layer: "backend", resourceId: "srv-1", outputs: { url: "https://api.onrender.com" }, at: "2026-12-01T00:00:00Z" },
      },
      history: [],
      relocations: {},
    });
    await store.set("render", "rnd_token");
  });

  it("prints logs and scrubs credentials before output", async () => {
    const adapter: ProviderAdapter = {
      ...createStubAdapter(meta("render", "Render")),
      logs: async (_res, opts) => {
        expect(opts.level).toBe("error");
        expect(opts.limit).toBe(50);
        return [
          {
            at: "2026-12-22T11:55:00.000Z",
            level: "error",
            message: "connect failed: postgres://user:supersecret@db.neon.tech/app with sk_live_1234567890abcdef",
          },
        ];
      },
    };
    const code = await logsCommand(["api", "--level", "error", "--limit", "50", "--since", "30m"], {
      adapters: [adapter],
      store,
      cwd,
      env: {},
      now: () => new Date("2026-12-22T12:00:00.000Z"),
      log: (s) => out.push(s),
      error: (s) => err.push(s),
    });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toContain("ERROR");
    expect(out[0]).not.toContain("supersecret");
    expect(out[0]).not.toContain("sk_live_1234567890abcdef");
    expect(out[0]).toContain("postgres://user:***@db.neon.tech/app");
    expect(out[0]).toContain("[redacted]");
  });

  it("reports cleanly when an adapter does not implement logs()", async () => {
    const adapter = createStubAdapter(meta("render", "Render"));
    const code = await logsCommand(["api"], {
      adapters: [adapter],
      store,
      cwd,
      env: {},
      log: (s) => out.push(s),
      error: (s) => err.push(s),
    });
    expect(code).toBe(1);
    expect(err[0]).toContain("does not support `freeweave logs`");
  });

  it("reads and sorts logs via the Render adapter", async () => {
    const calls: string[] = [];
    const render = createRenderAdapter({
      fetch: async (url) => {
        calls.push(String(url));
        const body = {
          logs: [
            { timestamp: "2026-12-22T11:59:00Z", message: "boom", labels: [{ name: "level", value: "error" }] },
            { timestamp: "2026-12-22T11:58:00Z", message: "started", labels: [{ name: "level", value: "info" }] },
          ],
        };
        return {
          ok: true,
          status: 200,
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      },
    });
    const code = await logsCommand(["api", "--since", "10m"], {
      adapters: [render],
      store,
      cwd,
      env: {},
      now: () => new Date("2026-12-22T12:00:00.000Z"),
      log: (s) => out.push(s),
      error: (s) => err.push(s),
    });
    expect(code).toBe(0);
    expect(calls[0]).toContain("/logs?");
    expect(calls[0]).toContain("ownerId=own-1");
    expect(calls[0]).toContain("resource=srv-1");
    expect(out).toEqual([
      "2026-12-22T11:58:00Z INFO  started",
      "2026-12-22T11:59:00Z ERROR boom",
    ]);
  });
});

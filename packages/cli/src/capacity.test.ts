import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type ProviderAdapter } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { capacityCommand } from "./capacity.js";
import { MemoryStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";
import { collectSnapshots } from "./status.js";

const dbMeta: AdapterMeta = {
  id: "neon",
  displayName: "Neon",
  network: "neon",
  layers: ["database"],
  engines: ["postgres"],
  regions: ["us-east"],
  quotas: [
    { key: "projects", unit: "count", period: "none", limit: 100, layers: ["database"], perComponent: 1 },
    { key: "storageMB", unit: "MB", period: "none", limit: 20_000, layers: ["database"] },
  ],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-01" },
  usageApi: "official",
};

const STACK = `project: shop
usage: personal
components:
  db:
    layer: database
    engine: postgres
`;

function makeWorkspace() {
  const cwd = mkdtempSync(join(tmpdir(), "fw-cap-"));
  writeFileSync(join(cwd, "stack.yaml"), STACK);
  saveState(cwd, { ...loadState(cwd), tosAcceptedAt: "2026-12-01T00:00:00Z", accounts: { neon: "u-1" } });
  return cwd;
}

describe("capacityCommand --live failure handling", () => {
  it("shows ? instead of 0 / limit and avoids claiming offline mode when live usage fails", async () => {
    const cwd = makeWorkspace();
    const store = new MemoryStore();
    await store.set("neon", "bad-token");
    const failing: ProviderAdapter = {
      ...createStubAdapter(dbMeta),
      implemented: { verify: true, quota: true, deploy: ["database"] },
      quota: async () => {
        throw new Error("HTTP 401 unauthorized");
      },
    };
    const out: string[] = [];
    const err: string[] = [];
    const code = await capacityCommand(["--live"], {
      adapters: [failing],
      store,
      cwd,
      env: {},
      log: (s) => out.push(s),
      error: (s) => err.push(s),
    });
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(err.join("\n")).toContain("neon: HTTP 401 unauthorized");
    expect(text).toContain("? / 100 count");
    expect(text).toContain("? / 20,000 MB");
    expect(text).not.toContain("0 / 20,000 MB");
    expect(text).not.toContain("Offline mode");
    expect(text).toContain("Live usage could not be read");
  });

  it("shows em-dash rather than 0 / limit for unmeasured caps in offline mode", async () => {
    const cwd = makeWorkspace();
    const adapter: ProviderAdapter = {
      ...createStubAdapter(dbMeta),
      implemented: { verify: true, quota: true, deploy: ["database"] },
    };
    const out: string[] = [];
    const code = await capacityCommand([], { adapters: [adapter], store: new MemoryStore(), cwd, env: {}, log: (s) => out.push(s) });
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("— / 20,000 MB");
    expect(text).not.toContain("0 / 20,000 MB");
    expect(text).toContain("Offline mode");
  });
});

describe("collectSnapshots failure tracking", () => {
  it("marks providers whose quota() returned empty usages with warnings as failed", async () => {
    const cwd = makeWorkspace();
    const store = new MemoryStore();
    await store.set("neon", "tok");
    const state = loadState(cwd);
    const emptyWarn: ProviderAdapter = {
      ...createStubAdapter(dbMeta),
      implemented: { verify: true, quota: true, deploy: ["database"] },
      quota: async () => ({
        provider: "neon",
        takenAt: "2026-12-26T00:00:00Z",
        confidence: "official",
        usages: [],
        warnings: ["permission denied"],
      }),
    };
    const live = await collectSnapshots(state, [emptyWarn], store, {});
    expect(live.failed.has("neon")).toBe(true);
    expect(live.unavailable.has("neon")).toBe(true);
  });
});

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type ProviderAdapter } from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import { healthCommand } from "./health.js";
import { MemoryStore } from "./secrets.js";
import { saveState } from "./state.js";

const meta: AdapterMeta = {
  id: "render",
  displayName: "Render",
  network: "render",
  layers: ["backend"],
  runtimes: ["node"],
  regions: ["us-west"],
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-01" },
  usageApi: "official",
};

describe("freeweave health", () => {
  let cwd: string;
  let store: MemoryStore;
  let out: string[];
  let err: string[];

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "fw-health-"));
    store = new MemoryStore();
    out = [];
    err = [];
    writeFileSync(join(cwd, "stack.yaml"), `project: shop\nusage: personal\ncomponents:\n  api: { layer: backend, runtime: node }\n`);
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

  it("passes when resources exist and public https endpoints respond < 500", async () => {
    const adapter: ProviderAdapter = { ...createStubAdapter(meta), exists: async () => true };
    const code = await healthCommand([], {
      adapters: [adapter],
      store,
      cwd,
      env: {},
      fetch: (async () => ({ status: 200 })) as unknown as typeof fetch,
      log: (s) => out.push(s),
      error: (s) => err.push(s),
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("HTTP 200");
  });

  it("exits 1 when an endpoint returns 500", async () => {
    const adapter: ProviderAdapter = { ...createStubAdapter(meta), exists: async () => true };
    const code = await healthCommand([], {
      adapters: [adapter],
      store,
      cwd,
      env: {},
      fetch: (async () => ({ status: 503 })) as unknown as typeof fetch,
      log: (s) => out.push(s),
      error: (s) => err.push(s),
    });
    expect(code).toBe(1);
    expect(out.join("\n")).toContain("✗ HTTP 503");
  });

  it("skips HTTP probes with --no-probe", async () => {
    let probed = false;
    const adapter: ProviderAdapter = { ...createStubAdapter(meta), exists: async () => true };
    const code = await healthCommand(["--no-probe"], {
      adapters: [adapter],
      store,
      cwd,
      env: {},
      fetch: (async () => {
        probed = true;
        return { status: 500 };
      }) as unknown as typeof fetch,
      log: (s) => out.push(s),
      error: (s) => err.push(s),
    });
    expect(code).toBe(0);
    expect(probed).toBe(false);
  });
});

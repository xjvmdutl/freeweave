import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type Layer, type ProviderAdapter } from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import { relocateCommand } from "./relocate.js";
import { MemoryStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";

const meta = (id: string, displayName: string, limit: number): AdapterMeta => ({
  id,
  displayName,
  network: id,
  layers: ["database"],
  engines: ["postgres"],
  regions: ["global-edge"],
  quotas: [{ key: "activeProjects", unit: "count", period: "none", limit, layers: ["database"], perComponent: 1 }],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: true, reviewedAt: "2026-12-04" },
  usageApi: "official",
});

function adapters(neonUsed: number) {
  const quotaCalls: string[] = [];
  const make = (m: AdapterMeta, used: number): ProviderAdapter => ({
    ...createStubAdapter(m),
    implemented: { verify: true, quota: true, deploy: ["database"] },
    quota: async (cred) => {
      quotaCalls.push(cred.provider);
      return { provider: m.id, takenAt: "2026-12-04T00:00:00Z", confidence: "official", usages: [{ key: "activeProjects", used, limit: 1 }] };
    },
  });
  return { list: [make(meta("supabase", "Supabase", 2), 1), make(meta("neon", "Neon", 1), neonUsed)], quotaCalls };
}

const STACK = `project: demo
usage: personal
components:
  api:
    layer: backend
    runtime: node-edge
    env:
      DATABASE_URL: \${db.url}
  db:
    layer: database
    engine: postgres
`;

describe("relocate", () => {
  let cwd: string;
  let out: string[];
  const env = { FREEWEAVE_SUPABASE_TOKEN: "t1", FREEWEAVE_NEON_TOKEN: "t2" };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "fw-reloc-"));
    writeFileSync(join(cwd, "stack.yaml"), STACK);
    out = [];
    const rec = (provider: string, layer: Layer) => ({ provider, layer, resourceId: "r1", outputs: {}, at: "2026-12-01T00:00:00Z" });
    saveState(cwd, {
      ...loadState(cwd),
      tosAcceptedAt: "2026-12-01T00:00:00Z",
      accounts: { supabase: "a1", neon: "a2" },
      resources: { db: rec("supabase", "database"), api: rec("cloudflare", "backend") },
    });
  });

  const run = (args: string[], neonUsed = 0) => {
    const { list, quotaCalls } = adapters(neonUsed);
    const deps = { adapters: list, store: new MemoryStore(), cwd, env, now: new Date("2026-12-04T00:00:00Z"), log: (s: string) => out.push(s), error: (s: string) => out.push(s) };
    return { code: relocateCommand(args, deps), quotaCalls };
  };

  it("prints the plan from the target's live usage and changes nothing", async () => {
    const before = JSON.stringify(loadState(cwd));
    const { code, quotaCalls } = run(["db", "--to", "neon"]);
    expect(await code).toBe(0);
    expect(quotaCalls).toEqual(["neon"]);
    const text = out.join("\n");
    expect(text).toContain("Relocate db (database): Supabase → Neon");
    expect(text).toMatch(/2\. make Supabase read-only, copy with pg_dump → pg_restore/);
    expect(text).toContain("3. redeploy api with the new outputs");
    expect(text).toContain('Approval: you will type "db"');
    expect(text).toContain("Dry run: nothing changed.");
    expect(JSON.stringify(loadState(cwd))).toBe(before);
  });

  it("exits 2 and lists blockers when the target is full", async () => {
    const { code } = run(["db", "--to", "neon"], 1);
    expect(await code).toBe(2);
    expect(out.join("\n")).toContain("✗ not enough Neon free-tier quota left (activeProjects 2/1) [quota]");
  });

  it("skips usage calls with --offline and refuses to run moves yet", async () => {
    const offline = run(["db", "--to", "neon", "--offline"]);
    expect(await offline.code).toBe(0);
    expect(offline.quotaCalls).toEqual([]);
    expect(out.join("\n")).toContain("Neon usage not checked (run without --offline)");

    expect(await run(["db", "--to", "neon", "--apply"]).code).toBe(1);
    expect(await run(["db"]).code).toBe(1);
    expect(out.at(-1)).toMatch(/^Usage: freeweave relocate/);
  });
});

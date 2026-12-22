import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type Layer, type ProviderAdapter } from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import { downCommand } from "./down.js";
import { MemoryStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";
import { secretKey } from "./up.js";

const meta = (id: string, layers: Layer[]): AdapterMeta => ({
  id,
  displayName: id,
  network: id,
  layers,
  runtimes: ["node-edge"],
  engines: ["postgres"],
  regions: ["global-edge"],
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-04" },
  usageApi: "official",
});

function adapters(failOn?: string) {
  const deleted: string[] = [];
  const make = (id: string, layers: Layer[]): ProviderAdapter => ({
    ...createStubAdapter(meta(id, layers)),
    implemented: { verify: true, quota: false, deploy: layers },
    destroy: async (r) => {
      if (r.resourceId === failOn) throw new Error("boom");
      deleted.push(`${id}:${r.layer}:${r.resourceId}`);
    },
  });
  return { list: [make("pg", ["database"]), make("edge", ["backend"])], deleted };
}

const STACK = `project: demo
usage: personal
components:
  api: { layer: backend, runtime: node-edge, env: { DATABASE_URL: "\${db.url}" } }
  db: { layer: database, engine: postgres }
`;

describe("down", () => {
  let cwd: string;
  let store: MemoryStore;
  let out: string[];
  const env = { FREEWEAVE_PG_TOKEN: "t1", FREEWEAVE_EDGE_TOKEN: "t2" };

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "fw-down-"));
    writeFileSync(join(cwd, "stack.yaml"), STACK);
    store = new MemoryStore();
    await store.set(secretKey("demo", "db"), JSON.stringify({ url: "postgres://u:pw@h/db" }));
    out = [];
    saveState(cwd, {
      ...loadState(cwd),
      accounts: { pg: "a1", edge: "a2" },
      resources: {
        db: { provider: "pg", layer: "database", resourceId: "pg-1", outputs: {}, at: "x" },
        api: { provider: "edge", layer: "backend", resourceId: "w-1", outputs: {}, at: "x" },
      },
    });
  });

  const run = (args: string[], a = adapters(), ask?: (q: string) => Promise<string>) =>
    downCommand(args, { adapters: a.list, store, cwd, env, ask, log: (m) => out.push(m), error: (m) => out.push(m) });

  it("deletes dependents first, clears state and keychain secrets", async () => {
    const a = adapters();
    expect(await run([], a, async () => "demo")).toBe(0);
    expect(a.deleted).toEqual(["edge:backend:w-1", "pg:database:pg-1"]);
    expect(loadState(cwd).resources).toEqual({});
    expect(await store.get(secretKey("demo", "db"))).toBeNull();
  });

  it("needs the project name typed to delete data", async () => {
    const a = adapters();
    expect(await run([], a, async () => "yes")).toBe(1);
    expect(a.deleted).toEqual([]);
  });

  it("needs --delete-data with --yes when data would go", async () => {
    const a = adapters();
    expect(await run(["--yes"], a)).toBe(1);
    expect(out.at(-1)).toMatch(/--delete-data/);
    expect(await run(["--yes", "--delete-data"], a)).toBe(0);
    expect(a.deleted).toHaveLength(2);
  });

  it("--keep-data deletes code only and asks a plain yes", async () => {
    const a = adapters();
    expect(await run(["--keep-data"], a, async () => "y")).toBe(0);
    expect(a.deleted).toEqual(["edge:backend:w-1"]);
    expect(Object.keys(loadState(cwd).resources)).toEqual(["db"]);
  });

  it("keeps adopted resources unless --include-adopted, then confirms them like data", async () => {
    const st = loadState(cwd);
    st.resources.api = { ...st.resources.api!, adopted: true };
    saveState(cwd, st);
    const a = adapters();
    expect(await run(["--keep-data"], a, async () => "y")).toBe(0);
    expect(a.deleted).toEqual([]);
    expect(out.join("\n")).toMatch(/api: adopted, not created by FreeWeave/);

    expect(await run(["api", "--include-adopted", "--yes"], a)).toBe(1);
    expect(out.at(-1)).toMatch(/adopted resources/);
    expect(await run(["api", "--include-adopted"], a, async () => "y")).toBe(1);
    expect(a.deleted).toEqual([]);
    expect(await run(["api", "--include-adopted"], a, async () => "demo")).toBe(0);
    expect(out.join("\n")).toMatch(/Adopted, not created by FreeWeave: api/);
    expect(a.deleted).toEqual(["edge:backend:w-1"]);
  });

  it("warns when something kept still uses a deleted component", async () => {
    await run(["db", "--yes", "--delete-data"]);
    expect(out.join("\n")).toMatch(/api still use db and will break/);
  });

  it("stops at the first failure and keeps the rest in state", async () => {
    const a = adapters("w-1");
    expect(await run(["--yes", "--delete-data"], a)).toBe(1);
    expect(a.deleted).toEqual([]);
    expect(Object.keys(loadState(cwd).resources).sort()).toEqual(["api", "db"]);
  });

  describe("a resource already deleted at the provider", () => {
    /** destroy() fails with a 404 for `gone`; exists() says whether it is there; verify() names `account`. */
    function withExists(gone: Set<string>, opts: { account?: string; failOn?: string } = {}) {
      const a = adapters(opts.failOn);
      a.list = a.list.map((ad) => ({
        ...ad,
        verify: async () => ({ provider: ad.meta.id, accountId: opts.account ?? (ad.meta.id === "pg" ? "a1" : "a2") }),
        exists: async (r) => !gone.has(r.resourceId),
        destroy: async (r, c) => {
          if (gone.has(r.resourceId)) throw new Error(`${ad.meta.id} API error (404): not found`);
          return ad.destroy(r, c);
        },
      }));
      return a;
    }

    it("drops the record and carries on", async () => {
      const a = withExists(new Set(["w-1"]));
      expect(await run(["--yes", "--delete-data"], a)).toBe(0);
      expect(a.deleted).toEqual(["pg:database:pg-1"]);
      expect(out.join("\n")).toContain("✓ api was already gone from edge; removed from state");
      expect(loadState(cwd).resources).toEqual({});
    });

    it("still stops when the token is for another account", async () => {
      const a = withExists(new Set(["w-1"]), { account: "someone-else" });
      expect(await run(["--yes", "--delete-data"], a)).toBe(1);
      expect(out.join("\n")).toContain("✗ api: edge API error (404): not found");
      expect(Object.keys(loadState(cwd).resources).sort()).toEqual(["api", "db"]);
    });

    it("still stops when it exists and destroy failed for another reason", async () => {
      const a = withExists(new Set(), { failOn: "w-1" });
      expect(await run(["--yes", "--delete-data"], a)).toBe(1);
      expect(out.join("\n")).toContain("✗ api: boom");
      expect(Object.keys(loadState(cwd).resources).sort()).toEqual(["api", "db"]);
    });

    it("still stops when the adapter can't check", async () => {
      const a = adapters("w-1");
      expect(await run(["--yes", "--delete-data"], a)).toBe(1);
      expect(Object.keys(loadState(cwd).resources).sort()).toEqual(["api", "db"]);
    });
  });

  it("refuses when not interactive and no --yes", async () => {
    expect(await run([])).toBe(1);
    expect(out.at(-1)).toMatch(/Not interactive/);
  });

  it("refuses another project's state and deletes nothing", async () => {
    saveState(cwd, { ...loadState(cwd), project: "other" });
    const a = adapters();
    expect(await run(["--yes", "--delete-data"], a)).toBe(1);
    expect(out.at(-1)).toMatch(/belongs to project other, not demo/);
    expect(a.deleted).toEqual([]);
  });

  it("names deployed components that aren't in the stack file any more", async () => {
    const st = loadState(cwd);
    st.resources.cache = { provider: "pg", layer: "database", resourceId: "pg-2", outputs: {}, at: "x" };
    saveState(cwd, st);
    expect(await run(["--yes", "--delete-data"])).toBe(0);
    expect(out.join("\n")).toMatch(/Not in stack\.yaml any more, deleted too: cache/);
  });

  it("frees the directory for another project once everything is deleted", async () => {
    saveState(cwd, { ...loadState(cwd), project: "demo" });
    expect(await run(["api", "--yes"])).toBe(0);
    expect(loadState(cwd).project).toBe("demo");
    expect(await run(["--yes", "--delete-data"])).toBe(0);
    expect(loadState(cwd).project).toBeNull();
  });
});

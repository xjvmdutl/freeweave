import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type Layer, type ProviderAdapter } from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import { checkResources, renderResources } from "./existence.js";
import { MemoryStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";
import { secretKey, upCommand } from "./up.js";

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

/** What the fake providers hold, and how they answer `exists`. */
interface World {
  live: Set<string>;
  /** Account each provider's token belongs to. */
  account: Record<string, string>;
  /** Make exists() throw for this provider, as a permission error would. */
  broken?: string;
  deployed: string[];
  asked: string[];
  /** Databases created so far, so every new one gets a new id. */
  created: number;
}

function adapters(w: World) {
  const common = (id: string): Pick<ProviderAdapter, "verify" | "exists"> => ({
    verify: async () => ({ provider: id, accountId: w.account[id]! }),
    exists: async (r) => {
      w.asked.push(r.resourceId);
      if (w.broken === id) throw new Error(`${id} API error (403): forbidden`);
      return w.live.has(r.resourceId);
    },
  });
  const pg: ProviderAdapter = {
    ...createStubAdapter(meta("pg", ["database"])),
    ...common("pg"),
    implemented: { verify: true, quota: false, deploy: ["database"] },
    deploy: async (input) => {
      const id = `pg-${++w.created}`;
      w.live.add(id);
      w.deployed.push(`${input.component}=${id}`);
      return { resourceId: id, outputs: { host: "h" }, secrets: { url: `postgres://u:pw@h/${id}` } };
    },
  };
  const edge: ProviderAdapter = {
    ...createStubAdapter(meta("edge", ["backend"])),
    ...common("edge"),
    implemented: { verify: true, quota: false, deploy: ["backend"] },
    deploy: async (input) => {
      w.live.add("w-1");
      w.deployed.push(`${input.component}→${input.env.DATABASE_URL}`);
      return { resourceId: "w-1", outputs: { url: "https://api.example" }, secrets: {} };
    },
  };
  return [pg, edge];
}

const STACK = `project: demo
usage: personal
components:
  api:
    layer: backend
    runtime: node-edge
    main: ./dist/index.js
    env:
      DATABASE_URL: \${db.url}
  db:
    layer: database
    engine: postgres
`;

describe("up checks that deployed resources still exist", () => {
  let cwd: string;
  let store: MemoryStore;
  let out: string[];
  let w: World;
  const env = { FREEWEAVE_PG_TOKEN: "t1", FREEWEAVE_EDGE_TOKEN: "t2" };

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "fw-exists-"));
    writeFileSync(join(cwd, "stack.yaml"), STACK);
    mkdirSync(join(cwd, "dist"));
    writeFileSync(join(cwd, "dist", "index.js"), "export default {}");
    store = new MemoryStore();
    saveState(cwd, { ...loadState(cwd), tosAcceptedAt: "2026-12-04T00:00:00Z", accounts: { pg: "a1", edge: "a2" } });
    w = { live: new Set(), account: { pg: "a1", edge: "a2" }, deployed: [], asked: [], created: 0 };
    out = [];
    expect(await run(["--yes"])).toBe(0);
    expect(w.deployed).toEqual(["db=pg-1", "api→postgres://u:pw@h/pg-1"]);
    w.deployed = [];
    w.asked = [];
    out = [];
  });

  const run = (args: string[]) =>
    upCommand(args, { adapters: adapters(w), store, cwd, env, log: (m) => out.push(m), error: (m) => out.push(m) });

  it("changes nothing while everything is there", async () => {
    expect(await run(["--yes"])).toBe(0);
    expect(w.asked.sort()).toEqual(["pg-1", "w-1"]);
    expect(w.deployed).toEqual([]);
  });

  it("stops before touching anything when a database was deleted at its provider", async () => {
    w.live.delete("pg-1");
    expect(await run(["--yes"])).toBe(1);
    expect(w.deployed).toEqual([]);
    const text = out.join("\n");
    expect(text).toMatch(/✗ db: database pg-1 no longer exists on pg/);
    expect(text).toContain("freeweave up --recreate db");
    expect(loadState(cwd).resources.db?.resourceId).toBe("pg-1");
  });

  it("with --recreate, makes an empty database and rewires the code to it", async () => {
    w.live.delete("pg-1");
    expect(await run(["--yes", "--recreate", "db"])).toBe(0);
    expect(w.deployed).toEqual(["db=pg-2", "api→postgres://u:pw@h/pg-2"]);
    expect(loadState(cwd).resources.db?.resourceId).toBe("pg-2");
    expect(JSON.parse((await store.get(secretKey("demo", "db")))!).url).toContain("pg-2");
    expect(out.join("\n")).toMatch(/db\s+pg\s+create\s+deleted on pg: the new one starts EMPTY/);
  });

  it("deploys code that was deleted again without being asked", async () => {
    w.live.delete("w-1");
    expect(await run(["--yes"])).toBe(0);
    expect(w.deployed).toEqual(["api→postgres://u:pw@h/pg-1"]);
    expect(out.join("\n")).toMatch(/api\s+edge\s+create\s+deleted on edge\n/);
  });

  it("doesn't call a resource deleted when the token belongs to another account", async () => {
    w.live.delete("pg-1");
    w.account.pg = "someone-else";
    expect(await run(["--yes"])).toBe(0);
    expect(w.deployed).toEqual([]);
    expect(out.join("\n")).toContain("db: couldn't check that it still exists on pg: the token is for account someone-else, not a1");
    expect(await run(["--yes", "--recreate", "db"])).toBe(1);
    expect(out.at(-1)).toMatch(/--recreate db: couldn't confirm that it is gone/);
  });

  it("doesn't call a resource deleted when the provider answers with an error", async () => {
    w.broken = "edge";
    expect(await run(["--yes"])).toBe(0);
    expect(w.deployed).toEqual([]);
    expect(out.join("\n")).toContain("api: couldn't check that it still exists on edge: edge API error (403): forbidden");
  });

  it("refuses --recreate for something that still exists, or with --offline", async () => {
    expect(await run(["--yes", "--recreate", "db"])).toBe(1);
    expect(out.at(-1)).toMatch(/--recreate db: it still exists on pg, so there is nothing to recreate/);
    expect(await run(["--yes", "--recreate", "nope"])).toBe(1);
    expect(out.at(-1)).toMatch(/no deployed component of that name/);
    expect(await run(["--yes", "--offline", "--recreate", "db"])).toBe(1);
    expect(w.deployed).toEqual([]);
  });

  it("asks nothing with --offline", async () => {
    w.live.delete("pg-1");
    expect(await run(["--yes", "--offline"])).toBe(0);
    expect(w.asked).toEqual([]);
  });
});

describe("checkResources", () => {
  it("reports adapters that can't check, and lists every resource for status", async () => {
    const plain: ProviderAdapter = { ...createStubAdapter(meta("old", ["frontend"])) };
    const state = {
      ...loadState(mkdtempSync(join(tmpdir(), "fw-exists-"))),
      accounts: { old: "a" },
      resources: { web: { provider: "old", layer: "frontend" as const, resourceId: "site-1", outputs: {}, at: "x" } },
    };
    const checks = await checkResources(state, [plain], new MemoryStore(), {});
    expect(checks).toEqual([expect.objectContaining({ component: "web", status: "unsupported" })]);
    expect(renderResources(checks)).toMatch(/web\s+old\s+frontend\s+site-1\s+not checked: the old adapter can't check yet/);
  });
});

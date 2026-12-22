import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, parseStack, type AdapterMeta, type DiscoveredResource, type Layer, type ProviderAdapter } from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import { adoptCommand, componentNameFor, parsePicks, type Found } from "./adopt.js";
import { MemoryStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";
import { secretKey } from "./up.js";

const meta = (id: string, layers: Layer[], commercialAllowed = true): AdapterMeta => ({
  id,
  displayName: id.toUpperCase(),
  network: id,
  layers,
  runtimes: ["node"],
  engines: ["postgres"],
  regions: ["us"],
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed, intentClause: false, reviewedAt: "2026-12-04" },
  usageApi: "official",
});

const pgDb: DiscoveredResource = {
  resourceId: "old-fog-1",
  name: "shop-db",
  layer: "database",
  outputs: { projectId: "old-fog-1" },
  meta: { engine: "postgres" },
  secretOutputs: [{ key: "url", hint: "connection string" }],
};
const edgeApi: DiscoveredResource = { resourceId: "shop-api", name: "shop-api", layer: "backend", outputs: { url: "https://shop-api.example.dev" }, meta: { runtime: "node" } };

function adapters(opts: { commercial?: boolean; fail?: boolean } = {}) {
  const calls: string[] = [];
  const make = (id: string, layers: Layer[], found: DiscoveredResource[], commercialAllowed = true): ProviderAdapter => ({
    ...createStubAdapter(meta(id, layers, commercialAllowed)),
    deploy: async () => {
      calls.push(`${id}:deploy`);
      throw new Error("adopt must not deploy");
    },
    destroy: async () => {
      calls.push(`${id}:destroy`);
    },
    discover: async (cred) => {
      calls.push(`${id}:discover:${cred.token}`);
      if (opts.fail && id === "edge") throw new Error("token refused");
      return { resources: found, warnings: [] };
    },
  });
  return { list: [make("pg", ["database"], [pgDb], opts.commercial ?? true), make("edge", ["backend", "frontend"], [edgeApi])], calls };
}

describe("componentNameFor", () => {
  it("drops the project prefix and keeps a usable name", () => {
    expect(componentNameFor("shop-db", "shop", "database")).toBe("db");
    expect(componentNameFor("My App!", "shop", "frontend")).toBe("my-app");
    expect(componentNameFor("123", "shop", "database")).toBe("database");
    expect(componentNameFor("constructor", "shop", "backend")).toBe("backend");
  });
});

describe("parsePicks", () => {
  const found: Found[] = [
    { ...pgDb, n: 1, provider: "pg" },
    { ...edgeApi, n: 2, provider: "edge" },
  ];
  it("takes numbers or provider:id, each with an optional =component", () => {
    const { picks, problems } = parsePicks("1=db, edge:shop-api", found);
    expect(problems).toEqual([]);
    expect(picks.map((p) => [p.found.resourceId, p.component])).toEqual([
      ["old-fog-1", "db"],
      ["shop-api", undefined],
    ]);
    expect(parsePicks("9,pg:nope", found).problems).toHaveLength(2);
  });
});

describe("adopt", () => {
  let cwd: string;
  let store: MemoryStore;
  let out: string[];
  let err: string[];
  const env = { FREEWEAVE_PG_TOKEN: "t-pg", FREEWEAVE_EDGE_TOKEN: "t-edge" };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "fw-adopt-"));
    store = new MemoryStore();
    out = [];
    err = [];
    saveState(cwd, { ...loadState(cwd), tosAcceptedAt: "2026-12-01T00:00:00Z", accounts: { pg: "a1", edge: "a2" } });
  });
  const deps = (list: ProviderAdapter[], extra: Partial<Parameters<typeof adoptCommand>[1]> = {}) => ({
    adapters: list,
    store,
    cwd,
    env,
    log: (s: string) => out.push(s),
    error: (s: string) => err.push(s),
    now: () => new Date("2026-12-23T00:00:00Z"),
    ...extra,
  });

  it("lists what exists and changes nothing without --select", async () => {
    const { list, calls } = adapters();
    expect(await adoptCommand([], deps(list))).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/1\s+pg\s+database\s+shop-db\s+old-fog-1/);
    expect(text).toMatch(/2\s+edge\s+backend\s+shop-api/);
    expect(text).toMatch(/--select/);
    expect(calls).toEqual(["pg:discover:t-pg", "edge:discover:t-edge"]);
    expect(existsSync(join(cwd, "stack.yaml"))).toBe(false);
    expect(loadState(cwd).resources).toEqual({});
  });

  it("is a dry run without --write", async () => {
    const { list } = adapters();
    expect(await adoptCommand(["--select", "1=db,2=api", "--project", "shop"], deps(list))).toBe(0);
    expect(out.join("\n")).toMatch(/Dry run: nothing written/);
    expect(existsSync(join(cwd, "stack.yaml"))).toBe(false);
    expect(loadState(cwd).resources).toEqual({});
  });

  it("writes a pinned stack.yaml and adopted records, and keeps the connection string in the keychain", async () => {
    const { list, calls } = adapters();
    const askSecret = async () => "postgresql://u:pw@host/db";
    expect(await adoptCommand(["--select", "1=db,2=api", "--project", "shop", "--write"], deps(list, { askSecret }))).toBe(0);
    const stack = parseStack(readFileSync(join(cwd, "stack.yaml"), "utf8"));
    expect(stack.project).toBe("shop");
    expect(stack.components.db).toMatchObject({ layer: "database", engine: "postgres", pin: "pg" });
    expect(stack.components.api).toMatchObject({ layer: "backend", runtime: "node", pin: "edge" });
    const state = loadState(cwd);
    expect(state.project).toBe("shop");
    expect(state.resources.db).toEqual({ provider: "pg", layer: "database", resourceId: "old-fog-1", outputs: { projectId: "old-fog-1" }, at: "2026-12-23T00:00:00.000Z", adopted: true });
    expect(state.resources.api?.adopted).toBe(true);
    expect(JSON.parse((await store.get(secretKey("shop", "db")))!)).toEqual({ url: "postgresql://u:pw@host/db" });
    expect(readFileSync(join(cwd, ".freeweave", "state.json"), "utf8")).not.toContain("pw@host");
    expect(calls.filter((c) => !c.includes(":discover:"))).toEqual([]);
  });

  it("adds to an existing stack.yaml, keeping its comments, and pins existing components", async () => {
    writeFileSync(join(cwd, "stack.yaml"), "project: shop\nusage: personal # keep me\ncomponents:\n  db:\n    layer: database\n    engine: postgres\n");
    const { list } = adapters();
    expect(await adoptCommand(["--select", "1=db,2", "--write"], deps(list))).toBe(0);
    const text = readFileSync(join(cwd, "stack.yaml"), "utf8");
    expect(text).toContain("# keep me");
    const stack = parseStack(text);
    expect(stack.components.db?.pin).toBe("pg");
    expect(stack.components.api).toMatchObject({ layer: "backend", pin: "edge" });
    // No terminal: the connection string is left for later, with the way to enter it.
    expect(out.join("\n")).toMatch(/db needs url .*run adopt again in a terminal/);
  });

  it("refuses conflicts and writes nothing", async () => {
    writeFileSync(join(cwd, "stack.yaml"), "project: shop\nusage: personal\ncomponents:\n  db:\n    layer: backend\n");
    const { list } = adapters();
    expect(await adoptCommand(["--select", "1=db", "--write"], deps(list))).toBe(1);
    expect(err.join("\n")).toMatch(/db is a backend in stack.yaml, this is a database/);
    expect(loadState(cwd).resources).toEqual({});
  });

  it("refuses a non-commercial free plan for usage: commercial", async () => {
    writeFileSync(join(cwd, "stack.yaml"), "project: shop\nusage: commercial\ncomponents:\n  web:\n    layer: frontend\n");
    const { list } = adapters({ commercial: false });
    expect(await adoptCommand(["--select", "1=db", "--write"], deps(list))).toBe(1);
    expect(err.join("\n")).toMatch(/doesn't allow commercial use/);
  });

  it("refuses another project's state", async () => {
    saveState(cwd, { ...loadState(cwd), project: "other", resources: { x: { provider: "pg", layer: "database", resourceId: "zzz", outputs: {}, at: "x" } } });
    const { list } = adapters();
    expect(await adoptCommand(["--select", "1=db", "--project", "shop", "--write"], deps(list))).toBe(1);
    expect(err.join("\n")).toMatch(/belongs to project other/);
  });

  it("keeps going when one provider fails, and re-adopting the same resource is idempotent", async () => {
    const { list } = adapters({ fail: true });
    expect(await adoptCommand(["--select", "1=db", "--project", "shop", "--write"], deps(list))).toBe(0);
    expect(out.join("\n")).toMatch(/- EDGE: token refused/);
    out = [];
    expect(await adoptCommand(["--select", "1", "--write"], deps(list))).toBe(0);
    expect(out.join("\n")).toMatch(/recorded as db/);
    expect(Object.keys(loadState(cwd).resources)).toEqual(["db"]);
  });

  it("asks which to adopt and their names in a terminal", async () => {
    const answers = ["2", "backend-api"];
    const { list } = adapters();
    const ask = async () => answers.shift() ?? "";
    expect(await adoptCommand(["--project", "shop", "--write"], deps(list, { ask }))).toBe(0);
    expect(Object.keys(loadState(cwd).resources)).toEqual(["backend-api"]);
  });
});

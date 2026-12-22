import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { createStubAdapter, type AdapterMeta, type Layer, type ProviderAdapter } from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import { createDashboard } from "./dashboard/api.js";
import { downCommand } from "./down.js";
import { graphCommand } from "./graph/command.js";
import { MemoryStore } from "./secrets.js";
import { secretsCommand } from "./secretscmd.js";
import { loadState, saveState, statePath } from "./state.js";
import { secretKey, upCommand } from "./up.js";
import { userSecretKey } from "./userenv.js";

const meta = (id: string, layers: Layer[]): AdapterMeta => ({
  id,
  displayName: id,
  network: id,
  layers,
  runtimes: ["node-edge"],
  engines: ["postgres"],
  regions: ["global-edge"],
  customDomains: ["frontend", "backend"],
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-23" },
  usageApi: "official",
});

const STACK_YAML = `project: shop
usage: commercial
components:
  db:
    layer: database
    engine: postgres
  api:
    layer: backend
    runtime: node-edge
    main: ./dist/index.js
    env:
      DATABASE_URL: \${db.url}
      API_KEY: \${env.API_KEY}
      SHARED_KEY: \${env.SHARED_KEY}
      MODE: prod
environments:
  staging:
    usage: personal
    components:
      api:
        env:
          MODE: staging
`;

describe("environments (--env)", () => {
  let cwd: string;
  let store: MemoryStore;
  const env = { FREEWEAVE_PG_TOKEN: "t-pg", FREEWEAVE_EDGE_TOKEN: "t-edge" };

  function makeAdapters() {
    const deployed: { component: string; resourceName: string; env: Record<string, string> }[] = [];
    const destroyed: string[] = [];
    const pg: ProviderAdapter = {
      ...createStubAdapter(meta("pg", ["database"])),
      implemented: { verify: true, quota: false, deploy: ["database"] },
      deploy: async (input) => {
        deployed.push({ component: input.component, resourceName: input.resourceName, env: input.env });
        return {
          resourceId: `pg-${input.resourceName}`,
          outputs: { host: `${input.resourceName}.pg.local` },
          secrets: { url: `postgres://u:pw@${input.resourceName}.pg.local/db` },
        };
      },
      destroy: async (r) => {
        destroyed.push(r.resourceId);
      },
    };
    const edge: ProviderAdapter = {
      ...createStubAdapter(meta("edge", ["backend"])),
      implemented: { verify: true, quota: false, deploy: ["backend"] },
      deploy: async (input) => {
        await input.readFile("./dist/index.js");
        deployed.push({ component: input.component, resourceName: input.resourceName, env: input.env });
        return { resourceId: `w-${input.resourceName}`, outputs: { url: `https://${input.resourceName}.edge.example` }, secrets: {} };
      },
      destroy: async (r) => {
        destroyed.push(r.resourceId);
      },
    };
    return { list: [pg, edge], deployed, destroyed };
  }

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "fw-env-"));
    store = new MemoryStore();
    mkdirSync(join(cwd, "dist"), { recursive: true });
    writeFileSync(join(cwd, "dist/index.js"), "export default {}");
    writeFileSync(join(cwd, "stack.yaml"), STACK_YAML);
    saveState(cwd, { ...loadState(cwd), tosAcceptedAt: "2026-12-23T00:00:00Z", accounts: { pg: "acct-pg-1", edge: "acct-edge-1" } });
  });

  it("isolates state.<env>.json while sharing accounts across environments", () => {
    const def = loadState(cwd);
    const stg = loadState(cwd, "staging");
    expect(stg.accounts).toEqual(def.accounts);
    expect(stg.tosAcceptedAt).toBe(def.tosAcceptedAt);
    expect(stg.resources).toEqual({});

    stg.project = "shop";
    stg.resources.db = { provider: "pg", layer: "database", resourceId: "pg-shop-staging-db", outputs: {}, at: "2026-12-23T00:00:00Z" };
    saveState(cwd, stg, "staging");

    expect(existsSync(statePath(cwd, "staging"))).toBe(true);
    expect(loadState(cwd).resources).toEqual({});
    expect(loadState(cwd, "staging").resources.db?.resourceId).toBe("pg-shop-staging-db");
    // Shared accounts are still in state.json only, not duplicated into state.staging.json.
    const rawStaging = JSON.parse(readFileSync(statePath(cwd, "staging"), "utf8")) as Record<string, unknown>;
    expect(rawStaging.accounts).toBeUndefined();
  });

  it("deploys default and staging independently with prefixed resource names and env-scoped secrets with shared fallback", async () => {
    const out: string[] = [];
    // Set SHARED_KEY in default (shared), API_KEY in both default and staging.
    expect(
      await secretsCommand(["set", "SHARED_KEY"], { store, cwd, env: {}, readValue: async () => "shared-val", log: () => {}, error: (m) => out.push(m) }),
    ).toBe(0);
    expect(
      await secretsCommand(["set", "API_KEY"], { store, cwd, env: {}, readValue: async () => "prod-api-key", log: () => {}, error: (m) => out.push(m) }),
    ).toBe(0);
    expect(
      await secretsCommand(["set", "API_KEY", "--env", "staging"], {
        store,
        cwd,
        env: {},
        readValue: async () => "staging-api-key",
        log: () => {},
        error: (m) => out.push(m),
      }),
    ).toBe(0);

    expect(await store.get(userSecretKey("shop", "API_KEY"))).toBe("prod-api-key");
    expect(await store.get(userSecretKey("shop", "API_KEY", "staging"))).toBe("staging-api-key");

    const a = makeAdapters();
    // Deploy default environment
    expect(await upCommand(["--yes", "--offline"], { adapters: a.list, store, cwd, env, log: () => {}, error: (m) => out.push(m) })).toBe(0);
    // Deploy staging environment
    expect(
      await upCommand(["--yes", "--offline", "--env", "staging"], { adapters: a.list, store, cwd, env, log: () => {}, error: (m) => out.push(m) }),
    ).toBe(0);

    expect(a.deployed.map((d) => d.resourceName)).toEqual(["shop-db", "shop-api", "shop-staging-db", "shop-staging-api"]);
    const prodApi = a.deployed.find((d) => d.resourceName === "shop-api")!;
    const stagingApi = a.deployed.find((d) => d.resourceName === "shop-staging-api")!;
    expect(prodApi.env).toEqual({
      DATABASE_URL: "postgres://u:pw@shop-db.pg.local/db",
      API_KEY: "prod-api-key",
      SHARED_KEY: "shared-val",
      MODE: "prod",
    });
    expect(stagingApi.env).toEqual({
      DATABASE_URL: "postgres://u:pw@shop-staging-db.pg.local/db",
      API_KEY: "staging-api-key",
      SHARED_KEY: "shared-val",
      MODE: "staging",
    });

    expect(await store.get(secretKey("shop", "db"))).toContain("shop-db.pg.local");
    expect(await store.get(secretKey("shop", "db", "staging"))).toContain("shop-staging-db.pg.local");

    // `down --env staging` requires typing "shop/staging" for data, and never touches default resources.
    const refusedLogs: string[] = [];
    expect(
      await downCommand(["--env", "staging"], {
        adapters: a.list,
        store,
        cwd,
        env,
        ask: async () => "shop", // wrong: missing /staging
        log: (m) => refusedLogs.push(m),
        error: (m) => refusedLogs.push(m),
      }),
    ).toBe(1);
    expect(a.destroyed).toEqual([]);

    expect(
      await downCommand(["--env", "staging"], {
        adapters: a.list,
        store,
        cwd,
        env,
        ask: async () => "shop/staging",
        log: () => {},
        error: (m) => out.push(m),
      }),
    ).toBe(0);
    expect(a.destroyed).toEqual(["w-shop-staging-api", "pg-shop-staging-db"]);
    expect(Object.keys(loadState(cwd).resources)).toEqual(["db", "api"]);
    expect(loadState(cwd, "staging").resources).toEqual({});
  });

  it("exports and imports an environment-scoped secrets bundle without cross-env contamination", async () => {
    await store.set("pg", "t-pg");
    await secretsCommand(["set", "SHARED_KEY"], { store, cwd, env: {}, readValue: async () => "shared-1", log: () => {}, error: () => {} });
    await secretsCommand(["set", "API_KEY", "--env", "staging"], { store, cwd, env: {}, readValue: async () => "stg-1", log: () => {}, error: () => {} });

    let exported = "";
    const passEnv = { FREEWEAVE_SECRETS_PASSPHRASE: "very-long-test-passphrase" };
    expect(
      await secretsCommand(["export", "--env", "staging"], {
        store,
        cwd,
        env: passEnv,
        cost: 10,
        stdoutIsTTY: false,
        writeStdout: (s) => (exported += s),
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);

    // Importing a staging bundle into --env prod is refused.
    const other = mkdtempSync(join(tmpdir(), "fw-env-other-"));
    writeFileSync(join(other, "stack.yaml"), STACK_YAML);
    const otherStore = new MemoryStore();
    const errs: string[] = [];
    expect(
      await secretsCommand(["import", "--env", "prod"], {
        store: otherStore,
        cwd: other,
        env: passEnv,
        readBundle: async () => exported,
        log: () => {},
        error: (m) => errs.push(m),
      }),
    ).toBe(1);
    expect(errs.join("\n")).toContain('environment "staging", not "prod"');

    // Importing into --env staging restores both staging's API_KEY and shared SHARED_KEY fallback.
    expect(
      await secretsCommand(["import", "--env", "staging"], {
        store: otherStore,
        cwd: other,
        env: passEnv,
        readBundle: async () => exported,
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    expect(await otherStore.get(userSecretKey("shop", "API_KEY", "staging"))).toBe("stg-1");
    expect(await otherStore.get(userSecretKey("shop", "SHARED_KEY"))).toBe("shared-1");
    expect(existsSync(statePath(other, "staging"))).toBe(true);
  });

  it("exposes the active environment in dashboard view, enforces project/env destroy confirmation, and writes env-scoped graph", async () => {
    const a = makeAdapters();
    await upCommand(["--yes", "--offline", "--env", "staging"], { adapters: a.list, store, cwd, env, log: () => {}, error: () => {} });

    const dash = createDashboard({ adapters: a.list, store, cwd, file: "stack.yaml", envName: "staging", port: 8081, token: "tok", env });
    const req = (method: string, url: string, body?: unknown) =>
      dash.handle({
        method,
        url,
        headers: {
          host: "127.0.0.1:8081",
          origin: "http://127.0.0.1:8081",
          "x-freeweave-token": "tok",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    const res = await req("GET", "/api/stack");
    expect(res.status).toBe(200);
    const view = JSON.parse(res.body) as { environment: string | null; usage: string; components: Record<string, { status: string }> };
    expect(view.environment).toBe("staging");
    expect(view.usage).toBe("personal");
    expect(view.components.db!.status).toBe("deployed");

    // Wrong confirmation ("shop" instead of "shop/staging") is rejected by dashboard destroy API.
    const bad = await req("POST", "/api/destroy", { component: "db", confirm: "shop" });
    expect(bad.status).toBe(400);
    expect(bad.body).toContain("shop/staging");

    // Graph writes .freeweave/graph.staging.html by default.
    const graphOut: string[] = [];
    expect(await graphCommand(["--env", "staging"], { adapters: a.list, store, cwd, env, log: (m) => graphOut.push(m), error: () => {} })).toBe(0);
    expect(existsSync(join(cwd, ".freeweave/graph.staging.html"))).toBe(true);
  });
});

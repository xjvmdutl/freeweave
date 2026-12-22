import { describe, expect, it } from "vitest";
import { apply, planDestroy, previewActions, resourceNameFor, type ResourceRecord } from "./executor.js";
import { plan } from "./planner.js";
import { stackSchema } from "./stack.js";
import { createStubAdapter } from "./stub.js";
import type { AdapterMeta, DeployInput, DeployResult, Layer, ProviderAdapter } from "./types.js";

const meta = (id: string, layers: Layer[]): AdapterMeta => ({
  id,
  displayName: id.toUpperCase(),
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

/** Fake adapter recording deploy inputs. */
function fakeAdapter(id: string, layers: Layer[], deployable: Layer[], fail?: string): ProviderAdapter & { inputs: DeployInput[] } {
  const inputs: DeployInput[] = [];
  return {
    ...createStubAdapter(meta(id, layers)),
    implemented: { verify: true, quota: false, deploy: deployable },
    inputs,
    deploy: async (input): Promise<DeployResult> => {
      inputs.push(input);
      if (input.component === fail) throw new Error("boom");
      if (input.spec.layer === "database") {
        return { resourceId: `${id}-db-1`, outputs: { host: "db.example" }, secrets: { url: "postgres://u:pw@db.example/app" } };
      }
      return { resourceId: `${id}-${input.component}`, outputs: { url: `https://${input.resourceName}.example` }, secrets: {} };
    },
  };
}

const stack = stackSchema.parse({
  project: "My App",
  usage: "personal",
  components: {
    web: { layer: "frontend", env: { API_URL: "${api.url}" } },
    api: { layer: "backend", runtime: "node-edge", env: { DATABASE_URL: "${db.url}", DB_HOST: "${db.host}" } },
    db: { layer: "database", engine: "postgres" },
  },
});

function setup(opts: { existing?: Record<string, ResourceRecord>; fail?: string } = {}) {
  const dbHost = fakeAdapter("pg", ["database"], ["database"]);
  const edge = fakeAdapter("edge", ["frontend", "backend"], ["backend"], opts.fail);
  const adapters = [dbHost, edge];
  const { placements } = plan({ stack, adapters: adapters.map((a) => a.meta), registered: new Set(["pg", "edge"]) });
  const saved: Record<string, { record: ResourceRecord; secrets: Record<string, string> }> = {};
  const logs: string[] = [];
  const run = () =>
    apply({
      stack,
      placements,
      adapters,
      credentialFor: (p) => ({ provider: p, token: "t", accountId: "acc" }),
      existing: opts.existing ?? {},
      loadSecrets: async () => ({ url: "postgres://u:pw@old/app" }),
      onDeployed: async (c, record, secrets) => {
        saved[c] = { record, secrets };
      },
      baseDir: "/tmp",
      readFile: async () => new Uint8Array(),
      listFiles: async () => [],
      log: (m) => logs.push(m),
      now: () => new Date("2026-12-04T00:00:00Z"),
    });
  return { dbHost, edge, adapters, placements, saved, logs, run };
}

describe("resourceNameFor", () => {
  it("makes provider-safe names", () => {
    expect(resourceNameFor("My App", "api")).toBe("my-app-api");
    expect(resourceNameFor("x__y", "Z!")).toBe("x-y-z");
  });
});

describe("previewActions", () => {
  it("creates new, skips unsupported layers and what depends on them", () => {
    const { adapters, placements } = setup();
    const actions = previewActions(stack, placements, adapters, {});
    expect(actions.map((a) => [a.component, a.kind])).toEqual([
      ["db", "create"],
      ["api", "create"],
      ["web", "skip-unsupported"],
    ]);
  });

  it("reuses existing stateful resources and blocks silent moves", () => {
    const { adapters, placements } = setup();
    const existing = {
      db: { provider: "pg", layer: "database" as const, resourceId: "pg-db-0", outputs: { host: "old" }, at: "x" },
      api: { provider: "other", layer: "backend" as const, resourceId: "w", outputs: {}, at: "x" },
    };
    const actions = previewActions(stack, placements, adapters, existing);
    const kinds = Object.fromEntries(actions.map((a) => [a.component, a.kind]));
    expect(kinds).toEqual({ db: "reuse", api: "blocked-moved", web: "skip-dependency" });
    expect(actions.find((a) => a.component === "api")!.reason).toMatch(/^already on other; to move it: freeweave relocate api --to \w+$/);
  });

  it("never redeploys adopted code", () => {
    const { adapters, placements } = setup();
    const api = placements.find((p) => p.component === "api")!;
    const existing = {
      api: { provider: api.provider, layer: "backend" as const, resourceId: "theirs", outputs: { url: "https://x" }, at: "x", adopted: true },
    };
    const action = previewActions(stack, placements, adapters, existing).find((a) => a.component === "api")!;
    expect(action).toMatchObject({ kind: "reuse", reason: expect.stringMatching(/^adopted/) });
  });
});

describe("apply", () => {
  it("deploys in order, wires outputs and marks secret env keys", async () => {
    const { edge, saved, run } = setup();
    const { ok, results } = await run();
    expect(ok).toBe(true);
    expect(results.map((r) => [r.component, r.status])).toEqual([
      ["db", "done"],
      ["api", "done"],
      ["web", "skipped"],
    ]);
    const apiInput = edge.inputs[0]!;
    expect(apiInput.env).toEqual({ DATABASE_URL: "postgres://u:pw@db.example/app", DB_HOST: "db.example" });
    expect(apiInput.secretEnvKeys).toEqual(["DATABASE_URL"]);
    expect(apiInput.dependencies).toEqual([
      { component: "db", layer: "database", provider: "pg", resourceId: "pg-db-1", outputs: { host: "db.example" }, secrets: { url: "postgres://u:pw@db.example/app" } },
    ]);
    expect(apiInput.resourceName).toBe("my-app-api");
    // Secrets go to onDeployed separately; the record never holds them.
    expect(saved.db?.record.outputs).toEqual({ host: "db.example" });
    expect(saved.db?.secrets).toEqual({ url: "postgres://u:pw@db.example/app" });
  });

  it("passes ${env.NAME} from the user's environment as a secret", async () => {
    const edge = fakeAdapter("edge", ["backend"], ["backend"]);
    const withUserEnv = stackSchema.parse({
      project: "p",
      usage: "personal",
      components: { api: { layer: "backend", runtime: "node-edge", env: { JWT_SECRET: "${env.JWT_SECRET}", MODE: "prod" } } },
    });
    const { placements } = plan({ stack: withUserEnv, adapters: [edge.meta], registered: new Set(["edge"]) });
    const base = {
      stack: withUserEnv,
      placements,
      adapters: [edge],
      credentialFor: (p: string) => ({ provider: p, token: "t" }),
      existing: {},
      loadSecrets: async () => ({}),
      onDeployed: async () => {},
      baseDir: "/tmp",
      readFile: async () => new Uint8Array(),
      listFiles: async () => [],
      log: () => {},
    };
    expect((await apply({ ...base, userEnv: { JWT_SECRET: "s3cret", OTHER: "x" } })).ok).toBe(true);
    expect(edge.inputs[0]!.env).toEqual({ JWT_SECRET: "s3cret", MODE: "prod" });
    expect(edge.inputs[0]!.secretEnvKeys).toEqual(["JWT_SECRET"]);
    const missing = await apply({ ...base, userEnv: {} });
    expect(missing.results[0]!.detail).toMatch(/JWT_SECRET is not set/);
  });

  it("resolves ${env.NAME} in schedule headers and passes the schedules to the adapter, without planning hints", async () => {
    const edge = fakeAdapter("edge", ["backend"], ["backend"]);
    edge.meta.quotas = [{ key: "scheduledJobs", unit: "jobs", period: "none", limit: 3 }];
    const scheduled = stackSchema.parse({
      project: "p",
      usage: "personal",
      components: {
        api: {
          layer: "backend",
          runtime: "node-edge",
          schedules: [{ cron: "*/5 * * * *", path: "/internal/tick", timeZone: "Asia/Seoul", headers: { "X-Scheduler-Token": "${env.SCHEDULER_SECRET}" }, expectedSeconds: 3 }],
          expectedStartSeconds: 20,
        },
      },
    });
    const { placements } = plan({ stack: scheduled, adapters: [edge.meta], registered: new Set(["edge"]) });
    const { ok } = await apply({
      stack: scheduled,
      placements,
      adapters: [edge],
      credentialFor: (p: string) => ({ provider: p, token: "t" }),
      existing: {},
      loadSecrets: async () => ({}),
      onDeployed: async () => {},
      baseDir: "/tmp",
      readFile: async () => new Uint8Array(),
      listFiles: async () => [],
      log: () => {},
      userEnv: { SCHEDULER_SECRET: "tok" },
    });
    expect(ok).toBe(true);
    expect(edge.inputs[0]!.schedules).toEqual([
      { cron: "*/5 * * * *", path: "/internal/tick", method: "POST", timeZone: "Asia/Seoul", headers: { "X-Scheduler-Token": "tok" } },
    ]);
  });

  it("adds domainUrl to a component with a domain and wires a frontend's domain into the backend before it deploys", async () => {
    const withDomains = stackSchema.parse({
      project: "p",
      usage: "personal",
      components: {
        web: { layer: "frontend", domain: "app.example.com", env: { API: "${api.domainUrl}" } },
        api: { layer: "backend", runtime: "node-edge", domain: "api.example.com", env: { CORS_ORIGINS: "${web.domainUrl}" } },
      },
    });
    const host = fakeAdapter("edge", ["frontend", "backend"], ["frontend", "backend"]);
    host.meta.customDomains = ["frontend", "backend"];
    const { placements } = plan({ stack: withDomains, adapters: [host.meta], registered: new Set(["edge"]) });
    const saved: Record<string, ResourceRecord> = {};
    const { ok, results } = await apply({
      stack: withDomains,
      placements,
      adapters: [host],
      credentialFor: (p) => ({ provider: p, token: "t", accountId: "acc" }),
      existing: {},
      loadSecrets: async () => ({}),
      onDeployed: async (c, record) => {
        saved[c] = record;
      },
      baseDir: "/tmp",
      readFile: async () => new Uint8Array(),
      listFiles: async () => [],
      log: () => {},
    });
    expect(ok).toBe(true);
    expect(results.map((r) => r.component)).toEqual(["api", "web"]);
    expect(host.inputs.map((i) => i.env)).toEqual([{ CORS_ORIGINS: "https://app.example.com" }, { API: "https://api.example.com" }]);
    expect(saved.api!.outputs).toEqual({ url: "https://p-api.example", domainUrl: "https://api.example.com" });
  });

  it("in report mode, gives mesh keys only to a frontend whose proxy can sign; in enforce, to any so its adapter refuses", async () => {
    const meshProxyFor = async (provider: string, mode: "report" | "enforce") => {
      const meshed = stackSchema.parse({
        project: "shop",
        usage: "personal",
        mesh: { mode },
        components: {
          web: { layer: "frontend", proxy: { "/api": "${api.url}" } },
          api: { layer: "backend", runtime: "node-edge", ingress: "internal" },
        },
      });
      const host = fakeAdapter(provider, ["frontend", "backend"], ["frontend", "backend"]);
      const { placements } = plan({ stack: meshed, adapters: [host.meta], registered: new Set([provider]) });
      const { ok } = await apply({
        stack: meshed,
        placements,
        adapters: [host],
        credentialFor: (p) => ({ provider: p, token: "t", accountId: "acc" }),
        existing: {},
        loadSecrets: async () => ({}),
        onDeployed: async () => {},
        baseDir: "/tmp",
        readFile: async () => new Uint8Array(),
        listFiles: async () => [],
        mesh: { mode, keys: { "web>api": ["k"] } },
        log: () => {},
      });
      expect(ok).toBe(true);
      return host.inputs.find((i) => i.component === "web")!.meshProxy;
    };
    const keys = { caller: "web", keys: { "/api": "k" } };
    expect(await meshProxyFor("cloudflare", "report")).toEqual(keys);
    expect(await meshProxyFor("vercel", "report")).toBeUndefined();
    expect(await meshProxyFor("vercel", "enforce")).toEqual(keys);
  });

  it("reuses an existing database with secrets from the keychain", async () => {
    const existing = { db: { provider: "pg", layer: "database" as const, resourceId: "pg-db-0", outputs: { host: "old" }, at: "x" } };
    const { dbHost, edge, run } = setup({ existing });
    await run();
    expect(dbHost.inputs).toHaveLength(0);
    expect(edge.inputs[0]?.env.DATABASE_URL).toBe("postgres://u:pw@old/app");
  });

  it("stops at the first failure and keeps what was already deployed", async () => {
    const { saved, run } = setup({ fail: "api" });
    const { ok, results } = await run();
    expect(ok).toBe(false);
    expect(results.find((r) => r.component === "api")).toMatchObject({ status: "failed", detail: "boom" });
    expect(results.find((r) => r.component === "web")?.status).toBe("skipped");
    expect(Object.keys(saved)).toEqual(["db"]);
  });
});

describe("planDestroy", () => {
  const rec = (provider: string, layer: Layer): ResourceRecord => ({ provider, layer, resourceId: `${provider}-${layer}`, outputs: {}, at: "x" });
  const resources = {
    db: rec("pg", "database"),
    api: rec("edge", "backend"),
    old: rec("edge", "backend"),
  };

  it("deletes dependents first and orphans before everything", () => {
    const { targets } = planDestroy(stack, resources);
    expect(targets.map((t) => [t.component, t.stateful])).toEqual([
      ["old", false],
      ["api", false],
      ["db", true],
    ]);
  });

  it("keeps data with keepData and reports what still points at a target", () => {
    const keep = planDestroy(stack, resources, { keepData: true });
    expect(keep.targets.map((t) => t.component)).toEqual(["old", "api"]);
    expect(keep.skipped).toEqual([{ component: "db", reason: "kept (--keep-data)" }]);

    const onlyDb = planDestroy(stack, resources, { only: ["db", "web"] });
    expect(onlyDb.targets).toEqual([{ component: "db", record: resources.db, stateful: true, dependents: ["api"], adopted: false }]);
    expect(onlyDb.skipped).toEqual([{ component: "web", reason: "not deployed" }]);
  });

  it("leaves adopted resources alone unless includeAdopted", () => {
    const adopted = { ...resources, db: { ...resources.db, adopted: true } };
    const plain = planDestroy(stack, adopted);
    expect(plain.targets.map((t) => t.component)).toEqual(["old", "api"]);
    expect(plain.skipped).toEqual([{ component: "db", reason: expect.stringMatching(/^adopted/) }]);
    const all = planDestroy(stack, adopted, { includeAdopted: true });
    expect(all.targets.find((t) => t.component === "db")).toMatchObject({ adopted: true, stateful: true });
  });
});

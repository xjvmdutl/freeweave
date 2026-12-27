import { parseStack, plan } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { AccountSelectionError, createCloudflareAdapter } from "./adapter.js";
import type { FetchLike } from "./api.js";
import { meta } from "./meta.js";

type Route = (url: string, body?: string) => { status?: number; json: unknown } | undefined;

/** Fake fetch: first matching route answers; records requests. */
function fakeFetch(routes: Route[]) {
  const calls: { url: string; auth: string; body?: string }[] = [];
  const fetch: FetchLike = async (url, init) => {
    // This adapter's REST calls send JSON strings.
    const body = init.body as string | undefined;
    calls.push({ url, auth: init.headers.Authorization ?? "", body });
    for (const r of routes) {
      const hit = r(url, body);
      if (hit) return { ok: (hit.status ?? 200) < 400, status: hit.status ?? 200, json: async () => hit.json };
    }
    throw new Error(`unexpected request ${url}`);
  };
  return { fetch, calls };
}

const ok = (result: unknown) => ({ json: { success: true, errors: [], result } });
const accounts = (list: { id: string; name: string }[]): Route => (url) => (url.includes("/accounts?page=") ? ok(list) : undefined);
const cred = { provider: "cloudflare", token: "tok_secret" };

describe("verify", () => {
  it("returns the single account the token can see", async () => {
    const { fetch, calls } = fakeFetch([accounts([{ id: "acc1", name: "Junho" }])]);
    const id = await createCloudflareAdapter({ fetch }).verify(cred);
    expect(id).toEqual({ provider: "cloudflare", accountId: "acc1", label: "Junho" });
    expect(calls[0]?.auth).toBe("Bearer tok_secret");
  });

  it("asks to choose when the token sees several accounts", async () => {
    const { fetch } = fakeFetch([accounts([{ id: "a", name: "A" }, { id: "b", name: "B" }])]);
    await expect(createCloudflareAdapter({ fetch }).verify(cred)).rejects.toBeInstanceOf(AccountSelectionError);
    const chosen = await createCloudflareAdapter({ fetch }).verify({ ...cred, accountId: "b" });
    expect(chosen.accountId).toBe("b");
  });

  it("surfaces API errors without leaking the token", async () => {
    const { fetch } = fakeFetch([
      () => ({ status: 403, json: { success: false, errors: [{ code: 9109, message: "Invalid access token" }] } }),
    ]);
    const err = await createCloudflareAdapter({ fetch }).verify(cred).catch((e: Error) => e);
    expect(String(err)).toMatch(/9109 Invalid access token/);
    expect(String(err)).not.toMatch(/tok_secret/);
  });
});

describe("quota", () => {
  const now = () => new Date("2026-12-04T15:30:00Z");
  const routes: Route[] = [
    (url, body) =>
      url.endsWith("/graphql") && body?.includes("d1AnalyticsAdaptiveGroups")
        ? { json: { data: { viewer: { accounts: [{ d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead: 1_200_000, rowsWritten: 40_000 } }, { sum: { rowsRead: 300_000, rowsWritten: 5_000 } }] }] } }, errors: null } }
        : undefined,
    (url, body) =>
      url.endsWith("/graphql") && body?.includes("r2OperationsAdaptiveGroups")
        ? {
            json: {
              data: {
                viewer: {
                  accounts: [
                    {
                      r2OperationsAdaptiveGroups: [
                        { sum: { requests: 1000 }, dimensions: { actionType: "PutObject" } },
                        { sum: { requests: 50 }, dimensions: { actionType: "ListObjects" } },
                        { sum: { requests: 9000 }, dimensions: { actionType: "GetObject" } },
                        { sum: { requests: 77 }, dimensions: { actionType: "DeleteObject" } },
                      ],
                    },
                  ],
                },
              },
              errors: null,
            },
          }
        : undefined,
    (url, body) =>
      url.endsWith("/graphql") && body?.includes("workersInvocationsAdaptive")
        ? { json: { data: { viewer: { accounts: [{ workersInvocationsAdaptive: [{ sum: { requests: 42_000 } }] }] } }, errors: null } }
        : undefined,
    (url, body) =>
      url.endsWith("/graphql") && body?.includes("r2StorageAdaptiveGroups")
        ? {
            json: {
              data: {
                viewer: {
                  accounts: [
                    {
                      r2StorageAdaptiveGroups: [
                        { max: { payloadSize: 2e9, metadataSize: 0 }, dimensions: { datetime: "2026-12-04T15:00:00Z", bucketName: "a" } },
                        { max: { payloadSize: 1.5e9, metadataSize: 0 }, dimensions: { datetime: "2026-12-04T15:00:00Z", bucketName: "b" } },
                        { max: { payloadSize: 9e9, metadataSize: 0 }, dimensions: { datetime: "2026-12-03T15:00:00Z", bucketName: "a" } },
                      ],
                    },
                  ],
                },
              },
              errors: null,
            },
          }
        : undefined,
    (url, body) =>
      url.endsWith("/graphql") && body?.includes("hyperdriveQueriesAdaptiveGroups")
        ? { json: { data: { viewer: { accounts: [{ hyperdriveQueriesAdaptiveGroups: [{ count: 7_000 }, { count: 500 }] }] } }, errors: null } }
        : undefined,
    (url, body) =>
      url.endsWith("/graphql") && body?.includes("queueMessageOperationsAdaptiveGroups")
        ? { json: { data: { viewer: { accounts: [{ queueMessageOperationsAdaptiveGroups: [{ sum: { billableOperations: 2_400 } }, { sum: { billableOperations: 600 } }] }] } }, errors: null } }
        : undefined,
    (url) => (url.includes("/queues?page=") ? ok([{ queue_id: "q-1", queue_name: "p-jobs" }]) : undefined),
    (url) => (url.includes("/hyperdrive/configs?page=") ? ok([{ id: "hd-1" }, { id: "hd-2" }]) : undefined),
    (url) =>
      url.includes("/d1/database?page=")
        ? ok([
            { name: "main", file_size: 450e6 },
            { name: "logs", file_size: 50e6 },
          ])
        : undefined,
  ];

  it("measures Workers requests and queue operations since 00:00 UTC, D1 and R2", async () => {
    const { fetch, calls } = fakeFetch(routes);
    const snap = await createCloudflareAdapter({ fetch, now }).quota({ ...cred, accountId: "acc1" });
    expect(snap.usages).toEqual([
      { key: "d1Databases", used: 2, limit: 10 },
      { key: "d1RowsRead", used: 1_500_000, limit: 5_000_000, resetsAt: "2026-12-05T00:00:00.000Z" },
      { key: "d1RowsWritten", used: 45_000, limit: 100_000, resetsAt: "2026-12-05T00:00:00.000Z" },
      { key: "hyperdriveConfigs", used: 2, limit: 10 },
      { key: "hyperdriveQueries", used: 7_500, limit: 100_000, resetsAt: "2026-12-05T00:00:00.000Z" },
      { key: "queueOps", used: 3_000, limit: 10_000, resetsAt: "2026-12-05T00:00:00.000Z" },
      { key: "queues", used: 1, limit: 10_000 },
      { key: "r2ClassA", used: 1050, limit: 1_000_000, resetsAt: "2027-01-01T00:00:00.000Z" },
      { key: "r2ClassB", used: 9000, limit: 10_000_000, resetsAt: "2027-01-01T00:00:00.000Z" },
      { key: "storageGB", used: 3.5, limit: 10 },
      { key: "storageMB", used: 500, limit: 5000 },
      { key: "workerRequests", used: 42_000, limit: 100_000, resetsAt: "2026-12-05T00:00:00.000Z" },
    ]);
    const d1Call = calls.find((c) => c.body?.includes("d1AnalyticsAdaptiveGroups"))!;
    expect(JSON.parse(d1Call.body!).variables).toMatchObject({ start: "2026-12-04", end: "2026-12-04" });
    const r2Call = calls.find((c) => c.body?.includes("r2OperationsAdaptiveGroups"))!;
    expect(JSON.parse(r2Call.body!).variables).toMatchObject({ start: "2026-12-01T00:00:00.000Z" });
    const hdCall = calls.find((c) => c.body?.includes("hyperdriveQueriesAdaptiveGroups"))!;
    expect(JSON.parse(hdCall.body!).variables).toMatchObject({ start: "2026-12-04T00:00:00.000Z" });
    const queueCall = calls.find((c) => c.body?.includes("queueMessageOperationsAdaptiveGroups"))!;
    expect(JSON.parse(queueCall.body!).variables).toMatchObject({ start: "2026-12-04T00:00:00.000Z" });
    const workersCall = calls.find((c) => c.body?.includes("workersInvocationsAdaptive"))!;
    expect(JSON.parse(workersCall.body!).variables).toMatchObject({ accountTag: "acc1", start: "2026-12-04T00:00:00.000Z" });
    expect(snap.warnings).toEqual([expect.stringContaining('"main" is at 450 MB of the 500 MB per-database cap')]);
  });

  it("keeps going when one part lacks permission", async () => {
    const denied: Route = (url) =>
      url.includes("/d1/database") ? { status: 403, json: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } } : undefined;
    const { fetch } = fakeFetch([denied, ...routes]);
    const snap = await createCloudflareAdapter({ fetch, now }).quota({ ...cred, accountId: "acc1" });
    expect(snap.usages.map((u) => u.key)).toEqual(["d1RowsRead", "d1RowsWritten", "hyperdriveConfigs", "hyperdriveQueries", "queueOps", "queues", "r2ClassA", "r2ClassB", "storageGB", "workerRequests"]);
    expect(snap.warnings?.[0]).toMatch(/D1 storage.*'D1: Read'/);
  });

  it("enforces the 10-database D1 free limit in plan()", () => {
    const components = Array.from({ length: 11 }, (_, i) => `  db${i}:\n    layer: database\n    engine: sqlite`).join("\n");
    const bigStack = parseStack(`project: many\nusage: personal\ncomponents:\n${components}\n`);
    const result = plan({ stack: bigStack, adapters: [meta], registered: new Set(["cloudflare"]) });
    expect(result.placements).toHaveLength(10);
    expect(result.unplaced).toHaveLength(1);
    expect(result.unplaced[0]?.rejected[0]?.reason).toContain("d1Databases 11/10");
  });
});

describe("exists", () => {
  const notFound = (code: number, message: string) => ({ status: 404, json: { success: false, errors: [{ code, message }] } });

  it("asks the endpoint for each layer and is false only for a real not-found", async () => {
    const { fetch, calls } = fakeFetch([
      (url) => (url.includes("/d1/database/db-1") ? ok({ uuid: "db-1" }) : undefined),
      (url) => (url.includes("/r2/buckets/") ? notFound(10006, "The specified bucket does not exist.") : undefined),
      (url) => (url.includes("/queues/") ? notFound(11000, "Queue not found") : undefined),
      (url) => (url.includes("/workers/scripts/p-api/settings") ? ok({ bindings: [] }) : undefined),
    ]);
    const cf = createCloudflareAdapter({ fetch });
    const c = { ...cred, accountId: "acc1" };
    expect(await cf.exists!({ resourceId: "db-1", layer: "database" }, c)).toBe(true);
    expect(await cf.exists!({ resourceId: "p-files", layer: "storage" }, c)).toBe(false);
    expect(await cf.exists!({ resourceId: "q-1", layer: "queue" }, c)).toBe(false);
    expect(await cf.exists!({ resourceId: "p-api", layer: "backend" }, c)).toBe(true);
    expect(calls.map((x) => x.url.replace("https://api.cloudflare.com/client/v4", ""))).toEqual([
      "/accounts/acc1/d1/database/db-1",
      "/accounts/acc1/r2/buckets/p-files",
      "/accounts/acc1/queues/q-1",
      "/accounts/acc1/workers/scripts/p-api/settings",
    ]);
  });

  it("throws, not false, for a wrong route or a missing permission", async () => {
    const route = fakeFetch([() => notFound(7003, "Could not route to /accounts/x/d1/database/db-1, perhaps your object identifier is invalid?")]);
    await expect(createCloudflareAdapter({ fetch: route.fetch }).exists!({ resourceId: "db-1", layer: "database" }, { ...cred, accountId: "x" })).rejects.toThrow(/7003/);
    const denied = fakeFetch([() => ({ status: 403, json: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } })]);
    await expect(createCloudflareAdapter({ fetch: denied.fetch }).exists!({ resourceId: "p-web", layer: "frontend" }, { ...cred, accountId: "acc1" })).rejects.toThrow(/10000/);
  });
});

describe("cloudflare setup", () => {
  it("lists every token permission the adapter uses, on one account", () => {
    const steps = createCloudflareAdapter().setup!({}).steps.join("\n");
    for (const p of ["Account Settings: Read", "Account Analytics: Read", "Workers Scripts: Edit", "D1: Edit", "Workers R2 Storage: Edit", "Hyperdrive: Edit", "Queues: Edit"]) {
      expect(steps).toContain(p);
    }
    expect(steps).toMatch(/not All accounts/);
    expect(steps).toContain("https://dash.cloudflare.com/profile/api-tokens");
  });
});

describe("discover", () => {
  const acct = "acc1";
  it("lists Workers, D1, R2 and queues without creating the workers.dev subdomain", async () => {
    const { fetch, calls } = fakeFetch([
      (url) => (url.endsWith("/workers/subdomain") ? ok({ subdomain: "me" }) : undefined),
      (url) => (url.endsWith("/workers/scripts") ? ok([{ id: "api" }, { id: "site", has_assets: true }]) : undefined),
      (url) => (url.includes("/d1/database?") ? ok([{ uuid: "d1-uuid", name: "app-db" }]) : undefined),
      (url) => (url.endsWith("/r2/buckets") ? ok({ buckets: [{ name: "files", location: "WNAM" }] }) : undefined),
      (url) => (url.includes("/queues?") ? ok([{ queue_id: "q1", queue_name: "jobs" }]) : undefined),
    ]);
    const { resources, warnings } = await createCloudflareAdapter({ fetch }).discover!({ ...cred, accountId: acct });
    expect(warnings).toEqual([]);
    expect(resources.map((r) => [r.layer, r.resourceId, r.outputs.url])).toEqual([
      ["backend", "api", "https://api.me.workers.dev"],
      ["frontend", "site", "https://site.me.workers.dev"],
      ["database", "d1-uuid", "d1://d1-uuid"],
      ["storage", "files", undefined],
      ["queue", "q1", undefined],
    ]);
    // Read-only: GETs only (fakeFetch records bodies; none were sent).
    expect(calls.every((c) => c.body === undefined)).toBe(true);
  });

  it("reports a part the token can't read as a warning", async () => {
    const denied = { status: 403, json: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } };
    const { fetch } = fakeFetch([
      (url) => (url.endsWith("/workers/subdomain") || url.endsWith("/workers/scripts") ? denied : undefined),
      (url) => (url.includes("/d1/database?") ? ok([]) : undefined),
      (url) => (url.endsWith("/r2/buckets") ? ok({ buckets: [] }) : undefined),
      (url) => (url.includes("/queues?") ? ok([{ queue_id: "q1", queue_name: "jobs" }]) : undefined),
    ]);
    const { resources, warnings } = await createCloudflareAdapter({ fetch }).discover!({ ...cred, accountId: acct });
    expect(resources.map((r) => r.resourceId)).toEqual(["q1"]);
    expect(warnings).toEqual([expect.stringMatching(/^Workers: .*Authentication error/)]);
  });
});

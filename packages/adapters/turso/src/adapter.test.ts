import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createTursoAdapter, tursoLocation } from "./adapter.js";

type Route = (method: string, url: string, body: unknown) => { status?: number; json: unknown } | undefined;

function fake(route: Route) {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const fetch: FetchLike = async (url, init) => {
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.replace("https://api.turso.tech/v1", "")}`);
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    if (body !== undefined) bodies.push(body);
    const r = route(method, url, body) ?? { status: 404, json: { error: `no route for ${method} ${url}` } };
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json };
  };
  return { fetch, calls, bodies };
}

const cred = { provider: "turso", token: "turso-secret" };
const user = { user: { username: "junho", name: "Junho", email: "j@x.dev" } };

describe("turso verify", () => {
  it("returns the username as the account", async () => {
    const { fetch } = fake((_m, url) => (url.endsWith("/user") ? { json: user } : undefined));
    expect(await createTursoAdapter({ fetch }).verify(cred)).toEqual({ provider: "turso", accountId: "junho", label: "j@x.dev" });
  });

  it("explains which token to use when it is refused", async () => {
    const { fetch } = fake(() => ({ status: 401, json: { error: "invalid token" } }));
    await expect(createTursoAdapter({ fetch }).verify(cred)).rejects.toThrow(/platform API token/);
  });
});

describe("turso quota", () => {
  it("sums per-database usage this month and counts databases from the list", async () => {
    const { fetch, calls } = fake((_m, url) => {
      if (url.endsWith("/organizations/junho/usage")) {
        return {
          json: {
            // Organization-level numbers are the plan's allowances and must be ignored.
            organization: { uuid: "o", usage: { rows_read: 500_000_000, rows_written: 10_000_000, storage_bytes: 5e9, databases: 100 } },
            databases: [
              { uuid: "a", total: { rows_read: 1_000, rows_written: 10, storage_bytes: 2_000_000 } },
              { uuid: "b", total: { rows_read: 500, rows_written: 5, storage_bytes: 500_000 } },
            ],
          },
        };
      }
      if (url.endsWith("/organizations/junho/databases")) return { json: { databases: [{ Name: "a" }, { Name: "b" }, { Name: "empty" }] } };
      return undefined;
    });
    const snap = await createTursoAdapter({ fetch, now: () => new Date("2026-12-05T03:00:00Z") }).quota({ ...cred, accountId: "junho" });
    expect(snap.usages).toEqual([
      { key: "databases", used: 3, limit: 100 },
      { key: "storageMB", used: 2.5, limit: 5_000 },
      { key: "rowsRead", used: 1_500, limit: 500_000_000, resetsAt: "2027-01-01T00:00:00.000Z" },
      { key: "rowsWritten", used: 15, limit: 10_000_000, resetsAt: "2027-01-01T00:00:00.000Z" },
    ]);
    expect(snap.confidence).toBe("official");
    expect(calls.some((c) => c.endsWith("/user"))).toBe(false);
  });

  it("looks the organization up from the token when the account id is unknown", async () => {
    const { fetch, calls } = fake((_m, url) => {
      if (url.endsWith("/user")) return { json: user };
      if (url.endsWith("/usage")) return { json: { databases: [] } };
      if (url.endsWith("/databases")) return { json: { databases: [] } };
      return undefined;
    });
    const snap = await createTursoAdapter({ fetch }).quota(cred);
    expect(snap.usages.map((u) => u.used)).toEqual([0, 0, 0, 0]);
    expect(calls).toContain("GET /organizations/junho/usage");
  });
});

describe("turso deploy", () => {
  const input = (overrides: Record<string, unknown> = {}) =>
    ({
      project: "p",
      component: "db",
      spec: { layer: "database", engine: "sqlite", expectedSizeMB: 0, env: {} },
      resourceName: "p-db",
      env: {},
      secretEnvKeys: [],
      dependencies: [],
      regionHint: "ap-northeast",
      baseDir: "/tmp",
      readFile: async () => new Uint8Array(),
      listFiles: async () => [],
      log: () => {},
      ...overrides,
    }) as Parameters<ReturnType<typeof createTursoAdapter>["deploy"]>[0];

  const database = { database: { Name: "p-db", Hostname: "p-db-junho.aws-ap-northeast-1.turso.io", primaryRegion: "aws-ap-northeast-1" } };

  it("creates the group near the region hint when there is none, then the database and its token", async () => {
    const { fetch, calls, bodies } = fake((m, url) => {
      if (url.endsWith("/user")) return { json: user };
      if (m === "GET" && url.endsWith("/groups")) return { json: { groups: [] } };
      if (m === "POST" && url.endsWith("/groups")) return { json: { group: { name: "default", primary: "aws-ap-northeast-1" } } };
      if (m === "POST" && url.endsWith("/databases")) return { json: { database: { DbId: "id", Name: "p-db", Hostname: "x" } } };
      if (m === "GET" && url.endsWith("/databases/p-db")) return { json: database };
      if (m === "POST" && url.includes("/databases/p-db/auth/tokens")) return { json: { jwt: "db-jwt" } };
      return undefined;
    });
    const res = await createTursoAdapter({ fetch }).deploy(input(), cred);
    expect(bodies).toEqual([{ name: "default", location: "aws-ap-northeast-1" }, { name: "p-db", group: "default" }]);
    expect(calls).toContain("POST /organizations/junho/databases/p-db/auth/tokens?expiration=never&authorization=full-access");
    expect(res).toEqual({
      resourceId: "junho/p-db",
      outputs: { name: "p-db", hostname: "p-db-junho.aws-ap-northeast-1.turso.io", url: "libsql://p-db-junho.aws-ap-northeast-1.turso.io", region: "aws-ap-northeast-1" },
      secrets: { authToken: "db-jwt" },
    });
  });

  it("reuses the existing group, since the free plan allows only one", async () => {
    const logs: string[] = [];
    const { fetch, bodies } = fake((m, url) => {
      if (m === "GET" && url.endsWith("/groups")) return { json: { groups: [{ name: "main", primary: "aws-us-east-1" }] } };
      if (m === "POST" && url.endsWith("/databases")) return { json: {} };
      if (m === "GET" && url.endsWith("/databases/p-db")) return { json: database };
      if (url.includes("/auth/tokens")) return { json: { jwt: "db-jwt" } };
      return undefined;
    });
    await createTursoAdapter({ fetch }).deploy(input({ log: (m: string) => logs.push(m) }), { ...cred, accountId: "junho" });
    expect(bodies).toEqual([{ name: "p-db", group: "main" }]);
    expect(logs[0]).toMatch(/group "main" is in aws-us-east-1/);
  });

  it("deletes the database again if the token can't be created", async () => {
    const { fetch, calls } = fake((m, url) => {
      if (m === "GET" && url.endsWith("/groups")) return { json: { groups: [{ name: "default" }] } };
      if (m === "POST" && url.endsWith("/databases")) return { json: {} };
      if (m === "GET" && url.endsWith("/databases/p-db")) return { json: database };
      if (url.includes("/auth/tokens")) return { status: 403, json: { error: "forbidden" } };
      if (m === "DELETE") return { json: { database: "p-db" } };
      return undefined;
    });
    await expect(createTursoAdapter({ fetch }).deploy(input(), { ...cred, accountId: "junho" })).rejects.toThrow(/forbidden/);
    expect(calls.at(-1)).toBe("DELETE /organizations/junho/databases/p-db");
  });

  it("refuses other layers", async () => {
    const { fetch } = fake(() => undefined);
    await expect(createTursoAdapter({ fetch }).deploy(input({ spec: { layer: "storage", expectedSizeGB: 1, env: {} } }), cred)).rejects.toThrow(/storage/);
  });
});

describe("turso destroy", () => {
  it("deletes the database named in the resource id", async () => {
    const { fetch, calls } = fake(() => ({ json: { database: "p-db" } }));
    await createTursoAdapter({ fetch }).destroy({ resourceId: "junho/p-db", layer: "database" }, cred);
    expect(calls).toEqual(["DELETE /organizations/junho/databases/p-db"]);
  });

  it("rejects a malformed resource id", async () => {
    const { fetch } = fake(() => ({ json: {} }));
    await expect(createTursoAdapter({ fetch }).destroy({ resourceId: "p-db", layer: "database" }, cred)).rejects.toThrow(/organization/);
  });
});

describe("tursoLocation", () => {
  it("maps region hints to Turso locations", () => {
    expect([undefined, "ap-northeast", "ap-southeast", "ap-south", "eu-central", "us-west", "us-east"].map((h) => tursoLocation(h))).toEqual([
      "aws-us-east-1",
      "aws-ap-northeast-1",
      "aws-ap-northeast-1",
      "aws-ap-south-1",
      "aws-eu-west-1",
      "aws-us-west-2",
      "aws-us-east-1",
    ]);
  });
});

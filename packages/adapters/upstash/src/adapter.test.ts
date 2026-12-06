import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createUpstashAdapter, parseUpstashToken, upstashRegion } from "./adapter.js";

type Route = (method: string, url: string, body: unknown) => { status?: number; json: unknown } | undefined;

function fake(route: Route) {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const auth: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.replace("https://api.upstash.com/v2", "")}`);
    auth.push(init.headers.Authorization ?? "");
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    if (body !== undefined) bodies.push(body);
    const r = route(method, url, body) ?? { status: 404, json: { error: `no route for ${method} ${url}` } };
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json };
  };
  return { fetch, calls, bodies, auth };
}

const cred = { provider: "upstash", token: "Junho@X.dev:key-123" };
const freeDb = {
  database_id: "db-1",
  database_name: "p-cache",
  database_type: "free",
  primary_region: "ap-northeast-1",
  endpoint: "beloved-stallion-58500",
  port: 6379,
  password: "p@ss/word",
  rest_token: "rest-tok",
  read_only_rest_token: "ro-tok",
};

describe("parseUpstashToken", () => {
  it("splits EMAIL:API_KEY at the first colon", () => {
    expect(parseUpstashToken("a@b.c:k:with:colons")).toEqual({ email: "a@b.c", apiKey: "k:with:colons" });
  });

  it("explains the format when the token isn't one", () => {
    for (const t of ["key-only", ":key", "a@b.c:", "name:key"]) expect(() => parseUpstashToken(t)).toThrow(/EMAIL:API_KEY/);
  });
});

describe("upstash verify", () => {
  it("authenticates with HTTP Basic and returns the email as the account", async () => {
    const { fetch, calls, auth } = fake((_m, url) => (url.endsWith("/redis/databases") ? { json: [] } : undefined));
    expect(await createUpstashAdapter({ fetch }).verify(cred)).toEqual({ provider: "upstash", accountId: "junho@x.dev", label: "Junho@X.dev" });
    expect(calls).toEqual(["GET /redis/databases"]);
    expect(auth[0]).toBe(`Basic ${Buffer.from("Junho@X.dev:key-123").toString("base64")}`);
  });

  it("explains which key to use when it is refused", async () => {
    const { fetch } = fake(() => ({ status: 401, json: "Unauthorized" }));
    await expect(createUpstashAdapter({ fetch }).verify(cred)).rejects.toThrow(/Developer API key/);
  });
});

describe("upstash quota", () => {
  it("sums this month's usage over the account's databases", async () => {
    const { fetch } = fake((_m, url) => {
      if (url.endsWith("/redis/databases")) return { json: [freeDb] };
      if (url.endsWith("/redis/stats/db-1")) {
        return { json: { total_monthly_requests: 12_345, total_monthly_bandwidth: 2_500_000_000, current_storage: 3_400_000, daily_net_commands: 7 } };
      }
      return undefined;
    });
    const snap = await createUpstashAdapter({ fetch, now: () => new Date("2026-12-07T03:00:00Z") }).quota(cred);
    expect(snap.usages).toEqual([
      { key: "databases", used: 1, limit: 1 },
      { key: "storageMB", used: 3.4, limit: 250 },
      { key: "commands", used: 12_345, limit: 500_000, resetsAt: "2027-01-01T00:00:00.000Z" },
      { key: "bandwidthGB", used: 2.5, limit: 10, resetsAt: "2027-01-01T00:00:00.000Z" },
    ]);
    expect(snap.confidence).toBe("official");
    expect(snap.warnings).toEqual([]);
  });

  it("reports zero usage on an account with no database", async () => {
    const { fetch } = fake((_m, url) => (url.endsWith("/redis/databases") ? { json: null } : undefined));
    const snap = await createUpstashAdapter({ fetch }).quota(cred);
    expect(snap.usages.map((u) => u.used)).toEqual([0, 0, 0, 0]);
  });

  it("warns about a paid database and about stats it can't read", async () => {
    const { fetch } = fake((_m, url) => {
      if (url.endsWith("/redis/databases")) return { json: [{ ...freeDb, database_type: "Pay as You Go" }] };
      if (url.includes("/redis/stats/")) return { status: 500, json: { error: "boom" } };
      return undefined;
    });
    const snap = await createUpstashAdapter({ fetch }).quota(cred);
    expect(snap.warnings).toEqual([
      "Upstash database p-cache is on the Pay as You Go plan, not free",
      "Stats for Upstash database p-cache: Upstash API error (500): boom",
    ]);
  });
});

describe("upstash deploy", () => {
  const input = (overrides: Record<string, unknown> = {}) =>
    ({
      project: "p",
      component: "cache",
      spec: { layer: "database", engine: "redis", expectedSizeMB: 0, env: {} },
      resourceName: "p-cache",
      env: {},
      secretEnvKeys: [],
      dependencies: [],
      regionHint: "ap-northeast",
      baseDir: "/tmp",
      readFile: async () => new Uint8Array(),
      listFiles: async () => [],
      log: () => {},
      ...overrides,
    }) as Parameters<ReturnType<typeof createUpstashAdapter>["deploy"]>[0];

  it("creates a free database near the region hint and keeps its credentials secret", async () => {
    const logs: string[] = [];
    const { fetch, bodies } = fake((m, url) => {
      if (m === "GET" && url.endsWith("/redis/databases")) return { json: [] };
      if (m === "POST" && url.endsWith("/redis/database")) return { json: freeDb };
      return undefined;
    });
    const res = await createUpstashAdapter({ fetch }).deploy(input({ log: (s: string) => logs.push(s) }), cred);
    expect(bodies).toEqual([{ database_name: "p-cache", platform: "aws", primary_region: "ap-northeast-1", plan: "free", tls: true }]);
    expect(res).toEqual({
      resourceId: "db-1",
      outputs: {
        name: "p-cache",
        url: "https://beloved-stallion-58500.upstash.io",
        host: "beloved-stallion-58500.upstash.io",
        port: "6379",
        region: "ap-northeast-1",
      },
      secrets: {
        token: "rest-tok",
        readOnlyToken: "ro-tok",
        redisUrl: "rediss://default:p%40ss%2Fword@beloved-stallion-58500.upstash.io:6379",
      },
    });
    expect(logs.join("\n")).toMatch(/no requests for a week/);
  });

  it("reads the database again when the create response leaves out credentials", async () => {
    const { fetch, calls } = fake((m, url) => {
      if (m === "GET" && url.endsWith("/redis/databases")) return { json: [] };
      if (m === "POST") return { json: { database_id: "db-1", database_type: "free" } };
      if (m === "GET" && url.endsWith("/redis/database/db-1")) return { json: { ...freeDb, endpoint: "x.upstash.io" } };
      return undefined;
    });
    const res = await createUpstashAdapter({ fetch }).deploy(input(), cred);
    expect(calls).toContain("GET /redis/database/db-1");
    expect(res.outputs.url).toBe("https://x.upstash.io");
  });

  it("refuses when the account already has its one free database", async () => {
    const { fetch, calls } = fake((m, url) => (m === "GET" && url.endsWith("/redis/databases") ? { json: [freeDb] } : undefined));
    await expect(createUpstashAdapter({ fetch }).deploy(input(), cred)).rejects.toThrow(/allows one database.*p-cache/);
    expect(calls.some((c) => c.startsWith("POST"))).toBe(false);
  });

  it("deletes a database that didn't come out on the free plan", async () => {
    const { fetch, calls } = fake((m, url) => {
      if (m === "GET" && url.endsWith("/redis/databases")) return { json: [] };
      if (m === "POST") return { json: { ...freeDb, database_type: "Pay as You Go" } };
      if (m === "DELETE") return { json: "OK" };
      return undefined;
    });
    await expect(createUpstashAdapter({ fetch }).deploy(input(), cred)).rejects.toThrow(/Pay as You Go plan, not free/);
    expect(calls.at(-1)).toBe("DELETE /redis/database/db-1");
  });

  it("deletes the database when its credentials are withheld", async () => {
    const withheld = { ...freeDb, rest_token: undefined, password: undefined };
    const { fetch, calls } = fake((m, url) => {
      if (m === "GET" && url.endsWith("/redis/databases")) return { json: [] };
      if (m === "POST") return { json: withheld };
      if (m === "GET" && url.endsWith("/redis/database/db-1")) return { json: withheld };
      if (m === "DELETE") return { json: "OK" };
      return undefined;
    });
    await expect(createUpstashAdapter({ fetch }).deploy(input(), cred)).rejects.toThrow(/credential protection/);
    expect(calls.at(-1)).toBe("DELETE /redis/database/db-1");
  });

  it("refuses other layers and engines", async () => {
    const { fetch } = fake(() => undefined);
    const adapter = createUpstashAdapter({ fetch });
    await expect(adapter.deploy(input({ spec: { layer: "storage", expectedSizeGB: 1, env: {} } }), cred)).rejects.toThrow(/storage/);
    await expect(adapter.deploy(input({ spec: { layer: "database", engine: "postgres", expectedSizeMB: 0, env: {} } }), cred)).rejects.toThrow(/not postgres/);
  });
});

describe("upstash destroy", () => {
  it("deletes the database by id", async () => {
    const { fetch, calls } = fake(() => ({ json: "OK" }));
    await createUpstashAdapter({ fetch }).destroy({ resourceId: "db-1", layer: "database" }, cred);
    expect(calls).toEqual(["DELETE /redis/database/db-1"]);
  });
});

describe("upstashRegion", () => {
  it("maps region hints to AWS regions Upstash offers", () => {
    expect([undefined, "ap-northeast", "ap-southeast", "ap-south", "eu-central", "eu-west", "us-west", "us-east"].map((h) => upstashRegion(h))).toEqual([
      "us-east-1",
      "ap-northeast-1",
      "ap-southeast-1",
      "ap-south-1",
      "eu-central-1",
      "eu-west-1",
      "us-west-2",
      "us-east-1",
    ]);
  });
});

import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { atlasRegionPreference, clusterNameFor, createAtlasAdapter, isFreeCluster, parseAtlasToken } from "./adapter.js";

type Route = (method: string, path: string, body: unknown) => { status?: number; json: unknown } | undefined;

function fake(route: Route) {
  const calls: string[] = [];
  const bodies: Record<string, unknown> = {};
  const headers: Record<string, string>[] = [];
  let tokenCalls = 0;
  const fetch: FetchLike = async (url, init) => {
    const method = init.method ?? "GET";
    if (url === "https://cloud.mongodb.com/api/oauth/token") {
      tokenCalls++;
      headers.push(init.headers);
      return { ok: true, status: 200, json: async () => ({ access_token: "at", token_type: "Bearer", expires_in: 3600 }) };
    }
    const path = url.replace("https://cloud.mongodb.com/api/atlas/v2", "");
    calls.push(`${method} ${path}`);
    headers.push(init.headers);
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    if (body !== undefined) bodies[`${method} ${path}`] = body;
    const r = route(method, path, body) ?? { status: 404, json: { detail: `no route for ${method} ${path}`, errorCode: "NOT_FOUND" } };
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json };
  };
  return { fetch, calls, bodies, headers, tokens: () => tokenCalls };
}

const cred = { provider: "atlas", token: "mdb_sa_id:mdb_sa_secret" };
const org = { results: [{ id: "org1", name: "Junho's Org" }] };
const m0 = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  stateName: "IDLE",
  replicationSpecs: [{ regionConfigs: [{ providerName: "TENANT", backingProviderName: "AWS", regionName: "AP_NORTHEAST_1", electableSpecs: { instanceSize: "M0" } }] }],
  ...extra,
});
const dedicated = { name: "big", replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: "M10" } }] }] };
const noSleep = async () => {};

describe("parseAtlasToken", () => {
  it("splits CLIENT_ID:CLIENT_SECRET", () => {
    expect(parseAtlasToken("mdb_sa_id_1:mdb_sa_sk_2")).toEqual({ clientId: "mdb_sa_id_1", clientSecret: "mdb_sa_sk_2" });
  });
  it("explains the format", () => {
    for (const t of ["only-id", ":secret", "id:"]) expect(() => parseAtlasToken(t)).toThrow(/CLIENT_ID:CLIENT_SECRET/);
  });
});

describe("atlas verify", () => {
  it("exchanges the service account for a token and returns its organization", async () => {
    const { fetch, headers, calls } = fake((_m, p) => (p === "/orgs" ? { json: org } : undefined));
    expect(await createAtlasAdapter({ fetch }).verify(cred)).toEqual({ provider: "atlas", accountId: "org1", label: "Junho's Org" });
    expect(headers[0]!.Authorization).toBe(`Basic ${Buffer.from("mdb_sa_id:mdb_sa_secret").toString("base64")}`);
    expect(headers[1]!.Authorization).toBe("Bearer at");
    expect(headers[1]!.Accept).toBe("application/vnd.atlas.2023-01-01+json");
    expect(calls).toEqual(["GET /orgs"]);
  });

  it("reuses the access token until it is about to expire", async () => {
    const { fetch, tokens } = fake((_m, p) => (p === "/orgs" ? { json: org } : undefined));
    const adapter = createAtlasAdapter({ fetch });
    await adapter.verify(cred);
    await adapter.verify(cred);
    expect(tokens()).toBe(1);
  });

  it("explains which credential to use when the token exchange fails", async () => {
    const fetch: FetchLike = async () => ({ ok: false, status: 401, json: async () => ({ error: "invalid_client" }) });
    await expect(createAtlasAdapter({ fetch }).verify(cred)).rejects.toThrow(/service account/);
  });
});

describe("atlas quota", () => {
  it("counts Free clusters across the organization's projects and warns about paused ones", async () => {
    const { fetch, headers, calls } = fake((_m, p) => {
      if (p.startsWith("/orgs/org1/groups")) return { json: { results: [{ id: "g1", name: "shop-db" }, { id: "g2", name: "work" }] } };
      if (p.startsWith("/groups/g1/clusters")) return { json: { results: [m0("shop-db", { paused: true })] } };
      if (p.startsWith("/groups/g2/clusters")) return { json: { results: [dedicated] } };
      return undefined;
    });
    const snap = await createAtlasAdapter({ fetch }).quota({ ...cred, accountId: "org1" });
    expect(snap.usages).toEqual([{ key: "freeClusters", used: 1, limit: 1 }]);
    expect(snap.warnings).toEqual(["Atlas cluster shop-db in shop-db is paused (no connections for 30 days)"]);
    expect(calls).not.toContain("GET /orgs");
    const clusterCall = calls.findIndex((c) => c.startsWith("GET /groups/g1/clusters"));
    expect(headers[clusterCall + 1]!.Accept).toBe("application/vnd.atlas.2024-08-05+json");
  });
});

describe("atlas deploy", () => {
  const input = (overrides: Record<string, unknown> = {}) =>
    ({
      project: "shop",
      component: "db",
      spec: { layer: "database", engine: "mongodb", expectedSizeMB: 50, env: {} },
      resourceName: "shop-db",
      env: {},
      secretEnvKeys: [],
      dependencies: [],
      regionHint: "ap-northeast",
      baseDir: "/tmp",
      readFile: async () => new Uint8Array(),
      listFiles: async () => [],
      log: () => {},
      ...overrides,
    }) as Parameters<ReturnType<typeof createAtlasAdapter>["deploy"]>[0];

  const regions = {
    results: [{ provider: "AWS", instanceSizes: [{ name: "M0", availableRegions: [{ name: "US_EAST_1", default: true }, { name: "AP_NORTHEAST_1" }] }] }],
  };

  it("creates a project with one M0 cluster near the hint, a user and an open access list, then waits for it", async () => {
    let polls = 0;
    const logs: string[] = [];
    const { fetch, calls, bodies } = fake((m, p) => {
      if (p === "/orgs") return { json: org };
      if (p.startsWith("/orgs/org1/groups")) return { json: { results: [] } };
      if (m === "POST" && p === "/groups") return { json: { id: "g9", name: "shop-db" } };
      if (p.startsWith("/groups/g9/clusters/provider/regions")) return { json: regions };
      if (m === "POST" && p === "/groups/g9/clusters") return { status: 201, json: m0("shop-db", { stateName: "CREATING" }) };
      if (m === "POST" && p === "/groups/g9/databaseUsers") return { status: 201, json: {} };
      if (m === "POST" && p === "/groups/g9/accessList") return { json: {} };
      if (m === "GET" && p === "/groups/g9/clusters/shop-db") {
        polls++;
        return polls < 3
          ? { json: m0("shop-db", { stateName: "CREATING" }) }
          : { json: m0("shop-db", { connectionStrings: { standardSrv: "mongodb+srv://shop-db.ab1cd.mongodb.net" } }) };
      }
      return undefined;
    });
    const res = await createAtlasAdapter({ fetch, sleep: noSleep }).deploy(input({ log: (s: string) => logs.push(s) }), cred);
    expect(bodies["POST /groups"]).toEqual({ name: "shop-db", orgId: "org1" });
    expect(calls).toContain("GET /groups/g9/clusters/provider/regions?providers=AWS&tier=M0");
    expect(bodies["POST /groups/g9/clusters"]).toEqual({
      name: "shop-db",
      clusterType: "REPLICASET",
      replicationSpecs: [
        { regionConfigs: [{ providerName: "TENANT", backingProviderName: "AWS", regionName: "AP_NORTHEAST_1", priority: 7, electableSpecs: { instanceSize: "M0" } }] },
      ],
    });
    expect(bodies["POST /groups/g9/databaseUsers"]).toMatchObject({
      username: "freeweave",
      databaseName: "admin",
      roles: [{ databaseName: "admin", roleName: "readWriteAnyDatabase" }],
      scopes: [{ name: "shop-db", type: "CLUSTER" }],
    });
    expect(bodies["POST /groups/g9/accessList"]).toEqual([{ cidrBlock: "0.0.0.0/0", comment: "FreeWeave: serverless backends have no fixed IP" }]);
    expect(polls).toBe(3);
    const password = res.secrets.password!;
    expect(password).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(res).toEqual({
      resourceId: "g9/shop-db",
      outputs: { projectId: "g9", cluster: "shop-db", host: "shop-db.ab1cd.mongodb.net", database: "db", region: "AP_NORTHEAST_1" },
      secrets: {
        url: `mongodb+srv://freeweave:${password}@shop-db.ab1cd.mongodb.net/db?retryWrites=true&w=majority&appName=shop-db`,
        password,
      },
    });
    expect(logs.join("\n")).toMatch(/any IP/);
    expect(logs.join("\n")).toMatch(/30 days/);
  });

  it("falls back to the default M0 region when none near the hint offers it", async () => {
    const { fetch, bodies } = fake((m, p) => {
      if (p === "/orgs") return { json: org };
      if (p.startsWith("/orgs/org1/groups")) return { json: { results: [] } };
      if (m === "POST" && p === "/groups") return { json: { id: "g9" } };
      if (p.startsWith("/groups/g9/clusters/provider/regions")) return { json: regions };
      if (m === "POST") return { status: 201, json: {} };
      if (m === "GET" && p === "/groups/g9/clusters/shop-db") return { json: m0("shop-db", { connectionStrings: { standardSrv: "mongodb+srv://h.mongodb.net" } }) };
      return undefined;
    });
    await createAtlasAdapter({ fetch, sleep: noSleep }).deploy(input({ regionHint: "eu-west" }), cred);
    expect((bodies["POST /groups/g9/clusters"] as { replicationSpecs: { regionConfigs: { regionName: string }[] }[] }).replicationSpecs[0]!.regionConfigs[0]!.regionName).toBe("US_EAST_1");
  });

  it("refuses when the organization already has a Free cluster, before creating anything", async () => {
    const { fetch, calls } = fake((_m, p) => {
      if (p === "/orgs") return { json: org };
      if (p.startsWith("/orgs/org1/groups")) return { json: { results: [{ id: "g1", name: "old" }] } };
      if (p.startsWith("/groups/g1/clusters")) return { json: { results: [m0("Cluster0")] } };
      return undefined;
    });
    await expect(createAtlasAdapter({ fetch }).deploy(input(), cred)).rejects.toThrow(/already has a Free cluster: Cluster0 \(project old\)/);
    expect(calls.some((c) => c.startsWith("POST"))).toBe(false);
  });

  it("deletes the cluster and project when the cluster isn't ready in time", async () => {
    let t = 0;
    let deleted = false;
    const { fetch, calls } = fake((m, p) => {
      if (p === "/orgs") return { json: org };
      if (p.startsWith("/orgs/org1/groups")) return { json: { results: [] } };
      if (m === "POST" && p === "/groups") return { json: { id: "g9" } };
      if (p.startsWith("/groups/g9/clusters/provider/regions")) return { json: regions };
      if (m === "POST") return { status: 201, json: {} };
      if (m === "DELETE" && p === "/groups/g9/clusters/shop-db") {
        deleted = true;
        return { status: 202, json: {} };
      }
      if (m === "GET" && p === "/groups/g9/clusters/shop-db") {
        return deleted ? { status: 404, json: { detail: "gone", errorCode: "CLUSTER_NOT_FOUND" } } : { json: m0("shop-db", { stateName: "CREATING" }) };
      }
      if (m === "DELETE" && p === "/groups/g9") return { status: 204, json: undefined };
      return undefined;
    });
    const adapter = createAtlasAdapter({ fetch, sleep: async () => void (t += 10_000), now: () => new Date(t), readyTimeoutMs: 30_000 });
    await expect(adapter.deploy(input(), cred)).rejects.toThrow(/wasn't ready after/);
    expect(calls.slice(-3)).toEqual(["DELETE /groups/g9/clusters/shop-db", "GET /groups/g9/clusters/shop-db", "DELETE /groups/g9"]);
  });

  it("refuses other layers and engines", async () => {
    const { fetch } = fake(() => undefined);
    const adapter = createAtlasAdapter({ fetch });
    await expect(adapter.deploy(input({ spec: { layer: "storage", expectedSizeGB: 1, env: {} } }), cred)).rejects.toThrow(/storage/);
    await expect(adapter.deploy(input({ spec: { layer: "database", engine: "postgres", expectedSizeMB: 0, env: {} } }), cred)).rejects.toThrow(/not postgres/);
  });
});

describe("atlas destroy", () => {
  it("deletes the cluster, waits until it is gone, then deletes the project", async () => {
    let gets = 0;
    const { fetch, calls, headers } = fake((m, p) => {
      if (m === "DELETE" && p === "/groups/g9/clusters/shop-db") return { status: 202, json: {} };
      if (m === "GET" && p === "/groups/g9/clusters/shop-db") return ++gets < 2 ? { json: m0("shop-db", { stateName: "DELETING" }) } : { status: 404, json: { detail: "gone" } };
      if (m === "DELETE" && p === "/groups/g9") return { status: 204, json: undefined };
      return undefined;
    });
    await createAtlasAdapter({ fetch, sleep: noSleep }).destroy({ resourceId: "g9/shop-db", layer: "database" }, cred);
    expect(calls).toEqual([
      "DELETE /groups/g9/clusters/shop-db",
      "GET /groups/g9/clusters/shop-db",
      "GET /groups/g9/clusters/shop-db",
      "DELETE /groups/g9",
    ]);
    expect(headers[1]!.Accept).toBe("application/vnd.atlas.2023-02-01+json");
  });

  it("still deletes the project when the cluster is already gone", async () => {
    const { fetch, calls } = fake((m, p) => {
      if (p === "/groups/g9/clusters/shop-db") return { status: 404, json: { detail: "gone" } };
      if (m === "DELETE" && p === "/groups/g9") return { status: 204, json: undefined };
      return undefined;
    });
    await createAtlasAdapter({ fetch, sleep: noSleep }).destroy({ resourceId: "g9/shop-db", layer: "database" }, cred);
    expect(calls.at(-1)).toBe("DELETE /groups/g9");
  });

  it("rejects a malformed resource id", async () => {
    const { fetch } = fake(() => undefined);
    await expect(createAtlasAdapter({ fetch }).destroy({ resourceId: "g9", layer: "database" }, cred)).rejects.toThrow(/projectId/);
  });
});

describe("helpers", () => {
  it("recognises Free clusters", () => {
    expect([m0("a"), dedicated].map((c) => isFreeCluster(c as never))).toEqual([true, false]);
  });

  it("makes cluster names Atlas accepts", () => {
    expect(clusterNameFor("shop-db")).toBe("shop-db");
    expect(clusterNameFor("my_long.project-name-database-primary")).toBe("my-long-project-name-da");
    expect(clusterNameFor("___")).toBe("freeweave");
  });

  it("orders regions near the hint first", () => {
    expect(atlasRegionPreference("ap-northeast")[0]).toBe("AP_NORTHEAST_1");
    expect(atlasRegionPreference("eu-central")[0]).toBe("EU_CENTRAL_1");
    expect(atlasRegionPreference(undefined)[0]).toBe("US_EAST_1");
  });
});

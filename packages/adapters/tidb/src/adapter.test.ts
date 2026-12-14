import { createHash } from "node:crypto";
import type { ComponentSpec, DeployInput, FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import {
  clusterNameFor,
  connectionUrls,
  createTidbAdapter,
  digestAuthorization,
  parseDigestChallenge,
  parseTidbKey,
  tidbRegionPreference,
  type TidbCluster,
} from "./adapter.js";

type Route = (method: string, url: string, body: unknown) => { status?: number; json: unknown } | undefined;
const CHALLENGE = 'Digest realm="tidb.cloud", domain="", nonce="n0nce", algorithm=MD5, qop="auth", stale=false';

/** Fake TiDB Cloud: answers 401 with a Digest challenge until a request carries Authorization. */
function fake(route: Route) {
  const calls: string[] = [];
  const bodies: Record<string, unknown> = {};
  const auths: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const short = url.replace("https://serverless.tidbapi.com/v1beta1", "").replace("https://iam.tidbapi.com/v1beta1", "IAM");
    if (!init.headers.Authorization) {
      return { ok: false, status: 401, json: async () => ({}), headers: { get: (n: string) => (n.toLowerCase() === "www-authenticate" ? CHALLENGE : null) } };
    }
    calls.push(`${init.method} ${short}`);
    auths.push(init.headers.Authorization);
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    if (body !== undefined) bodies[`${init.method} ${short}`] = body;
    const r = route(init.method, short, body) ?? { status: 404, json: { message: `no route for ${init.method} ${short}` } };
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json };
  };
  return { fetch, calls, bodies, auths };
}

const cred = { provider: "tidb", token: "PUBKEY:privkey" };
const cluster = (extra: Partial<TidbCluster> = {}): TidbCluster => ({
  clusterId: "1000",
  displayName: "shop-db",
  state: "ACTIVE",
  servicePlan: "Starter",
  userPrefix: "3pTAoNNegb47Uc8",
  endpoints: { public: { host: "gateway01.ap-northeast-1.prod.aws.tidbcloud.com", port: 4000 } },
  ...extra,
});
const dbSpec = { layer: "database", engine: "mysql", expectedSizeMB: 100, env: {} } as ComponentSpec;

function deployInput(spec: ComponentSpec = dbSpec, logs: string[] = []): DeployInput {
  return {
    project: "shop",
    component: "db",
    spec,
    resourceName: "shop-db",
    env: {},
    secretEnvKeys: [],
    dependencies: [],
    regionHint: "ap-northeast",
    baseDir: ".",
    readFile: async () => new Uint8Array(),
    listFiles: async () => [],
    log: (m) => logs.push(m),
  };
}
const quick = { sleep: async () => {}, password: () => "Pw0rdXYZ" };

describe("helpers", () => {
  it("parses PUBLIC_KEY:PRIVATE_KEY", () => {
    expect(parseTidbKey(" A : b ")).toEqual({ publicKey: "A", privateKey: "b" });
    expect(() => parseTidbKey("nope")).toThrow(/PUBLIC_KEY:PRIVATE_KEY/);
  });

  it("parses a Digest challenge and signs a request as RFC 7616 describes", () => {
    const c = parseDigestChallenge(CHALLENGE);
    expect(c).toMatchObject({ realm: "tidb.cloud", nonce: "n0nce", algorithm: "MD5", qop: "auth", stale: "false", domain: "" });
    expect(parseDigestChallenge('digest qop="auth,auth-int",nonce=abc')).toEqual({ qop: "auth,auth-int", nonce: "abc" });
    const h = digestAuthorization(c, "PUBKEY", "privkey", "GET", "/v1beta1/clusters?pageSize=100", "cn");
    const md5 = (s: string) => createHash("md5").update(s).digest("hex");
    const expected = md5(`${md5("PUBKEY:tidb.cloud:privkey")}:n0nce:00000001:cn:auth:${md5("GET:/v1beta1/clusters?pageSize=100")}`);
    expect(h).toContain(`response="${expected}"`);
    expect(h).toMatch(/^Digest username="PUBKEY", realm="tidb.cloud", nonce="n0nce", uri="\/v1beta1\/clusters\?pageSize=100"/);
    expect(h).toContain('qop=auth, nc=00000001, cnonce="cn"');
  });

  it("makes valid cluster names and picks regions near the hint", () => {
    expect(clusterNameFor("shop_db")).toBe("shop-db");
    expect(clusterNameFor("db")).toBe("freeweave-db");
    expect(clusterNameFor("x".repeat(80))).toHaveLength(64);
    expect(tidbRegionPreference("ap-northeast")[0]).toBe("aws-ap-northeast-1");
    expect(tidbRegionPreference("eu-west")[0]).toBe("aws-eu-central-1");
    expect(tidbRegionPreference(undefined)[0]).toBe("aws-us-east-1");
  });

  it("builds TLS connection strings for mysql2 and Prisma", () => {
    const u = connectionUrls("abc.root", "p@ss", "h.example", 4000);
    expect(u.url).toBe("mysql://abc.root:p%40ss@h.example:4000/test?ssl=%7B%22rejectUnauthorized%22%3Atrue%7D");
    expect(u.prismaUrl).toBe("mysql://abc.root:p%40ss@h.example:4000/test?sslaccept=strict");
  });
});

describe("TiDB Cloud adapter", () => {
  it("verifies the key with Digest auth and returns the organization", async () => {
    const f = fake((m, u) => (u.startsWith("IAM/projects") ? { json: { projects: [{ id: "p1", org_id: "org9", name: "Default Project" }] } } : undefined));
    expect(await createTidbAdapter({ fetch: f.fetch }).verify(cred)).toEqual({ provider: "tidb", accountId: "org9", label: "org org9" });
    expect(f.auths[0]).toMatch(/^Digest username="PUBKEY"/);
  });

  it("explains a rejected key", async () => {
    const f = fake(() => ({ status: 401, json: { message: "invalid key" } }));
    await expect(createTidbAdapter({ fetch: f.fetch }).verify(cred)).rejects.toThrow(/invalid key.*PUBLIC_KEY:PRIVATE_KEY/);
  });

  it("counts Starter instances and warns about one with a spending limit", async () => {
    const f = fake((m, u) =>
      u.startsWith("/clusters?")
        ? { json: { clusters: [cluster(), cluster({ clusterId: "2", displayName: "paid", spendingLimit: { monthly: 1000 } }), cluster({ clusterId: "3", servicePlan: "Essential" }), cluster({ clusterId: "4", state: "DELETING" })] } }
        : undefined,
    );
    const snap = await createTidbAdapter({ fetch: f.fetch }).quota(cred);
    expect(snap.usages).toEqual([{ key: "clusters", used: 2, limit: 5 }]);
    expect(snap.warnings).toEqual(["TiDB Cloud cluster paid has a spending limit, so it is billed past the free quota"]);
  });

  it("spend guard: present with Starter clusters only, missing with a spending limit or a paid plan", async () => {
    const ok = fake((m, u) => (u.startsWith("/clusters?") ? { json: { clusters: [cluster(), cluster({ clusterId: "4", state: "DELETING", spendingLimit: { monthly: 5 } })] } } : undefined));
    expect(await createTidbAdapter({ fetch: ok.fetch }).spendGuard!(cred)).toEqual({ status: "present", details: ["1 Starter cluster, none with a spending limit"] });
    const bad = fake((m, u) =>
      u.startsWith("/clusters?") ? { json: { clusters: [cluster(), cluster({ clusterId: "2", displayName: "paid", spendingLimit: { monthly: 1000 } }), cluster({ clusterId: "3", displayName: "ess", servicePlan: "Essential" })] } } : undefined,
    );
    const s = await createTidbAdapter({ fetch: bad.fetch }).spendGuard!(cred);
    expect(s.status).toBe("missing");
    expect(s.details).toEqual(["Billable: paid (spending limit 1000), ess (Essential)"]);
    expect(s.steps![0]).toMatch(/spending limit to 0/);
  });

  it("follows pages when listing clusters", async () => {
    const f = fake((m, u) => {
      if (u === "/clusters?pageSize=100") return { json: { clusters: [cluster()], nextPageToken: "t2" } };
      if (u === "/clusters?pageSize=100&pageToken=t2") return { json: { clusters: [cluster({ clusterId: "2" })] } };
      return undefined;
    });
    expect((await createTidbAdapter({ fetch: f.fetch }).quota(cred)).usages[0]!.used).toBe(2);
  });

  it("creates a free Starter cluster near the hint, waits for it, and returns TLS URLs", async () => {
    let polls = 0;
    const f = fake((m, u) => {
      if (m === "GET" && u.startsWith("/clusters?")) return { json: { clusters: [] } };
      if (u.startsWith("/regions")) return { json: { regions: [{ name: "regions/aws-us-east-1", regionId: "aws-us-east-1" }, { name: "regions/aws-ap-northeast-1", regionId: "aws-ap-northeast-1" }] } };
      if (m === "POST" && u === "/clusters") return { json: { clusterId: "1000", displayName: "shop-db", state: "CREATING" } };
      if (m === "GET" && u === "/clusters/1000") return { json: ++polls < 2 ? cluster({ state: "CREATING", endpoints: undefined }) : cluster() };
      return undefined;
    });
    const logs: string[] = [];
    const res = await createTidbAdapter({ fetch: f.fetch, ...quick }).deploy(deployInput(dbSpec, logs), cred);
    expect(f.bodies["POST /clusters"]).toEqual({
      displayName: "shop-db",
      region: { name: "regions/aws-ap-northeast-1" },
      rootPassword: "Pw0rdXYZ",
      spendingLimit: { monthly: 0 },
    });
    expect(f.calls).toContain("GET /regions?cloudProvider=aws&servicePlan=Starter");
    expect(res.resourceId).toBe("1000");
    expect(res.outputs).toEqual({
      clusterId: "1000",
      host: "gateway01.ap-northeast-1.prod.aws.tidbcloud.com",
      port: "4000",
      user: "3pTAoNNegb47Uc8.root",
      database: "test",
      region: "aws-ap-northeast-1",
    });
    expect(res.secrets.password).toBe("Pw0rdXYZ");
    expect(res.secrets.url).toMatch(/^mysql:\/\/3pTAoNNegb47Uc8\.root:Pw0rdXYZ@gateway01\.ap-northeast-1\.prod\.aws\.tidbcloud\.com:4000\/test\?ssl=/);
    expect(res.secrets.prismaUrl).toMatch(/\?sslaccept=strict$/);
    expect(logs.join("\n")).toMatch(/requires TLS/);
  });

  it("refuses when the organization has used its five Starter instances", async () => {
    const f = fake((m, u) => (u.startsWith("/clusters?") ? { json: { clusters: Array.from({ length: 5 }, (_, i) => cluster({ clusterId: String(i) })) } } : undefined));
    await expect(createTidbAdapter({ fetch: f.fetch, ...quick }).deploy(deployInput(), cred)).rejects.toThrow(/5 free Starter instances/);
    expect(f.calls.some((c) => c.startsWith("POST"))).toBe(false);
  });

  it("deletes a cluster that never became ready", async () => {
    let t = 0;
    const f = fake((m, u) => {
      if (m === "GET" && u.startsWith("/clusters?")) return { json: { clusters: [] } };
      if (u.startsWith("/regions")) return { json: { regions: [] } };
      if (m === "POST") return { json: { clusterId: "1000" } };
      if (m === "GET" && u === "/clusters/1000") return { json: cluster({ state: "CREATING" }) };
      if (m === "DELETE") return { json: {} };
      return undefined;
    });
    const adapter = createTidbAdapter({ fetch: f.fetch, ...quick, readyTimeoutMs: 1, now: () => new Date((t += 1000)) });
    await expect(adapter.deploy(deployInput(), cred)).rejects.toThrow(/wasn't ACTIVE/);
    expect(f.calls.at(-1)).toBe("DELETE /clusters/1000");
    expect(f.bodies["POST /clusters"]).toMatchObject({ region: { name: "regions/aws-us-east-1" } });
  });

  it("only deploys MySQL databases", async () => {
    const f = fake(() => undefined);
    const a = createTidbAdapter({ fetch: f.fetch, ...quick });
    await expect(a.deploy(deployInput({ ...dbSpec, engine: "postgres" } as ComponentSpec), cred)).rejects.toThrow(/MySQL, not postgres/);
    await expect(a.deploy(deployInput({ layer: "storage", expectedSizeGB: 1, env: {} } as ComponentSpec), cred)).rejects.toThrow(/only provides databases/);
  });

  it("destroys the cluster, and treats a missing one as gone", async () => {
    const ok = fake((m) => (m === "DELETE" ? { json: {} } : undefined));
    await createTidbAdapter({ fetch: ok.fetch }).destroy({ resourceId: "1000", layer: "database" }, cred);
    expect(ok.calls).toEqual(["DELETE /clusters/1000"]);
    const gone = fake(() => undefined);
    await expect(createTidbAdapter({ fetch: gone.fetch }).destroy({ resourceId: "1000", layer: "database" }, cred)).resolves.toBeUndefined();
  });
});

describe("tidb setup", () => {
  it("names the API key page and the role that can create clusters", () => {
    const steps = createTidbAdapter().setup!({}).steps.join("\n");
    expect(steps).toMatch(/Organization Settings → API Keys/);
    expect(steps).toMatch(/Organization Owner, or Project Owner of the default project/);
    expect(steps).toContain("PUBLIC_KEY:PRIVATE_KEY");
  });
});

import type { ComponentSpec, DeployInput, FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import {
  createGrafanaAdapter,
  grafanaRegionPreference,
  otlpBaseUrl,
  otlpHeadersFor,
  parseGrafanaToken,
  policyNameFor,
  stackSlugFor,
  type GrafanaStack,
} from "./adapter.js";

type Route = (method: string, url: string, body: unknown) => { status?: number; json: unknown } | undefined;

function fake(route: Route) {
  const calls: string[] = [];
  const bodies: Record<string, unknown> = {};
  const auths: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const method = init.method ?? "GET";
    const short = url.replace("https://www.grafana.com/api/v1", "AUTH").replace("https://grafana.com/api", "");
    calls.push(`${method} ${short}`);
    auths.push(init.headers.Authorization!);
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    if (body !== undefined) bodies[`${method} ${short}`] = body;
    const r = route(method, short, body) ?? { status: 404, json: { message: `no route for ${method} ${short}` } };
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json };
  };
  return { fetch, calls, bodies, auths };
}

const cred = { provider: "grafana", token: "acme:glc_secret" };
const org = { id: 42, slug: "acme", name: "Acme" };
const stack = (extra: Partial<GrafanaStack> = {}): GrafanaStack => ({
  id: 123456,
  slug: "acme",
  url: "https://acme.grafana.net",
  status: "active",
  regionSlug: "prod-ap-northeast-0",
  hmInstancePromCurrentActiveSeries: 1200,
  ...extra,
});
const NOW = new Date("2026-12-07T10:00:00Z");
const noSleep = async () => {};
const obsSpec = { layer: "observability", expectedLogsGBPerMonth: 1, expectedTracesGBPerMonth: 1, expectedActiveSeries: 100, env: {} } as ComponentSpec;

function deployInput(logs: string[] = []): DeployInput {
  return {
    project: "shop",
    component: "obs",
    spec: obsSpec,
    resourceName: "shop-obs",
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

const billedFree = {
  items: [
    { dimensionId: "hl", dimensionName: "Logs", unit: "GB", includedUsage: 50, totalUsage: 3.2, overage: 0, amountDue: 0 },
    { dimensionId: "ht", dimensionName: "Traces", unit: "GB", includedUsage: 50, totalUsage: 0.4, overage: 0, amountDue: 0 },
    { dimensionId: "hm", dimensionName: "Metrics", unit: "series", includedUsage: 10000, totalUsage: 1200, overage: 0, amountDue: 0 },
  ],
};

describe("parseGrafanaToken", () => {
  it("splits ORG_SLUG:glc_…", () => {
    expect(parseGrafanaToken("acme:glc_abc")).toEqual({ org: "acme", token: "glc_abc" });
  });
  it("reads the org id from a bare token's payload when it has one", () => {
    const token = `glc_${Buffer.from(JSON.stringify({ o: "42", n: "fw", k: "x" })).toString("base64")}`;
    expect(parseGrafanaToken(token)).toEqual({ org: "42", token });
  });
  it("explains the format and the scopes", () => {
    for (const t of ["glc_bm90LWpzb24", "acme:not-a-glc", ":glc_x", "plain"]) expect(() => parseGrafanaToken(t)).toThrow(/ORG_SLUG:glc_/);
    expect(() => parseGrafanaToken("plain")).toThrow(/accesspolicies:write/);
  });
});

describe("names and URLs", () => {
  it("makes stack slugs and policy names Grafana accepts", () => {
    expect(stackSlugFor("shop-obs")).toBe("shopobs");
    expect(stackSlugFor("1-a-very-long-project-name-with-observability")).toBe("averylongprojectnamewithobser");
    expect(stackSlugFor("---")).toBe("freeweave");
    expect(policyNameFor("Shop.obs")).toBe("freeweave-shop-obs");
  });
  it("appends /otlp to the gateway once", () => {
    expect(otlpBaseUrl("https://otlp-gateway-prod-us-east-0.grafana.net")).toBe("https://otlp-gateway-prod-us-east-0.grafana.net/otlp");
    expect(otlpBaseUrl("https://otlp-gateway-prod-us-east-0.grafana.net/otlp/")).toBe("https://otlp-gateway-prod-us-east-0.grafana.net/otlp");
  });
  it("builds Basic auth from instance id and token", () => {
    expect(otlpHeadersFor(123, "glc_t")).toBe(`Authorization=Basic ${Buffer.from("123:glc_t").toString("base64")}`);
  });
  it("prefers nearby regions", () => {
    expect(grafanaRegionPreference("ap-northeast")[0]!.test("prod-ap-northeast-0")).toBe(true);
    expect(grafanaRegionPreference("eu-central")[0]!.test("eu")).toBe(true);
    expect(grafanaRegionPreference(undefined)[0]!.test("us")).toBe(true);
  });
});

describe("grafana verify", () => {
  it("reads the org named in the key with the bearer token", async () => {
    const { fetch, calls, auths } = fake((_m, u) => (u === "/orgs/acme" ? { json: org } : undefined));
    expect(await createGrafanaAdapter({ fetch }).verify(cred)).toEqual({ provider: "grafana", accountId: "42", label: "Acme (acme)" });
    expect(calls).toEqual(["GET /orgs/acme"]);
    expect(auths[0]).toBe("Bearer glc_secret");
  });
  it("names the scopes when the token is refused", async () => {
    const { fetch } = fake(() => ({ status: 403, json: { message: "forbidden" } }));
    await expect(createGrafanaAdapter({ fetch }).verify(cred)).rejects.toThrow(/stacks:write/);
  });
});

describe("grafana quota", () => {
  it("counts stacks, live active series and this month's logs and traces", async () => {
    const { fetch, calls } = fake((_m, u) => {
      if (u === "/orgs/acme") return { json: org };
      if (u === "/instances?orgSlug=acme") return { json: { items: [stack(), stack({ slug: "gone", status: "deleted" })] } };
      if (u === "/orgs/acme/billed-usage?month=12&year=2026") return { json: billedFree };
      return undefined;
    });
    const snap = await createGrafanaAdapter({ fetch, now: () => NOW }).quota(cred);
    expect(calls).toContain("GET /orgs/acme/billed-usage?month=12&year=2026");
    expect(snap.confidence).toBe("official");
    expect(snap.usages).toEqual([
      { key: "stacks", used: 1, limit: 1 },
      { key: "activeSeries", used: 1200, limit: 10_000 },
      { key: "logsGB", used: 3.2, limit: 50, resetsAt: "2027-01-01T00:00:00.000Z" },
      { key: "tracesGB", used: 0.4, limit: 50, resetsAt: "2027-01-01T00:00:00.000Z" },
    ]);
    expect(snap.warnings).toEqual([]);
  });

  it("warns about usage over the included amount, amounts due and series over the limit", async () => {
    const { fetch } = fake((_m, u) => {
      if (u === "/orgs/acme") return { json: org };
      if (u.startsWith("/instances?")) return { json: { items: [stack({ hmInstancePromCurrentActiveSeries: 12_500 })] } };
      if (u.includes("billed-usage"))
        return { json: { items: [{ dimensionName: "Logs", unit: "GB", includedUsage: 50, totalUsage: 61, overage: 11, amountDue: 0 }, { dimensionName: "Metrics", unit: "series", amountDue: 8 }] } };
      return undefined;
    });
    const snap = await createGrafanaAdapter({ fetch, now: () => NOW }).quota(cred);
    expect(snap.usages.find((u) => u.key === "tracesGB")!.used).toBe(0);
    expect(snap.warnings).toEqual([
      "Grafana Cloud Logs: 61 GB this month is over the 50 included; on Free the excess is not billed but may be discarded",
      "Grafana Cloud Metrics has 8 due this month: this organization is not on the Free plan",
      "Grafana Cloud stack acme has 12500 active series, over the Free 10,000; series above it may be discarded",
    ]);
  });

  it("says what is missing when billed usage can't be read", async () => {
    const { fetch } = fake((_m, u) => {
      if (u === "/orgs/acme") return { json: org };
      if (u.startsWith("/instances?")) return { json: { items: [] } };
      if (u.includes("billed-usage")) return { status: 403, json: { message: "missing scope" } };
      return undefined;
    });
    const snap = await createGrafanaAdapter({ fetch, now: () => NOW }).quota(cred);
    expect(snap.usages.map((u) => u.key)).toEqual(["stacks", "activeSeries"]);
    expect(snap.warnings).toEqual(["Couldn't read Grafana Cloud billed usage (403); the key needs orgs:read and org-billing-info:read"]);
  });
});

/** An org with or without a stack, and the auth endpoints. */
function deployRoutes(opts: { stacks: GrafanaStack[]; policyConflict?: boolean; billed?: unknown }) {
  let polls = 0;
  const route: Route = (m, u) => {
    if (u === "/orgs/acme") return { json: org };
    if (u.includes("billed-usage")) return { json: opts.billed ?? billedFree };
    if (u === "/instances?orgSlug=acme") return { json: { items: opts.stacks } };
    if (m === "GET" && u === "/stack-regions")
      return { json: { items: [{ slug: "us", status: "active" }, { slug: "eu", status: "active" }, { slug: "prod-ap-northeast-0", status: "active" }] } };
    if (m === "POST" && u === "/instances") return { json: stack({ slug: "shopobs", status: "creating", regionSlug: undefined }) };
    if (m === "GET" && u === "/instances/shopobs") return { json: stack({ slug: "shopobs", status: polls++ < 1 ? "creating" : "active" }) };
    if (m === "POST" && u === "AUTH/accesspolicies?region=prod-ap-northeast-0")
      return opts.policyConflict ? { status: 409, json: { message: "exists" } } : { json: { id: "pol-1", name: "freeweave-shop-obs" } };
    if (m === "GET" && u === "AUTH/accesspolicies?region=prod-ap-northeast-0&name=freeweave-shop-obs") return { json: { items: [{ id: "pol-old", name: "freeweave-shop-obs" }] } };
    if (m === "POST" && u === "AUTH/tokens?region=prod-ap-northeast-0") return { json: { id: "tok-1", token: "glc_write" } };
    if (m === "GET" && u.endsWith("/connections")) return { json: { otlpHttpUrl: "https://otlp-gateway-prod-ap-northeast-0.grafana.net" } };
    if (m === "DELETE") return { status: 204, json: undefined };
    return undefined;
  };
  return route;
}

describe("grafana deploy", () => {
  it("reuses the org's stack and makes a stack-scoped OTLP write token", async () => {
    const { fetch, calls, bodies } = fake(deployRoutes({ stacks: [stack()] }));
    const logs: string[] = [];
    const res = await createGrafanaAdapter({ fetch, now: () => NOW, sleep: noSleep }).deploy(deployInput(logs), cred);
    expect(calls).not.toContain("POST /instances");
    expect(bodies["POST AUTH/accesspolicies?region=prod-ap-northeast-0"]).toEqual({
      name: "freeweave-shop-obs",
      displayName: "FreeWeave shop-obs (OTLP write)",
      scopes: ["metrics:write", "logs:write", "traces:write"],
      realms: [{ type: "stack", identifier: "123456", labelPolicies: [] }],
    });
    expect(bodies["POST AUTH/tokens?region=prod-ap-northeast-0"]).toMatchObject({ accessPolicyId: "pol-1" });
    expect(res).toEqual({
      resourceId: "prod-ap-northeast-0/pol-1/tok-1/acme/existing",
      outputs: {
        otlpUrl: "https://otlp-gateway-prod-ap-northeast-0.grafana.net/otlp",
        stack: "acme",
        grafanaUrl: "https://acme.grafana.net",
        instanceId: "123456",
        region: "prod-ap-northeast-0",
      },
      secrets: { token: "glc_write", otlpHeaders: `Authorization=Basic ${Buffer.from("123456:glc_write").toString("base64")}` },
    });
    expect(logs[0]).toMatch(/already exists in acme; using it/);
    expect(JSON.stringify(logs)).not.toContain("glc_write");
  });

  it("creates the stack near the region hint when the org has none, and waits for it", async () => {
    const { fetch, calls, bodies } = fake(deployRoutes({ stacks: [] }));
    const res = await createGrafanaAdapter({ fetch, now: () => NOW, sleep: noSleep }).deploy(deployInput(), cred);
    expect(bodies["POST /instances"]).toEqual({ name: "shopobs", slug: "shopobs", region: "prod-ap-northeast-0", description: "FreeWeave shop", labels: { "managed-by": "freeweave" } });
    expect(calls.filter((c) => c === "GET /instances/shopobs")).toHaveLength(2);
    expect(res.resourceId).toBe("prod-ap-northeast-0/pol-1/tok-1/shopobs/created");
  });

  it("reuses a policy left by an earlier deploy", async () => {
    const { fetch, bodies } = fake(deployRoutes({ stacks: [stack()], policyConflict: true }));
    const res = await createGrafanaAdapter({ fetch, now: () => NOW, sleep: noSleep }).deploy(deployInput(), cred);
    expect(bodies["POST AUTH/tokens?region=prod-ap-northeast-0"]).toMatchObject({ accessPolicyId: "pol-old" });
    expect(res.resourceId).toBe("prod-ap-northeast-0/pol-old/tok-1/acme/existing");
  });

  it("refuses an org with billed usage due", async () => {
    const { fetch, calls } = fake(deployRoutes({ stacks: [stack()], billed: { items: [{ dimensionName: "Logs", amountDue: 3 }] } }));
    await expect(createGrafanaAdapter({ fetch, now: () => NOW }).deploy(deployInput(), cred)).rejects.toThrow(/isn't on the Free plan/);
    expect(calls.some((c) => c.startsWith("POST"))).toBe(false);
  });

  it("cleans up the policy and the stack it created when a later step fails", async () => {
    const base = deployRoutes({ stacks: [] });
    const { fetch, calls } = fake((m, u, b) => (u.endsWith("/connections") ? { status: 500, json: { message: "boom" } } : base(m, u, b)));
    await expect(createGrafanaAdapter({ fetch, now: () => NOW, sleep: noSleep }).deploy(deployInput(), cred)).rejects.toThrow(/500/);
    expect(calls).toContain("DELETE AUTH/accesspolicies/pol-1?region=prod-ap-northeast-0");
    expect(calls).toContain("DELETE /instances/shopobs");
  });

  it("never deletes a stack it reused when a later step fails", async () => {
    const base = deployRoutes({ stacks: [stack()] });
    const { fetch, calls } = fake((m, u, b) => (u.startsWith("AUTH/tokens") ? { status: 400, json: { message: "bad" } } : base(m, u, b)));
    await expect(createGrafanaAdapter({ fetch, now: () => NOW, sleep: noSleep }).deploy(deployInput(), cred)).rejects.toThrow();
    expect(calls).toContain("DELETE AUTH/accesspolicies/pol-1?region=prod-ap-northeast-0");
    expect(calls.some((c) => c.startsWith("DELETE /instances"))).toBe(false);
  });

  it("rejects other layers", async () => {
    const { fetch } = fake(() => undefined);
    const input = { ...deployInput(), spec: { layer: "database", engine: "postgres", expectedSizeMB: 0, env: {} } as ComponentSpec };
    await expect(createGrafanaAdapter({ fetch }).deploy(input, cred)).rejects.toThrow(/deploy\(database\)/);
  });
});

describe("grafana destroy", () => {
  it("deletes the token and policy but keeps a stack it didn't create", async () => {
    const { fetch, calls } = fake((m) => (m === "DELETE" ? { status: 204, json: undefined } : undefined));
    await createGrafanaAdapter({ fetch }).destroy({ resourceId: "eu/pol-1/tok-1/acme/existing", layer: "observability" }, cred);
    expect(calls).toEqual(["DELETE AUTH/tokens/tok-1?region=eu", "DELETE AUTH/accesspolicies/pol-1?region=eu"]);
  });

  it("deletes a stack it created, and treats missing pieces as gone", async () => {
    const { fetch, calls } = fake((m, u) => (u.startsWith("AUTH/tokens") ? { status: 404, json: {} } : m === "DELETE" ? { status: 204, json: undefined } : undefined));
    await createGrafanaAdapter({ fetch }).destroy({ resourceId: "eu/pol-1/tok-1/shopobs/created", layer: "observability" }, cred);
    expect(calls).toEqual(["DELETE AUTH/tokens/tok-1?region=eu", "DELETE AUTH/accesspolicies/pol-1?region=eu", "DELETE /instances/shopobs"]);
  });

  it("refuses a resource id it didn't make", async () => {
    const { fetch } = fake(() => undefined);
    await expect(createGrafanaAdapter({ fetch }).destroy({ resourceId: "pol-1", layer: "observability" }, cred)).rejects.toThrow(/Unexpected Grafana Cloud resource id/);
  });
});

describe("grafana placement", () => {
  it("places an observability component on an org that already has its one Free stack", async () => {
    const { parseStack, plan } = await import("@freeweave/core");
    const { meta } = await import("./meta.js");
    const stack = parseStack("project: p\nusage: personal\ncomponents:\n  obs:\n    layer: observability\n");
    const snapshots = {
      grafana: { provider: "grafana", takenAt: "2026-12-08T00:00:00Z", confidence: "official" as const, usages: [{ key: "stacks", used: 1, limit: 1 }] },
    };
    const res = plan({ stack, adapters: [meta], registered: new Set(["grafana"]), snapshots });
    expect(res.placements.find((p) => p.component === "obs")?.provider).toBe("grafana");
  });
});

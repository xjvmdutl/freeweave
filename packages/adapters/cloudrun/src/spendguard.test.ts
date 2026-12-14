import { generateKeyPairSync } from "node:crypto";
import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createCloudRunAdapter } from "./adapter.js";
import { GUARD_BUDGET, KILL_SWITCH_GUIDE } from "./spendguard.js";

// A throwaway key made for this run: nothing secret is written in the test.
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = {
  type: "service_account",
  project_id: "trudy-prod",
  private_key_id: "kid1",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "deployer@trudy-prod.iam.gserviceaccount.com",
};
const BILLING = "0123AB-CDEF45-678901";
const cred = { provider: "cloudrun", token: JSON.stringify(KEY), accountId: BILLING };
const TOPIC = "projects/trudy-prod/topics/freeweave-billing";

type Reply = { status?: number; json?: unknown } | undefined;
type Route = (method: string, url: string, body: unknown) => Reply;

function fake(route: Route) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const fetch: FetchLike = async (url, init) => {
    let body: unknown = init.body;
    if (typeof init.body === "string" && init.headers["Content-Type"] === "application/json") body = JSON.parse(init.body);
    calls.push({ method: init.method, url, body });
    const r: Reply =
      url === "https://oauth2.googleapis.com/token"
        ? { json: { access_token: "ya29.token", expires_in: 3599 } }
        : (route(init.method, url, body) ?? { status: 404, json: { error: { code: 404, message: `no route for ${init.method} ${url}`, status: "NOT_FOUND" } } });
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json ?? {} };
  };
  const find = (method: string, part: string) => calls.filter((c) => c.method === method && c.url.includes(part));
  return { fetch, calls, find };
}

const adapterWith = (fetch: FetchLike) => createCloudRunAdapter({ fetch, now: () => new Date("2026-12-12T03:04:05Z"), sleep: async () => {} });

const linked = { json: { billingAccountName: `billingAccounts/${BILLING}`, billingEnabled: true } };
const service = (name: string, over: Record<string, unknown> = {}) => ({
  name: `projects/trudy-prod/locations/us-west1/services/${name}`,
  labels: { "managed-by": "freeweave" },
  template: { scaling: { minInstanceCount: 0, maxInstanceCount: 1 }, containers: [{ resources: { cpuIdle: true } }] },
  ...over,
});

interface World {
  budgets?: unknown[];
  budgetsError?: Reply;
  subscriptions?: Record<string, string[]>;
  services?: unknown[];
  projectNumber?: string;
}

/** Billing info, budgets, subscriptions, Cloud Run services and the project, as Google would answer them. */
function world(w: World): Route {
  return (method, url) => {
    if (url.endsWith("/v1/projects/trudy-prod/billingInfo")) return linked;
    if (method === "GET" && url.startsWith(`https://billingbudgets.googleapis.com/v1/billingAccounts/${BILLING}/budgets`)) {
      return w.budgetsError ?? { json: { budgets: w.budgets ?? [] } };
    }
    const sub = /^https:\/\/pubsub\.googleapis\.com\/v1\/(projects\/[^/]+\/topics\/[^/?]+)\/subscriptions/.exec(url);
    if (method === "GET" && sub) return { json: { subscriptions: w.subscriptions?.[sub[1]!] ?? [] } };
    if (method === "GET" && url.startsWith("https://run.googleapis.com/v2/projects/trudy-prod/locations/us-west1/services")) {
      return { json: { services: w.services ?? [] } };
    }
    if (method === "GET" && /^https:\/\/run\.googleapis\.com\/v2\/projects\/trudy-prod\/locations\/[^/]+\/services(?:[/?]|$)/.test(url)) return { json: {} };
    if (method === "GET" && url === "https://cloudresourcemanager.googleapis.com/v3/projects/trudy-prod") {
      return { json: { name: `projects/${w.projectNumber ?? "123456789"}`, projectId: "trudy-prod" } };
    }
    return undefined;
  };
}

const guardBudget = (over: Record<string, unknown> = {}) => ({
  name: `billingAccounts/${BILLING}/budgets/b1`,
  displayName: GUARD_BUDGET,
  amount: { specifiedAmount: { currencyCode: "KRW", units: "1000" } },
  notificationsRule: { pubsubTopic: TOPIC, schemaVersion: "1.0" },
  ...over,
});

describe("cloudrun spend guard", () => {
  it("is present with a budget on the billing account whose topic has a subscriber, and checks the services' shape", async () => {
    const { fetch } = fake(world({ budgets: [guardBudget()], subscriptions: { [TOPIC]: ["projects/trudy-prod/subscriptions/killswitch"] }, services: [service("trudy-api")] }));
    const r = await adapterWith(fetch).spendGuard!(cred);
    expect(r.status).toBe("present");
    expect(r.details.join("\n")).toContain(`budget "${GUARD_BUDGET}" (1000 KRW) → ${TOPIC} → 1 subscriber`);
    expect(r.details.join("\n")).toContain("1 FreeWeave service at min 0, max 1, CPU only during requests");
    expect(r.warnings).toEqual([]);
  });

  it("is missing when no budget covers the project, and points at guard setup", async () => {
    const other = guardBudget({ budgetFilter: { projects: ["projects/999"] } });
    const { fetch } = fake(world({ budgets: [other] }));
    const r = await adapterWith(fetch).spendGuard!(cred);
    expect(r.status).toBe("missing");
    expect(r.details[0]).toMatch(/no budget that covers trudy-prod/);
    expect(r.steps![0]).toBe("Create the budget and its topic: freeweave guard setup cloudrun");
  });

  it("matches a budget filtered to the project by number", async () => {
    const mine = guardBudget({ budgetFilter: { projects: ["projects/123456789"] } });
    const { fetch } = fake(world({ budgets: [mine], subscriptions: { [TOPIC]: ["projects/trudy-prod/subscriptions/x"] } }));
    expect((await adapterWith(fetch).spendGuard!(cred)).status).toBe("present");
  });

  it("is missing when the budget has no topic, or nothing subscribes to it", async () => {
    const noTopic = fake(world({ budgets: [guardBudget({ notificationsRule: {} })] }));
    const a = await adapterWith(noTopic.fetch).spendGuard!(cred);
    expect(a.status).toBe("missing");
    expect(a.details[0]).toMatch(/sends no Pub\/Sub notifications/);

    const silent = fake(world({ budgets: [guardBudget()] }));
    const b = await adapterWith(silent.fetch).spendGuard!(cred);
    expect(b.status).toBe("missing");
    expect(b.details[0]).toMatch(/nothing subscribes to: no kill switch/);
    expect(b.steps!.join("\n")).toContain(KILL_SWITCH_GUIDE);
    expect(b.steps!.join("\n")).toContain("--role roles/billing.projectManager");
  });

  it("is unknown when the key can't read budgets, with the role to grant", async () => {
    const denied = { status: 403, json: { error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } } };
    const { fetch } = fake(world({ budgetsError: denied }));
    const r = await adapterWith(fetch).spendGuard!(cred);
    expect(r.status).toBe("unknown");
    expect(r.steps![0]).toBe(
      `Let the key manage budgets: gcloud billing accounts add-iam-policy-binding ${BILLING} --member serviceAccount:${KEY.client_email} --role roles/billing.costsManager`,
    );
    expect(r.steps!.join("\n")).toContain("freeweave guard confirm cloudrun");
  });

  it("says how to enable the Budget API when it is off", async () => {
    const off = { status: 403, json: { error: { code: 403, message: "Cloud Billing Budget API has not been used in project 1 before or it is disabled.", details: [{ reason: "SERVICE_DISABLED" }] } } };
    const { fetch } = fake(world({ budgetsError: off }));
    const r = await adapterWith(fetch).spendGuard!(cred);
    expect(r.status).toBe("unknown");
    expect(r.steps![0]).toBe("Enable the APIs: gcloud services enable billingbudgets.googleapis.com pubsub.googleapis.com --project trudy-prod");
  });

  it("counts unlinked billing as guarded: nothing can be charged", async () => {
    const { fetch } = fake((_m, url) => (url.endsWith("/billingInfo") ? { json: { billingAccountName: "", billingEnabled: false } } : { json: {} }));
    const r = await adapterWith(fetch).spendGuard!(cred);
    expect(r.status).toBe("present");
    expect(r.details[0]).toMatch(/no billing account linked/);
  });

  it("warns about a service scaled past the free shape outside FreeWeave", async () => {
    const drifted = service("trudy-api", {
      template: { scaling: { minInstanceCount: 1, maxInstanceCount: 3 }, containers: [{ resources: { cpuIdle: false } }] },
    });
    const foreign = { ...service("not-ours"), labels: {}, template: {} };
    const { fetch } = fake(world({ budgets: [guardBudget()], subscriptions: { [TOPIC]: ["s"] }, services: [drifted, foreign] }));
    const r = await adapterWith(fetch).spendGuard!(cred);
    expect(r.status).toBe("present");
    expect(r.warnings).toEqual([
      "Cloud Run service trudy-api (us-west1) was changed outside FreeWeave: min 1 instance (idle instances are billed), max 3 instances (the free-tier math assumes 1), CPU always allocated (instance-based billing). `freeweave up --force` puts it back.",
    ]);
  });

  it("never creates anything while checking", async () => {
    const { fetch, calls } = fake(world({ budgets: [] }));
    await adapterWith(fetch).spendGuard!(cred);
    expect(calls.filter((c) => c.method !== "GET" && !c.url.startsWith("https://oauth2"))).toEqual([]);
  });
});

/** batchGet's answer for a project where none of the APIs asked for is on yet, so setup enables them. */
function offApis(url: string) {
  return new URL(url).searchParams.getAll("names").map((name) => ({ name, state: "DISABLED" }));
}

describe("cloudrun spend guard setup", () => {
  function setupWorld(w: World) {
    const base = world(w);
    return fake((method, url, body) => {
      if (method === "GET" && url.includes("/services:batchGet")) return { json: { services: offApis(url) } };
      if (method === "POST" && url.endsWith("/services:batchEnable")) return { json: { name: "operations/en1", done: true } };
      if (method === "PUT" && url === `https://pubsub.googleapis.com/v1/${TOPIC}`) return { json: { name: TOPIC } };
      if (method === "POST" && url === `https://billingbudgets.googleapis.com/v1/billingAccounts/${BILLING}/budgets`) {
        w.budgets = [...(w.budgets ?? []), { name: `billingAccounts/${BILLING}/budgets/new`, ...(body as object) }];
        return { json: body };
      }
      if (method === "PATCH" && url.startsWith(`https://billingbudgets.googleapis.com/v1/billingAccounts/${BILLING}/budgets/`)) return { json: body };
      return base(method, url, body);
    });
  }

  it("enables the APIs, creates the topic and a budget of 1 on the whole billing account, then reports the missing kill switch", async () => {
    const w: World = { budgets: [] };
    const { fetch, find } = setupWorld(w);
    const logs: string[] = [];
    const r = await adapterWith(fetch).setupSpendGuard!(cred, (m) => logs.push(m));
    expect(find("POST", ":batchEnable")[0]!.body).toEqual({ serviceIds: ["billingbudgets.googleapis.com", "pubsub.googleapis.com"] });
    expect(find("PUT", "pubsub.googleapis.com")[0]!.body).toEqual({ labels: { "managed-by": "freeweave" } });
    expect(find("POST", "/budgets")[0]!.body).toEqual({
      displayName: GUARD_BUDGET,
      amount: { specifiedAmount: { units: "1" } },
      thresholdRules: [{ thresholdPercent: 0.01 }, { thresholdPercent: 0.5 }, { thresholdPercent: 1 }],
      notificationsRule: { pubsubTopic: TOPIC, schemaVersion: "1.0" },
    });
    expect(logs.join("\n")).toMatch(/budget "FreeWeave spend guard" created on billing account/);
    expect(r.status).toBe("missing");
    expect(r.steps!.join("\n")).toContain(KILL_SWITCH_GUIDE);
  });

  it("leaves a budget that already notifies a topic as it is", async () => {
    const { fetch, find } = setupWorld({ budgets: [guardBudget({ displayName: "mine" })], subscriptions: { [TOPIC]: ["s"] } });
    const logs: string[] = [];
    const r = await adapterWith(fetch).setupSpendGuard!(cred, (m) => logs.push(m));
    expect(find("POST", "/budgets")).toEqual([]);
    expect(find("PUT", "pubsub")).toEqual([]);
    expect(logs[0]).toMatch(/budget "mine" already notifies/);
    expect(r.status).toBe("present");
  });

  it("connects its own budget to the topic when someone removed it, instead of making a second one", async () => {
    const { fetch, find } = setupWorld({ budgets: [guardBudget({ notificationsRule: {} })] });
    await adapterWith(fetch).setupSpendGuard!(cred, () => {});
    expect(find("POST", "/budgets")).toEqual([]);
    const patch = find("PATCH", "/budgets/b1")[0]!;
    expect(patch.url).toContain("updateMask=notificationsRule");
    expect(patch.body).toEqual({ notificationsRule: { pubsubTopic: TOPIC, schemaVersion: "1.0" } });
  });

  it("refuses a project with billing unlinked", async () => {
    const { fetch } = fake((_m, url) => (url.endsWith("/billingInfo") ? { json: { billingEnabled: false } } : undefined));
    await expect(adapterWith(fetch).setupSpendGuard!(cred, () => {})).rejects.toThrow(/nothing to guard/);
  });
});

describe("cloudrun kill switch install", () => {
  const SA = "freeweave-guard@trudy-prod.iam.gserviceaccount.com";
  const SUB = "projects/trudy-prod/subscriptions/freeweave-billing-killswitch";
  const URL_ = "https://freeweave-gcp-guard.junho.workers.dev";

  /** setup's world plus IAM, the kill switch's subscription and its /health. */
  function killWorld(w: World & { saExists?: boolean; health?: number; ours?: boolean }) {
    const subs: Record<string, { topic: string; pushConfig: { pushEndpoint: string } }> = w.ours ? { [SUB]: { topic: TOPIC, pushConfig: { pushEndpoint: URL_ } } } : {};
    const base = world(w);
    return fake((method, url, body) => {
      if (method === "GET" && url.includes("/services:batchGet")) return { json: { services: offApis(url) } };
      if (method === "POST" && url.endsWith("/services:batchEnable")) return { json: { name: "operations/en1", done: true } };
      if (method === "PUT" && url === `https://pubsub.googleapis.com/v1/${TOPIC}`) return { json: { name: TOPIC } };
      if (method === "POST" && url === `https://billingbudgets.googleapis.com/v1/billingAccounts/${BILLING}/budgets`) {
        w.budgets = [...(w.budgets ?? []), { name: `billingAccounts/${BILLING}/budgets/new`, ...(body as object) }];
        return { json: body };
      }
      if (url === "https://cloudresourcemanager.googleapis.com/v1/projects/trudy-prod") return { json: { projectNumber: "555" } };
      if (method === "GET" && url.endsWith(`/serviceAccounts/${SA}`)) return w.saExists ? { json: { email: SA } } : undefined;
      if (method === "POST" && url.endsWith("/projects/trudy-prod/serviceAccounts")) return { json: { email: SA } };
      if (url.endsWith(":getIamPolicy")) return { json: { bindings: [], etag: "e" } };
      if (url.endsWith(":setIamPolicy")) return { json: {} };
      if (method === "POST" && url.endsWith(`${SA}/keys`)) return { json: { name: `projects/trudy-prod/serviceAccounts/${SA}/keys/new`, privateKeyData: Buffer.from('{"type":"service_account"}').toString("base64") } };
      if (method === "GET" && url.includes(`${SA}/keys?`)) return { json: { keys: [{ name: `projects/trudy-prod/serviceAccounts/${SA}/keys/new` }, { name: `projects/trudy-prod/serviceAccounts/${SA}/keys/old` }] } };
      if (method === "DELETE" && url.endsWith("/keys/old")) return { json: {} };
      if (method === "PUT" && url.endsWith(SUB)) {
        subs[SUB] = body as never;
        w.subscriptions = { [TOPIC]: [SUB] };
        return { json: body };
      }
      if (method === "GET" && url.endsWith(`/v1/${SUB}`)) return subs[SUB] ? { json: subs[SUB] } : undefined;
      if (url === `${URL_}/health`) return { status: w.health ?? 200 };
      return base(method, url, body);
    });
  }

  it("installs the kill switch with its own narrow account when a deployer is lent", async () => {
    const w = { budgets: [] as unknown[] };
    const { fetch, find } = killWorld(w);
    const deployed: { env: Record<string, string>; secrets: string[] }[] = [];
    const logs: string[] = [];
    const r = await adapterWith(fetch).setupSpendGuard!(cred, (m) => logs.push(m), {
      deployKillSwitch: async (env, secrets) => (deployed.push({ env, secrets }), URL_),
    });
    expect(find("POST", "/projects/trudy-prod/serviceAccounts")[0]!.body).toMatchObject({ accountId: "freeweave-guard" });
    const grants = find("POST", ":setIamPolicy").map((c) => (c.body as { policy: { bindings: unknown } }).policy.bindings);
    expect(grants).toEqual([
      [{ role: "roles/billing.projectManager", members: [`serviceAccount:${SA}`] }],
      [{ role: "roles/iam.serviceAccountTokenCreator", members: ["serviceAccount:service-555@gcp-sa-pubsub.iam.gserviceaccount.com"] }],
      [{ role: "roles/pubsub.publisher", members: ["serviceAccount:billing-budget-alert@system.gserviceaccount.com"] }],
    ]);
    expect(deployed).toEqual([{ env: { GCP_SA_KEY: '{"type":"service_account"}', PUSH_SA: SA, GCP_PROJECT: "trudy-prod" }, secrets: ["GCP_SA_KEY"] }]);
    expect(find("DELETE", "/keys/")).toHaveLength(1);
    expect(find("PUT", SUB)[0]!.body).toEqual({
      topic: TOPIC,
      pushConfig: { pushEndpoint: URL_, oidcToken: { serviceAccountEmail: SA, audience: URL_ } },
      ackDeadlineSeconds: 60,
      messageRetentionDuration: "86400s",
      labels: { "managed-by": "freeweave" },
    });
    expect(r.status).toBe("present");
    expect(r.details.join("\n")).toContain(`FreeWeave's kill switch ${URL_}`);
    expect(r.warnings ?? []).toEqual([]);
    expect(logs.join("\n")).not.toContain("service_account");
  });

  it("leaves someone else's subscriber alone, and repairs its own", async () => {
    const theirs = killWorld({ budgets: [guardBudget()], subscriptions: { [TOPIC]: ["projects/trudy-prod/subscriptions/mine"] } });
    let deploys = 0;
    const logs: string[] = [];
    await adapterWith(theirs.fetch).setupSpendGuard!(cred, (m) => logs.push(m), { deployKillSwitch: async () => (deploys++, URL_) });
    expect(deploys).toBe(0);
    expect(logs.join("\n")).toMatch(/already has a subscriber that isn't FreeWeave's/);

    const ours = killWorld({ budgets: [guardBudget()], subscriptions: { [TOPIC]: [SUB] }, ours: true, saExists: true });
    await adapterWith(ours.fetch).setupSpendGuard!(cred, () => {}, { deployKillSwitch: async () => (deploys++, URL_) });
    expect(deploys).toBe(1);
    expect(ours.calls.filter((c) => c.method === "POST" && c.url.endsWith("/projects/trudy-prod/serviceAccounts"))).toEqual([]);
  });

  it("warns when FreeWeave's kill switch doesn't answer", async () => {
    const { fetch } = killWorld({ budgets: [guardBudget()], subscriptions: { [TOPIC]: [SUB] }, ours: true, health: 502 });
    const r = await adapterWith(fetch).spendGuard!(cred);
    expect(r.status).toBe("present");
    expect(r.warnings!.join("\n")).toMatch(/answered HTTP 502.*guard setup cloudrun/);
  });

  it("without a deployer, says how to get one and creates no account or key", async () => {
    const { fetch, find } = killWorld({ budgets: [] });
    const logs: string[] = [];
    const r = await adapterWith(fetch).setupSpendGuard!(cred, (m) => logs.push(m));
    expect(r.status).toBe("missing");
    expect(logs.join("\n")).toMatch(/freeweave keys add cloudflare/);
    expect(find("POST", "/serviceAccounts")).toEqual([]);
    expect(find("POST", "/keys")).toEqual([]);
  });
});

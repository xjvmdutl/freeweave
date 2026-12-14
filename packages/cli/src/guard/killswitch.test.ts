import { createSign, generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KILL_SWITCH_SOURCE } from "./killswitch.js";

/** The Worker's source, loaded as the ES module Cloudflare runs. */
const worker = (async () =>
  (await import(`data:text/javascript;base64,${Buffer.from(KILL_SWITCH_SOURCE).toString("base64")}`)) as {
    default: { fetch(r: Request, env: Record<string, string>): Promise<Response> };
  })();

const ORIGIN = "https://freeweave-gcp-guard.junho.workers.dev";
const PUSH_SA = "freeweave-guard@trudy-prod.iam.gserviceaccount.com";
const google = generateKeyPairSync("rsa", { modulusLength: 2048 });
const guardKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  PUSH_SA,
  GCP_PROJECT: "trudy-prod",
  GCP_SA_KEY: JSON.stringify({
    type: "service_account",
    client_email: PUSH_SA,
    private_key: guardKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    token_uri: "https://oauth2.googleapis.com/token",
  }),
};

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
function pushToken(claims: Record<string, unknown> = {}): string {
  const head = b64({ alg: "RS256", kid: "g1", typ: "JWT" });
  const body = b64({ iss: "https://accounts.google.com", aud: ORIGIN, exp: Math.floor(Date.now() / 1000) + 600, email: PUSH_SA, email_verified: true, ...claims });
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(google.privateKey).toString("base64url");
  return `${head}.${body}.${sig}`;
}

function push(note: unknown, token = pushToken()): Request {
  return new Request(`${ORIGIN}/`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ message: { data: Buffer.from(JSON.stringify(note)).toString("base64") } }),
  });
}

/** Google: its signing keys, the token endpoint and the billing API. Records the billing calls. */
function stubGoogle(billingEnabled = true) {
  const jwk = { ...google.publicKey.export({ format: "jwk" }), kid: "g1", alg: "RS256", use: "sig" };
  const billing: { method: string; body?: string }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [jwk] });
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "ya29" });
    if (url === "https://cloudbilling.googleapis.com/v1/projects/trudy-prod/billingInfo") {
      billing.push({ method: init.method ?? "GET", body: init.body as string | undefined });
      return Response.json(init.method === "PUT" ? { billingEnabled: false } : { billingEnabled });
    }
    return new Response("not found", { status: 404 });
  });
  return billing;
}

afterEach(() => vi.unstubAllGlobals());

describe("kill switch worker", () => {
  it("answers /health", async () => {
    const res = await (await worker).default.fetch(new Request(`${ORIGIN}/health`), env);
    expect(await res.text()).toBe("ok");
  });

  it("refuses a push without a Google token for its own account", async () => {
    const billing = stubGoogle();
    const w = (await worker).default;
    expect((await w.fetch(push({ costAmount: 5, budgetAmount: 1 }, "x.y.z"), env)).status).toBe(403);
    expect((await w.fetch(push({ costAmount: 5, budgetAmount: 1 }, pushToken({ email: "someone@else.iam.gserviceaccount.com" })), env)).status).toBe(403);
    expect((await w.fetch(push({ costAmount: 5, budgetAmount: 1 }, pushToken({ aud: "https://elsewhere.example" })), env)).status).toBe(403);
    expect((await w.fetch(push({ costAmount: 5, budgetAmount: 1 }, pushToken({ exp: 1 })), env)).status).toBe(403);
    expect(billing).toEqual([]);
  });

  it("leaves billing alone below the budget", async () => {
    const billing = stubGoogle();
    const res = await (await worker).default.fetch(push({ costAmount: 0.4, budgetAmount: 1, currencyCode: "USD" }), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/^ok: cost 0.4 < 1/);
    expect(billing).toEqual([]);
  });

  it("unlinks the billing account once cost reaches the budget", async () => {
    const billing = stubGoogle();
    const res = await (await worker).default.fetch(push({ costAmount: 1000, budgetAmount: 1000, currencyCode: "KRW" }), env);
    expect(await res.text()).toMatch(/billing disabled for trudy-prod/);
    expect(billing).toEqual([{ method: "GET", body: undefined }, { method: "PUT", body: JSON.stringify({ billingAccountName: "" }) }]);
  });

  it("uses KILL_AT over the budget when set, and does nothing when billing is already off", async () => {
    const billing = stubGoogle(false);
    const w = (await worker).default;
    expect(await (await w.fetch(push({ costAmount: 3, budgetAmount: 100 }), { ...env, KILL_AT: "2" })).text()).toBe("billing already disabled");
    expect(billing.map((b) => b.method)).toEqual(["GET"]);
  });

  it("acknowledges a message that isn't a budget notification", async () => {
    stubGoogle();
    const bad = new Request(`${ORIGIN}/`, { method: "POST", headers: { authorization: `Bearer ${pushToken()}` }, body: "not json" });
    expect(await (await (await worker).default.fetch(bad, env)).text()).toMatch(/^ignored/);
  });
});

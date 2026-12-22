import { describe, expect, it } from "vitest";
import type { ComponentSpec, Credential, DeployInput, FetchLike } from "@freeweave/core";
import { apiKeyNameFor, createResendAdapter, qualifyRecordName, RESEND_API, resendRegionFor } from "./adapter.js";

interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: unknown;
}

function fakeFetch(handlers: Record<string, { status?: number; body: unknown } | ((c: Call) => { status?: number; body: unknown })>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const path = url.replace(RESEND_API, "");
    const call: Call = {
      method: init.method,
      path,
      headers: init.headers,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const key = `${init.method} ${path}`;
    const h = handlers[key];
    if (!h) return { ok: false, status: 404, json: async () => ({ message: `unmocked ${key}` }) };
    const res = typeof h === "function" ? h(call) : h;
    const status = res.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => res.body };
  };
  return { fetch, calls };
}

const cred: Credential = { provider: "resend", token: "re_full_access_token" };

function deployInput(overrides: Partial<ComponentSpec & { layer: "email" }> = {}): DeployInput {
  return {
    project: "tarot",
    component: "mail",
    spec: {
      layer: "email",
      expectedEmailsPerDay: 20,
      expectedEmailsPerMonth: 0,
      env: {},
      ...overrides,
    },
    resourceName: "tarot-mail",
    env: {},
    secretEnvKeys: [],
    dependencies: [],
    regionHint: "ap-northeast",
    baseDir: "/tmp",
    readFile: async () => new Uint8Array(),
    listFiles: async () => [],
    log: () => {},
  };
}

describe("Resend adapter", () => {
  it("normalizes API key names, regions, and DNS record names", () => {
    expect(apiKeyNameFor("my-very-long-project-name-that-keeps-going-and-going-forever")).toHaveLength(50);
    expect(resendRegionFor("ap-northeast")).toBe("ap-northeast-1");
    expect(resendRegionFor("eu-central")).toBe("eu-west-1");
    expect(resendRegionFor("sa-east")).toBe("sa-east-1");
    expect(resendRegionFor("us-west")).toBe("us-east-1");
    expect(qualifyRecordName("resend._domainkey", "mail.example.com")).toBe("resend._domainkey.mail.example.com");
    expect(qualifyRecordName("send", "mail.example.com")).toBe("send.mail.example.com");
    expect(qualifyRecordName("@", "mail.example.com")).toBe("mail.example.com");
    expect(qualifyRecordName("send.mail.example.com.", "mail.example.com")).toBe("send.mail.example.com");
  });

  it("verifies using GET /api-keys with User-Agent and returns the oldest key id as accountId", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /api-keys": {
        body: {
          data: [
            { id: "key-newer", name: "CI", created_at: "2026-06-01T00:00:00Z" },
            { id: "key-oldest", name: "Root", created_at: "2026-01-01T00:00:00Z" },
          ],
        },
      },
      "GET /domains": { body: { data: [{ id: "dom-1", name: "mail.example.com" }] } },
    });
    const adapter = createResendAdapter({ fetch });
    const id = await adapter.verify(cred);
    expect(id).toEqual({ provider: "resend", accountId: "key-oldest", label: "mail.example.com (Resend)" });
    expect(calls[0]!.headers["User-Agent"]).toBe("freeweave/1.0");
    expect(calls[0]!.headers.Authorization).toBe("Bearer re_full_access_token");
  });

  it("rejects sending-only keys on verify with a helpful error", async () => {
    const { fetch } = fakeFetch({
      "GET /api-keys": { status: 401, body: { message: "This API key is restricted to only send emails" } },
    });
    const adapter = createResendAdapter({ fetch });
    await expect(adapter.verify(cred)).rejects.toThrow(/Full Access API key/);
  });

  it("reads live daily, monthly, and domain quotas from GET /usage", async () => {
    const { fetch } = fakeFetch({
      "GET /usage": {
        body: {
          object: "usage",
          emails: {
            daily: { used: 12, limit: 100, resets_at: "2026-12-24T00:00:00Z" },
            monthly: { used: 420, limit: 3000, resets_at: "2027-01-01T00:00:00Z" },
          },
          domains: { used: 1, limit: 3 },
        },
      },
    });
    const adapter = createResendAdapter({ fetch, now: () => new Date("2026-12-23T10:00:00Z") });
    const snap = await adapter.quota(cred);
    expect(snap.confidence).toBe("official");
    expect(snap.warnings).toEqual([]);
    expect(snap.usages).toEqual([
      { key: "emailsPerDay", used: 12, limit: 100, resetsAt: "2026-12-24T00:00:00Z" },
      { key: "emailsPerMonth", used: 420, limit: 3000, resetsAt: "2027-01-01T00:00:00Z" },
      { key: "domains", used: 1, limit: 3 },
    ]);
  });

  it("falls back gracefully when GET /usage returns 404", async () => {
    const { fetch } = fakeFetch({
      "GET /usage": { status: 404, body: { message: "Not found" } },
      "GET /domains": { body: { data: [{ id: "d1", name: "a.example.com" }] } },
    });
    const adapter = createResendAdapter({ fetch });
    const snap = await adapter.quota(cred);
    expect(snap.confidence).toBe("estimated");
    expect(snap.usages).toEqual([{ key: "domains", used: 1, limit: 3 }]);
    expect(snap.warnings?.[0]).toMatch(/GET \/usage/);
  });

  it("deploys with a domain: creates domain in hinted region, mints domain-scoped sending key in secrets only", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /domains": { body: { data: [] } },
      "POST /domains": { body: { id: "dom-42", name: "mail.example.com", region: "ap-northeast-1", status: "not_started" } },
      "POST /api-keys": { body: { id: "key-99", token: "re_scoped_sending_secret" } },
    });
    const adapter = createResendAdapter({ fetch });
    const res = await adapter.deploy(deployInput({ domain: "mail.example.com" }), cred);
    expect(res.resourceId).toBe("key-99/dom-42/created");
    expect(res.outputs).toEqual({
      apiUrl: RESEND_API,
      from: "noreply@mail.example.com",
      keyId: "key-99",
      region: "ap-northeast-1",
      domain: "mail.example.com",
      domainId: "dom-42",
    });
    expect(res.secrets).toEqual({ apiKey: "re_scoped_sending_secret" });
    expect(JSON.stringify(res.outputs)).not.toContain("re_scoped_sending_secret");
    expect(calls.find((c) => c.path === "/domains" && c.method === "POST")?.body).toEqual({
      name: "mail.example.com",
      region: "ap-northeast-1",
    });
    expect(calls.find((c) => c.path === "/api-keys")?.body).toEqual({
      name: "freeweave-tarot-mail",
      permission: "sending_access",
      domain_id: "dom-42",
    });
  });

  it("deploys without a domain using onboarding@resend.dev and cleans up a newly created domain if key minting fails", async () => {
    const { fetch } = fakeFetch({
      "POST /api-keys": { body: { id: "key-1", token: "re_send_1" } },
    });
    const adapter = createResendAdapter({ fetch });
    const res = await adapter.deploy(deployInput(), cred);
    expect(res.resourceId).toBe("key-1/-/existing");
    expect(res.outputs.from).toBe("onboarding@resend.dev");
    expect(res.secrets.apiKey).toBe("re_send_1");

    const rollback = fakeFetch({
      "GET /domains": { body: { data: [] } },
      "POST /domains": { body: { id: "dom-tmp", name: "mail.example.com", region: "ap-northeast-1" } },
      "POST /api-keys": { status: 500, body: { message: "boom" } },
      "DELETE /domains/dom-tmp": { body: {} },
    });
    await expect(createResendAdapter({ fetch: rollback.fetch }).deploy(deployInput({ domain: "mail.example.com" }), cred)).rejects.toThrow(/boom/);
    expect(rollback.calls.some((c) => c.method === "DELETE" && c.path === "/domains/dom-tmp")).toBe(true);
  });

  it("checks domain DNS verification, triggers verify, and returns SPF/DKIM/MX records", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /domains/dom-42": {
        body: {
          id: "dom-42",
          name: "mail.example.com",
          status: "not_started",
          records: [
            { record: "DKIM", name: "resend._domainkey", type: "TXT", status: "not_started", value: "p=DKIMKEY" },
            { record: "SPF", name: "send", type: "MX", status: "not_started", value: "feedback-smtp.ap-northeast-1.amazonses.com", priority: 10 },
            { record: "SPF", name: "send", type: "TXT", status: "not_started", value: "v=spf1 include:amazonses.com ~all" },
          ],
        },
      },
      "POST /domains/dom-42/verify": { body: { id: "dom-42" } },
    });
    const adapter = createResendAdapter({ fetch });
    const status = await adapter.domain!(
      { resourceId: "key-99/dom-42/created", layer: "email", outputs: { domainId: "dom-42" } },
      "mail.example.com",
      cred,
    );
    expect(status.status).toBe("pending");
    expect(status.records).toEqual([
      { type: "TXT", name: "resend._domainkey.mail.example.com", value: "p=DKIMKEY" },
      { type: "MX", name: "send.mail.example.com", value: "feedback-smtp.ap-northeast-1.amazonses.com", priority: 10 },
      { type: "TXT", name: "send.mail.example.com", value: "v=spf1 include:amazonses.com ~all" },
    ]);
    expect(calls.some((c) => c.method === "POST" && c.path === "/domains/dom-42/verify")).toBe(true);
  });

  it("destroys only the minted key when domain was pre-existing, and both when created", async () => {
    const { fetch, calls } = fakeFetch({
      "DELETE /api-keys/key-1": { body: {} },
      "DELETE /api-keys/key-2": { body: {} },
      "DELETE /domains/dom-2": { body: {} },
    });
    const adapter = createResendAdapter({ fetch });
    await adapter.destroy({ resourceId: "key-1/dom-1/existing", layer: "email" }, cred);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /api-keys/key-1"]);

    await adapter.destroy({ resourceId: "key-2/dom-2/created", layer: "email" }, cred);
    expect(calls.slice(1).map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /api-keys/key-2", "DELETE /domains/dom-2"]);
  });

  it("discovers existing Resend domains read-only for adopt", async () => {
    const { fetch } = fakeFetch({
      "GET /domains": {
        body: { data: [{ id: "dom-1", name: "mail.example.com", status: "verified", region: "us-east-1" }] },
      },
    });
    const d = await createResendAdapter({ fetch }).discover!(cred);
    expect(d.warnings).toEqual([]);
    expect(d.resources).toEqual([
      {
        resourceId: "-/dom-1/existing",
        name: "mail.example.com",
        layer: "email",
        region: "us-east-1",
        outputs: {
          apiUrl: RESEND_API,
          domain: "mail.example.com",
          domainId: "dom-1",
          from: "noreply@mail.example.com",
          region: "us-east-1",
        },
        meta: { domain: "mail.example.com" },
        secretOutputs: [{ key: "apiKey", hint: "Resend sending API key (re_…) from https://resend.com/api-keys" }],
      },
    ]);
  });
});

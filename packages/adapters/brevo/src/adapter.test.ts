import { describe, expect, it } from "vitest";
import type { ComponentSpec, Credential, DeployInput, FetchLike } from "@freeweave/core";
import { BREVO_API, createBrevoAdapter, parseSenderFrom, qualifyBrevoHost } from "./adapter.js";

interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: unknown;
}

function fakeFetch(handlers: Record<string, { status?: number; body: unknown } | ((c: Call) => { status?: number; body: unknown })>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const path = url.replace(BREVO_API, "");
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

const cred: Credential = { provider: "brevo", token: "xkeysib-test-secret" };

const ACCOUNT = {
  email: "owner@acme.dev",
  companyName: "Acme Inc",
  user_id: 4242,
  organization_id: "org-998877",
  plan: [{ type: "free", isCurrent: true, credits: 265, creditsType: "sendLimit" }],
  relay: { enabled: true, data: { userName: "owner@smtp-brevo.com", relay: "smtp-relay.brevo.com", port: 587 } },
};

function deployInput(overrides: Partial<ComponentSpec & { layer: "email" }> = {}): DeployInput {
  return {
    project: "tarot",
    component: "mail",
    spec: {
      layer: "email",
      expectedEmailsPerDay: 50,
      expectedEmailsPerMonth: 0,
      env: {},
      ...overrides,
    },
    resourceName: "tarot-mail",
    env: {},
    secretEnvKeys: [],
    dependencies: [],
    regionHint: "eu-west",
    baseDir: "/tmp",
    readFile: async () => new Uint8Array(),
    listFiles: async () => [],
    log: () => {},
  };
}

describe("Brevo adapter", () => {
  it("parses sender addresses and qualifies Brevo DNS hostnames", () => {
    expect(parseSenderFrom("Acme <Hello@Example.com>", "app")).toEqual({ name: "Acme", email: "hello@example.com" });
    expect(parseSenderFrom("noreply@mail.example.com", "tarot")).toEqual({ name: "tarot", email: "noreply@mail.example.com" });
    expect(qualifyBrevoHost("mail._domainkey.", "mail.example.com")).toBe("mail._domainkey.mail.example.com");
    expect(qualifyBrevoHost("", "mail.example.com")).toBe("mail.example.com");
    expect(qualifyBrevoHost("_dmarc", "mail.example.com")).toBe("_dmarc.mail.example.com");
  });

  it("verifies using api-key header (no Bearer Authorization) and returns real organization_id", async () => {
    const { fetch, calls } = fakeFetch({ "GET /account": { body: ACCOUNT } });
    const adapter = createBrevoAdapter({ fetch });
    const id = await adapter.verify(cred);
    expect(id).toEqual({ provider: "brevo", accountId: "org-998877", label: "Acme Inc (owner@acme.dev)" });
    expect(calls[0]!.headers["api-key"]).toBe("xkeysib-test-secret");
    expect(calls[0]!.headers.Authorization).toBeUndefined();
  });

  it("reads live daily quota combining Free plan remaining credits and SMTP stats", async () => {
    const { fetch } = fakeFetch({
      "GET /account": { body: ACCOUNT },
      "GET /smtp/statistics/aggregatedReport?startDate=2026-12-23&endDate=2026-12-23": { body: { requests: 20 } },
    });
    const adapter = createBrevoAdapter({ fetch, now: () => new Date("2026-12-23T12:00:00Z") });
    const snap = await adapter.quota(cred);
    expect(snap.confidence).toBe("official");
    expect(snap.warnings).toEqual([]);
    // 300 - 265 remaining = 35 used (> 20 transactional requests)
    expect(snap.usages).toEqual([
      { key: "emailsPerDay", used: 35, limit: 300, resetsAt: "2026-12-24T00:00:00.000Z" },
    ]);
  });

  it("deploys domain + sender and keeps apiKey strictly in secrets", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /account": { body: ACCOUNT },
      "GET /senders/domains": { body: { domains: [] } },
      "POST /senders/domains": { body: { id: "d1", domain_name: "mail.example.com" } },
      "GET /senders": { body: { senders: [] } },
      "POST /senders": { body: { id: 77 } },
    });
    const adapter = createBrevoAdapter({ fetch });
    const res = await adapter.deploy(deployInput({ domain: "mail.example.com" }), cred);
    expect(res.resourceId).toBe("mail.example.com/created/77");
    expect(res.outputs).toEqual({
      apiUrl: BREVO_API,
      from: "noreply@mail.example.com",
      smtpHost: "smtp-relay.brevo.com",
      smtpPort: "587",
      smtpUser: "owner@smtp-brevo.com",
      domain: "mail.example.com",
    });
    expect(res.secrets).toEqual({ apiKey: "xkeysib-test-secret" });
    expect(JSON.stringify(res.outputs)).not.toContain("xkeysib-test-secret");
    expect(calls.find((c) => c.method === "POST" && c.path === "/senders/domains")?.body).toEqual({ name: "mail.example.com" });
    expect(calls.find((c) => c.method === "POST" && c.path === "/senders")?.body).toEqual({
      name: "tarot",
      email: "noreply@mail.example.com",
    });
  });

  it("authenticates a sender domain and returns pending DKIM/verification/DMARC records", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /senders/domains/mail.example.com": {
        body: {
          domain: "mail.example.com",
          verified: false,
          authenticated: false,
          dns_records: {
            dkim_record: { type: "TXT", host_name: "mail._domainkey.", value: "k=rsa;p=ABC", status: false },
            brevo_code: { type: "TXT", host_name: "", value: "brevo-code:1234", status: false },
            dmarc_record: { type: "TXT", host_name: "_dmarc", value: "v=DMARC1; p=none", status: true },
          },
        },
      },
      "PUT /senders/domains/mail.example.com/authenticate": { body: { message: "not yet" } },
    });
    const adapter = createBrevoAdapter({ fetch });
    const status = await adapter.domain!(
      { resourceId: "mail.example.com/created/77", layer: "email", outputs: {} },
      "mail.example.com",
      cred,
    );
    expect(status.status).toBe("pending");
    expect(status.records).toEqual([
      { type: "TXT", name: "mail._domainkey.mail.example.com", value: "k=rsa;p=ABC" },
      { type: "TXT", name: "mail.example.com", value: "brevo-code:1234" },
    ]);
    expect(calls.some((c) => c.method === "PUT" && c.path === "/senders/domains/mail.example.com/authenticate")).toBe(true);
  });

  it("destroys only created sender/domain and leaves pre-existing domains untouched", async () => {
    const { fetch, calls } = fakeFetch({
      "DELETE /senders/77": { body: {} },
      "DELETE /senders/domains/mail.example.com": { body: {} },
    });
    const adapter = createBrevoAdapter({ fetch });
    await adapter.destroy({ resourceId: "mail.example.com/existing/-", layer: "email" }, cred);
    expect(calls).toHaveLength(0);

    await adapter.destroy({ resourceId: "mail.example.com/created/77", layer: "email" }, cred);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "DELETE /senders/77",
      "DELETE /senders/domains/mail.example.com",
    ]);
  });

  it("discovers existing Brevo sender domains read-only for adopt", async () => {
    const { fetch } = fakeFetch({
      "GET /senders/domains": {
        body: { domains: [{ id: 1, domain_name: "mail.example.com", authenticated: true }] },
      },
    });
    const d = await createBrevoAdapter({ fetch }).discover!(cred);
    expect(d.warnings).toEqual([]);
    expect(d.resources).toEqual([
      {
        resourceId: "mail.example.com/existing/-",
        name: "mail.example.com",
        layer: "email",
        outputs: {
          apiUrl: BREVO_API,
          domain: "mail.example.com",
          from: "noreply@mail.example.com",
          smtpHost: "smtp-relay.brevo.com",
          smtpPort: "587",
        },
        meta: { domain: "mail.example.com" },
        secretOutputs: [{ key: "apiKey", hint: "Brevo v3 API key (xkeysib-…) from https://app.brevo.com/settings/keys/api" }],
      },
    ]);
  });
});

import { describe, expect, it } from "vitest";
import { previewActions, type ResourceRecord } from "./executor.js";
import { edge, hobby } from "./fixtures.test-helpers.js";
import { plan } from "./planner.js";
import { planRelocation } from "./relocate.js";
import { expectedUsageOf, parseStack } from "./stack.js";
import { buildTopology } from "./topology.js";
import type { AdapterMeta, ProviderAdapter } from "./types.js";
import { dependencies, deployOrder, domainOf, domainOutputs } from "./wiring.js";

/** Resend-like email adapter: 3,000/month, 100/day, 3 domains. */
const mailSmall: AdapterMeta = {
  id: "mail-small",
  displayName: "Mail Small",
  network: "mailsmall",
  layers: ["email"],
  regions: ["us-east", "eu-west", "ap-northeast"],
  customDomains: ["email"],
  quotas: [
    { key: "emailsPerMonth", unit: "emails", period: "month", limit: 3_000, layers: ["email"] },
    { key: "emailsPerDay", unit: "emails", period: "day", limit: 100, layers: ["email"] },
    { key: "domains", unit: "count", period: "none", limit: 3, layers: ["email"] },
  ],
  limitsVerified: true,
  tos: { ...edge.tos, commercialAllowed: true },
  usageApi: "official",
};

/** Brevo-like email adapter: 300/day, no monthly cap. */
const mailDaily: AdapterMeta = {
  id: "mail-daily",
  displayName: "Mail Daily",
  network: "maildaily",
  layers: ["email"],
  regions: ["eu-west", "us-east"],
  customDomains: ["email"],
  quotas: [{ key: "emailsPerDay", unit: "emails", period: "day", limit: 300, layers: ["email"] }],
  limitsVerified: true,
  tos: { ...edge.tos, commercialAllowed: true },
  usageApi: "official",
};

const metas = [edge, hobby, mailSmall, mailDaily];
const registered = new Set(metas.map((m) => m.id));

const yaml = (mailExtra = "") => `
project: shop
usage: personal
regionHint: ap-northeast
components:
  api:
    layer: backend
    runtime: node-edge
    env:
      MAIL_API_KEY: \${mail.apiKey}
      MAIL_FROM: \${mail.from}
  mail:
    layer: email
    domain: mail.example.com
    expectedEmailsPerDay: 50${mailExtra}
`;

describe("email layer", () => {
  it("parses email components and maps expected daily/monthly volume and domain quota", () => {
    const s = parseStack(yaml());
    expect(s.components.mail).toMatchObject({
      layer: "email",
      domain: "mail.example.com",
      expectedEmailsPerDay: 50,
      expectedEmailsPerMonth: 0,
    });
    expect(expectedUsageOf(s.components.mail!)).toEqual({ emailsPerDay: 50, emailsPerMonth: 1500, domains: 1 });
    expect(domainOf(s.components.mail!)).toBe("mail.example.com");
    expect(domainOutputs(s.components.mail!)).toEqual({});

    const bare = parseStack("project: p\nusage: personal\ncomponents:\n  mail:\n    layer: email\n");
    expect(expectedUsageOf(bare.components.mail!)).toEqual({});
  });

  it("allows a web component and an email component to share the same apex domain, but not two email components", () => {
    const shared = parseStack(`
project: shop
usage: personal
components:
  web:
    layer: frontend
    domain: example.com
  mail:
    layer: email
    domain: example.com
`);
    expect(domainOf(shared.components.web!)).toBe("example.com");
    expect(domainOf(shared.components.mail!)).toBe("example.com");

    expect(() =>
      parseStack(`
project: shop
usage: personal
components:
  mail1:
    layer: email
    domain: example.com
  mail2:
    layer: email
    domain: example.com
`),
    ).toThrow(/already the domain of mail1/);
  });

  it("deploys email before the backends that reference its outputs", () => {
    const s = parseStack(yaml());
    expect(dependencies(s)).toEqual({ api: ["mail"], mail: [] });
    expect(deployOrder(s)).toEqual(["mail", "api"]);
  });

  it("places email on a provider that fits daily and monthly limits and checks customDomains", () => {
    const res = plan({ stack: parseStack(yaml()), adapters: metas, registered });
    const at = Object.fromEntries(res.placements.map((p) => [p.component, p.provider]));
    expect(at.mail).toBe("mail-small"); // closer region (ap-northeast)
    expect(res.placements.find((p) => p.component === "mail")!.rejected).toContainEqual({
      provider: "edge",
      reason: "does not offer email",
    });

    // 150/day (with 2000/month explicit) exceeds mail-small's daily cap (100/day), so planner picks mail-daily (300/day).
    const busyDaily = plan({
      stack: parseStack(yaml("\n    expectedEmailsPerMonth: 2000").replace("expectedEmailsPerDay: 50", "expectedEmailsPerDay: 150")),
      adapters: metas,
      registered,
    });
    expect(busyDaily.placements.find((p) => p.component === "mail")?.provider).toBe("mail-daily");
    expect(busyDaily.placements.find((p) => p.component === "mail")?.rejected).toContainEqual({
      provider: "mail-small",
      reason: "not enough free-tier quota left (emailsPerDay 150/100)",
    });

    // 5000/month exceeds mail-small's monthly cap (3000/month), so planner picks mail-daily (no monthly cap).
    const busyMonthly = plan({
      stack: parseStack(yaml("\n    expectedEmailsPerMonth: 5000")),
      adapters: metas,
      registered,
    });
    expect(busyMonthly.placements.find((p) => p.component === "mail")?.provider).toBe("mail-daily");
    expect(busyMonthly.placements.find((p) => p.component === "mail")?.rejected).toContainEqual({
      provider: "mail-small",
      reason: "not enough free-tier quota left (emailsPerMonth 5000/3000)",
    });

    // Provider without customDomains rejects an email component with `domain:`.
    const noDom: AdapterMeta = { ...mailSmall, id: "no-dom", customDomains: undefined };
    const noDomPlan = plan({ stack: parseStack(yaml()), adapters: [edge, noDom], registered: new Set(["edge", "no-dom"]) });
    expect(noDomPlan.unplaced.find((u) => u.component === "mail")?.rejected).toContainEqual({
      provider: "no-dom",
      reason: "no custom domains for a email",
    });
  });

  it("reuses a deployed email component instead of minting a new key on every up", () => {
    const s = parseStack(yaml());
    const { placements } = plan({ stack: s, adapters: metas, registered });
    const adapters = [{ meta: mailSmall, implemented: { verify: true, quota: true, deploy: mailSmall.layers } }] as unknown as ProviderAdapter[];
    const existing: Record<string, ResourceRecord> = {
      mail: { provider: "mail-small", layer: "email", resourceId: "k1/d1/created", outputs: { from: "noreply@mail.example.com" }, at: "2026-12-23T00:00:00Z" },
    };
    expect(previewActions(s, placements, adapters, existing).find((a) => a.component === "mail")?.kind).toBe("reuse");
  });

  it("draws the email edge in topology and blocks relocation", () => {
    const s = parseStack(yaml());
    const t = buildTopology({ stack: s, adapters: metas, resources: {}, placements: plan({ stack: s, adapters: metas, registered }).placements });
    expect(t.edges).toContainEqual({ from: "api", to: "mail", keys: ["MAIL_API_KEY", "MAIL_FROM"], crossCloud: true });

    const rec: ResourceRecord = { provider: "mail-small", layer: "email", resourceId: "k1/d1/created", outputs: {}, at: "2026-12-23T00:00:00Z" };
    const r = planRelocation({
      stack: s,
      component: "mail",
      to: "mail-daily",
      adapters: metas.map((meta) => ({ meta, implemented: { verify: true, quota: true, deploy: meta.layers } })),
      registered,
      resources: { mail: rec },
    });
    expect(r.blockers.map((b) => b.reason)).toContain("moving an email provider is not supported: each provider has its own API and sender DNS records");
  });
});

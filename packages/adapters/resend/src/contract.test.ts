import { describe, expect, it } from "vitest";
import type { ComponentSpec, Credential, DeployInput, QuotaSnapshot } from "@freeweave/core";
import { createResendAdapter } from "./adapter.js";
import { meta } from "./meta.js";

// Contract test against the real Resend API. Runs only when FREEWEAVE_RESEND_TOKEN (a Full Access re_… key)
// is set. Read-only unless FREEWEAVE_CONTRACT_WRITE=1; the write test creates a sending-only API key and deletes it.
const TOKEN = process.env.FREEWEAVE_RESEND_TOKEN;
const WRITE = process.env.FREEWEAVE_CONTRACT_WRITE === "1";
const run = `contract-${Date.now().toString(36)}`;

function checkSnapshot(snap: QuotaSnapshot) {
  expect(snap.provider).toBe(meta.id);
  const keys = new Set(meta.quotas.map((q) => q.key));
  for (const u of snap.usages) {
    expect(keys, `unknown quota key ${u.key}`).toContain(u.key);
    expect(Number.isFinite(u.used) && u.used >= 0, `${u.key}.used = ${u.used}`).toBe(true);
    expect(u.limit > 0, `${u.key}.limit = ${u.limit}`).toBe(true);
  }
}

function input(component: string, spec: ComponentSpec): DeployInput {
  return {
    project: "fw-contract",
    component,
    spec,
    resourceName: `fw-${run}-${component}`,
    env: {},
    secretEnvKeys: [],
    dependencies: [],
    regionHint: "ap-northeast",
    baseDir: process.cwd(),
    readFile: async () => new Uint8Array(),
    listFiles: async () => [],
    log: () => {},
  };
}

const adapter = createResendAdapter();
const cred: Credential = { provider: meta.id, token: TOKEN ?? "" };

describe.skipIf(!TOKEN)("Resend API contract", () => {
  it("verifies the token and returns a stable team account id", async () => {
    const id = await adapter.verify(cred);
    expect(id.provider).toBe(meta.id);
    expect(id.accountId).toMatch(/\S/);
    cred.accountId = id.accountId;
  });

  it("reads live usage in the shape the planner expects", async () => {
    checkSnapshot(await adapter.quota(cred));
  });

  it.skipIf(!WRITE)("creates a sending-only API key and deletes it", async () => {
    const spec = { layer: "email", expectedEmailsPerDay: 0, expectedEmailsPerMonth: 0, env: {} } as ComponentSpec;
    const res = await adapter.deploy(input("mail", spec), cred);
    try {
      expect(res.outputs.apiUrl).toBe("https://api.resend.com");
      expect(res.outputs.from).toBeTruthy();
      expect(res.secrets.apiKey).toMatch(/^re_/);
    } finally {
      await adapter.destroy({ resourceId: res.resourceId, layer: "email" }, cred);
    }
  });
});

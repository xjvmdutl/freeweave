import { describe, expect, it } from "vitest";
import type { Credential, QuotaSnapshot } from "@freeweave/core";
import { createBrevoAdapter } from "./adapter.js";
import { meta } from "./meta.js";

// Contract test against the real Brevo v3 API. Runs only when FREEWEAVE_BREVO_TOKEN (xkeysib-…) is set.
const TOKEN = process.env.FREEWEAVE_BREVO_TOKEN;

function checkSnapshot(snap: QuotaSnapshot) {
  expect(snap.provider).toBe(meta.id);
  const keys = new Set(meta.quotas.map((q) => q.key));
  for (const u of snap.usages) {
    expect(keys, `unknown quota key ${u.key}`).toContain(u.key);
    expect(Number.isFinite(u.used) && u.used >= 0, `${u.key}.used = ${u.used}`).toBe(true);
    expect(u.limit > 0, `${u.key}.limit = ${u.limit}`).toBe(true);
  }
}

const adapter = createBrevoAdapter();
const cred: Credential = { provider: meta.id, token: TOKEN ?? "" };

describe.skipIf(!TOKEN)("Brevo API contract", () => {
  it("verifies the key and returns the account id", async () => {
    const id = await adapter.verify(cred);
    expect(id.provider).toBe(meta.id);
    expect(id.accountId).toMatch(/\S/);
    cred.accountId = id.accountId;
  });

  it("reads live daily usage in the shape the planner expects", async () => {
    checkSnapshot(await adapter.quota(cred));
  });
});

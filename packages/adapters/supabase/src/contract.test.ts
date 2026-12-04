import { describe, expect, it } from "vitest";
import type { Credential, QuotaSnapshot } from "@freeweave/core";
import { createSupabaseAdapter } from "./adapter.js";
import { meta } from "./meta.js";

// Contract test against the real Supabase API. Runs only when FREEWEAVE_SUPABASE_TOKEN is set
// (nightly workflow, dedicated test account). Read-only.
const TOKEN = process.env.FREEWEAVE_SUPABASE_TOKEN;

function checkSnapshot(snap: QuotaSnapshot) {
  expect(snap.provider).toBe(meta.id);
  const keys = new Set(meta.quotas.map((q) => q.key));
  for (const u of snap.usages) {
    expect(keys, `unknown quota key ${u.key}`).toContain(u.key);
    expect(Number.isFinite(u.used) && u.used >= 0, `${u.key}.used = ${u.used}`).toBe(true);
    expect(meta.quotas.some((q) => q.key === u.key && q.limit === u.limit), `${u.key}.limit = ${u.limit}`).toBe(true);
  }
  expect(snap.warnings ?? [], "the contract token should be able to read every usage source").toEqual([]);
}

const adapter = createSupabaseAdapter();
const adapterHasQuota = adapter.implemented.quota;
const cred: Credential = { provider: meta.id, token: TOKEN ?? "" };

describe.skipIf(!TOKEN)("Supabase API contract", () => {
  it("verifies the token and returns the account id", async () => {
    const id = await adapter.verify(cred);
    expect(id.provider).toBe(meta.id);
    expect(id.accountId).toMatch(/\S/);
    cred.accountId = id.accountId;
  });

  it.skipIf(!adapterHasQuota)("reads live usage in the shape the planner expects", async () => {
    checkSnapshot(await adapter.quota(cred));
  });
});

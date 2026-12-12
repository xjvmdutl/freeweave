import { describe, expect, it } from "vitest";
import type { Credential, QuotaSnapshot } from "@freeweave/core";
import { createRenderAdapter } from "./adapter.js";
import { meta } from "./meta.js";

// Contract test against the real Render API. Runs only when FREEWEAVE_RENDER_TOKEN is set
// (nightly workflow, dedicated test account). Read-only.
const TOKEN = process.env.FREEWEAVE_RENDER_TOKEN;

function checkSnapshot(snap: QuotaSnapshot) {
  expect(snap.provider).toBe(meta.id);
  const keys = new Set(meta.quotas.map((q) => q.key));
  for (const u of snap.usages) {
    expect(keys, `unknown quota key ${u.key}`).toContain(u.key);
    expect(Number.isFinite(u.used) && u.used >= 0, `${u.key}.used = ${u.used}`).toBe(true);
    expect(meta.quotas.some((q) => q.key === u.key && q.limit === u.limit), `${u.key}.limit = ${u.limit}`).toBe(true);
  }
  expect(snap.confidence).toBe("estimated");
}

const adapter = createRenderAdapter();
const adapterHasQuota = adapter.implemented.quota;
const cred: Credential = { provider: meta.id, token: TOKEN ?? "" };

describe.skipIf(!TOKEN)("Render API contract", () => {
  it("verifies the token and returns the account id", async () => {
    const id = await adapter.verify(cred);
    expect(id.provider).toBe(meta.id);
    expect(id.accountId).toMatch(/\S/);
    cred.accountId = id.accountId;
  });

  it.skipIf(!adapterHasQuota)("reads live usage in the shape the planner expects", async () => {
    checkSnapshot(await adapter.quota(cred));
  });

  it("answers 404, not an error, for a service that doesn't exist", async () => {
    expect(await adapter.exists!({ resourceId: "srv-freeweavecontract0000", layer: "backend" }, cred)).toBe(false);
  });

  // No write test: a Render deploy builds a Docker image from a Git repository, which takes minutes
  // and needs the Render GitHub app on that repository.
});

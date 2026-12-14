import { describe, expect, it } from "vitest";
import type { Credential } from "@freeweave/core";
import { createCloudRunAdapter } from "./adapter.js";
import { meta } from "./meta.js";

// Contract test against the real Google Cloud APIs. Runs only when FREEWEAVE_CLOUDRUN_TOKEN holds a
// service-account JSON key (nightly workflow, dedicated test project with a billing account). Read-only:
// a deploy builds an image with Cloud Build, which takes minutes.
const TOKEN = process.env.FREEWEAVE_CLOUDRUN_TOKEN;

const adapter = createCloudRunAdapter();
const cred: Credential = { provider: meta.id, token: TOKEN ?? "" };

describe.skipIf(!TOKEN)("Cloud Run API contract", () => {
  it("verifies the key and returns the billing account", async () => {
    const id = await adapter.verify(cred);
    expect(id.provider).toBe(meta.id);
    expect(id.accountId).toMatch(/^[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$/);
    cred.accountId = id.accountId;
  });

  it("reads usage in the shape the planner expects", async () => {
    const snap = await adapter.quota(cred);
    expect(snap.provider).toBe(meta.id);
    expect(snap.confidence).toBe("estimated");
    for (const u of snap.usages) {
      expect(meta.quotas.some((q) => q.key === u.key && q.limit === u.limit), `${u.key}.limit = ${u.limit}`).toBe(true);
      expect(Number.isFinite(u.used) && u.used >= 0, `${u.key}.used = ${u.used}`).toBe(true);
    }
  });

  it("checks its own permissions, read-only, in the shape the CLI prints", async () => {
    const report = await adapter.preflight!(cred, []);
    expect(report.provider).toBe(meta.id);
    for (const g of report.gaps) expect(g.grant, g.permission).toMatch(/^roles\//);
  });

  it("answers 404, not an error, for a service that doesn't exist", async () => {
    const project = (JSON.parse(TOKEN!) as { project_id: string }).project_id;
    const resourceId = `projects/${project}/locations/us-west1/services/freeweave-contract-missing`;
    expect(await adapter.exists!({ resourceId, layer: "backend" }, cred)).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import type { ComponentSpec, Credential, DeployInput, QuotaSnapshot } from "@freeweave/core";
import { createCloudflareAdapter } from "./adapter.js";
import { meta } from "./meta.js";

// Contract test against the real Cloudflare API. Runs only when FREEWEAVE_CLOUDFLARE_TOKEN is set
// (nightly workflow, dedicated test account). Read-only unless FREEWEAVE_CONTRACT_WRITE=1.
const TOKEN = process.env.FREEWEAVE_CLOUDFLARE_TOKEN;
const WRITE = process.env.FREEWEAVE_CONTRACT_WRITE === "1";
const run = `contract-${Date.now().toString(36)}`;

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

const adapter = createCloudflareAdapter();
const adapterHasQuota = adapter.implemented.quota;
const cred: Credential = { provider: meta.id, token: TOKEN ?? "" };

describe.skipIf(!TOKEN)("Cloudflare API contract", () => {
  it("verifies the token and returns the account id", async () => {
    const id = await adapter.verify(cred);
    expect(id.provider).toBe(meta.id);
    expect(id.accountId).toMatch(/\S/);
    cred.accountId = id.accountId;
  });

  it.skipIf(!adapterHasQuota)("reads live usage in the shape the planner expects", async () => {
    checkSnapshot(await adapter.quota(cred));
  });

  it.skipIf(!WRITE)("creates and deletes a D1 database, an R2 bucket and a queue", async () => {
    for (const [name, spec] of [
      ["db", { layer: "database", engine: "sqlite", expectedSizeMB: 0, env: {} }],
      ["files", { layer: "storage", env: {} }],
      ["jobs", { layer: "queue", expectedMessagesPerDay: 0, env: {} }],
    ] as [string, ComponentSpec][]) {
      const res = await adapter.deploy(input(name, spec), cred);
      const resource = { resourceId: res.resourceId, layer: spec.layer };
      try {
        expect(res.outputs.binding).toBe(name.toUpperCase());
        expect(await adapter.exists!(resource, cred), `${spec.layer} exists after deploy`).toBe(true);
      } finally {
        await adapter.destroy(resource, cred);
      }
      expect(await adapter.exists!(resource, cred), `${spec.layer} is gone after destroy`).toBe(false);
    }
  }, 60_000);
});

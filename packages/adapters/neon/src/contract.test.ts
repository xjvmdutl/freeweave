import { describe, expect, it } from "vitest";
import type { ComponentSpec, Credential, DeployInput, QuotaSnapshot } from "@freeweave/core";
import { createNeonAdapter } from "./adapter.js";
import { meta } from "./meta.js";

// Contract test against the real Neon API. Runs only when FREEWEAVE_NEON_TOKEN is set
// (nightly workflow, dedicated test account). Read-only unless FREEWEAVE_CONTRACT_WRITE=1.
const TOKEN = process.env.FREEWEAVE_NEON_TOKEN;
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

const adapter = createNeonAdapter();
const adapterHasQuota = adapter.implemented.quota;
const cred: Credential = { provider: meta.id, token: TOKEN ?? "" };

describe.skipIf(!TOKEN)("Neon API contract", () => {
  it("verifies the token and returns the account id", async () => {
    const id = await adapter.verify(cred);
    expect(id.provider).toBe(meta.id);
    expect(id.accountId).toMatch(/\S/);
    cred.accountId = id.accountId;
  });

  it.skipIf(!adapterHasQuota)("reads live usage in the shape the planner expects", async () => {
    checkSnapshot(await adapter.quota(cred));
  });

  it.skipIf(!WRITE)("creates a project with a Postgres URL and deletes it", async () => {
    const res = await adapter.deploy(input("db", { layer: "database", engine: "postgres", expectedSizeMB: 0, env: {} } as ComponentSpec), cred);
    const resource = { resourceId: res.resourceId, layer: "database" as const };
    try {
      expect(res.secrets.url).toMatch(/^postgres(ql)?:\/\//);
      expect(await adapter.exists!(resource, cred), "exists after deploy").toBe(true);
    } finally {
      await adapter.destroy(resource, cred);
    }
    expect(await adapter.exists!(resource, cred), "gone after destroy").toBe(false);
  }, 120_000);
});

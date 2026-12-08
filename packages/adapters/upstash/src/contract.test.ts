import { describe, expect, it } from "vitest";
import type { ComponentSpec, Credential, DeployInput, QuotaSnapshot } from "@freeweave/core";
import { createUpstashAdapter } from "./adapter.js";
import { meta } from "./meta.js";

// Contract test against the real Upstash API. Runs only when FREEWEAVE_UPSTASH_TOKEN (EMAIL:API_KEY) is set
// (nightly workflow, dedicated test account). Read-only unless FREEWEAVE_CONTRACT_WRITE=1; the write test
// needs an account with no database, since the free plan allows one.
const TOKEN = process.env.FREEWEAVE_UPSTASH_TOKEN;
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

const adapter = createUpstashAdapter();
const adapterHasQuota = adapter.implemented.quota;
const cred: Credential = { provider: meta.id, token: TOKEN ?? "" };

describe.skipIf(!TOKEN)("Upstash API contract", () => {
  it("verifies the token and returns the account id", async () => {
    const id = await adapter.verify(cred);
    expect(id.provider).toBe(meta.id);
    expect(id.accountId).toMatch(/\S/);
    cred.accountId = id.accountId;
  });

  it.skipIf(!adapterHasQuota)("reads live usage in the shape the planner expects", async () => {
    checkSnapshot(await adapter.quota(cred));
  });

  it.skipIf(!WRITE)("creates a free Redis database with a REST URL and tokens, and deletes it", async () => {
    const res = await adapter.deploy(input("cache", { layer: "database", engine: "redis", expectedSizeMB: 0, env: {} } as ComponentSpec), cred);
    try {
      expect(res.outputs.url).toMatch(/^https:\/\/\S+\.upstash\.io$/);
      expect(res.secrets.token).toMatch(/\S/);
      expect(res.secrets.redisUrl).toMatch(/^rediss:\/\//);
    } finally {
      await adapter.destroy({ resourceId: res.resourceId, layer: "database" }, cred);
    }
  }, 120_000);

  it.skipIf(!WRITE)("creates a QStash queue with its token and signing keys, and deletes it", async () => {
    const res = await adapter.deploy(input("jobs", { layer: "queue", expectedMessagesPerDay: 0, env: {} } as ComponentSpec), cred);
    try {
      expect(res.outputs.enqueueUrl).toMatch(/^https:\/\/qstash-[a-z0-9-]+\.upstash\.io\/v2\/enqueue\/\S+\/$/);
      expect(res.secrets.token).toMatch(/\S/);
      expect(res.secrets.currentSigningKey).toMatch(/\S/);
    } finally {
      await adapter.destroy({ resourceId: res.resourceId, layer: "queue" }, cred);
    }
  }, 120_000);
});

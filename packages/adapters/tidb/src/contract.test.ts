import { describe, expect, it } from "vitest";
import type { ComponentSpec, Credential, DeployInput } from "@freeweave/core";
import { createTidbAdapter } from "./adapter.js";
import { meta } from "./meta.js";

// Contract test against the real TiDB Cloud API. Runs only when FREEWEAVE_TIDB_TOKEN (PUBLIC_KEY:PRIVATE_KEY, an organization API key)
// is set (nightly workflow, dedicated test account).
// Read-only unless FREEWEAVE_CONTRACT_WRITE=1; the write test creates a Starter cluster (the org needs a free slot), then deletes it.
const TOKEN = process.env.FREEWEAVE_TIDB_TOKEN;
const WRITE = process.env.FREEWEAVE_CONTRACT_WRITE === "1";
const run = `contract-${Date.now().toString(36)}`;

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

const adapter = createTidbAdapter();
const cred: Credential = { provider: meta.id, token: TOKEN ?? "" };

describe.skipIf(!TOKEN)("TiDB Cloud API contract", () => {
  it("verifies the key and returns the organization", async () => {
    const id = await adapter.verify(cred);
    expect(id.provider).toBe(meta.id);
    expect(id.accountId).toMatch(/\S/);
  });

  it("reads the instance count", async () => {
    const snap = await adapter.quota(cred);
    expect(snap.usages.find((u) => u.key === "clusters")?.used).toBeGreaterThanOrEqual(0);
  });

  it.skipIf(!WRITE)("creates a Starter cluster with a TLS connection string, and deletes it", async () => {
    const spec = { layer: "database", engine: "mysql", expectedSizeMB: 0, env: {} } as ComponentSpec;
    const res = await adapter.deploy(input("db", spec), cred);
    try {
      expect(res.outputs.host).toMatch(/\S/);
      expect(res.outputs.user).toMatch(/^\S+\.root$/);
      expect(res.secrets.url).toMatch(/^mysql:\/\/.+:4000\/test\?ssl=/);
    } finally {
      await adapter.destroy({ resourceId: res.resourceId, layer: "database" }, cred);
    }
  }, 600_000);
});

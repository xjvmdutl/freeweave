import { describe, expect, it } from "vitest";
import type { ComponentSpec, Credential, DeployInput } from "@freeweave/core";
import { createB2Adapter } from "./adapter.js";
import { meta } from "./meta.js";

// Contract test against the real B2 native API. Runs only when FREEWEAVE_B2_TOKEN (KEY_ID:APPLICATION_KEY with
// the capabilities in REQUIRED_CAPABILITIES) is set (nightly workflow, dedicated test account).
// Read-only unless FREEWEAVE_CONTRACT_WRITE=1; the write test creates an empty bucket and its key, then deletes both.
const TOKEN = process.env.FREEWEAVE_B2_TOKEN;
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
    regionHint: "us-west",
    baseDir: process.cwd(),
    readFile: async () => new Uint8Array(),
    listFiles: async () => [],
    log: () => {},
  };
}

const adapter = createB2Adapter();
const cred: Credential = { provider: meta.id, token: TOKEN ?? "" };

describe.skipIf(!TOKEN)("Backblaze B2 API contract", () => {
  it("verifies the key and returns the account id", async () => {
    const id = await adapter.verify(cred);
    expect(id.provider).toBe(meta.id);
    expect(id.accountId).toMatch(/\S/);
  });

  it.skipIf(!WRITE)("creates a bucket with a scoped key, and deletes both", async () => {
    const spec = { layer: "storage", expectedSizeGB: 0, env: {} } as ComponentSpec;
    const res = await adapter.deploy(input("files", spec), cred);
    try {
      expect(res.outputs.endpoint).toMatch(/^https:\/\/s3\.[a-z0-9-]+\.backblazeb2\.com$/);
      expect(res.outputs.accessKeyId).toMatch(/\S/);
      expect(res.secrets.secretAccessKey).toMatch(/\S/);
    } finally {
      await adapter.destroy({ resourceId: res.resourceId, layer: "storage" }, cred);
    }
  }, 120_000);
});

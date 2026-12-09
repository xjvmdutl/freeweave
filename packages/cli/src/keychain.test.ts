import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { KeychainStore } from "./secrets.js";

/**
 * Round trips through the real OS keychain: macOS Keychain, Windows Credential Manager, Linux Secret
 * Service. Off by default (it writes to the keychain of whoever runs it); CI runs it on all three with
 * FREEWEAVE_KEYCHAIN_TEST=1.
 */
const enabled = process.env.FREEWEAVE_KEYCHAIN_TEST === "1";
const id = `ci-${process.pid}-${Date.now()}`;

describe.skipIf(!enabled)("OS keychain", () => {
  it("stores, reads back and deletes a value", async () => {
    const store = new KeychainStore();
    const key = `test:${id}`;
    expect(await store.get(key)).toBeNull();
    await store.set(key, "värde with spaces & ünïcode");
    expect(await store.get(key)).toBe("värde with spaces & ünïcode");
    await store.set(key, "replaced");
    expect(await store.get(key)).toBe("replaced");
    expect(await store.delete(key)).toBe(true);
    expect(await store.get(key)).toBeNull();
  });

  it("keeps a long value (a JSON blob of deploy outputs)", async () => {
    const store = new KeychainStore();
    const key = `output:${id}/db`;
    const blob = JSON.stringify({ url: `postgres://u:${"p".repeat(64)}@host.example/db?sslmode=require`, password: "x".repeat(200) });
    await store.set(key, blob);
    expect(await store.get(key)).toBe(blob);
    await store.delete(key);
  });

  it("works through the bundled CLI: secrets set --stdin, list, rm", () => {
    const cli = resolve(__dirname, "../bundle/freeweave.js");
    const cwd = mkdtempSync(join(tmpdir(), "fw-kc-"));
    const project = `fw-kc-${id}`;
    writeFileSync(join(cwd, "stack.yaml"), `project: ${project}\nusage: personal\ncomponents:\n  api:\n    layer: backend\n    runtime: node-edge\n    env:\n      DEMO_KEY: \${env.DEMO_KEY}\n`);
    const env = { ...process.env };
    delete env.DEMO_KEY;
    const runClean = (args: string[], input?: string) => execFileSync(process.execPath, [cli, ...args], { cwd, input, encoding: "utf8", env });
    expect(runClean(["secrets", "set", "DEMO_KEY", "--stdin"], "not-a-real-secret\n")).toContain("Saved DEMO_KEY in the keychain");
    const list = runClean(["secrets", "list"]);
    expect(list).toMatch(/DEMO_KEY\s+keychain\s+api/);
    expect(list).not.toContain("not-a-real-secret");
    expect(runClean(["secrets", "rm", "DEMO_KEY"])).toContain("Removed DEMO_KEY");
    expect(runClean(["secrets", "list"])).toMatch(/DEMO_KEY\s+missing/);
  });
});

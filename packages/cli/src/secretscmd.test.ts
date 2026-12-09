import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { secretsCommand } from "./secretscmd.js";
import { MemoryStore } from "./secrets.js";
import { loadState } from "./state.js";

const STACK = `project: shop
usage: personal
components:
  api:
    layer: backend
    runtime: node-edge
    env:
      STRIPE_KEY: \${env.STRIPE_KEY}
      SENTRY_DSN: \${env.SENTRY_DSN}
`;

describe("freeweave secrets", () => {
  let cwd: string;
  let store: MemoryStore;
  let out: string[];
  let err: string[];
  const run = (args: string[], value = "sk_test_123\n", env: NodeJS.ProcessEnv = {}) =>
    secretsCommand(args, { store, cwd, env, readValue: async () => value, log: (s) => out.push(s), error: (s) => err.push(s) });

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "fw-secrets-"));
    writeFileSync(join(cwd, "stack.yaml"), STACK);
    store = new MemoryStore();
    out = [];
    err = [];
  });

  it("keeps the value in the keychain and only the name in state", async () => {
    expect(await run(["set", "STRIPE_KEY"])).toBe(0);
    expect(await store.get("secret:shop/STRIPE_KEY")).toBe("sk_test_123");
    expect(loadState(cwd).secrets).toEqual(["STRIPE_KEY"]);
    expect(readFileSync(join(cwd, ".freeweave/state.json"), "utf8")).not.toContain("sk_test_123");
    expect(out.join("\n")).toContain("Used by api");
    expect(out.join("\n")).not.toContain("sk_test_123");
  });

  it("lists names and where each value comes from, never values", async () => {
    await run(["set", "STRIPE_KEY"]);
    await run(["set", "UNUSED"], "x");
    out = [];
    expect(await run(["list"], "", { SENTRY_DSN: "https://secret@sentry" })).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/STRIPE_KEY\s+keychain\s+api/);
    expect(text).toMatch(/SENTRY_DSN\s+shell\s+api/);
    expect(text).toMatch(/UNUSED\s+keychain\s+\(not used by stack.yaml\)/);
    expect(text).not.toContain("sk_test_123");
    expect(text).not.toContain("sentry");
  });

  it("shows a missing value", async () => {
    await run(["list"]);
    expect(out.join("\n")).toMatch(/STRIPE_KEY\s+missing/);
  });

  it("removes a value", async () => {
    await run(["set", "STRIPE_KEY"]);
    out = [];
    expect(await run(["rm", "STRIPE_KEY"])).toBe(0);
    expect(await store.get("secret:shop/STRIPE_KEY")).toBeNull();
    expect(loadState(cwd).secrets).toEqual([]);
    expect(out.join("\n")).toContain("still reads ${env.STRIPE_KEY}");
  });

  it("never takes a value as an argument, and checks the name", async () => {
    expect(await run(["set", "STRIPE_KEY", "sk_live_oops"])).toBe(1);
    expect(err.join("\n")).toContain("never on the command line");
    expect(await store.get("secret:shop/STRIPE_KEY")).toBeNull();
    expect(await run(["set", "1BAD"])).toBe(1);
    expect(await run(["set", "EMPTY"], "\n")).toBe(1);
  });

  it("warns when the shell would shadow the saved value", async () => {
    await run(["set", "STRIPE_KEY"], "new", { STRIPE_KEY: "old" });
    expect(out.join("\n")).toContain("the shell wins");
  });
});

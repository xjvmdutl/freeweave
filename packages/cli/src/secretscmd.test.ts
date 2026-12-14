import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { secretsCommand } from "./secretscmd.js";
import { MemoryStore } from "./secrets.js";
import { openBundle } from "./secretbundle.js";
import { loadState, saveState } from "./state.js";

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

  describe("export and import", () => {
    const PASS = "correct horse battery";
    let written: string;
    const exp = (args: string[], extra: Partial<Parameters<typeof secretsCommand>[1]> = {}) =>
      secretsCommand(["export", ...args], {
        store,
        cwd,
        env: {},
        readPassphrase: async () => PASS,
        writeStdout: (s) => (written += s),
        stdoutIsTTY: false,
        interactive: true,
        cost: 10,
        log: (s) => out.push(s),
        error: (s) => err.push(s),
        ...extra,
      });

    beforeEach(async () => {
      written = "";
      await run(["set", "STRIPE_KEY"]);
      const state = loadState(cwd);
      state.accounts = { neon: "acct-1" };
      state.project = "shop";
      state.resources = { db: { provider: "neon", layer: "database", resourceId: "p-1", outputs: {} } as never };
      saveState(cwd, state);
      await store.set("neon", "neon-token");
      await store.set("output:shop/db", '{"url":"postgres://u:pw@h/db"}');
      out = [];
      err = [];
    });

    it("exports an encrypted bundle to a pipe, with messages on stderr", async () => {
      expect(await exp([])).toBe(0);
      expect(out).toEqual([]);
      expect(written).toMatch(/^freeweave-secrets\.v1\./);
      expect(written).not.toContain("sk_test_123");
      const bundle = await openBundle(written, PASS);
      expect(bundle.entries["secret:shop/STRIPE_KEY"]).toBe("sk_test_123");
      expect(bundle.entries.neon).toBe("neon-token");
      expect(bundle.state.resources.db?.resourceId).toBe("p-1");
      expect(err.join("\n")).toContain("1 provider token(s), 1 secret(s), 1 deploy output(s)");
    });

    it("never prints the bundle to a terminal, and needs a passphrase", async () => {
      expect(await exp([], { stdoutIsTTY: true })).toBe(1);
      expect(err.join("\n")).toContain("Refusing to print the bundle to the terminal");
      expect(await exp([], { interactive: false })).toBe(1);
      expect(err.join("\n")).toContain("FREEWEAVE_SECRETS_PASSPHRASE");
      expect(written).toBe("");
    });

    it("writes -o with owner-only permissions, leaves tokens out with --no-tokens, and won't overwrite", async () => {
      expect(await exp(["-o", "bundle.txt", "--no-tokens"])).toBe(0);
      const path = join(cwd, "bundle.txt");
      if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
      expect((await openBundle(readFileSync(path, "utf8"), PASS)).entries.neon).toBeUndefined();
      expect(await exp(["-o", "bundle.txt"])).toBe(1);
      expect(err.join("\n")).toContain("already exists");
    });

    it("imports into an empty directory on another machine", async () => {
      await exp([]);
      const other = mkdtempSync(join(tmpdir(), "fw-secrets-b-"));
      writeFileSync(join(other, "stack.yaml"), STACK);
      const target = new MemoryStore();
      const code = await secretsCommand(["import", "bundle.txt"], {
        store: target,
        cwd: other,
        env: {},
        readBundle: async () => written,
        readPassphrase: async () => PASS,
        interactive: true,
        error: (s) => err.push(s),
      });
      expect(code).toBe(0);
      expect(await target.get("secret:shop/STRIPE_KEY")).toBe("sk_test_123");
      expect(await target.get("output:shop/db")).toContain("postgres");
      expect(await target.get("neon")).toBe("neon-token");
      const state = loadState(other);
      expect(state.accounts).toEqual({ neon: "acct-1" });
      expect(state.secrets).toEqual(["STRIPE_KEY"]);
      expect(state.resources.db?.resourceId).toBe("p-1");
    });

    it("refuses another project, a token for a different account, and stdin without a passphrase variable", async () => {
      await exp([]);
      const imp = (dir: string, target: MemoryStore, args = ["import", "b"], env: NodeJS.ProcessEnv = {}) =>
        secretsCommand(args, { store: target, cwd: dir, env, readBundle: async () => written, readPassphrase: async () => PASS, interactive: true, error: (s) => err.push(s) });

      const other = mkdtempSync(join(tmpdir(), "fw-secrets-c-"));
      writeFileSync(join(other, "stack.yaml"), STACK.replace("project: shop", "project: blog"));
      expect(await imp(other, new MemoryStore())).toBe(1);
      expect(err.join("\n")).toContain("for project shop");

      const used = mkdtempSync(join(tmpdir(), "fw-secrets-d-"));
      writeFileSync(join(used, "stack.yaml"), STACK);
      saveState(used, { ...loadState(used), accounts: { neon: "acct-2" } });
      const target = new MemoryStore();
      await target.set("neon", "mine");
      expect(await imp(used, target)).toBe(1);
      expect(await target.get("neon")).toBe("mine");
      expect(await target.get("secret:shop/STRIPE_KEY")).toBe("sk_test_123");
      expect(loadState(used).accounts).toEqual({ neon: "acct-2" });
      expect(err.join("\n")).toContain("one account per provider");

      expect(await imp(used, new MemoryStore(), ["import"])).toBe(1);
      expect(err.join("\n")).toContain("no way to ask the passphrase");
      expect(await imp(used, new MemoryStore(), ["import"], { FREEWEAVE_SECRETS_PASSPHRASE: PASS })).toBe(1); // still the account clash
    });
  });

  it("lists outputs and the master key, and what regenerating would break", async () => {
    await run(["set", "JWT_SECRET"]);
    const state = loadState(cwd);
    state.resources = { db: { provider: "neon", layer: "database", resourceId: "p-1", outputs: {} } as never };
    saveState(cwd, state);
    await store.set("output:shop/db", "{}");
    await store.set("master:shop", "x");
    out = [];
    await run(["list"]);
    const text = out.join("\n");
    expect(text).toMatch(/JWT_SECRET\s+keychain\s+\(not used by stack.yaml\)\s+signs users out/);
    expect(text).toMatch(/db \(output\)\s+keychain/);
    expect(text).toContain("(master key)");
    expect(text).toContain("a guess from the name");
  });
});

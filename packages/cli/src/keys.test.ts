import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type ProviderAdapter } from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import { keysCommand } from "./keys.js";
import { MemoryStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";

const meta: AdapterMeta = {
  id: "cf",
  displayName: "CF",
  network: "cf",
  layers: ["backend"],
  runtimes: ["node-edge"],
  regions: ["global-edge"],
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-04" },
  usageApi: "official",
};

/** Verifying adapter: token "tok-A" belongs to account A, "tok-B" to account B. */
const verifying: ProviderAdapter = {
  ...createStubAdapter(meta),
  implemented: { verify: true, quota: false, deploy: [] },
  verify: async (cred) => {
    if (!cred.token.startsWith("tok-")) throw new Error("Invalid token");
    return { provider: "cf", accountId: cred.token.slice(4), label: "me" };
  },
};

describe("keys add", () => {
  let cwd: string;
  let store: MemoryStore;
  let out: string[];
  const run = (args: string[], token = "tok-A", env: NodeJS.ProcessEnv = {}) =>
    keysCommand(args, {
      adapters: [verifying],
      store,
      cwd,
      env,
      readToken: async () => token,
      log: (s) => out.push(s),
      error: (s) => out.push(s),
    });

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "fw-"));
    store = new MemoryStore();
    out = [];
    saveState(cwd, { ...loadState(cwd), tosAcceptedAt: "2026-12-04T00:00:00Z" });
  });

  it("verifies the token, records the real account and stores the token", async () => {
    expect(await run(["add", "cf"])).toBe(0);
    expect(loadState(cwd).accounts).toEqual({ cf: "A" });
    expect(await store.get("cf")).toBe("tok-A");
  });

  it("refuses a token from a second account on the same provider", async () => {
    await run(["add", "cf"], "tok-A");
    expect(await run(["add", "cf"], "tok-B")).toBe(1);
    expect(out.at(-1)).toMatch(/Refused: .*one account per provider/);
    expect(await store.get("cf")).toBe("tok-A");
  });

  it("rejects an invalid token without saving anything", async () => {
    expect(await run(["add", "cf"], "garbage")).toBe(1);
    expect(loadState(cwd).accounts).toEqual({});
    expect(await store.get("cf")).toBeNull();
  });

  it("uses the env var without copying it into the keychain", async () => {
    expect(await run(["add", "cf"], "unused", { FREEWEAVE_CF_TOKEN: "tok-A" })).toBe(0);
    expect(loadState(cwd).accounts).toEqual({ cf: "A" });
    expect(await store.get("cf")).toBeNull();
  });

  it("remove forgets token and account so another account can be added", async () => {
    await run(["add", "cf"], "tok-A");
    expect(await run(["remove", "cf"])).toBe(0);
    expect(await run(["add", "cf"], "tok-B")).toBe(0);
    expect(loadState(cwd).accounts).toEqual({ cf: "B" });
  });

  it("--keychain registers the token another project already saved", async () => {
    await store.set("cf", "tok-A");
    expect(await run(["add", "cf", "--keychain"], "unused")).toBe(0);
    expect(loadState(cwd).accounts).toEqual({ cf: "A" });
    expect(await run(["remove", "cf"])).toBe(0);
    expect(await run(["add", "cf", "--keychain"])).toBe(1);
    expect(out.at(-1)).toMatch(/No .* token in the keychain yet/);
  });

  it("requires the ToS notice first", async () => {
    saveState(cwd, { ...loadState(cwd), tosAcceptedAt: null });
    expect(await run(["add", "cf"])).toBe(1);
  });

  describe("--setup", () => {
    const withSetup: ProviderAdapter = {
      ...verifying,
      setup: (o) => ({ steps: [`make a key for ${o.project ?? "?"}${o.keyless ? " without a key" : ""}`], script: "#!/usr/bin/env bash\nset -e\necho hi" }),
    };
    const setup = (args: string[], a: ProviderAdapter = withSetup) =>
      keysCommand(args, { adapters: [a], store, cwd, env: {}, readToken: async () => "tok-A", log: (s) => out.push(s), error: (s) => out.push(s) });

    it("prints the steps and the script as one script to review, and registers nothing", async () => {
      saveState(cwd, { ...loadState(cwd), tosAcceptedAt: null });
      expect(await setup(["add", "cf", "--setup", "--project", "p1", "--keyless"])).toBe(0);
      expect(out.join("\n")).toBe("#!/usr/bin/env bash\n# CF: making a credential FreeWeave can use. FreeWeave printed this and runs none of it.\n# 1. make a key for p1 without a key\nset -e\necho hi");
      expect(loadState(cwd).accounts).toEqual({});
      expect(await store.get("cf")).toBeNull();
    });

    it("prints numbered steps when there is no script, and the docs page when the adapter has no guide", async () => {
      expect(await setup(["add", "cf", "--setup"], { ...verifying, setup: () => ({ steps: ["open the console", "copy the token"] }) })).toBe(0);
      expect(out.slice(1)).toEqual(["1. open the console", "2. copy the token"]);
      out = [];
      expect(await setup(["add", "cf", "--setup"], verifying)).toBe(0);
      expect(out[0]).toContain("https://xjvmdutl.github.io/freeweave/adapters/cf");
    });

    it("points to --setup when a token can't be verified", async () => {
      expect(await setup(["add", "cf"], { ...withSetup, verify: async () => Promise.reject(new Error("Invalid token")) })).toBe(1);
      expect(out.at(-1)).toBe("`freeweave keys add cf --setup` shows how to make one with the right permissions.");
    });
  });
});

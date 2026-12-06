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
});

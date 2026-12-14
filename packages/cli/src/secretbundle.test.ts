import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "./secrets.js";
import { BundleError, BundleStore, collectBundle, entryProject, openBundle, sealBundle, storeFromEnv, type SecretBundle } from "./secretbundle.js";
import { loadState, type State } from "./state.js";

const PASS = "correct horse battery";

const state = (): State => ({
  tosAcceptedAt: "2026-12-01T00:00:00.000Z",
  project: "shop",
  accounts: { neon: "acct-1" },
  resources: { db: { provider: "neon", layer: "database", resourceId: "p-1", outputs: { host: "h" } } as never },
  history: [],
  relocations: {},
  secrets: ["STRIPE_KEY", "GONE"],
});

async function filledStore() {
  const store = new MemoryStore();
  await store.set("neon", "neon-token");
  await store.set("secret:shop/STRIPE_KEY", "sk_test_1");
  await store.set("output:shop/db", '{"url":"postgres://u:pw@h/db"}');
  await store.set("master:shop", "bWFzdGVy");
  await store.set("secret:other/STRIPE_KEY", "not mine");
  return store;
}

describe("secret bundle", () => {
  it("collects the project's entries and leaves out what isn't in the keychain", async () => {
    const { bundle, included } = await collectBundle("shop", state(), await filledStore(), { tokens: true });
    expect(Object.keys(bundle.entries).sort()).toEqual(["master:shop", "neon", "output:shop/db", "secret:shop/STRIPE_KEY"]);
    expect(included.map((i) => i.kind)).toEqual(["provider token", "user", "output", "master"]);
    const noTokens = await collectBundle("shop", state(), await filledStore(), { tokens: false });
    expect(noTokens.bundle.entries.neon).toBeUndefined();
  });

  it("round-trips, and the sealed text shows no value", async () => {
    const { bundle } = await collectBundle("shop", state(), await filledStore(), { tokens: true });
    const sealed = await sealBundle(bundle, PASS, 10);
    expect(sealed).toMatch(/^freeweave-secrets\.v1\.10\.[\w-]+\.[\w-]+\.[\w-]+$/);
    for (const v of ["sk_test_1", "neon-token", "postgres", "acct-1"]) expect(sealed).not.toContain(v);
    expect(await openBundle(sealed, PASS)).toEqual(bundle);
  });

  it("refuses a wrong passphrase, a changed bundle, a short passphrase and junk", async () => {
    const bundle: SecretBundle = { v: 1, project: "shop", createdAt: "x", entries: {}, state: state() };
    const sealed = await sealBundle(bundle, PASS, 10);
    await expect(openBundle(sealed, "wrong passphrase!")).rejects.toThrow(/Wrong passphrase/);
    const parts = sealed.split(".");
    const tampered = [...parts.slice(0, 5), parts[5]!.slice(0, -2) + (parts[5]!.endsWith("AA") ? "BB" : "AA")].join(".");
    await expect(openBundle(tampered, PASS)).rejects.toThrow(BundleError);
    // The cost is authenticated, and a huge one is refused before scrypt runs.
    await expect(openBundle([...parts.slice(0, 2), "11", ...parts.slice(3)].join("."), PASS)).rejects.toThrow(/Wrong passphrase/);
    await expect(openBundle([...parts.slice(0, 2), "30", ...parts.slice(3)].join("."), PASS)).rejects.toThrow(/damaged/);
    await expect(sealBundle(bundle, "short", 10)).rejects.toThrow(/at least 12/);
    await expect(openBundle("hello", PASS)).rejects.toThrow(/isn't a FreeWeave secrets bundle/);
  });

  it("knows which project a key belongs to", () => {
    expect(entryProject("secret:shop/A")).toBe("shop");
    expect(entryProject("output:shop/db.next")).toBe("shop");
    expect(entryProject("master:shop")).toBe("shop");
    expect(entryProject("neon")).toBeNull();
  });

  it("BundleStore keeps writes in memory and reports them", async () => {
    const store = new BundleStore({ "output:shop/db": "a" });
    await store.set("output:shop/__probe__", "ok");
    await store.set("output:shop/db", "a");
    expect(store.changed.size).toBe(0);
    await store.set("output:shop/db", "b");
    expect(await store.get("output:shop/db")).toBe("b");
    expect([...store.changed]).toEqual(["output:shop/db"]);
    expect(store.ephemeral).toBe(true);
  });

  it("opens FREEWEAVE_SECRETS in CI and writes the bundle's state into an empty directory", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "fw-bundle-"));
    const { bundle } = await collectBundle("shop", state(), await filledStore(), { tokens: true });
    const sealed = await sealBundle(bundle, PASS, 10);
    const keychain = () => {
      throw new Error("no keychain in CI");
    };
    await expect(storeFromEnv({ FREEWEAVE_SECRETS: sealed }, cwd, keychain)).rejects.toThrow(/FREEWEAVE_SECRETS_PASSPHRASE/);
    const store = await storeFromEnv({ FREEWEAVE_SECRETS: sealed, FREEWEAVE_SECRETS_PASSPHRASE: PASS }, cwd, keychain);
    expect(store.ephemeral).toBe(true);
    expect(await store.get("secret:shop/STRIPE_KEY")).toBe("sk_test_1");
    expect(loadState(cwd).resources.db?.resourceId).toBe("p-1");
    expect(readFileSync(join(cwd, ".freeweave/state.json"), "utf8")).not.toContain("sk_test_1");
    // Without the variable, the keychain is used.
    const memory = new MemoryStore();
    expect(await storeFromEnv({}, cwd, () => memory)).toBe(memory);
    expect(existsSync(join(cwd, ".freeweave/state.json"))).toBe(true);
  });
});

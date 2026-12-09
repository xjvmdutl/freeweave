import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stackSchema } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "./secrets.js";
import { envReferences, literalSecrets, loadUserEnv, parseDotenv, resolveUserEnv, userSecretKey } from "./userenv.js";

describe("loadUserEnv", () => {
  it("reads a .env next to stack.yaml, with the real environment winning", () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-env-"));
    writeFileSync(join(dir, ".env"), "# secrets\nJWT_SECRET=from-file\nMAIL_PASSWORD='a b c'\n");
    expect(loadUserEnv(dir, { JWT_SECRET: "from-shell" })).toMatchObject({ JWT_SECRET: "from-shell", MAIL_PASSWORD: "a b c" });
  });

  it("works without a .env", () => {
    expect(loadUserEnv(mkdtempSync(join(tmpdir(), "fw-env-")), { A: "1" })).toEqual({ A: "1" });
  });
});

const stack = stackSchema.parse({
  project: "demo",
  usage: "personal",
  components: {
    api: { layer: "backend", runtime: "node-edge", env: { STRIPE: "${env.STRIPE_KEY}", SENTRY: "${env.SENTRY_DSN}", JWT: "${env.JWT_SECRET}", MAIL: "${env.MAIL}" } },
    worker: { layer: "backend", runtime: "node-edge", env: { STRIPE_KEY: "${env.STRIPE_KEY}" } },
  },
});

describe("resolveUserEnv", () => {
  it("looks in the shell, then the keychain, then .env, and says where each came from", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-env-"));
    writeFileSync(join(dir, ".env"), "STRIPE_KEY=stale-file\nSENTRY_DSN=from-file\n");
    const store = new MemoryStore();
    await store.set(userSecretKey("demo", "STRIPE_KEY"), "from-keychain");
    await store.set(userSecretKey("demo", "JWT_SECRET"), "kc-jwt");
    await store.set(userSecretKey("other", "MAIL"), "another project's");
    const { values, sources } = await resolveUserEnv(stack, dir, { JWT_SECRET: "from-shell" }, store);
    expect(Object.fromEntries(sources)).toEqual({ STRIPE_KEY: "keychain", SENTRY_DSN: ".env", JWT_SECRET: "shell", MAIL: null });
    expect(values).toMatchObject({ STRIPE_KEY: "from-keychain", SENTRY_DSN: "from-file", JWT_SECRET: "from-shell" });
    expect(values.MAIL).toBeUndefined();
  });

  it("goes on without a keychain", async () => {
    const broken = { get: async () => { throw new Error("no keychain"); }, set: async () => {}, delete: async () => false };
    const { sources } = await resolveUserEnv(stack, mkdtempSync(join(tmpdir(), "fw-env-")), { MAIL: "x" }, broken);
    expect(sources.get("MAIL")).toBe("shell");
    expect(sources.get("STRIPE_KEY")).toBeNull();
  });

  it("lists who reads each name", () => {
    expect(Object.fromEntries(envReferences(stack))).toMatchObject({ STRIPE_KEY: ["api", "worker"], MAIL: ["api"] });
  });
});

describe("literalSecrets", () => {
  it("flags values in stack.yaml that look like secrets, never references", () => {
    const s = stackSchema.parse({
      project: "demo",
      usage: "personal",
      components: {
        api: {
          layer: "backend",
          runtime: "node-edge",
          env: {
            STRIPE: "sk_live_" + "a".repeat(24),
            GH: "ghp_" + "A1b2".repeat(9),
            DB: "postgres://u:hunter22@db.example/x",
            RANDOM: "Q9x" + "aB3dE5fG7hJ9kL1mN3pR5sT7vX9zA2c",
            JWT_SECRET: "changeme123",
            NODE_ENV: "production",
            API_URL: "https://api.example.com/v1",
            REF: "${env.STRIPE_KEY}",
            TOKEN: "short",
          },
        },
      },
    });
    expect(literalSecrets(s).map((l) => [l.key, l.why])).toEqual([
      ["STRIPE", "looks like a Stripe key"],
      ["GH", "looks like a GitHub token"],
      ["DB", "looks like a URL with a password"],
      ["RANDOM", "looks like a random key"],
      ["JWT_SECRET", "its name says it is secret"],
    ]);
  });
});

describe("parseDotenv", () => {
  it("handles comments, export and quotes", () => {
    expect(parseDotenv('export A=1\nB="two words"\n# C=3\nD=4 # note\n')).toMatchObject({ A: "1", B: "two words", D: "4" });
  });
});

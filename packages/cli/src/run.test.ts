import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "./secrets.js";
import { runCommand, toEnvKey } from "./run.js";
import { saveState } from "./state.js";
import { secretKey } from "./up.js";
import { userSecretKey } from "./userenv.js";

const STACK = `project: shop
usage: personal
components:
  web:
    layer: frontend
    dist: ./dist
    domain: shop.example.com
  api:
    layer: backend
    runtime: node
    env:
      DATABASE_URL: \${db.url}
      STRIPE_KEY: \${env.STRIPE_KEY}
      WEB_ORIGIN: \${web.domainUrl}
      NODE_ENV: production
  db:
    layer: database
    engine: postgres
`;

describe("toEnvKey", () => {
  it("converts component and camelCase output names into UPPER_SNAKE_CASE", () => {
    expect(toEnvKey("db", "url")).toBe("DB_URL");
    expect(toEnvKey("files", "secretAccessKey")).toBe("FILES_SECRET_ACCESS_KEY");
    expect(toEnvKey("my-api", "domainUrl")).toBe("MY_API_DOMAIN_URL");
  });
});

describe("freeweave run", () => {
  let cwd: string;
  let store: MemoryStore;
  let errors: string[];

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "fw-run-"));
    store = new MemoryStore();
    errors = [];
    writeFileSync(join(cwd, "stack.yaml"), STACK);
    saveState(cwd, {
      tosAcceptedAt: "2026-12-01T00:00:00Z",
      project: "shop",
      accounts: { neon: "acc-1" },
      resources: {
        db: { provider: "neon", layer: "database", resourceId: "proj-1", outputs: { host: "pg.neon.tech" }, at: "2026-12-01T00:00:00Z" },
      },
      history: [],
      relocations: {},
    });
    await store.set(secretKey("shop", "db"), JSON.stringify({ url: "postgres://u:secret@pg.neon.tech/shop" }));
    await store.set(userSecretKey("shop", "STRIPE_KEY"), "sk_live_from_keychain");
  });

  it("auto-selects the single backend, injects outputs + keychain secrets, and forwards command args and exit code", async () => {
    let seen: { cmd: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string } | undefined;
    const code = await runCommand(["--", "npx", "prisma", "migrate", "deploy", "--schema=./prisma/schema.prisma"], {
      store,
      cwd,
      env: { PATH: "/usr/bin" },
      error: (s) => errors.push(s),
      exec: async (cmd, args, env, dir) => {
        seen = { cmd, args, env, cwd: dir };
        return 0;
      },
    });
    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(seen?.cmd).toBe("npx");
    expect(seen?.args).toEqual(["prisma", "migrate", "deploy", "--schema=./prisma/schema.prisma"]);
    expect(seen?.env.DATABASE_URL).toBe("postgres://u:secret@pg.neon.tech/shop");
    expect(seen?.env.STRIPE_KEY).toBe("sk_live_from_keychain");
    expect(seen?.env.WEB_ORIGIN).toBe("https://shop.example.com");
    expect(seen?.env.NODE_ENV).toBe("production");
    expect(seen?.env.PATH).toBe("/usr/bin");
  });

  it("lets shell env override keychain for ${env.NAME} and returns child exit code", async () => {
    let injectedKey: string | undefined;
    const code = await runCommand(["--", "node", "-e", "process.exit(42)"], {
      store,
      cwd,
      env: { STRIPE_KEY: "sk_test_from_shell" },
      error: (s) => errors.push(s),
      exec: async (_cmd, _args, env) => {
        injectedKey = env.STRIPE_KEY;
        return 42;
      },
    });
    expect(code).toBe(42);
    expect(injectedKey).toBe("sk_test_from_shell");
  });

  it("supports --all-outputs for stacks without a backend (e.g. database-only)", async () => {
    writeFileSync(
      join(cwd, "stack.yaml"),
      `project: shop\nusage: personal\ncomponents:\n  db: { layer: database, engine: postgres }\n`,
    );
    let childEnv: NodeJS.ProcessEnv = {};
    const code = await runCommand(["--all-outputs", "--", "psql"], {
      store,
      cwd,
      env: {},
      error: (s) => errors.push(s),
      exec: async (_cmd, _args, env) => {
        childEnv = env;
        return 0;
      },
    });
    expect(code).toBe(0);
    expect(childEnv.DB_URL).toBe("postgres://u:secret@pg.neon.tech/shop");
    expect(childEnv.DB_HOST).toBe("pg.neon.tech");
  });

  it("refuses when multiple backends exist and --component is omitted", async () => {
    writeFileSync(
      join(cwd, "stack.yaml"),
      `project: shop\nusage: personal\ncomponents:\n  api: { layer: backend, runtime: node }\n  worker: { layer: backend, runtime: node }\n`,
    );
    const code = await runCommand(["--", "echo", "hi"], {
      store,
      cwd,
      env: {},
      error: (s) => errors.push(s),
      exec: async () => 0,
    });
    expect(code).toBe(1);
    expect(errors[0]).toContain("multiple backends (api, worker)");
  });

  it("refuses with a helpful hint when a referenced resource is not deployed yet", async () => {
    saveState(cwd, {
      tosAcceptedAt: "2026-12-01T00:00:00Z",
      project: "shop",
      accounts: { neon: "acc-1" },
      resources: {},
      history: [],
      relocations: {},
    });
    const code = await runCommand(["--", "echo", "hi"], {
      store,
      cwd,
      env: {},
      error: (s) => errors.push(s),
      exec: async () => 0,
    });
    expect(code).toBe(1);
    expect(errors[0]).toContain("db.url");
    expect(errors[0]).toContain("freeweave up");
  });

  it("refuses when a referenced ${env.NAME} secret is missing", async () => {
    await store.delete(userSecretKey("shop", "STRIPE_KEY"));
    const code = await runCommand(["--", "echo", "hi"], {
      store,
      cwd,
      env: {},
      error: (s) => errors.push(s),
      exec: async () => 0,
    });
    expect(code).toBe(1);
    expect(errors[0]).toContain("STRIPE_KEY");
  });

  it("refuses when another project owns this directory's state", async () => {
    saveState(cwd, {
      tosAcceptedAt: "2026-12-01T00:00:00Z",
      project: "other-app",
      accounts: { neon: "acc-1" },
      resources: {
        db: { provider: "neon", layer: "database", resourceId: "proj-9", outputs: {}, at: "2026-12-01T00:00:00Z" },
      },
      history: [],
      relocations: {},
    });
    const code = await runCommand(["--", "echo", "hi"], {
      store,
      cwd,
      env: {},
      error: (s) => errors.push(s),
      exec: async () => 0,
    });
    expect(code).toBe(1);
    expect(errors[0]).toContain("other-app");
  });

  it("can actually execute a real child process with injected env", async () => {
    const code = await runCommand(["--", process.execPath, "-e", "process.exit(process.env.DATABASE_URL === 'postgres://u:secret@pg.neon.tech/shop' ? 0 : 7)"], {
      store,
      cwd,
      env: process.env,
      error: (s) => errors.push(s),
    });
    expect(code).toBe(0);
    expect(errors).toEqual([]);
  });
});

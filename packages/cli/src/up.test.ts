import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type Layer, type PreflightReport, type ProviderAdapter } from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import { BundleStore } from "./secretbundle.js";
import { MemoryStore, type SecretStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";
import { secretKey, upCommand } from "./up.js";

const meta = (id: string, layers: Layer[]): AdapterMeta => ({
  id,
  displayName: id,
  network: id,
  layers,
  runtimes: ["node-edge"],
  engines: ["postgres"],
  regions: ["global-edge"],
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-04" },
  usageApi: "official",
});

function adapters() {
  const deployed: string[] = [];
  const pg: ProviderAdapter = {
    ...createStubAdapter(meta("pg", ["database"])),
    implemented: { verify: true, quota: false, deploy: ["database"] },
    deploy: async (input) => {
      deployed.push(input.component);
      return { resourceId: "pg-1", outputs: { host: "h" }, secrets: { url: "postgres://u:pw@h/db" } };
    },
  };
  const edge: ProviderAdapter = {
    ...createStubAdapter(meta("edge", ["backend"])),
    implemented: { verify: true, quota: false, deploy: ["backend"] },
    deploy: async (input) => {
      await input.readFile("./dist/index.js");
      deployed.push(`${input.component}:${input.env.DATABASE_URL}`);
      return { resourceId: "w-1", outputs: { url: "https://api.example" }, secrets: {} };
    },
  };
  return { list: [pg, edge], deployed };
}

const STACK = `project: demo
usage: personal
components:
  api:
    layer: backend
    runtime: node-edge
    main: ./dist/index.js
    env:
      DATABASE_URL: \${db.url}
  db:
    layer: database
    engine: postgres
`;

describe("up", () => {
  let cwd: string;
  let store: MemoryStore;
  let out: string[];
  const env = { FREEWEAVE_PG_TOKEN: "t1", FREEWEAVE_EDGE_TOKEN: "t2" };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "fw-up-"));
    writeFileSync(join(cwd, "stack.yaml"), STACK);
    mkdirSync(join(cwd, "dist"));
    writeFileSync(join(cwd, "dist", "index.js"), "export default {}");
    store = new MemoryStore();
    out = [];
    saveState(cwd, { ...loadState(cwd), tosAcceptedAt: "2026-12-04T00:00:00Z", accounts: { pg: "a1", edge: "a2" } });
  });

  const run = (args: string[], a = adapters(), s: SecretStore = store, confirm?: (q: string) => Promise<boolean>) =>
    upCommand(args, { adapters: a.list, store: s, cwd, env, confirm, log: (m) => out.push(m), error: (m) => out.push(m) });

  it("deploys, wires the secret URL, keeps secrets out of state.json", async () => {
    const a = adapters();
    expect(await run(["--yes"], a)).toBe(0);
    expect(a.deployed).toEqual(["db", "api:postgres://u:pw@h/db"]);
    const state = loadState(cwd);
    expect(state.resources.db).toMatchObject({ provider: "pg", resourceId: "pg-1", outputs: { host: "h" } });
    expect(JSON.stringify(state)).not.toContain("pw@");
    expect(JSON.parse((await store.get(secretKey("demo", "db")))!)).toEqual({ url: "postgres://u:pw@h/db" });
  });

  it("takes ${env.NAME} from the keychain, says where each value came from, and warns on literal secrets", async () => {
    writeFileSync(
      join(cwd, "stack.yaml"),
      STACK.replace("DATABASE_URL: ${db.url}", "DATABASE_URL: ${db.url}\n      STRIPE_KEY: ${env.STRIPE_KEY}\n      LEAKED_TOKEN: abcdefgh12345\n      MAIL: ${env.MAIL}"),
    );
    writeFileSync(join(cwd, ".env"), "STRIPE_KEY=stale\nMAIL=from-file\n");
    await store.set("secret:demo/STRIPE_KEY", "sk_test_kc");
    let seen: Record<string, string> = {};
    const a = adapters();
    a.list[1] = { ...a.list[1]!, deploy: async (input) => ((seen = input.env), { resourceId: "w-1", outputs: {}, secrets: {} }) };
    expect(await run(["--yes"], a)).toBe(0);
    expect(seen).toMatchObject({ STRIPE_KEY: "sk_test_kc", MAIL: "from-file" });
    const text = out.join("\n");
    expect(text).toMatch(/STRIPE_KEY\s+keychain/);
    expect(text).toMatch(/MAIL\s+\.env/);
    expect(text).toContain("api.env.LEAKED_TOKEN is written in stack.yaml");
    expect(text).not.toContain("sk_test_kc");
  });

  it("from FREEWEAVE_SECRETS (no keychain), refuses to create a database but redeploys code", async () => {
    const ci = new BundleStore({});
    const a = adapters();
    expect(await run(["--yes"], a, ci)).toBe(1);
    expect(out.join("\n")).toContain("Refusing to create db from FREEWEAVE_SECRETS");
    expect(a.deployed).toEqual([]);

    // The database was created on the laptop and exported; CI redeploys the code with its password.
    expect(await run(["--yes"])).toBe(0);
    const bundled = new BundleStore({ [secretKey("demo", "db")]: (await store.get(secretKey("demo", "db")))! });
    writeFileSync(join(cwd, "dist", "index.js"), "export default { fetch() {} }");
    const b = adapters();
    out = [];
    expect(await run(["--yes"], b, bundled)).toBe(0);
    expect(b.deployed).toEqual(["api:postgres://u:pw@h/db"]);
    expect(out.join("\n")).not.toContain("not saved anywhere");
  });

  it("records its project, and refuses another project in the same directory", async () => {
    expect(await run(["--yes"])).toBe(0);
    expect(loadState(cwd).project).toBe("demo");
    writeFileSync(join(cwd, "b.yaml"), readFileSync(join(cwd, "stack.yaml"), "utf8").replace("project: demo", "project: second"));
    const a = adapters();
    expect(await run(["-f", "b.yaml", "--yes"], a)).toBe(1);
    expect(out.at(-1)).toMatch(/belongs to project demo, not second/);
    expect(a.deployed).toEqual([]);
  });

  it("reuses the database on the second run and skips code that hasn't changed", async () => {
    await run(["--yes"]);
    const a = adapters();
    expect(await run(["--yes"], a)).toBe(0);
    expect(a.deployed).toEqual([]);
    expect(out.join("\n")).toMatch(/api: done — unchanged, not redeployed/);
    expect(JSON.stringify(loadState(cwd))).not.toContain("pw@");
  });

  it("redeploys code when a file it read changes, or with --force", async () => {
    await run(["--yes"]);
    writeFileSync(join(cwd, "dist", "index.js"), "export default { fetch() {} }");
    const a = adapters();
    expect(await run(["--yes"], a)).toBe(0);
    expect(a.deployed).toEqual(["api:postgres://u:pw@h/db"]);

    const b = adapters();
    expect(await run(["--yes", "--force"], b)).toBe(0);
    expect(b.deployed).toEqual(["api:postgres://u:pw@h/db"]);
  });

  it("deploys or forces only the named component with --only, keeping deployed dependencies", async () => {
    // Before db is deployed, --only api is skipped on dependency and exits 1.
    const early = adapters();
    expect(await run(["--yes", "--only", "api"], early)).toBe(1);
    expect(early.deployed).toEqual([]);

    await run(["--yes"]);
    const a = adapters();
    expect(await run(["--yes", "--force", "--only", "api"], a)).toBe(0);
    expect(a.deployed).toEqual(["api:postgres://u:pw@h/db"]);

    const bad = adapters();
    out = [];
    expect(await run(["--yes", "--only", "nope"], bad)).toBe(1);
    expect(out.at(-1)).toMatch(/--only nope: no such component/);
  });

  it("always redeploys a backend built from a Git repository, whose source can change remotely", async () => {
    writeFileSync(join(cwd, "stack.yaml"), STACK.replace("main: ./dist/index.js", "main: ./dist/index.js\n    repo: https://github.com/you/app"));
    await run(["--yes"]);
    const a = adapters();
    expect(await run(["--yes"], a)).toBe(0);
    expect(a.deployed).toEqual(["api:postgres://u:pw@h/db"]);
  });

  it("redeploys code when its env changes", async () => {
    await run(["--yes"]);
    writeFileSync(join(cwd, "stack.yaml"), STACK.replace("DATABASE_URL: ${db.url}", "DATABASE_URL: ${db.url}\n      MODE: fast"));
    const a = adapters();
    expect(await run(["--yes"], a)).toBe(0);
    expect(a.deployed).toEqual(["api:postgres://u:pw@h/db"]);
  });

  it("asks before deploying, and does nothing when declined or not interactive", async () => {
    const a = adapters();
    expect(await run([], a, store, async () => false)).toBe(1);
    expect(await run([], a)).toBe(1);
    expect(a.deployed).toEqual([]);
    expect(out.join("\n")).toMatch(/re-run with --yes/);
  });

  it("refuses to create anything when the keychain is unavailable", async () => {
    const broken: SecretStore = {
      get: async () => null,
      set: async () => {
        throw new Error("no keychain.");
      },
      delete: async () => false,
    };
    const a = adapters();
    expect(await run(["--yes"], a, broken)).toBe(1);
    expect(a.deployed).toEqual([]);
  });

  it("needs a token for every provider it will touch", async () => {
    const a = adapters();
    const code = await upCommand(["--yes"], { adapters: a.list, store, cwd, env: { FREEWEAVE_PG_TOKEN: "t1" }, log: () => {}, error: (m) => out.push(m) });
    expect(code).toBe(1);
    expect(out.at(-1)).toMatch(/No token for edge/);
    expect(a.deployed).toEqual([]);
  });

  describe("permission preflight", () => {
    const gap = (impact: "deploy" | "usage") => ({ permission: "edge.scripts.write", grant: "role/edge.admin", why: "upload the Worker", impact });
    const withPreflight = (report: () => Promise<PreflightReport>) => {
      const a = adapters();
      const seen: string[][] = [];
      a.list[1] = {
        ...a.list[1]!,
        preflight: async (cred, specs) => {
          seen.push([cred.token, cred.accountId ?? "", ...specs.map((s) => s.layer)]);
          return report();
        },
      };
      return { a, seen };
    };

    it("refuses before creating anything when a deploy permission is missing, naming the role", async () => {
      const { a, seen } = withPreflight(async () => ({ provider: "edge", gaps: [gap("deploy")], fix: ["grant role/edge.admin"], notes: [] }));
      expect(await run(["--yes"], a)).toBe(1);
      expect(a.deployed).toEqual([]);
      expect(seen).toEqual([["t2", "a2", "backend"]]);
      const text = out.join("\n");
      expect(text).toMatch(/✗ edge: 1 permission missing\n\s+edge.scripts.write\s+grant role\/edge.admin\s+— upload the Worker/);
      expect(text).toContain("    grant role/edge.admin");
      expect(out.at(-1)).toMatch(/Nothing was deployed: the edge credential is missing the permissions above/);
      expect(text).not.toContain("t2");
    });

    it("deploys when only usage reading is missing, or when the check itself fails", async () => {
      const usage = withPreflight(async () => ({ provider: "edge", gaps: [gap("usage")], fix: [], notes: [] }));
      expect(await run(["--yes"], usage.a)).toBe(0);
      expect(out.join("\n")).toMatch(/usage only: deploys work/);
      out = [];
      const failing = withPreflight(async () => {
        throw new Error("network down");
      });
      expect(await run(["--yes", "--force"], failing.a)).toBe(0);
      expect(out.join("\n")).toContain("? edge: couldn't check permissions: network down");
    });

    it("stays quiet when nothing is missing, and doesn't check with --offline", async () => {
      const { a, seen } = withPreflight(async () => ({ provider: "edge", gaps: [], fix: [], notes: [] }));
      expect(await run(["--yes"], a)).toBe(0);
      expect(out.join("\n")).not.toContain("Permissions");
      expect(await run(["--yes", "--force", "--offline"], a)).toBe(0);
      expect(seen).toHaveLength(1);
    });
  });

  describe("custom domains", () => {
    const DOMAIN_STACK = STACK.replace("main: ./dist/index.js", "main: ./dist/index.js\n    domain: api.example.com");

    /** An edge adapter that can attach domains: pending (with a CNAME to add) for `pendingChecks` calls, then active. */
    function withDomains(pendingChecks: number, fail?: string) {
      const a = adapters();
      const checks: string[] = [];
      const edge = a.list[1]!;
      a.list[1] = {
        ...edge,
        meta: { ...edge.meta, customDomains: ["backend"] },
        domain: async (resource, hostname, cred) => {
          checks.push(`${resource.resourceId} ${hostname} ${cred.accountId}`);
          if (fail) throw new Error(fail);
          return checks.length <= pendingChecks
            ? { hostname, status: "pending", records: [{ type: "CNAME", name: hostname, value: "w-1.edge.example" }], detail: "waiting for DNS" }
            : { hostname, status: "active", records: [{ type: "CNAME", name: hostname, value: "w-1.edge.example" }] };
        },
      };
      return { ...a, checks };
    }
    const runWith = (args: string[], a: ReturnType<typeof withDomains>, sleeps: number[] = []) =>
      upCommand(args, {
        adapters: a.list,
        store,
        cwd,
        env,
        log: (m) => out.push(m),
        error: (m) => out.push(m),
        sleep: async (ms) => void sleeps.push(ms),
      });

    beforeEach(() => writeFileSync(join(cwd, "stack.yaml"), DOMAIN_STACK));

    it("attaches the domain, prints the DNS records once, and waits until it is live", async () => {
      const a = withDomains(2);
      const sleeps: number[] = [];
      expect(await runWith(["--yes"], a, sleeps)).toBe(0);
      expect(a.checks).toEqual(["w-1 api.example.com a2", "w-1 api.example.com a2", "w-1 api.example.com a2"]);
      expect(sleeps).toEqual([15_000, 15_000]);
      const text = out.join("\n");
      expect(text).toContain("domainUrl: https://api.example.com");
      expect(text.match(/Add this record at your DNS host/g)).toHaveLength(1);
      expect(text).toMatch(/^\s*CNAME\s+api\.example\.com\s+w-1\.edge\.example\s*$/m);
      expect(text).toContain("✓ https://api.example.com (api) is live");
      expect(loadState(cwd).resources.api!.outputs).toEqual({ url: "https://api.example", domainUrl: "https://api.example.com" });
    });

    it("stops waiting after --domain-wait and says how to check later, without failing", async () => {
      const a = withDomains(Infinity);
      const sleeps: number[] = [];
      expect(await runWith(["--yes", "--domain-wait", "1"], a, sleeps)).toBe(0);
      expect(sleeps).toEqual([15_000, 15_000, 15_000, 15_000]);
      expect(out.join("\n")).toMatch(/Still pending: api\.example\.com\. .*run `freeweave up` again to check/);

      // The next run redeploys nothing unchanged and checks the domain once with --domain-wait 0.
      const b = withDomains(0);
      expect(await runWith(["--yes", "--domain-wait", "0"], b)).toBe(0);
      expect(b.deployed).toEqual([]);
      expect(b.checks).toHaveLength(1);
    });

    it("exits with 1 when the provider refuses the domain", async () => {
      const a = withDomains(0, "api.example.com isn't in a zone on this account");
      expect(await runWith(["--yes"], a)).toBe(1);
      expect(out.join("\n")).toContain("✗ api.example.com (api): api.example.com isn't in a zone on this account");
    });

    it("leaves a component with a domain unplaced on a provider that can't attach one", async () => {
      const a = adapters();
      await runWith(["--yes"], { ...a, checks: [] });
      expect(out.join("\n")).toMatch(/no custom domains for a backend/);
      expect(a.deployed).toEqual(["db"]);
    });

    it("prints MX priority DNS records and verifies email sender domains without putting apiKey in state.json", async () => {
      const st0 = loadState(cwd);
      saveState(cwd, { ...st0, accounts: { ...st0.accounts, resend: "team-1" } });
      writeFileSync(
        join(cwd, "stack.yaml"),
        `project: demo
usage: personal
components:
  mail:
    layer: email
    domain: mail.example.com
  api:
    layer: backend
    runtime: node-edge
    main: ./dist/index.js
    env:
      MAIL_API_KEY: \${mail.apiKey}
      MAIL_FROM: \${mail.from}
`,
      );
      let checks = 0;
      const a = adapters();
      const mailAdapter: ProviderAdapter = {
        meta: {
          id: "resend",
          displayName: "Resend",
          network: "resend",
          layers: ["email"],
          regions: ["us-east"],
          customDomains: ["email"],
          quotas: [{ key: "emailsPerDay", unit: "emails", period: "day", limit: 100, layers: ["email"] }],
          limitsVerified: true,
          tos: { url: "https://resend.com/legal/terms-of-service", commercialAllowed: true, intentClause: true, reviewedAt: "2026-12-23" },
          usageApi: "official",
        },
        implemented: { verify: true, quota: true, deploy: ["email"] },
        verify: async () => ({ provider: "resend", accountId: "team-1" }),
        quota: async () => ({ provider: "resend", takenAt: "", confidence: "official", usages: [] }),
        deploy: async () => ({
          resourceId: "k1/d1/created",
          outputs: { apiUrl: "https://api.resend.com", from: "noreply@mail.example.com", domain: "mail.example.com", domainId: "d1" },
          secrets: { apiKey: "re_super_secret_sending_key" },
        }),
        destroy: async () => {},
        domain: async (_res, hostname) => {
          checks++;
          return checks === 1
            ? {
                hostname,
                status: "pending",
                records: [
                  { type: "MX", name: `send.${hostname}`, priority: 10, value: "feedback-smtp.us-east-1.amazonses.com" },
                  { type: "TXT", name: `resend._domainkey.${hostname}`, value: "p=DKIM" },
                ],
                detail: "waiting for DNS verification",
              }
            : { hostname, status: "active", records: [], detail: "SPF and DKIM verified" };
        },
      };
      const code = await upCommand(["--yes"], {
        adapters: [...a.list, mailAdapter],
        store,
        cwd,
        env: { ...env, FREEWEAVE_RESEND_TOKEN: "re_full_access" },
        log: (m) => out.push(m),
        error: (m) => out.push(m),
        sleep: async () => {},
      });
      expect(code).toBe(0);
      const text = out.join("\n");
      expect(text).toContain("priority");
      expect(text).toMatch(/^\s*MX\s+send\.mail\.example\.com\s+10\s+feedback-smtp\.us-east-1\.amazonses\.com\s*$/m);
      expect(text).toContain("✓ mail.example.com (mail) is verified — SPF and DKIM verified");
      expect(text).not.toContain("re_super_secret_sending_key");
      const st = loadState(cwd);
      expect(JSON.stringify(st)).not.toContain("re_super_secret_sending_key");
      expect(await store.get(secretKey("demo", "mail"))).toBe(JSON.stringify({ apiKey: "re_super_secret_sending_key" }));
    });
  });
});

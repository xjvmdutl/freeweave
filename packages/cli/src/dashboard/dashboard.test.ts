import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, parseStack, type AdapterMeta, type Layer, type ProviderAdapter } from "@freeweave/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../secrets.js";
import { loadState, saveState } from "../state.js";
import { secretKey } from "../up.js";
import { userSecretKey } from "../userenv.js";
import { createDashboard, sameToken, type Dashboard, type DashboardResponse, type DeployEvent } from "./api.js";
import { consoleUrl, PROVIDER_OUTPUTS } from "./catalog.js";
import { renderDashboardPage } from "./page.js";
import { dashboardCommand, dashboardServer, listen } from "./command.js";

const PORT = 8081;
const TOKEN = "test-token-0123456789";
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://${HOST}`;
/** Looks like a live Stripe key to literalSecrets; built at runtime so secret scanners don't flag a fake one. */
const LITERAL_KEY = ["sk", "live", "abcdefghijklmnopqrstuvwx"].join("_");

const meta = (id: string, layers: Layer[]): AdapterMeta => ({
  id,
  displayName: id.toUpperCase(),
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

/** Fake adapters: no network. The database hands back a secret connection string, as Neon's does. */
function adapters() {
  const calls = { quota: 0, deployed: [] as string[] };
  const pg: ProviderAdapter = {
    ...createStubAdapter(meta("pg", ["database", "storage", "queue"])),
    implemented: { verify: true, quota: true, deploy: ["database"] },
    quota: async () => {
      calls.quota++;
      return { provider: "pg", takenAt: "x", confidence: "official", usages: [{ key: "storageMB", used: 450, limit: 500 }, { key: "databases", used: 1, limit: 10 }] };
    },
    deploy: async (input) => {
      calls.deployed.push(input.component);
      return { resourceId: "pg-1", outputs: { host: "db.example" }, secrets: { url: "postgres://u:hunter2@db.example/app" } };
    },
  };
  const edge: ProviderAdapter = {
    ...createStubAdapter(meta("edge", ["frontend", "backend"])),
    implemented: { verify: true, quota: false, deploy: ["backend"] },
    deploy: async (input) => {
      calls.deployed.push(input.component);
      return { resourceId: "w-1", outputs: { url: "https://api.example" }, secrets: {} };
    },
  };
  return { list: [pg, edge], calls };
}

const STACK = `# My stack: hand-written comments must survive edits
project: demo
usage: personal
components:
  # the API
  api:
    layer: backend
    runtime: node-edge
    main: ./api/index.js
    env:
      DATABASE_URL: \${db.url}   # wired by hand
      STRIPE_KEY: ${LITERAL_KEY}
  db:
    layer: database
    engine: postgres
`;

describe("dashboard API", () => {
  let cwd: string;
  let store: MemoryStore;
  let a: ReturnType<typeof adapters>;
  let d: Dashboard;
  const env = { FREEWEAVE_PG_TOKEN: "pg-provider-token", FREEWEAVE_EDGE_TOKEN: "edge-provider-token" };
  const seen: DashboardResponse[] = [];

  const make = (extra: Partial<Parameters<typeof createDashboard>[0]> = {}) =>
    createDashboard({ adapters: a.list, store, cwd, file: "stack.yaml", port: PORT, env, token: TOKEN, ...extra });

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "fw-dash-"));
    writeFileSync(join(cwd, "stack.yaml"), STACK);
    mkdirSync(join(cwd, "api"));
    writeFileSync(join(cwd, "api", "index.js"), "export default {}");
    saveState(cwd, { ...loadState(cwd), tosAcceptedAt: "2026-12-04T00:00:00Z", accounts: { pg: "a1", edge: "a2" }, secrets: ["OLD_SECRET"] });
    store = new MemoryStore();
    // Secrets the page must never see: a deployed database's connection string and a user secret.
    await store.set(secretKey("demo", "db"), JSON.stringify({ url: "postgres://u:hunter2@db.example/app" }));
    await store.set(userSecretKey("demo", "OLD_SECRET"), "old-secret-value");
    a = adapters();
    d = make();
    seen.length = 0;
  });

  afterEach(() => {
    // Whatever each test did, no response carried a secret value or a provider token.
    const all = seen.map((r) => r.body).join("\n");
    for (const secret of ["hunter2", "old-secret-value", "pg-provider-token", "edge-provider-token", LITERAL_KEY, "new-secret-value", "new-provider-secret-tok"]) {
      expect(all).not.toContain(secret);
    }
  });

  async function call(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string | undefined>; dash?: Dashboard } = {}) {
    const headers: Record<string, string | undefined> = {
      host: HOST,
      "x-freeweave-token": TOKEN,
      ...(method === "POST" ? { origin: ORIGIN, "content-type": "application/json" } : {}),
      ...opts.headers,
    };
    const res = await (opts.dash ?? d).handle({ method, url: path, headers, body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) });
    seen.push(res);
    return { ...res, json: () => JSON.parse(res.body) };
  }
  const version = async () => (await call("GET", "/api/stack")).json().version as string;
  const edit = async (changes: unknown[], v?: string) => call("POST", "/api/edit", { body: { version: v ?? (await version()), changes } });
  const file = () => readFileSync(join(cwd, "stack.yaml"), "utf8");

  describe("security checks", () => {
    it("needs the token on every request, in the header or the query", async () => {
      expect((await call("GET", "/api/stack", { headers: { "x-freeweave-token": undefined } })).status).toBe(401);
      expect((await call("GET", "/", { headers: { "x-freeweave-token": undefined } })).status).toBe(401);
      expect((await call("GET", "/api/stack", { headers: { "x-freeweave-token": "wrong" } })).status).toBe(401);
      expect((await call("GET", `/?token=${TOKEN}`, { headers: { "x-freeweave-token": undefined } })).status).toBe(200);
      expect((await call("GET", "/api/stack")).status).toBe(200);
      expect(sameToken(TOKEN, TOKEN)).toBe(true);
      expect(sameToken(TOKEN.slice(0, -1), TOKEN)).toBe(false);
      expect(sameToken(undefined, TOKEN)).toBe(false);
    });

    it("makes a fresh random token each run when none is given", () => {
      const one = make({ token: undefined }).token;
      const two = make({ token: undefined }).token;
      expect(one).not.toBe(two);
      expect(one.length).toBeGreaterThanOrEqual(32);
    });

    it("refuses another Host (DNS rebinding) and accepts localhost on the same port", async () => {
      expect((await call("GET", "/api/stack", { headers: { host: `evil.example:${PORT}` } })).status).toBe(403);
      expect((await call("GET", "/api/stack", { headers: { host: "127.0.0.1:9999" } })).status).toBe(403);
      expect((await call("GET", "/api/stack", { headers: { host: undefined } })).status).toBe(403);
      expect((await call("GET", "/api/stack", { headers: { host: `localhost:${PORT}` } })).status).toBe(200);
    });

    it("refuses cross-origin and cross-site requests, and writes without an Origin", async () => {
      const v = await version();
      const body = { version: v, changes: [{ op: "top", field: "regionHint", value: "us-east" }] };
      expect((await call("POST", "/api/edit", { body, headers: { origin: undefined } })).status).toBe(403);
      expect((await call("POST", "/api/edit", { body, headers: { origin: "http://evil.example" } })).status).toBe(403);
      expect((await call("POST", "/api/edit", { body, headers: { origin: "http://localhost:3000" } })).status).toBe(403);
      expect((await call("POST", "/api/edit", { body, headers: { "sec-fetch-site": "same-site" } })).status).toBe(403);
      expect((await call("GET", "/api/stack", { headers: { origin: "http://evil.example" } })).status).toBe(403);
      expect(file()).toBe(STACK);
      expect((await call("POST", "/api/edit", { body, headers: { origin: `http://localhost:${PORT}`, host: `localhost:${PORT}`, "sec-fetch-site": "same-origin" } })).status).toBe(200);
    });

    it("takes JSON only, bounded, and has no CORS", async () => {
      const v = await version();
      const r = await call("POST", "/api/edit", { body: JSON.stringify({ version: v, changes: [] }), headers: { "content-type": "text/plain" } });
      expect(r.status).toBe(415);
      expect((await call("POST", "/api/edit", { body: "{not json" })).status).toBe(400);
      expect((await call("POST", "/api/edit", { body: "x".repeat(70_000) })).status).toBe(413);
      expect((await call("OPTIONS", "/api/edit")).status).toBe(403);
      expect((await call("OPTIONS", "/api/edit", { headers: { origin: ORIGIN } })).status).toBe(405);
      for (const res of seen) expect(Object.keys(res.headers).map((h) => h.toLowerCase())).not.toContain("access-control-allow-origin");
    });

    it("serves a self-contained page with a strict CSP whose nonce matches its one script", async () => {
      const r = await call("GET", "/");
      expect(r.status).toBe(200);
      const csp = r.headers["Content-Security-Policy"]!;
      const nonce = /'nonce-([^']+)'/.exec(csp)![1]!;
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("connect-src 'self'");
      expect(r.body).toContain(`<script nonce="${nonce}">`);
      expect(r.body.match(/<script/g)).toHaveLength(1);
      expect(r.body).not.toMatch(/<script[^>]+src=|<link[^>]+stylesheet|https:\/\/(cdn|fonts)\./);
      expect(r.body).not.toContain(TOKEN);
      expect(r.headers["X-Frame-Options"]).toBe("DENY");
    });
  });

  describe("reading", () => {
    it("shows components, wiring, outputs and where each would go, but no secret values", async () => {
      const v = (await call("GET", "/api/stack")).json();
      expect(v.project).toBe("demo");
      expect(v.components.api.env.DATABASE_URL).toBe("${db.url}");
      // A secret written into stack.yaml is hidden, with the reason.
      expect(v.components.api.env.STRIPE_KEY).toBeNull();
      expect(v.components.api.hidden.STRIPE_KEY).toMatch(/Stripe/);
      expect(v.components.db.provider).toBe("pg");
      expect(v.components.db.outputs).toContainEqual({ name: "url", secret: true });
      expect(v.topology.edges).toContainEqual(expect.objectContaining({ from: "api", to: "db", keys: ["DATABASE_URL"] }));
      expect(v.secrets).toContainEqual({ name: "OLD_SECRET", source: "keychain", usedBy: [] });
    });

    it("runs the same plan as `freeweave plan`, with each component's reasons", async () => {
      const p = (await call("GET", "/api/plan")).json();
      expect(p.preview).toBe(false);
      expect(p.order).toEqual(["db", "api"]);
      const db = p.placements.find((x: { component: string }) => x.component === "db");
      expect(db).toMatchObject({ provider: "pg", providerName: "PG" });
      expect(db.rejected).toContainEqual(expect.objectContaining({ provider: "edge", reason: "does not offer database" }));
      expect(db.breakdown).toHaveProperty("headroom");
    });

    it("previews against every provider when none is registered, like `plan`", async () => {
      saveState(cwd, { ...loadState(cwd), accounts: {} });
      expect((await call("GET", "/api/plan")).json().preview).toBe(true);
      expect((await call("GET", "/api/usage")).json().problems[0]).toMatch(/No providers registered/);
    });

    it("reads usage like `status`, flags quotas over the warning line, and reuses it for a while", async () => {
      const u = (await call("GET", "/api/usage")).json();
      expect(u.warnAt).toBe(0.8);
      const pg = u.providers.find((p: { provider: string }) => p.provider === "pg");
      expect(pg.usages).toContainEqual(expect.objectContaining({ key: "storageMB", ratio: 0.9, warn: true, label: "Database storage (MB)" }));
      expect(pg.usages).toContainEqual(expect.objectContaining({ key: "databases", warn: false }));
      expect(u.problems).toContain("edge: usage tracking not implemented yet");
      await call("GET", "/api/usage");
      expect(a.calls.quota).toBe(1);
      await call("GET", "/api/usage?refresh=1");
      expect(a.calls.quota).toBe(2);
      // The plan now uses that live usage.
      expect((await call("GET", "/api/plan")).json().usingLive).toBe(true);
    });

    it("checks spend guards, permissions and free-tier behaviour, and lists what is left to set up", async () => {
      writeFileSync(join(cwd, "stack.yaml"), STACK.replace("STRIPE_KEY: " + LITERAL_KEY, "API_KEY: ${env.NEEDED_KEY}"));
      let guardCalls = 0;
      const pg = a.list[0]!;
      pg.meta.spend = { canCharge: true, guard: "budget + kill switch" };
      pg.spendGuard = async () => (guardCalls++, { status: "missing", details: ["no budget covers the project"], steps: ["freeweave guard setup pg"] });
      pg.setupSpendGuard = async () => ({ status: "present", details: [] });
      a.list[1]!.preflight = async () => ({
        provider: "edge",
        gaps: [{ permission: "workers.scripts.write", grant: "Workers Scripts: Edit", why: "deploy the API", impact: "deploy" }],
        fix: ["add Workers Scripts: Edit to the token"],
        notes: [],
      });
      a.list[1]!.meta.freeTier = [{ layers: ["backend"], idleStopMinutes: 15, appStartOnWake: true }];
      const c = (await call("GET", "/api/checks")).json();
      expect(c.guards).toEqual([
        expect.objectContaining({ provider: "pg", status: "missing", blocks: true, details: ["no budget covers the project"], steps: ["freeweave guard setup pg"] }),
      ]);
      expect(c.lagNote).toMatch(/can't promise exactly 0/);
      expect(c.permissions).toEqual([expect.objectContaining({ provider: "edge", blocks: true, gaps: [expect.objectContaining({ permission: "workers.scripts.write" })] })]);
      expect(c.freeTier.warnings).toContainEqual(expect.objectContaining({ component: "api", provider: "edge", kind: "cold-start" }));
      expect(c.todo.map((t: { command: string | null }) => t.command)).toEqual(["freeweave guard setup pg", "add Workers Scripts: Edit to the token", "freeweave secrets set NEEDED_KEY"]);
      // Cached like usage; refresh asks again.
      await call("GET", "/api/checks");
      expect(guardCalls).toBe(1);
      await call("GET", "/api/checks?refresh=1");
      expect(guardCalls).toBe(2);
    });

    it("says when stack.yaml is broken instead of failing", async () => {
      writeFileSync(join(cwd, "stack.yaml"), "project: demo\nusage: personal\ncomponents: {}\n");
      const v = (await call("GET", "/api/stack")).json();
      expect(v.error).toMatch(/at least one component/);
    });
  });

  describe("editing stack.yaml", () => {
    it("adds a block and wires it, keeping the file's comments, through the schema", async () => {
      const r = await edit([
        { op: "add", name: "jobs", layer: "queue", fields: { expectedMessagesPerDay: 100 } },
        { op: "add", name: "web", layer: "frontend", fields: { dist: "./web/dist", spa: true } },
        { op: "proxy", component: "web", prefix: "/api", value: "${api.url}" },
        { op: "env", component: "api", key: "JOBS_QUEUE", value: "${jobs.name}" },
        { op: "top", field: "regionHint", value: "ap-northeast" },
      ]);
      expect(r.status).toBe(200);
      const text = file();
      for (const c of ["# My stack: hand-written comments must survive edits", "# the API", "# wired by hand"]) expect(text).toContain(c);
      const stack = parseStack(text);
      expect(stack.components.jobs).toMatchObject({ layer: "queue", expectedMessagesPerDay: 100 });
      expect(stack.components.web).toMatchObject({ layer: "frontend", dist: "./web/dist", spa: true, proxy: { "/api": "${api.url}" } });
      expect(stack.components.api!.env.JOBS_QUEUE).toBe("${jobs.name}");
      expect(stack.regionHint).toBe("ap-northeast");
      const v = r.json();
      expect(v.components.web.warnings).toEqual(["dist: ./web/dist not found next to stack.yaml"]);
      expect(v.topology.edges).toContainEqual(expect.objectContaining({ from: "web", to: "api", keys: ["proxy /api"] }));
    });

    it("edits fields, and deletes a field set to nothing", async () => {
      await edit([
        { op: "set", component: "db", field: "expectedSizeMB", value: 200 },
        { op: "set", component: "api", field: "ingress", value: "internal" },
        { op: "set", component: "api", field: "publicPaths", value: ["/health"] },
        { op: "set", component: "db", field: "pin", value: "pg" },
      ]);
      expect(parseStack(file()).components.db).toMatchObject({ expectedSizeMB: 200, pin: "pg" });
      expect(parseStack(file()).components.api).toMatchObject({ ingress: "internal", publicPaths: ["/health"] });
      await edit([{ op: "set", component: "db", field: "pin", value: null }]);
      expect(file()).not.toContain("pin:");
    });

    it("refuses invalid edits with the schema's error and leaves the file alone", async () => {
      const refused = async (changes: unknown[], message: RegExp) => {
        const r = await edit(changes);
        expect(r.status).toBe(400);
        expect(r.json().error).toMatch(message);
        expect(file()).toBe(STACK);
      };
      await refused([{ op: "set", component: "db", field: "engine", value: null }], /components\.db\.engine: required/);
      await refused([{ op: "set", component: "db", field: "expectedSizeMB", value: -5 }], /expectedSizeMB/);
      await refused([{ op: "set", component: "db", field: "layer", value: "storage" }], /can't be edited/);
      await refused([{ op: "set", component: "db", field: "madeUp", value: "x" }], /can't be edited/);
      await refused([{ op: "remove", component: "db" }], /api\.env references unknown component "db"/);
      await refused([{ op: "env", component: "db", key: "X", value: "${api.url}" }], /Dependency cycle/);
      await refused([{ op: "add", name: "env", layer: "database", fields: { engine: "postgres" } }], /reserved/);
      await refused([{ op: "add", name: "db", layer: "database", fields: { engine: "postgres" } }], /already/);
      await refused([{ op: "add", name: "x", layer: "cron", fields: {} }], /Unknown layer/);
      await refused([{ op: "env", component: "api", key: "1BAD", value: "x" }], /variable name/);
      await refused([{ op: "top", field: "project", value: "other" }], /Only usage and regionHint/);
      await refused([{ op: "top", field: "usage", value: "business" }], /usage/);
    });

    it("refuses to overwrite a file changed since the page read it", async () => {
      const v = await version();
      writeFileSync(join(cwd, "stack.yaml"), STACK + "  files:\n    layer: storage\n");
      const r = await edit([{ op: "top", field: "regionHint", value: "us-east" }], v);
      expect(r.status).toBe(409);
      expect(file()).not.toContain("regionHint");
    });

    it("removes a block from stack.yaml only, and names the `down` command when it is deployed", async () => {
      saveState(cwd, { ...loadState(cwd), resources: { api: { provider: "edge", layer: "backend", resourceId: "w-1", outputs: { url: "https://api.example" }, at: "x" } } });
      const r = await edit([{ op: "remove", component: "api" }]);
      expect(r.status).toBe(200);
      expect(parseStack(file()).components.api).toBeUndefined();
      expect(r.json().note).toContain("`freeweave down api`");
      expect(loadState(cwd).resources.api).toBeDefined();
    });
  });

  describe("secrets", () => {
    it("stores a value in the keychain like `secrets set`, wires env.NAME, and never sends it back", async () => {
      const r = await call("POST", "/api/secret", { body: { version: await version(), name: "SENDGRID_KEY", value: "new-secret-value\n", component: "api", key: "SENDGRID_KEY" } });
      expect(r.status).toBe(200);
      expect(await store.get(userSecretKey("demo", "SENDGRID_KEY"))).toBe("new-secret-value");
      expect(loadState(cwd).secrets).toEqual(["OLD_SECRET", "SENDGRID_KEY"]);
      expect(parseStack(file()).components.api!.env.SENDGRID_KEY).toBe(`\${env.SENDGRID_KEY}`);
      expect(r.json().saved).toBe("SENDGRID_KEY");
      expect(r.json().secrets).toContainEqual({ name: "SENDGRID_KEY", source: "keychain", usedBy: ["api"] });
      expect(JSON.stringify(loadState(cwd))).not.toContain("new-secret-value");
    });

    it("refuses bad names and empty values, and stores nothing when the wiring is refused", async () => {
      const v = await version();
      expect((await call("POST", "/api/secret", { body: { version: v, name: "bad-name", value: "x" } })).status).toBe(400);
      expect((await call("POST", "/api/secret", { body: { version: v, name: "OK", value: "" } })).status).toBe(400);
      expect((await call("POST", "/api/secret", { body: { version: v, name: "OK", value: "new-secret-value", component: "nope", key: "OK" } })).status).toBe(400);
      expect(await store.get(userSecretKey("demo", "OK"))).toBeNull();
    });
  });

  describe("provider keys", () => {
    it("verifies and stores a provider token in the keychain, refuses a second account, and removes it", async () => {
      saveState(cwd, { ...loadState(cwd), accounts: {} });
      const verifying: ProviderAdapter = {
        ...a.list[0]!,
        setup: () => ({ steps: ["Open console", "Create token"] }),
        verify: async ({ token }) => {
          if (token === "bad-tok-new-provider-secret-tok") throw new Error(`Invalid token ${token}`);
          return { provider: "pg", accountId: token.includes("second") ? "acct-2" : "acct-1", label: "My Org" };
        },
      };
      const dash = make({ adapters: [verifying, a.list[1]!] });

      // Bad token error is scrubbed so the token never echoes back.
      const bad = await call("POST", "/api/keys", { body: { provider: "pg", token: "bad-tok-new-provider-secret-tok" }, dash });
      expect(bad.status).toBe(400);
      expect(bad.json().error).toContain("[redacted]");
      expect(await store.get("pg")).toBeNull();

      // Valid token verifies, saves to keychain, and updates state + view.
      const ok = await call("POST", "/api/keys", { body: { provider: "pg", token: "new-provider-secret-tok\n" }, dash });
      expect(ok.status).toBe(200);
      expect(ok.json().registered).toEqual({ provider: "pg", accountId: "acct-1", label: "My Org" });
      expect(await store.get("pg")).toBe("new-provider-secret-tok");
      expect(loadState(cwd).accounts.pg).toBe("acct-1");
      const pgInfo = ok.json().providers.find((x: { id: string }) => x.id === "pg");
      expect(pgInfo).toMatchObject({ id: "pg", accountId: "acct-1", setupSteps: ["Open console", "Create token"], docsUrl: "https://xjvmdutl.github.io/freeweave/adapters/pg" });

      // One account per provider (ComplianceError -> 409).
      const second = await call("POST", "/api/keys", { body: { provider: "pg", token: "second-new-provider-secret-tok" }, dash });
      expect(second.status).toBe(409);
      expect(second.json().error).toContain("Refused:");
      expect(loadState(cwd).accounts.pg).toBe("acct-1");

      // Remove clears keychain and state.
      const rm = await call("POST", "/api/keys/remove", { body: { provider: "pg" }, dash });
      expect(rm.status).toBe(200);
      expect(rm.json().removed).toBe("pg");
      expect(await store.get("pg")).toBeNull();
      expect(loadState(cwd).accounts.pg).toBeUndefined();
    });

    it("refuses adding keys before ToS is accepted and rejects unknown or empty inputs", async () => {
      saveState(cwd, { ...loadState(cwd), tosAcceptedAt: null, accounts: {} });
      expect((await call("POST", "/api/keys", { body: { provider: "pg", token: "new-provider-secret-tok" } })).status).toBe(400);
      expect((await call("POST", "/api/keys", { body: { provider: "unknown", token: "new-provider-secret-tok" } })).status).toBe(400);
      expect((await call("POST", "/api/keys", { body: { provider: "pg", token: "   " } })).status).toBe(400);
      expect((await call("POST", "/api/keys/remove", { body: { provider: "unknown" } })).status).toBe(400);
    });
  });

  describe("deploy", () => {
    it("runs `up --yes` in-process, one at a time, and streams its log", async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const args: string[][] = [];
      const dash = make({
        up: async (argv, deps) => {
          args.push(argv);
          deps.log!("deploying db\n✓ db: done");
          deps.error!("connection postgres://u:hunter2@db.example/app refused");
          await gate;
          return 0;
        },
      });
      const events: DeployEvent[] = [];
      dash.subscribe((e) => events.push(e));
      expect((await call("POST", "/api/deploy", { body: {}, dash })).status).toBe(400);
      expect((await call("POST", "/api/deploy", { body: { confirm: "deploy" }, dash })).status).toBe(202);
      expect((await call("POST", "/api/deploy", { body: { confirm: "deploy" }, dash })).status).toBe(409);
      // Edits wait while it runs.
      const v = (await call("GET", "/api/stack", { dash })).json().version;
      expect((await call("POST", "/api/edit", { body: { version: v, changes: [{ op: "top", field: "regionHint", value: "us-east" }] }, dash })).status).toBe(409);
      expect((await call("GET", "/api/deploy", { dash })).json().running).toBe(true);
      release();
      await dash.idle();
      expect(args[0]).toEqual(["--yes", "-f", join(cwd, "stack.yaml")]);
      const status = (await call("GET", "/api/deploy", { dash })).json();
      expect(status).toMatchObject({ running: false, exitCode: 0 });
      expect(status.lines).toContain("✓ db: done");
      expect(status.lines).toContain("connection postgres://u:***@db.example/app refused");
      expect(events[0]).toEqual({ type: "reset", action: "deploy" });
      expect(events.at(-1)).toEqual({ type: "done", exitCode: 0, action: "deploy" });
    });

    it("deploys with the real `up` and fake adapters", async () => {
      await store.delete(secretKey("demo", "db"));
      const r = await call("POST", "/api/deploy", { body: { confirm: "deploy" } });
      expect(r.status).toBe(202);
      await d.idle();
      const status = (await call("GET", "/api/deploy")).json();
      expect(status.exitCode).toBe(0);
      expect(a.calls.deployed).toEqual(["db", "api"]);
      expect(status.lines.join("\n")).toMatch(/✓ api: done/);
      expect(loadState(cwd).resources.db).toMatchObject({ provider: "pg" });
    });

    it("redeploys a single component with --only and --force", async () => {
      const seenArgs: string[][] = [];
      const dash = make({
        up: async (argv) => {
          seenArgs.push(argv);
          return 0;
        },
      });
      expect((await call("POST", "/api/deploy", { body: { confirm: "deploy", component: "nope" }, dash })).status).toBe(400);
      const r = await call("POST", "/api/deploy", { body: { confirm: "deploy", component: "api", force: true }, dash });
      expect(r.status).toBe(202);
      expect(r.json().action).toBe("redeploy api");
      await dash.idle();
      expect(seenArgs[0]).toEqual(["--yes", "--force", "--only", "api", "-f", join(cwd, "stack.yaml")]);
    });
  });

  describe("prebuilt Docker images and scheduled calls", () => {
    it("adds a prebuilt Docker image block without a missing-main warning", async () => {
      const r = await edit([{ op: "add", name: "proxy", layer: "backend", fields: { runtime: "docker", image: "nginx:latest" } }]);
      expect(r.status).toBe(200);
      const stack = parseStack(file());
      expect(stack.components.proxy).toMatchObject({ layer: "backend", runtime: "docker", image: "nginx:latest" });
      expect(r.json().components.proxy.warnings).toEqual([]);
    });

    it("adds and removes scheduled calls, validates them, and exposes ${env.NAME} headers in Secrets", async () => {
      const added = await edit([
        {
          op: "schedule",
          component: "api",
          action: "add",
          cron: "*/5 * * * *",
          path: "/internal/tick",
          method: "POST",
          timeZone: "Asia/Seoul",
          expectedSeconds: 2,
          headers: { "X-Cron-Secret": "${env.CRON_SECRET}" },
        },
      ]);
      expect(added.status).toBe(200);
      const v = added.json();
      expect(v.components.api.schedules).toEqual([
        { cron: "*/5 * * * *", path: "/internal/tick", method: "POST", timeZone: "Asia/Seoul", expectedSeconds: 2, headers: { "X-Cron-Secret": "${env.CRON_SECRET}" } },
      ]);
      expect(v.secrets).toContainEqual({ name: "CRON_SECRET", source: null, usedBy: ["api"] });

      // Invalid cron, invalid header names, and component refs in schedule headers are refused.
      expect((await edit([{ op: "schedule", component: "api", action: "add", cron: "bad", path: "/tick" }])).status).toBe(400);
      for (const headers of [JSON.parse('{"__proto__":"x"}'), { "Bad Header": "y" }]) {
        expect((await edit([{ op: "schedule", component: "api", action: "add", cron: "* * * * *", path: "/tick", headers }])).status).toBe(400);
      }
      expect(
        (await edit([{ op: "schedule", component: "api", action: "add", cron: "* * * * *", path: "/tick", headers: { X: "${db.url}" } }])).status,
      ).toBe(400);
      expect((await edit([{ op: "schedule", component: "db", action: "add", cron: "* * * * *", path: "/tick" }])).status).toBe(400);

      // Checks sees the missing CRON_SECRET and refreshes right after saving it.
      const before = (await call("GET", "/api/checks")).json();
      expect(before.todo.some((t: { text: string }) => t.text.includes("CRON_SECRET"))).toBe(true);
      await call("POST", "/api/secret", { body: { version: await version(), name: "CRON_SECRET", value: "new-secret-value" } });
      const after = (await call("GET", "/api/checks")).json();
      expect(after.todo.some((t: { text: string }) => t.text.includes("CRON_SECRET"))).toBe(false);

      // Removing the only schedule removes the key from stack.yaml cleanly.
      const removed = await edit([{ op: "schedule", component: "api", action: "remove", index: 0 }]);
      expect(removed.status).toBe(200);
      expect(removed.json().components.api.schedules).toEqual([]);
      expect(file()).not.toContain("schedules:");
    });
  });

  describe("health, probing and usage fixes", () => {
    it("reports per-block existence, cold-start expectations, mesh errors and console links, and probes URLs on demand", async () => {
      let existsCalls = 0;
      a.list[1]!.meta.freeTier = [{ layers: ["backend"], idleStopMinutes: 15, appStartOnWake: true }];
      a.list[1]!.exists = async () => (existsCalls++, true);
      a.list[0]!.exists = async () => false;
      a.list[0]!.verify = async () => ({ provider: "pg", accountId: "a1" });
      saveState(cwd, {
        ...loadState(cwd),
        resources: {
          api: { provider: "edge", layer: "backend", resourceId: "w-1", outputs: { url: "https://api.example" }, at: "2026-12-15T00:00:00Z" },
          db: { provider: "pg", layer: "database", resourceId: "pg-1", outputs: { host: "db.example" }, at: "2026-12-15T00:00:00Z" },
        },
        meshProbe: { at: "2026-12-15T00:00:00Z", edges: { "web>api": { status: "unprotected", detail: "answered 200 unsigned" } } },
      });
      let probedUrl = "";
      const dash = make({
        fetch: (async (url: string) => {
          probedUrl = url;
          return { status: 200 } as Response;
        }) as unknown as typeof fetch,
      });
      const h = (await call("GET", "/api/health", { dash })).json();
      expect(h.blocks.api).toMatchObject({ status: "ok", url: "https://api.example", coldStart: expect.objectContaining({ idleStopMinutes: 15 }) });
      expect(h.blocks.api.errors).toContain("Mesh web → api: unprotected (answered 200 unsigned)");
      expect(h.blocks.db.status).toBe("missing");
      expect(h.blocks.db.errors[0]).toMatch(/missing on pg/);
      // Cached until ?refresh=1.
      await call("GET", "/api/health", { dash });
      expect(existsCalls).toBe(1);
      await call("GET", "/api/health?refresh=1", { dash });
      expect(existsCalls).toBe(2);

      // On-demand HTTP probe measures latency and status.
      const probed = (await call("POST", "/api/health/probe", { body: { component: "api" }, dash })).json();
      expect(probedUrl).toBe("https://api.example");
      expect(probed.blocks.api.probe).toMatchObject({ ok: true, status: 200 });
      expect((await call("POST", "/api/health/probe", { body: { component: "nope" }, dash })).status).toBe(400);
    });

    it("suggests a relocation fix in /api/usage when a quota is over the warning line", async () => {
      const pg2: ProviderAdapter = {
        ...createStubAdapter(meta("pg2", ["database"])),
        implemented: { verify: true, quota: false, deploy: ["database"] },
      };
      a.list.push(pg2);
      saveState(cwd, {
        ...loadState(cwd),
        accounts: { pg: "a1", pg2: "a3", edge: "a2" },
        resources: { db: { provider: "pg", layer: "database", resourceId: "pg-1", outputs: { host: "db.example" }, at: "2026-12-15T00:00:00Z" } },
      });
      const dash = make();
      const u = (await call("GET", "/api/usage", { dash })).json();
      const storage = u.providers.find((p: { provider: string }) => p.provider === "pg").usages.find((q: { key: string }) => q.key === "storageMB");
      expect(storage.warn).toBe(true);
      expect(storage.fix).toEqual({ kind: "relocate", component: "db", to: "pg2", label: "Relocate db → PG2" });
    });
  });

  describe("per-block relocate and delete", () => {
    it("plans and runs a relocation, requiring the component name typed for stateful data moves", async () => {
      const pg2: ProviderAdapter = {
        ...createStubAdapter(meta("pg2", ["database"])),
        implemented: { verify: true, quota: false, deploy: ["database"] },
      };
      a.list.push(pg2);
      saveState(cwd, {
        ...loadState(cwd),
        accounts: { pg: "a1", pg2: "a3", edge: "a2" },
        resources: { db: { provider: "pg", layer: "database", resourceId: "pg-1", outputs: { host: "db.example" }, at: "2026-12-15T00:00:00Z" } },
      });
      const seenArgs: string[][] = [];
      const dash = make({
        relocate: async (argv) => {
          seenArgs.push(argv);
          return 0;
        },
      });
      const planRes = (await call("GET", "/api/relocate?component=db", { dash })).json();
      expect(planRes.targets[0]).toMatchObject({ provider: "pg2", plan: expect.objectContaining({ ok: true, approval: "type-name" }) });

      // Wrong confirmation refused for stateful DB.
      expect((await call("POST", "/api/relocate", { body: { component: "db", action: "apply", to: "pg2", confirm: "relocate" }, dash })).status).toBe(400);
      const ok = await call("POST", "/api/relocate", { body: { component: "db", action: "apply", to: "pg2", confirm: "db", noFreeze: true }, dash });
      expect(ok.status).toBe(202);
      await dash.idle();
      expect(seenArgs[0]).toEqual(["db", "--to", "pg2", "--apply", "--yes", "--no-freeze", "-f", join(cwd, "stack.yaml")]);

      // In-progress finish/rollback/resume.
      saveState(cwd, {
        ...loadState(cwd),
        relocations: {
          db: { component: "db", layer: "database", from: "pg", to: "pg2", stage: "switched", startedAt: "x", redeploy: [], old: { provider: "pg", layer: "database", resourceId: "pg-1", outputs: {}, at: "x" } },
        },
      });
      expect((await call("POST", "/api/relocate", { body: { component: "db", action: "finish", confirm: "finish" }, dash })).status).toBe(400);
      expect((await call("POST", "/api/relocate", { body: { component: "db", action: "finish", confirm: "db" }, dash })).status).toBe(202);
      await dash.idle();
      expect(seenArgs[1]).toEqual(["db", "--finish", "--yes", "-f", join(cwd, "stack.yaml")]);
    });

    it("deletes a deployed block via down, requiring the project name typed for stateful data", async () => {
      saveState(cwd, {
        ...loadState(cwd),
        resources: {
          api: { provider: "edge", layer: "backend", resourceId: "w-1", outputs: { url: "https://api.example" }, at: "x" },
          db: { provider: "pg", layer: "database", resourceId: "pg-1", outputs: { host: "db.example" }, at: "x" },
        },
      });
      const seenArgs: string[][] = [];
      const dash = make({
        down: async (argv) => {
          seenArgs.push(argv);
          return 0;
        },
      });
      // Stateless needs confirm: "delete".
      expect((await call("POST", "/api/destroy", { body: { component: "api", confirm: "nope" }, dash })).status).toBe(400);
      expect((await call("POST", "/api/destroy", { body: { component: "api", confirm: "delete" }, dash })).status).toBe(202);
      await dash.idle();
      expect(seenArgs[0]).toEqual(["api", "--yes", "-f", join(cwd, "stack.yaml")]);

      // Stateful data deletion MUST have the exact project name typed.
      expect((await call("POST", "/api/destroy", { body: { component: "db", confirm: "delete" }, dash })).status).toBe(400);
      expect((await call("POST", "/api/destroy", { body: { component: "db", confirm: "demo" }, dash })).status).toBe(202);
      await dash.idle();
      expect(seenArgs[1]).toEqual(["db", "--yes", "--delete-data", "-f", join(cwd, "stack.yaml")]);
    });

    it("returns 405 on wrong HTTP methods for all API routes", async () => {
      expect((await call("POST", "/api/checks", { body: {} })).status).toBe(405);
      expect((await call("POST", "/api/health", { body: {} })).status).toBe(405);
      expect((await call("GET", "/api/destroy")).status).toBe(405);
    });
  });
});

describe("dashboard server", () => {
  it("listens on 127.0.0.1, serves the page and streams deploy events", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "fw-dash-srv-"));
    writeFileSync(join(cwd, "stack.yaml"), "project: p\nusage: personal\ncomponents:\n  db: { layer: database, engine: postgres }\n");
    const dash = createDashboard({ adapters: adapters().list, store: new MemoryStore(), cwd, file: "stack.yaml", port: 0, token: TOKEN });
    const server = dashboardServer(dash);
    const port = await listen(server, dash, 0);
    try {
      expect(server.address()).toMatchObject({ address: "127.0.0.1" });
      const base = `http://127.0.0.1:${port}`;
      expect((await fetch(`${base}/`)).status).toBe(401);
      const page = await fetch(`${base}/?token=${TOKEN}`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("FreeWeave dashboard");
      const big = await fetch(`${base}/api/edit`, { method: "POST", headers: { "x-freeweave-token": TOKEN, "content-type": "application/json", origin: base }, body: "x".repeat(70_000) });
      expect(big.status).toBe(413);
      expect((await fetch(`${base}/api/deploy/events`)).status).toBe(401);
      const ctrl = new AbortController();
      const es = await fetch(`${base}/api/deploy/events?token=${TOKEN}`, { signal: ctrl.signal });
      expect(es.headers.get("content-type")).toMatch(/text\/event-stream/);
      const reader = es.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      expect(first).toMatch(/^event: state\ndata: \{"running":false/);
      ctrl.abort();
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});

describe("dashboard page", () => {
  it("has a script that parses, with every tab's panel defined", () => {
    const html = renderDashboardPage("nonce123");
    const script = html.slice(html.indexOf(">", html.indexOf("<script")) + 1, html.lastIndexOf("</script>"));
    expect(() => new Function(script)).not.toThrow();
    for (const fn of ["panelBlock", "panelAdd", "panelHealth", "panelPlan", "panelChecks", "panelUsage", "panelDeploy", "panelSecrets"]) {
      expect(script).toContain(`function ${fn}(`);
    }
  });
});

describe("console links", () => {
  it("builds https provider console URLs for deployed resources and rejects non-https outputs", () => {
    expect(consoleUrl("cloudrun", "backend", "projects/p1/locations/us-west1/services/p1-api")).toBe(
      "https://console.cloud.google.com/run/detail/us-west1/p1-api/metrics?project=p1",
    );
    expect(consoleUrl("cloudflare", "backend", "my-api", {}, "acc1")).toBe("https://dash.cloudflare.com/acc1/workers/services/view/my-api/production");
    expect(consoleUrl("render", "backend", "srv-123")).toBe("https://dashboard.render.com/web/srv-123");
    expect(consoleUrl("supabase", "database", "ref1")).toBe("https://supabase.com/dashboard/project/ref1");
    expect(consoleUrl("neon", "database", "proj1")).toBe("https://console.neon.tech/app/projects/proj1");
    expect(consoleUrl("grafana", "observability", "r/p/t/s/c", { grafanaUrl: "javascript:alert(1)" })).toBe("https://grafana.com/profile/org");
    expect(consoleUrl("unknown", "backend", "id")).toBeNull();
  });
});

describe("output catalogue", () => {
  it("matches the adapter pages (docs/scripts/adapter-extras.json)", () => {
    const extras = JSON.parse(readFileSync(new URL("../../../../docs/scripts/adapter-extras.json", import.meta.url), "utf8")) as Record<string, { outputs?: unknown }>;
    const documented = Object.fromEntries(Object.entries(extras).filter(([, x]) => x.outputs).map(([id, x]) => [id, x.outputs]));
    expect(PROVIDER_OUTPUTS).toEqual(documented);
  });
});

describe("dashboardCommand", () => {
  it("refuses to run from FREEWEAVE_SECRETS, whose changes wouldn't be kept", async () => {
    const store = Object.assign(new MemoryStore(), { ephemeral: true });
    const errors: string[] = [];
    const code = await dashboardCommand([], { adapters: [], store, cwd: mkdtempSync(join(tmpdir(), "fw-dash-")), error: (m: string) => errors.push(m) });
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("FREEWEAVE_SECRETS");
  });
});

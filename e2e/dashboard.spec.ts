import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createStubAdapter, parseStack, type AdapterMeta, type Layer, type ProviderAdapter } from "../packages/core/dist/index.js";
import { createDashboard, type Dashboard } from "../packages/cli/dist/dashboard/api.js";
import { dashboardServer, listen } from "../packages/cli/dist/dashboard/command.js";
import { MemoryStore } from "../packages/cli/dist/secrets.js";
import { loadState, saveState } from "../packages/cli/dist/state.js";
import { secretKey } from "../packages/cli/dist/up.js";
import { userSecretKey } from "../packages/cli/dist/userenv.js";

const LITERAL_KEY = ["sk", "live", "abcdefghijklmnopqrstuvwx"].join("_");
const STACK = `# Hand-written comment should survive dashboard edits
project: e2e-demo
usage: personal
components:
  api:
    layer: backend
    runtime: node-edge
    main: ./api/index.js
    env:
      DATABASE_URL: \${db.url}
      STRIPE_KEY: ${LITERAL_KEY}
  db:
    layer: database
    engine: postgres
`;

function makeMeta(id: string, layers: Layer[]): AdapterMeta {
  return {
    id,
    displayName: id.toUpperCase(),
    network: id,
    layers,
    runtimes: ["node-edge", "docker"],
    engines: ["postgres"],
    regions: ["global-edge", "us-east"],
    quotas: [{ key: "storageMB", limit: 500, unit: "MB", window: "total", layers: ["database"] }],
    limitsVerified: true,
    tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-04" },
    usageApi: "official",
  };
}

interface Harness {
  cwd: string;
  store: MemoryStore;
  dashboard: Dashboard;
  server: Server;
  url: string;
  baseUrl: string;
  close(): Promise<void>;
}

async function startDashboard(opts: {
  accounts?: Record<string, string>;
  deployed?: boolean;
  up?: Parameters<typeof createDashboard>[0]["up"];
} = {}): Promise<Harness> {
  const cwd = mkdtempSync(join(tmpdir(), "fw-e2e-"));
  writeFileSync(join(cwd, "stack.yaml"), STACK);
  mkdirSync(join(cwd, "api"));
  writeFileSync(join(cwd, "api", "index.js"), "export default {}");
  mkdirSync(join(cwd, "web", "dist"), { recursive: true });
  writeFileSync(join(cwd, "web", "dist", "index.html"), "<h1>hi</h1>");

  const store = new MemoryStore();
  const state = loadState(cwd);
  state.tosAcceptedAt = "2026-12-04T00:00:00Z";
  state.accounts = opts.accounts ?? { pg: "acct-pg", edge: "acct-edge" };
  state.secrets = ["OLD_SECRET"];
  if (opts.deployed) {
    state.project = "e2e-demo";
    state.resources = {
      db: {
        provider: "pg",
        layer: "database",
        resourceId: "pg-db-1",
        outputs: { host: "db.example" },
        at: "2026-12-10T00:00:00Z",
      },
      api: {
        provider: "edge",
        layer: "backend",
        resourceId: "edge-api-1",
        outputs: { url: "https://api.e2e.example" },
        at: "2026-12-10T00:00:00Z",
      },
    };
  }
  saveState(cwd, state);

  await store.set(secretKey("e2e-demo", "db"), JSON.stringify({ url: "postgres://u:hunter2@db.example/app" }));
  await store.set(userSecretKey("e2e-demo", "OLD_SECRET"), "old-secret-value");

  const pg: ProviderAdapter = {
    ...createStubAdapter(makeMeta("pg", ["database", "storage", "queue"])),
    implemented: { verify: true, quota: true, deploy: ["database"] },
    setup: () => ({
      steps: ["Open PG console", "Create a scoped API token"],
    }),
    verify: async ({ token }) => {
      if (token.startsWith("bad-")) throw new Error(`Invalid token ${token}`);
      return { provider: "pg", accountId: token.includes("second") ? "acct-pg-2" : "acct-pg", label: "Demo PG" };
    },
    quota: async () => ({
      provider: "pg",
      takenAt: new Date().toISOString(),
      confidence: "official",
      usages: [
        { key: "storageMB", used: 425, limit: 500 },
        { key: "databases", used: 1, limit: 10 },
      ],
    }),
    exists: async () => ({ exists: true }),
  };

  const edge: ProviderAdapter = {
    ...createStubAdapter(makeMeta("edge", ["frontend", "backend"])),
    implemented: { verify: true, quota: false, deploy: ["frontend", "backend"] },
    verify: async () => ({ provider: "edge", accountId: "acct-edge", label: "Demo Edge" }),
    exists: async () => ({ exists: true }),
  };

  const fakeFetch: typeof fetch = async () =>
    new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });

  const dashboard = createDashboard({
    adapters: [pg, edge],
    store,
    cwd,
    file: "stack.yaml",
    port: 0,
    env: { FREEWEAVE_PG_TOKEN: "pg-env-token", FREEWEAVE_EDGE_TOKEN: "edge-env-token" },
    token: "e2e-test-token-0123456789abcdef",
    fetch: fakeFetch,
    up:
      opts.up ??
      (async (_argv, deps) => {
        deps.log?.("Planning e2e-demo…");
        deps.log?.("✓ db: created on pg");
        deps.error?.("debug: postgres://u:hunter2@db.example/app");
        deps.log?.("✓ api: deployed on edge");
        return 0;
      }),
  });

  const server = dashboardServer(dashboard);
  const port = await listen(server, dashboard, 0);
  const baseUrl = `http://127.0.0.1:${port}`;
  const url = `${baseUrl}/?token=${dashboard.token}`;

  return {
    cwd,
    store,
    dashboard,
    server,
    url,
    baseUrl,
    async close() {
      await dashboard.idle().catch(() => undefined);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

/** Capture uncaught page errors and JS/CSP console errors (optionally ignoring expected HTTP status codes). */
function trackErrors(page: Page, allowHttpStatuses: number[] = []): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (allowHttpStatuses.some((s) => text.includes(`status of ${s} (`))) return;
    errors.push(`console.error: ${text}`);
  });
  return errors;
}

test.describe("freeweave dashboard E2E", () => {
  test("rejects unauthenticated requests and renders canvas, chips, and tabs with zero errors", async ({ page }) => {
    const h = await startDashboard({ deployed: true });
    try {
      const unauth = await page.request.get(`${h.baseUrl}/`);
      expect(unauth.status()).toBe(401);

      const errors = trackErrors(page);
      await page.goto(h.url);

      await expect(page.locator("#project")).toHaveText("e2e-demo");
      await expect(page.locator('[data-select="api"]')).toBeVisible();
      await expect(page.locator('[data-select="db"]')).toBeVisible();
      await expect(page.locator("#chips")).toContainText("2 running");
      await expect(page.locator("#chips")).toContainText("Spend: $0");

      // Secret values must never appear in the rendered page DOM.
      const html = await page.content();
      for (const secret of ["hunter2", "old-secret-value", "pg-env-token", "edge-env-token", LITERAL_KEY]) {
        expect(html).not.toContain(secret);
      }

      expect(errors).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("Checks → Connect… registers and removes a cloud provider key without leaking the token", async ({ page }) => {
    const h = await startDashboard({ accounts: {} });
    try {
      const errors = trackErrors(page, [400, 409]);
      await page.goto(h.url);

      // Open Checks tab and click Connect… on the unregistered PG provider.
      await page.locator('[data-tab="checks"]').click();
      await expect(page.locator("#panel")).toContainText("Register pg: the plan puts components there");
      await page.locator('[data-connect="pg"]').click();

      // Automatically switched to Secrets tab with PG selected and setup steps visible.
      await expect(page.locator('[data-tab="secrets"]')).toHaveClass(/on/);
      await expect(page.locator("#kprov")).toHaveValue("pg");
      await expect(page.locator("#panel")).toContainText("Open PG console");
      await expect(page.locator('a[href="https://xjvmdutl.github.io/freeweave/adapters/pg"]')).toBeVisible();

      // Bad token fails with redacted error and clears input.
      const badTok = "bad-secret-tok-999";
      await page.locator("#ktok").fill(badTok);
      await page.locator("#ksave").click();
      await expect(page.locator("#toast")).toContainText("[redacted]");
      await expect(page.locator("#ktok")).toHaveValue("");
      expect(await page.content()).not.toContain(badTok);

      // Valid token verifies, saves to keychain, updates state and table.
      const goodTok = "good-secret-tok-123";
      await page.locator("#ktok").fill(goodTok);
      await page.locator("#ksave").click();
      await expect(page.locator("#toast")).toContainText("Connected pg (acct-pg)");
      await expect(page.locator("#panel")).toContainText("✓ acct-pg");
      expect(await h.store.get("pg")).toBe(goodTok);
      expect(loadState(h.cwd).accounts.pg).toBe("acct-pg");
      expect(await page.content()).not.toContain(goodTok);

      // One-account-per-provider compliance rule refuses a second account.
      const secondTok = "second-secret-tok-456";
      await page.locator("#ktok").fill(secondTok);
      await page.locator("#ksave").click();
      await expect(page.locator("#toast")).toContainText("Refused:");
      expect(await page.content()).not.toContain(secondTok);

      // Remove clears provider from UI, state, and keychain.
      await page.locator('[data-krm="pg"]').click();
      await expect(page.locator("#toast")).toContainText("Removed pg.");
      expect(await h.store.get("pg")).toBeNull();
      expect(loadState(h.cwd).accounts.pg).toBeUndefined();

      expect(errors).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("saves app secrets, adds a frontend block and cron schedule, and preserves stack.yaml comments", async ({ page }) => {
    const h = await startDashboard();
    try {
      const errors = trackErrors(page);
      await page.goto(h.url);

      // Save an app secret in Secrets tab.
      await page.locator('[data-tab="secrets"]').click();
      await page.locator("#sname").fill("MY_API_KEY");
      await page.locator("#svalue").fill("super-secret-app-value");
      await page.locator("#sset").click();
      await expect(page.locator("#toast")).toContainText("Saved MY_API_KEY in the keychain");
      await expect(page.locator("#svalue")).toHaveValue("");
      expect(await h.store.get(userSecretKey("e2e-demo", "MY_API_KEY"))).toBe("super-secret-app-value");
      expect(await page.content()).not.toContain("super-secret-app-value");

      // Add a frontend block via Add tab.
      await page.locator('[data-tab="add"]').click();
      await page.locator("#addkind").selectOption("frontend");
      await page.locator("#addname").fill("web");
      await page.locator('#addform input[name="dist"]').fill("./web/dist");
      await page.locator('#addform input[name="spa"]').check();
      await page.locator('#addform button[type="submit"]').click();

      // Canvas now renders the new `web` node and stack.yaml kept the original comment.
      await expect(page.locator('[data-select="web"]')).toBeVisible();
      const rawYaml = readFileSync(join(h.cwd, "stack.yaml"), "utf8");
      expect(rawYaml).toContain("# Hand-written comment should survive dashboard edits");
      const parsed = parseStack(rawYaml);
      expect(parsed.components.web).toMatchObject({ layer: "frontend", dist: "./web/dist", spa: true });

      // Add a scheduled call (cron) on `api`.
      await page.locator('[data-tab="add"]').click();
      await page.locator("#addkind").selectOption("cron");
      await page.locator('#cronform input[name="path"]').fill("/internal/tick");
      await page.locator('#cronform button[type="submit"]').click();

      await expect(page.locator('[data-select="api"]')).toContainText("1 cron");
      expect(parseStack(readFileSync(join(h.cwd, "stack.yaml"), "utf8")).components.api).toMatchObject({
        schedules: [{ cron: "*/5 * * * *", path: "/internal/tick", method: "POST" }],
      });

      expect(errors).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("Placement, Health (live URL probe), Usage, and Deploy SSE log streaming work end-to-end", async ({ page }) => {
    const h = await startDashboard({ deployed: true });
    try {
      const errors = trackErrors(page);
      await page.goto(h.url);

      // Placement tab shows deploy order and score breakdown.
      await page.locator('[data-tab="plan"]').click();
      await expect(page.locator("#panel")).toContainText("Deploy order: db → api");
      await expect(page.locator("#panel")).toContainText("headroom");

      // Health tab probes the deployed URL and renders HTTP 200 + latency.
      await page.locator('[data-tab="health"]').click();
      await expect(page.locator("#panel")).toContainText("api");
      await page.locator('[data-probe="api"]').click();
      await expect(page.locator("#panel")).toContainText("✓ HTTP 200 in");

      // Usage tab renders quota bars and warning count badge.
      await page.locator('[data-tab="usage"]').click();
      await expect(page.locator("#panel")).toContainText("425 / 500");
      await expect(page.locator("#panel")).toContainText("85%");

      // Deploy flow: open modal, confirm, verify SSE streamed log and secret scrubbing.
      await page.locator("#deploy").click();
      await expect(page.locator("#dlg")).toBeVisible();
      await page.locator("#dlg [data-ok]").click();

      await expect(page.locator('[data-tab="deploy"]')).toHaveClass(/on/);
      await expect(page.locator("#log")).toContainText("✓ db: created on pg");
      await expect(page.locator("#log")).toContainText("✓ api: deployed on edge");
      await expect(page.locator("#toast")).toContainText("deploy finished.");
      const logText = await page.locator("#log").textContent();
      expect(logText).not.toContain("hunter2");

      expect(errors).toEqual([]);
    } finally {
      await h.close();
    }
  });
});

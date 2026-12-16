import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { createStubAdapter, type AdapterMeta, type Layer, type ProviderAdapter } from "../packages/core/dist/index.js";
import { createDashboard, type Dashboard } from "../packages/cli/dist/dashboard/api.js";
import { dashboardServer, listen } from "../packages/cli/dist/dashboard/command.js";
import { MemoryStore } from "../packages/cli/dist/secrets.js";
import { loadState, saveState } from "../packages/cli/dist/state.js";
import { secretKey } from "../packages/cli/dist/up.js";
import { userSecretKey } from "../packages/cli/dist/userenv.js";

export const LITERAL_KEY = ["sk", "live", "abcdefghijklmnopqrstuvwx"].join("_");
export const STACK = `# Hand-written comment should survive dashboard edits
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
    quotas: [{ key: "storageMB", limit: 500, unit: "MB", period: "none", layers: ["database"] }],
    limitsVerified: true,
    tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-04" },
    usageApi: "official",
  };
}

export interface Harness {
  cwd: string;
  store: MemoryStore;
  dashboard: Dashboard;
  server: Server;
  url: string;
  baseUrl: string;
  close(): Promise<void>;
}

export async function startDashboard(opts: {
  accounts?: Record<string, string>;
  deployed?: boolean;
  stack?: string;
  up?: Parameters<typeof createDashboard>[0]["up"];
} = {}): Promise<Harness> {
  const cwd = mkdtempSync(join(tmpdir(), "fw-e2e-"));
  writeFileSync(join(cwd, "stack.yaml"), opts.stack ?? STACK);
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
    exists: async () => true,
  };

  const edge: ProviderAdapter = {
    ...createStubAdapter(makeMeta("edge", ["frontend", "backend"])),
    implemented: { verify: true, quota: false, deploy: ["frontend", "backend"] },
    verify: async () => ({ provider: "edge", accountId: "acct-edge", label: "Demo Edge" }),
    exists: async () => true,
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
export function trackErrors(page: Page, allowHttpStatuses: number[] = []): string[] {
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


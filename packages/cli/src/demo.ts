import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  createStubAdapter,
  deployOrder,
  freeTierWarnings,
  parseStack,
  plan,
  type ProviderAdapter,
  type QuotaSnapshot,
} from "@freeweave/core";
import { createDashboard } from "./dashboard/api.js";
import { dashboardServer, DEFAULT_PORT, HOST, listen } from "./dashboard/command.js";
import { renderPlan } from "./format.js";
import { MemoryStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";
import { renderStatus } from "./status.js";

/** The three no-card providers the demo pretends to have accounts on. */
export const DEMO_PROVIDERS = ["netlify", "render", "neon"] as const;

export const DEMO_STACK = `# FreeWeave demo: nothing here is deployed. No account, key or network call is used.
project: demo-app
usage: personal

components:
  web:
    layer: frontend
    dist: ./web/dist
    spa: true
    proxy:
      /api: \${api.url}
  api:
    layer: backend
    runtime: node
    repo: https://github.com/you/demo-app
    path: ./api
    env:
      DATABASE_URL: \${db.url}
  db:
    layer: database
    engine: postgres
`;

/**
 * Made-up share of each free limit already used, so the warnings have something to show. Render stays low:
 * one always-on backend plans 720 of its 750 monthly hours.
 */
const USED: Record<string, number> = { neon: 0.82, render: 0.02, netlify: 0.3 };

const fakeUsage = (a: ProviderAdapter, now: Date): QuotaSnapshot => {
  const seen = new Set<string>();
  return {
    provider: a.meta.id,
    takenAt: now.toISOString(),
    confidence: "estimated",
    usages: a.meta.quotas
      .filter((q) => (seen.has(q.key) ? false : (seen.add(q.key), true)))
      .map((q) => ({ key: q.key, used: Math.round(q.limit * (USED[a.meta.id] ?? 0.2)), limit: q.limit })),
  };
};

/**
 * Every built-in adapter with its real limits and terms, but nothing behind it: verify, usage and existence
 * answer from memory, and deploy refuses. The demo can never reach a provider.
 */
export function demoAdapters(real: readonly ProviderAdapter[], now: () => Date = () => new Date()): ProviderAdapter[] {
  return real.map((r) => {
    const stub = createStubAdapter(r.meta);
    return {
      ...stub,
      implemented: { verify: true, quota: true, deploy: [] },
      verify: async () => ({ provider: r.meta.id, accountId: `demo-${r.meta.id}`, label: `${r.meta.displayName} (demo)` }),
      quota: async () => fakeUsage(stub, now()),
      exists: async () => true,
      deploy: async () => {
        throw new Error("demo: nothing is deployed");
      },
      destroy: async () => {
        throw new Error("demo: nothing is deleted");
      },
    };
  });
}

/** A throwaway directory holding the demo stack, already "deployed" on the three demo accounts. */
export function writeDemoProject(dir: string, now: Date): void {
  writeFileSync(join(dir, "stack.yaml"), DEMO_STACK);
  mkdirSync(join(dir, "web", "dist"), { recursive: true });
  writeFileSync(join(dir, "web", "dist", "index.html"), "<h1>demo</h1>\n");
  mkdirSync(join(dir, "api"), { recursive: true });
  writeFileSync(join(dir, "api", "index.js"), "// demo\n");
  const at = now.toISOString();
  const state = loadState(dir);
  state.tosAcceptedAt = at;
  state.project = "demo-app";
  state.accounts = Object.fromEntries(DEMO_PROVIDERS.map((p) => [p, `demo-${p}`]));
  state.resources = {
    db: { provider: "neon", layer: "database", resourceId: "demo-db", outputs: { host: "db.demo.invalid" }, at },
    api: { provider: "render", layer: "backend", resourceId: "demo-api", outputs: { url: "https://api.demo.invalid" }, at },
    web: { provider: "netlify", layer: "frontend", resourceId: "demo-web", outputs: { url: "https://web.demo.invalid" }, at },
  };
  saveState(dir, state);
}

export interface DemoDeps {
  adapters: readonly ProviderAdapter[];
  log?: (s: string) => void;
  error?: (s: string) => void;
  now?: () => Date;
  /** Open a URL in the default browser (injected in tests). */
  open?: (url: string) => void;
  /** Resolves when the dashboard should stop (tests); default: Ctrl+C or SIGTERM. */
  until?: Promise<void>;
}

function openWithSystem(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
}

/**
 * freeweave demo — try FreeWeave without an account or a key. Prints the plan and usage for a sample
 * three-part app, then serves the dashboard on made-up data. Nothing leaves this machine, and the temporary
 * directory is deleted on exit.
 */
export async function demoCommand(args: string[], deps: DemoDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const now = deps.now ?? (() => new Date());
  const { values } = parseArgs({
    args,
    options: {
      port: { type: "string", short: "p", default: String(DEFAULT_PORT) },
      "no-open": { type: "boolean" },
      "no-dashboard": { type: "boolean" },
    },
  });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    error(`--port must be a port number (got "${values.port}")`);
    return 1;
  }

  const adapters = demoAdapters(deps.adapters, now);
  const metas = adapters.map((a) => a.meta);
  const dir = mkdtempSync(join(tmpdir(), "freeweave-demo-"));
  try {
    writeDemoProject(dir, now());
    const stack = parseStack(DEMO_STACK);
    const registered = new Set<string>(DEMO_PROVIDERS);
    const snapshots = Object.fromEntries(adapters.filter((a) => registered.has(a.meta.id)).map((a) => [a.meta.id, fakeUsage(a, now())]));

    log("FreeWeave demo: a sample app (frontend + backend + Postgres) on made-up accounts.");
    log("Nothing is created, no key is needed, and nothing leaves this machine.\n");
    log("── stack.yaml ──");
    log(DEMO_STACK.split("\n").slice(1).join("\n").trimEnd());
    log("\n── freeweave plan ──");
    const result = plan({ stack, adapters: metas, registered, snapshots, history: [], deployed: {} });
    log(`Deploy order: ${deployOrder(stack).join(" → ")}\n`);
    log(renderPlan(result, false, freeTierWarnings(stack, result.placements, metas)));
    log("\n── freeweave status (made-up usage) ──");
    log(renderStatus(snapshots, [], 0.8));

    if (values["no-dashboard"]) {
      log("\nTry it on your app: npx freeweave init, then keys add <provider> and up.");
      return 0;
    }

    const store = new MemoryStore();
    for (const p of DEMO_PROVIDERS) await store.set(p, "demo-token");
    const fakeRun = async (argv: string[], d: { log?: (s: string) => void }) => {
      d.log?.(`demo: \`freeweave ${argv.join(" ")}\` would run here; nothing was created, changed or deleted.`);
      return 0;
    };
    const dashboard = createDashboard({
      adapters,
      store,
      cwd: dir,
      file: "stack.yaml",
      port,
      env: {},
      demo: true,
      now,
      up: fakeRun,
      down: fakeRun,
      relocate: fakeRun,
      fetch: async () => new Response("demo", { status: 200, headers: { "content-type": "text/plain" } }),
    });
    const server = dashboardServer(dashboard);
    try {
      await listen(server, dashboard, port);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      error(code === "EADDRINUSE" ? `Port ${port} is in use: pick another with --port.` : `Can't listen on ${HOST}:${port}: ${(e as Error).message}`);
      return 1;
    }
    const url = `http://${HOST}:${dashboard.port}/?token=${dashboard.token}`;
    log("\n── freeweave dashboard (demo data) ──");
    log(`  ${url}\n`);
    log("Edit the stack, move components and press Deploy: it's all pretend. Ctrl+C ends the demo.");
    log("Try it on your app: npx freeweave init, then keys add <provider> and up.");
    if (!values["no-open"]) (deps.open ?? openWithSystem)(url);

    await (deps.until ??
      new Promise<void>((done) => {
        process.once("SIGINT", done);
        process.once("SIGTERM", done);
      }));
    await dashboard.idle().catch(() => undefined);
    server.closeAllConnections?.();
    await new Promise<void>((done) => server.close(() => done()));
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

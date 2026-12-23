import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { normalizeEnv, type ProviderAdapter } from "@freeweave/core";
import type { SecretStore } from "../secrets.js";
import { createDashboard, MAX_BODY, type Dashboard, type DashboardRequest, type DashboardResponse, type DeployEvent } from "./api.js";

/** Only this machine: never 0.0.0.0, so nothing on the network can reach the dashboard. */
export const HOST = "127.0.0.1";
export const DEFAULT_PORT = 8081;

export interface DashboardCommandDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  log?: (s: string) => void;
  error?: (s: string) => void;
  /** Resolves when the server should stop (tests); default: Ctrl+C or SIGTERM. */
  until?: Promise<void>;
}

function send(res: ServerResponse, r: DashboardResponse, head: boolean): void {
  res.writeHead(r.status, { ...r.headers, "Content-Length": Buffer.byteLength(r.body) });
  res.end(head ? undefined : r.body);
}

const toRequest = (req: IncomingMessage, body?: string): DashboardRequest => ({ method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, body });

/** The deploy log as Server-Sent Events: the state so far, then every line, after the same checks as any request. */
function events(dashboard: Dashboard, req: IncomingMessage, res: ServerResponse): void {
  const denied = dashboard.guard(toRequest(req));
  if (denied) return send(res, denied, false);
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    Connection: "keep-alive",
  });
  const write = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const s = dashboard.deployStatus();
  write("state", { running: s.running, action: s.action, exitCode: s.exitCode, lines: s.lines });
  const off = dashboard.subscribe((e: DeployEvent) => write(e.type, e));
  const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
  req.on("close", () => {
    off();
    clearInterval(ping);
  });
}

/** node:http in front of the dashboard: reads the body (bounded), streams the deploy log, sends the rest through `handle`. */
export function dashboardServer(dashboard: Dashboard): Server {
  return createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/api/deploy/events" && req.method === "GET") return events(dashboard, req, res);
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) tooBig = true;
      else chunks.push(c);
    });
    req.on("end", () => {
      if (tooBig) return send(res, { status: 413, headers: { "Content-Type": "application/json; charset=utf-8" }, body: '{"error":"Request too large."}' }, false);
      const body = chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined;
      dashboard.handle(toRequest(req, body)).then(
        (r) => send(res, r, req.method === "HEAD"),
        () => send(res, { status: 500, headers: { "Content-Type": "application/json; charset=utf-8" }, body: '{"error":"Internal error."}' }, false),
      );
    });
  });
}

/** Listen on 127.0.0.1 (port 0 picks a free one) and tell the dashboard which port its Host checks expect. */
export function listen(server: Server, dashboard: Dashboard, port: number): Promise<number> {
  return new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(port, HOST, () => {
      server.off("error", fail);
      const addr = server.address();
      dashboard.port = typeof addr === "object" && addr ? addr.port : port;
      ok(dashboard.port);
    });
  });
}

/**
 * freeweave dashboard — a local page to see, edit, place and deploy the stack. stack.yaml stays the
 * source of truth: the page reads and writes it, so the CLI and the page always agree.
 */
export async function dashboardCommand(args: string[], deps: DashboardCommandDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const { values } = parseArgs({
    args,
    options: {
      file: { type: "string", short: "f", default: "stack.yaml" },
      env: { type: "string" },
      port: { type: "string", short: "p", default: String(DEFAULT_PORT) },
    },
  });
  let envName: string | undefined;
  try {
    envName = normalizeEnv(values.env);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    error(`--port must be a port number (got "${values.port}")`);
    return 1;
  }
  if (deps.store.ephemeral) {
    error("The dashboard edits this machine's keychain, so it doesn't run from FREEWEAVE_SECRETS. Unset it, or run `freeweave secrets import` first.");
    return 1;
  }
  if (!existsSync(resolve(deps.cwd, values.file!))) {
    error(`${values.file} not found. Run \`freeweave init\` first, or point at one with -f.`);
    return 1;
  }
  const dashboard = createDashboard({ adapters: deps.adapters, store: deps.store, cwd: deps.cwd, file: values.file!, envName, port, env: deps.env });
  const server = dashboardServer(dashboard);
  try {
    await listen(server, dashboard, port);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    error(code === "EADDRINUSE" ? `Port ${port} is in use: pick another with --port.` : `Can't listen on ${HOST}:${port}: ${(e as Error).message}`);
    return 1;
  }
  log(`FreeWeave dashboard for ${values.file}${envName ? ` [${envName}]` : ""} — open this address in a browser on this machine:\n`);
  log(`  http://${HOST}:${dashboard.port}/?token=${dashboard.token}\n`);
  log("Only this machine can reach it, and only with that token (new every run). Anyone with the address can edit");
  log("stack.yaml and deploy with your keys, so don't share it. Ctrl+C stops the dashboard.");

  await (deps.until ??
    new Promise<void>((done) => {
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    }));
  if (dashboard.deployStatus().running) log("Waiting for the deploy under way to finish (Ctrl+C again stops now).");
  await dashboard.idle().catch(() => undefined);
  server.closeAllConnections?.();
  await new Promise<void>((done) => server.close(() => done()));
  log("Dashboard stopped.");
  return 0;
}

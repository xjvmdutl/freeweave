import { HEADER, normalizeHost, parseHeader, PROBE_PATH, verifySignature, WINDOW_SECONDS } from "./protocol.js";

export type MeshMode = "off" | "report" | "enforce";

export interface MeshConfig {
  mode: MeshMode;
  /** caller → accepted keys (two while a key is being rotated). */
  keys: Record<string, string[]>;
  /** Exact paths, or prefixes ending in "/*", open to anyone. */
  publicPaths: string[];
  /** Where `report` lines go. Never given the signature header. */
  log?: (line: string) => void;
  /** Unix milliseconds; injected in tests. */
  now?: () => number;
}

type EnvLike = Readonly<Record<string, unknown>>;

/**
 * Read the config FreeWeave injects: FREEWEAVE_MESH_MODE, FREEWEAVE_MESH_KEYS, FREEWEAVE_MESH_PUBLIC_PATHS.
 * No mode → off (local development). A mode with missing or unreadable keys fails closed: nothing verifies.
 */
export function meshConfigFromEnv(env: EnvLike | undefined): MeshConfig {
  const str = (k: string) => (typeof env?.[k] === "string" ? (env[k] as string) : undefined);
  const raw = str("FREEWEAVE_MESH_MODE");
  if (!raw) return { mode: "off", keys: {}, publicPaths: [] };
  const mode: MeshMode = raw === "report" ? "report" : "enforce"; // anything unexpected is the strict one
  const keys = parseJson<Record<string, string[]>>(str("FREEWEAVE_MESH_KEYS"), (v) =>
    typeof v === "object" && v !== null && Object.values(v).every((l) => Array.isArray(l) && l.every((k) => typeof k === "string")),
  );
  const publicPaths = parseJson<string[]>(str("FREEWEAVE_MESH_PUBLIC_PATHS"), (v) => Array.isArray(v) && v.every((p) => typeof p === "string"));
  return { mode, keys: keys ?? {}, publicPaths: publicPaths ?? [] };
}

function parseJson<T>(text: string | undefined, ok: (v: unknown) => boolean): T | undefined {
  if (!text) return undefined;
  try {
    const v: unknown = JSON.parse(text);
    return ok(v) ? (v as T) : undefined;
  } catch {
    return undefined;
  }
}

/** The path as a router sees it: "." and ".." resolved, the query dropped. */
export function routedPath(target: string): string {
  try {
    return new URL(target, "http://x").pathname;
  } catch {
    return target.split("?")[0] ?? target;
  }
}

export function isPublic(path: string, publicPaths: readonly string[]): boolean {
  return publicPaths.some((p) => (p.endsWith("/*") ? path.startsWith(p.slice(0, -1)) : path === p));
}

export interface IncomingRequest {
  method: string;
  host: string;
  /** Path and query exactly as received. */
  target: string;
  header(name: string): string | null | undefined;
}

export type Verdict =
  | { kind: "public" }
  | { kind: "signed"; caller: string }
  | { kind: "unsigned"; reason: string };

/** Check one request's signature. Pure apart from the clock. */
export async function verifyRequest(cfg: MeshConfig, req: IncomingRequest): Promise<Verdict> {
  const path = routedPath(req.target);
  if (path !== PROBE_PATH && isPublic(path, cfg.publicPaths)) return { kind: "public" };
  const parsed = parseHeader(req.header(HEADER));
  if (!parsed) return { kind: "unsigned", reason: req.header(HEADER) ? "malformed signature" : "no signature" };
  const now = Math.floor((cfg.now ?? Date.now)() / 1000);
  if (Math.abs(now - parsed.ts) > WINDOW_SECONDS) return { kind: "unsigned", reason: "stale signature" };
  const keys = cfg.keys[parsed.caller];
  if (!keys?.length) return { kind: "unsigned", reason: `unknown caller ${parsed.caller}` };
  const input = {
    method: req.method,
    host: normalizeHost(req.host),
    target: req.target,
    headers: parsed.headers.map((n) => [n, req.header(n) ?? ""] as const),
  };
  for (const key of keys) {
    if (await verifySignature(key, parsed, input).catch(() => false)) return { kind: "signed", caller: parsed.caller };
  }
  return { kind: "unsigned", reason: `bad signature from ${parsed.caller}` };
}

export type Decision =
  | { kind: "pass"; caller?: string }
  | { kind: "respond"; status: number; body: string };

/**
 * What to do with a request: let it through (with the verified caller, if any) or answer it here.
 * The probe path never reaches the app: signed → 204, unsigned → 401 (enforce) or 200 "report".
 */
export async function decide(cfg: MeshConfig, req: IncomingRequest): Promise<Decision> {
  if (cfg.mode === "off") return { kind: "pass" };
  const v = await verifyRequest(cfg, req);
  const probe = routedPath(req.target) === PROBE_PATH;
  if (v.kind === "public") return { kind: "pass" };
  if (v.kind === "signed") return probe ? { kind: "respond", status: 204, body: "" } : { kind: "pass", caller: v.caller };
  if (cfg.mode === "enforce") return { kind: "respond", status: 401, body: "unauthorized" };
  if (probe) return { kind: "respond", status: 200, body: "report" };
  (cfg.log ?? console.warn)(`freeweave-mesh: ${v.reason}: ${req.method.toUpperCase()} ${routedPath(req.target)} (report mode, let through)`);
  return { kind: "pass" };
}

// ---------- adapters for common servers ----------

interface NodeReq {
  method?: string;
  url?: string;
  originalUrl?: string;
  headers: Record<string, string | string[] | undefined>;
  freeweaveCaller?: string;
}
interface NodeRes {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body?: string): unknown;
}

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(", ") : v);

/**
 * Express / Connect / plain `node:http` middleware: `app.use(freeweaveMesh())`.
 * Mount it first, before body parsers and routes. The verified caller is `req.freeweaveCaller`.
 */
export function freeweaveMesh(config?: MeshConfig) {
  const cfg = config ?? meshConfigFromEnv(typeof process === "undefined" ? undefined : process.env);
  return (req: NodeReq, res: NodeRes, next: (err?: unknown) => void): void => {
    const incoming: IncomingRequest = {
      method: req.method ?? "GET",
      host: one(req.headers.host) ?? "",
      target: req.originalUrl ?? req.url ?? "/",
      header: (n) => one(req.headers[n.toLowerCase()]) ?? null,
    };
    decide(cfg, incoming).then(
      (d) => {
        if (d.kind === "pass") {
          if (d.caller) req.freeweaveCaller = d.caller;
          return next();
        }
        res.statusCode = d.status;
        if (d.body) res.setHeader("content-type", "text/plain");
        res.end(d.body);
      },
      (e) => next(e),
    );
  };
}

/**
 * For fetch-style servers (Cloudflare Workers, Hono, Deno, Bun): a Response to send back, or null to go on.
 * `env` is where FreeWeave's variables are (a Worker's `env`); defaults to process.env.
 */
export async function meshGuard(request: Request, env?: EnvLike, config?: MeshConfig): Promise<Response | null> {
  const cfg = config ?? meshConfigFromEnv(env ?? (typeof process === "undefined" ? undefined : process.env));
  const url = new URL(request.url);
  const d = await decide(cfg, {
    method: request.method,
    host: url.host,
    target: url.pathname + url.search,
    header: (n) => request.headers.get(n),
  });
  if (d.kind === "pass") return null;
  return new Response(d.body || null, { status: d.status, headers: d.body ? { "content-type": "text/plain" } : {} });
}

/** Wrap a Worker's fetch handler: `export default { fetch: withMesh(handler) }`. */
export function withMesh<E extends EnvLike, C>(handler: (request: Request, env: E, ctx: C) => Response | Promise<Response>) {
  return async (request: Request, env: E, ctx: C): Promise<Response> => (await meshGuard(request, env)) ?? handler(request, env, ctx);
}

/** Hono middleware: `app.use(honoMesh())`. Typed loosely so this package doesn't depend on Hono. */
export function honoMesh() {
  return async (c: { req: { raw: Request }; env?: EnvLike }, next: () => Promise<void>): Promise<Response | void> => {
    const r = await meshGuard(c.req.raw, c.env && Object.keys(c.env).length ? c.env : undefined);
    if (r) return r;
    await next();
  };
}

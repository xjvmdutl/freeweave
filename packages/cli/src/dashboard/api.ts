import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  ASSUMED_START_SECONDS,
  buildTopology,
  ComplianceError,
  computeReadings,
  deployOrder,
  editStackYaml,
  ENV_SOURCE,
  freeTierBehaviorOf,
  freeTierWarnings,
  LAYERS,
  normalizeEnv,
  parseStack,
  plan,
  planDestroy,
  planRelocation,
  registerAccount,
  STATEFUL,
  type ComponentSpec,
  type Layer,
  type PlanResult,
  type ProviderAdapter,
  type QuotaSnapshot,
  type Stack,
  type StackChange,
} from "@freeweave/core";
import { downCommand, type DownDeps } from "../down.js";
import { checkResources, type ResourceCheck } from "../existence.js";
import { quotaLabel } from "../graph/html.js";
import { relocateCommand, type RelocateDeps } from "../relocate.js";
import { envVarFor, type SecretStore } from "../secrets.js";
import { storeUserSecret } from "../secretscmd.js";
import { deployedMap, loadState, saveState, type State } from "../state.js";
import { collectSnapshots } from "../status.js";
import { blocksDeploy, runPreflight } from "../preflight.js";
import { blocks, chargeable, checkSpendGuards, LAG_NOTE } from "../spendguard.js";
import { upCommand, type UpDeps } from "../up.js";
import { envReferences, literalSecrets, parseDotenv, resolveUserEnv, scrubSecrets, SECRET_NAME } from "../userenv.js";
import { consoleUrl, editableField, fieldsFor, knownOutputs, type FieldDef } from "./catalog.js";
import { renderDashboardPage } from "./page.js";

export interface DashboardRequest {
  method: string;
  /** Path and query, as node:http gives it. */
  url: string;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  body?: string;
}

export interface DashboardResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export type DeployEvent =
  | { type: "reset"; action?: string }
  | { type: "line"; line: string }
  | { type: "done"; exitCode: number; action?: string };

export interface ProbeResult {
  checkedAt: string;
  ok: boolean;
  status: number | null;
  latencyMs: number;
  error: string | null;
}

export interface DashboardDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  /** Where .freeweave/state.json lives (the directory the command runs in). */
  cwd: string;
  /** stack.yaml, relative to cwd or absolute. */
  file: string;
  /** Optional named environment (`--env staging`, `--env prod`). */
  envName?: string;
  /** The port the server listens on: the Host and Origin a request must carry. */
  port: number;
  env?: NodeJS.ProcessEnv;
  /** Fixed token (tests); otherwise a random one per run. */
  token?: string;
  now?: () => Date;
  /** How long live usage is reused before the providers are asked again. */
  usageTtlMs?: number;
  /** Runs the deploy; `upCommand` unless a test replaces it. */
  up?: (args: string[], deps: UpDeps) => Promise<number>;
  /** Deletes a deployed resource; `downCommand` unless a test replaces it. */
  down?: (args: string[], deps: DownDeps) => Promise<number>;
  /** Moves a deployed resource; `relocateCommand` unless a test replaces it. */
  relocate?: (args: string[], deps: RelocateDeps) => Promise<number>;
  /** Live HTTP probe for `/api/health/probe`; `globalThis.fetch` unless a test replaces it. */
  fetch?: typeof fetch;
  /** `freeweave demo`: made-up accounts and data, so the page says so on every view. */
  demo?: boolean;
}

export interface Dashboard {
  readonly token: string;
  /** Set after binding when the port was 0. */
  port: number;
  /** Every request: the security checks, then the route. */
  handle(req: DashboardRequest): Promise<DashboardResponse>;
  /** The security checks alone: null when the request may go on (for the event stream, which node:http serves). */
  guard(req: DashboardRequest): DashboardResponse | null;
  /** Deploy log lines as they come; returns the unsubscribe. */
  subscribe(listener: (e: DeployEvent) => void): () => void;
  deployStatus(): {
    running: boolean;
    action: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    exitCode: number | null;
    lines: readonly string[];
  };
  /** Resolves once no deploy is running. */
  idle(): Promise<void>;
}

/** Largest request body accepted: edits and secrets are small. */
export const MAX_BODY = 64 * 1024;
const MAX_LOG_LINES = 5000;
const USAGE_TTL_MS = 3 * 60 * 1000;
const COMPONENT_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw, "http://localhost");
  } catch {
    return null;
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();
const headerOf = (req: DashboardRequest, name: string): string | undefined => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

/** Both sides hashed first, so the comparison takes the same time whatever the lengths. */
export function sameToken(given: string | undefined, token: string): boolean {
  if (typeof given !== "string" || given.length === 0) return false;
  return timingSafeEqual(sha256(given), sha256(token));
}

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function json(status: number, body: unknown): DashboardResponse {
  return {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...SECURITY_HEADERS },
    body: JSON.stringify(body),
  };
}

const errorBody = (status: number, message: string) => json(status, { error: scrubSecrets(message) });

/**
 * The dashboard's HTTP API, without a socket: `handle` takes a request and returns the response, so tests
 * need no port. Reads and writes stack.yaml (every edit through the core schema), runs `plan`, reads live
 * usage and runs `up`. Secret values only ever come in (POST /api/secret) and go to the keychain; no
 * response carries a token, a keychain value or a secret output.
 */
export function createDashboard(deps: DashboardDeps): Dashboard {
  const token = deps.token ?? randomBytes(24).toString("base64url");
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const file = resolve(deps.cwd, deps.file);
  const baseDir = dirname(file);
  const shownFile = relative(deps.cwd, file) || file;
  const metas = deps.adapters.map((a) => a.meta);
  const listeners = new Set<(e: DeployEvent) => void>();
  const run = {
    running: false,
    action: null as string | null,
    startedAt: null as string | null,
    finishedAt: null as string | null,
    exitCode: null as number | null,
    lines: [] as string[],
  };
  let running: Promise<void> | null = null;
  type Usage = { at: Date; snapshots: Record<string, QuotaSnapshot>; problems: string[] };
  let usage: Usage | null = null;
  let usageInFlight: Promise<Usage> | null = null;
  type Checks = Awaited<ReturnType<typeof computeChecks>>;
  let checks: { at: Date; value: Checks } | null = null;
  let checksInFlight: Promise<Checks> | null = null;
  type Existence = { at: Date; list: ResourceCheck[] };
  let existence: Existence | null = null;
  let existenceInFlight: Promise<Existence> | null = null;
  const probes = new Map<string, ProbeResult>();
  const recentErrors = new Map<string, string[]>();

  const dashboard: Dashboard = {
    token,
    port: deps.port,
    guard,
    handle,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    deployStatus: () => ({ ...run, lines: [...run.lines] }),
    idle: async () => {
      while (running) await running;
    },
  };
  const emit = (e: DeployEvent) => {
    for (const l of listeners) l(e);
  };

  function guard(req: DashboardRequest): DashboardResponse | null {
    const hosts = [`127.0.0.1:${dashboard.port}`, `localhost:${dashboard.port}`];
    // DNS rebinding: a page on evil.example whose name now points at 127.0.0.1 still says Host: evil.example.
    if (!hosts.includes(headerOf(req, "host") ?? "")) return errorBody(403, "Unexpected Host header: open the dashboard at the address it printed.");
    const origin = headerOf(req, "origin");
    const safe = req.method === "GET" || req.method === "HEAD";
    if (origin !== undefined && !hosts.some((h) => origin === `http://${h}`)) return errorBody(403, "Cross-origin requests are refused.");
    if (!safe && origin === undefined) return errorBody(403, "Origin header required.");
    // Another port on localhost is "same-site"; only this page itself (or a typed address) may call.
    const site = headerOf(req, "sec-fetch-site");
    if (site !== undefined && site !== "same-origin" && site !== "none") return errorBody(403, "Cross-site requests are refused.");
    const url = parseUrl(req.url);
    if (!url) return errorBody(400, "Bad request.");
    const query = url.searchParams.get("token") ?? undefined;
    if (!sameToken(headerOf(req, "x-freeweave-token") ?? query, token)) {
      return errorBody(401, "Missing or wrong token: open the address `freeweave dashboard` printed (the token changes every run).");
    }
    return null;
  }

  async function handle(req: DashboardRequest): Promise<DashboardResponse> {
    const denied = guard(req);
    if (denied) return denied;
    const url = parseUrl(req.url)!;
    const path = url.pathname;
    try {
      if (req.method === "GET" || req.method === "HEAD") {
        if (path === "/") return page();
        if (path === "/api/stack") return json(200, view());
        if (path === "/api/plan") return json(200, planView());
        if (path === "/api/usage") return json(200, await usageView(url.searchParams.get("refresh") === "1"));
        if (path === "/api/checks") return json(200, await checksView(url.searchParams.get("refresh") === "1"));
        if (path === "/api/health") return json(200, await healthView(url.searchParams.get("refresh") === "1"));
        if (path === "/api/relocate") return json(200, relocateView(url.searchParams.get("component"), url.searchParams.get("to")));
        if (path === "/api/deploy") return json(200, dashboard.deployStatus());
      } else if (req.method === "POST") {
        const routes: Record<string, (body: Record<string, unknown>) => Promise<DashboardResponse>> = {
          "/api/edit": edit,
          "/api/secret": setSecret,
          "/api/keys": setProviderKey,
          "/api/keys/remove": removeProviderKey,
          "/api/deploy": startDeploy,
          "/api/relocate": startRelocate,
          "/api/destroy": startDestroy,
          "/api/health/probe": probeHealth,
        };
        const route = routes[path];
        if (route) return await route(parseBody(req));
      }
      const known = [
        "/",
        "/api/stack",
        "/api/plan",
        "/api/usage",
        "/api/checks",
        "/api/health",
        "/api/health/probe",
        "/api/relocate",
        "/api/destroy",
        "/api/deploy",
        "/api/edit",
        "/api/secret",
        "/api/keys",
        "/api/keys/remove",
      ].includes(path);
      return errorBody(known ? 405 : 404, known ? `${req.method} is not allowed here.` : "Not found.");
    } catch (e) {
      if (e instanceof HttpError) return errorBody(e.status, e.message);
      return errorBody(400, e instanceof Error ? e.message : String(e));
    }
  }

  function parseBody(req: DashboardRequest): Record<string, unknown> {
    // JSON only: a plain HTML form can't send it, and without CORS no other page can either.
    if (!/^application\/json\b/i.test(headerOf(req, "content-type") ?? "")) throw new HttpError(415, "Send JSON (Content-Type: application/json).");
    const raw = req.body ?? "";
    if (Buffer.byteLength(raw) > MAX_BODY) throw new HttpError(413, "Request too large.");
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new HttpError(400, "Invalid JSON.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Send a JSON object.");
    return body as Record<string, unknown>;
  }

  function page(): DashboardResponse {
    const nonce = randomBytes(16).toString("base64");
    return {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        ...SECURITY_HEADERS,
        "Content-Security-Policy": [
          "default-src 'none'",
          `script-src 'nonce-${nonce}'`,
          "style-src 'unsafe-inline'",
          "img-src data:",
          "connect-src 'self'",
          "base-uri 'none'",
          "form-action 'none'",
          "frame-ancestors 'none'",
        ].join("; "),
      },
      body: renderDashboardPage(nonce),
    };
  }

  // ---------- reading ----------

  const envName = normalizeEnv(deps.envName);
  const envArgs = envName ? ["--env", envName] : [];
  const envFlagText = envName ? ` --env ${envName}` : "";

  function readStack(): { text: string; version: string; stack: Stack } {
    if (!existsSync(file)) throw new HttpError(404, `${shownFile} not found: run \`freeweave init\` first.`);
    const text = readFileSync(file, "utf8");
    const stack = parseStack(text, { env: envName });
    deployOrder(stack);
    return { text, version: versionOf(text), stack };
  }
  const versionOf = (text: string) => sha256(text).toString("hex").slice(0, 16);

  function planFor(stack: Stack, state: State): { result: PlanResult; preview: boolean } {
    const registered = new Set(Object.keys(state.accounts));
    // As `freeweave plan`: with nothing registered, preview against every adapter.
    const preview = registered.size === 0;
    if (preview) for (const m of metas) registered.add(m.id);
    const result = plan({ stack, adapters: metas, registered, snapshots: usage?.snapshots ?? {}, history: state.history, deployed: deployedMap(state) });
    return { result, preview };
  }

  function view() {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return { file: shownFile, version: null, error: `${shownFile} not found: run \`freeweave init\` first.`, deploying: run.running };
    }
    const version = versionOf(text);
    let stack: Stack;
    try {
      stack = parseStack(text, { env: envName });
      deployOrder(stack);
    } catch (e) {
      return { file: shownFile, version, environment: envName ?? null, error: `${e instanceof Error ? e.message : String(e)}\nFix ${shownFile} by hand, then reload.`, deploying: run.running };
    }
    const state = loadState(deps.cwd, envName);
    const { result, preview } = planFor(stack, state);
    const topology = buildTopology({
      stack,
      adapters: metas,
      resources: state.resources,
      placements: result.placements,
      snapshots: usage?.snapshots,
      meshProbe: state.meshProbe?.edges,
    });
    const fields = fieldsFor(metas);
    const flagged = new Map<string, string>(literalSecrets(stack).map((l) => [`${l.component}\0${l.key}`, l.why]));
    const components: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(stack.components)) {
      const node = topology.nodes[name]!;
      const record = state.resources[name];
      const env: Record<string, string | null> = {};
      const hidden: Record<string, string> = {};
      for (const [k, v] of Object.entries(spec.env)) {
        const why = flagged.get(`${name}\0${k}`);
        env[k] = why ? null : v;
        if (why) hidden[k] = why;
      }
      const schedules =
        spec.layer === "backend"
          ? spec.schedules.map((s) => ({
              cron: s.cron,
              path: s.path,
              method: s.method,
              timeZone: s.timeZone,
              expectedSeconds: s.expectedSeconds ?? null,
              headers: Object.fromEntries(
                Object.entries(s.headers).map(([hk, hv]) => [
                  hk,
                  !hv.includes("${") && (/(auth|token|secret|key|pass)/i.test(hk) || scrubSecrets(hv) !== hv) ? null : hv,
                ]),
              ),
            }))
          : undefined;
      components[name] = {
        layer: spec.layer,
        stateful: STATEFUL.has(spec.layer),
        fields: pickFields(spec, fields[spec.layer]),
        env,
        hidden,
        proxy: spec.layer === "frontend" ? spec.proxy : undefined,
        consumes: spec.layer === "backend" ? spec.consumes : undefined,
        schedules,
        provider: node.provider,
        status: node.status,
        outputs: knownOutputs(spec.layer, node.provider, record?.outputs),
        deployed: record
          ? {
              provider: record.provider,
              resourceId: record.resourceId,
              outputs: record.outputs,
              at: record.at,
              consoleUrl: consoleUrl(record.provider, record.layer, record.resourceId, record.outputs, state.accounts[record.provider]),
            }
          : null,
        relocation: state.relocations[name]
          ? {
              from: state.relocations[name]!.from,
              to: state.relocations[name]!.to,
              stage: state.relocations[name]!.stage,
              startedAt: state.relocations[name]!.startedAt,
            }
          : null,
        warnings: pathWarnings(spec),
      };
    }
    const orphans = Object.entries(state.resources)
      .filter(([name]) => !(name in stack.components))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, r]) => ({
        component: name,
        provider: r.provider,
        layer: r.layer,
        resourceId: r.resourceId,
        stateful: STATEFUL.has(r.layer),
        consoleUrl: consoleUrl(r.provider, r.layer, r.resourceId, r.outputs, state.accounts[r.provider]),
      }));
    return {
      file: shownFile,
      version,
      project: stack.project,
      environment: envName ?? null,
      demo: deps.demo === true,
      usage: stack.usage,
      regionHint: stack.regionHint ?? null,
      preview,
      components,
      orphans,
      topology: { clusters: topology.clusters, nodes: topology.nodes, edges: topology.edges, unplaced: topology.unplaced, summary: topology.summary },
      secrets: secretsView(stack, state),
      providers: providersView(state, result),
      tosAccepted: Boolean(state.tosAcceptedAt),
      schema: {
        layers: LAYERS,
        fields,
        regions: [...new Set(metas.flatMap((m) => m.regions))].sort(),
        providers: Object.fromEntries(metas.map((m) => [m.id, m.displayName])),
      },
      deploying: run.running,
      action: run.action,
    };
  }

  function pickFields(spec: ComponentSpec, defs: readonly FieldDef[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const f of defs) {
      const v = (spec as Record<string, unknown>)[f.name];
      if (v !== undefined) out[f.name] = v;
    }
    return out;
  }

  /** Folders and entry files written in stack.yaml that aren't there: `up` would fail on them. */
  function pathWarnings(spec: ComponentSpec): string[] {
    const out: string[] = [];
    const check = (field: string, p: string | undefined) => {
      if (p && !existsSync(resolve(baseDir, p))) out.push(`${field}: ${p} not found next to ${shownFile}`);
    };
    if (spec.layer === "frontend") check("dist", spec.dist);
    if (spec.layer === "backend" && !spec.repo && !spec.image) check("main", spec.main);
    return out;
  }

  /**
   * `${env.NAME}` names and where each value would come from. Worked out from names alone (the shell's
   * variable names, state.json's list, the keys in .env): no keychain value is read for the page.
   */
  function secretsView(stack: Stack, state: State) {
    const refs = envReferences(stack);
    const saved = new Set(state.secrets ?? []);
    const dotenv = join(baseDir, ".env");
    const fromFile = existsSync(dotenv) ? new Set(Object.keys(parseDotenv(readFileSync(dotenv, "utf8")))) : new Set<string>();
    return [...new Set([...refs.keys(), ...saved])].sort().map((name) => ({
      name,
      source: env[name] !== undefined ? "shell" : saved.has(name) ? "keychain" : fromFile.has(name) ? ".env" : null,
      usedBy: refs.get(name) ?? [],
    }));
  }

  /**
   * Registered and available providers with setup guidance. Token values are never read or returned.
   */
  function providersView(state: State, result: PlanResult) {
    const placed = new Set(result.placements.map((p) => p.provider));
    return deps.adapters
      .map((a) => {
        const guide = a.setup ? a.setup({}) : null;
        return {
          id: a.meta.id,
          displayName: a.meta.displayName,
          layers: a.meta.layers,
          accountId: state.accounts[a.meta.id] ?? null,
          fromEnv: Boolean(env[envVarFor(a.meta.id)]),
          envVar: envVarFor(a.meta.id),
          placed: placed.has(a.meta.id),
          canVerify: a.implemented.verify,
          canCharge: Boolean(a.meta.spend?.canCharge),
          docsUrl: `https://xjvmdutl.github.io/freeweave/adapters/${a.meta.id}`,
          setupSteps: guide?.steps ?? null,
          hasScript: Boolean(guide?.script),
        };
      })
      .sort((a, b) => Number(b.placed) - Number(a.placed) || Number(Boolean(b.accountId)) - Number(Boolean(a.accountId)) || a.displayName.localeCompare(b.displayName));
  }

  function planView() {
    const { stack } = readStack();
    const state = loadState(deps.cwd, envName);
    const { result, preview } = planFor(stack, state);
    const name = (id: string) => metas.find((m) => m.id === id)?.displayName ?? id;
    return {
      preview,
      usingLive: usage !== null,
      liveAt: usage?.at.toISOString() ?? null,
      order: deployOrder(stack),
      placements: result.placements.map((p) => ({
        component: p.component,
        layer: p.layer,
        provider: p.provider,
        providerName: name(p.provider),
        deployedOn: state.resources[p.component]?.provider ?? null,
        score: p.score,
        breakdown: p.breakdown,
        alternatives: p.alternatives.map((a) => ({ ...a, providerName: name(a.provider) })),
        rejected: p.rejected.map((r) => ({ ...r, providerName: name(r.provider) })),
        warnings: p.warnings,
        autoRelocatable: p.autoRelocatable,
      })),
      unplaced: result.unplaced.map((u) => ({ ...u, rejected: u.rejected.map((r) => ({ ...r, providerName: name(r.provider) })) })),
      weights: stack.policy.weights,
    };
  }

  async function usageView(refresh: boolean) {
    const state = loadState(deps.cwd, envName);
    let warnAt = 0.8;
    try {
      warnAt = readStack().stack.policy.warnAt;
    } catch {
      /* the default line, as `status` */
    }
    if (Object.keys(state.accounts).length === 0) {
      return { takenAt: null, warnAt, providers: [], problems: ["No providers registered: `freeweave keys add <provider>`."] };
    }
    const fresh = usage && now().getTime() - usage.at.getTime() < (deps.usageTtlMs ?? USAGE_TTL_MS);
    if (refresh || !fresh) {
      usageInFlight ??= collectSnapshots(state, deps.adapters, deps.store, env)
        .then((r): Usage => (usage = { at: now(), ...r }))
        .finally(() => (usageInFlight = null));
      await usageInFlight;
    }
    const u = usage!;
    let stack: Stack | null = null;
    try {
      stack = readStack().stack;
    } catch {
      /* stack may be broken */
    }
    const readings = computeReadings(u.snapshots, metas, now());
    const projectedFor = (provider: string, key: string) => {
      const r = readings.find((x) => x.provider === provider && x.key === key);
      return r?.projected !== undefined ? Math.round(r.projected) : null;
    };
    const registered = new Set(Object.keys(state.accounts));
    const fixFor = (provider: string, key: string, warn: boolean, projected: number | null, limit: number) => {
      const overProjected = projected !== null && limit > 0 && projected > limit;
      if (!warn && !overProjected) return null;
      if (key === "artifactStorageMB" && provider === "cloudrun" && stack) {
        const comp = Object.entries(state.resources).find(([c, r]) => {
          const sp = stack.components[c];
          return r.provider === "cloudrun" && sp?.layer === "backend" && !sp.image;
        })?.[0];
        if (comp) return { kind: "redeploy" as const, component: comp, label: `Redeploy ${comp} (cleans old images)` };
      }
      if (!stack) return null;
      const meta = metas.find((m) => m.id === provider);
      const qDef = meta?.quotas.find((q) => q.key === key);
      const candidates = Object.entries(state.resources).filter(
        ([c, r]) => r.provider === provider && stack.components[c] && (!qDef?.layers || qDef.layers.includes(r.layer)),
      );
      for (const [comp] of candidates) {
        for (const alt of metas) {
          if (alt.id === provider || !registered.has(alt.id)) continue;
          const rp = planRelocation({
            stack,
            component: comp,
            to: alt.id,
            adapters: deps.adapters,
            registered,
            resources: state.resources,
            snapshots: u.snapshots,
            history: state.history,
            inProgress: Object.keys(state.relocations),
            now: now(),
          });
          if (rp.ok) return { kind: "relocate" as const, component: comp, to: alt.id, label: `Relocate ${comp} → ${alt.displayName}` };
        }
      }
      return null;
    };
    return {
      takenAt: u.at.toISOString(),
      warnAt,
      providers: Object.values(u.snapshots).map((s) => ({
        provider: s.provider,
        displayName: metas.find((m) => m.id === s.provider)?.displayName ?? s.provider,
        confidence: s.confidence,
        warnings: (s.warnings ?? []).map(scrubSecrets),
        usages: s.usages.map((q) => {
          const ratio = q.limit > 0 ? q.used / q.limit : 0;
          const warn = ratio >= warnAt;
          const projected = projectedFor(s.provider, q.key);
          const fix = fixFor(s.provider, q.key, warn, projected, q.limit);
          return {
            key: q.key,
            label: quotaLabel(q.key),
            used: q.used,
            limit: q.limit,
            ratio,
            warn,
            projected,
            projectedRatio: projected !== null && q.limit > 0 ? projected / q.limit : null,
            fix,
            resetsAt: q.resetsAt ?? null,
          };
        }),
      })),
      problems: u.problems.map(scrubSecrets),
    };
  }

  /**
   * What stands between this stack and a deploy that stays free, read-only: each placed provider's spend guard
   * (#123), the credential's permissions (#124), what the free plan does to each component (#127), and a to-do
   * list built from them. Asks the providers, so it is cached like usage.
   */
  async function checksView(refresh: boolean) {
    const fresh = checks && now().getTime() - checks.at.getTime() < (deps.usageTtlMs ?? USAGE_TTL_MS);
    if (refresh || !fresh) {
      checksInFlight ??= computeChecks()
        .then((value) => ((checks = { at: now(), value }), value))
        .finally(() => (checksInFlight = null));
      await checksInFlight;
    }
    return checks!.value;
  }

  async function computeChecks() {
    const { stack } = readStack();
    const state = loadState(deps.cwd, envName);
    const { result } = planFor(stack, state);
    const placed = [...new Set(result.placements.map((p) => p.provider))];
    const registered = placed.filter((p) => p in state.accounts);
    const todo: { text: string; command?: string; provider?: string }[] = [];
    const clean = (xs: readonly string[] | undefined) => (xs ?? []).map(scrubSecrets);

    for (const p of placed.filter((x) => !(x in state.accounts))) todo.push({ text: `Register ${p}: the plan puts components there`, command: `freeweave keys add ${p} --setup`, provider: p });
    for (const u of result.unplaced) todo.push({ text: `${u.component} has no free provider among the registered ones` });

    const guards = (await checkSpendGuards(state, deps.adapters, deps.store, env, registered)).map((c) => ({
      provider: c.provider,
      guard: c.guard,
      status: c.status,
      confirmedAt: c.confirmedAt ?? null,
      blocks: blocks(c),
      details: clean(c.details),
      warnings: clean(c.warnings),
      steps: clean(c.steps),
    }));
    for (const g of guards.filter((x) => x.blocks)) {
      const auto = deps.adapters.find((a) => a.meta.id === g.provider)?.setupSpendGuard;
      todo.push({ text: `Put the ${g.guard} in place on ${g.provider}: up refuses to deploy there until then`, command: auto ? `freeweave guard setup ${g.provider}` : `freeweave guard confirm ${g.provider}` });
    }
    const unregisteredBilling = chargeable(deps.adapters, placed.filter((p) => !(p in state.accounts))).map((a) => a.meta.id);

    const specs = new Map(registered.map((p) => [p, result.placements.filter((x) => x.provider === p).map((x) => stack.components[x.component]!)]));
    const permissions = (await runPreflight(specs, state, deps.adapters, deps.store, env)).map((o) => ({
      provider: o.provider,
      error: o.error ? scrubSecrets(o.error) : null,
      blocks: blocksDeploy(o),
      gaps: (o.report?.gaps ?? []).map((g) => ({ permission: g.permission, grant: g.grant, why: g.why, impact: g.impact })),
      fix: clean(o.report?.fix),
      notes: clean(o.report?.notes),
    }));
    for (const p of permissions.filter((x) => x.blocks)) todo.push({ text: `Grant the ${p.provider} credential the permissions it is missing (Checks → Permissions)`, command: p.fix[0] });

    const freeTier = freeTierWarnings(stack, result.placements, metas);
    const userEnv = await resolveUserEnv(stack, baseDir, env, deps.store, envName).catch(() => null);
    for (const [name, source] of userEnv?.sources ?? []) {
      if (!source) todo.push({ text: `Set \${env.${name}}: stack.yaml uses it and it has no value yet (Secrets tab)`, command: `freeweave secrets set ${name}${envFlagText}` });
    }
    return {
      takenAt: now().toISOString(),
      todo: todo.map((t) => ({ text: scrubSecrets(t.text), command: t.command ? scrubSecrets(t.command) : null, ...(t.provider ? { provider: t.provider } : {}) })),
      guards,
      unregisteredBilling,
      lagNote: LAG_NOTE,
      permissions,
      freeTier: { warnings: freeTier.warnings.map((w) => ({ ...w, message: scrubSecrets(w.message) })), assumptions: freeTier.assumptions },
    };
  }

  /**
   * Health per block: whether the deployed resource still exists on its provider (read-only metadata check,
   * never wakes sleeping services), expected cold-start behaviour, provider console link, recent errors
   * (existence, mesh probe, last HTTP probe, last failed action), and the latest on-demand HTTP probe result.
   */
  async function healthView(refresh: boolean) {
    const { stack } = readStack();
    const state = loadState(deps.cwd, envName);
    const fresh = existence && now().getTime() - existence.at.getTime() < (deps.usageTtlMs ?? USAGE_TTL_MS);
    if (refresh || !fresh) {
      existenceInFlight ??= checkResources(state, deps.adapters, deps.store, env, (c) => c in stack.components)
        .then((list): Existence => (existence = { at: now(), list }))
        .finally(() => (existenceInFlight = null));
      await existenceInFlight;
    }
    const exMap = new Map(existence!.list.map((c) => [c.component, c]));
    const { result } = planFor(stack, state);
    const placed = new Map(result.placements.map((p) => [p.component, p.provider]));

    const blocks: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(stack.components)) {
      const record = state.resources[name];
      const providerId = record?.provider ?? placed.get(name) ?? null;
      const meta = providerId ? metas.find((m) => m.id === providerId) : undefined;
      const check = exMap.get(name);
      const status = !record ? "not-deployed" : (check?.status ?? "unknown");
      const statusReason = check?.reason ? scrubSecrets(check.reason) : null;
      const rawUrl = record?.outputs.domainUrl ?? record?.outputs.url;
      const url = rawUrl && /^https:\/\//i.test(rawUrl) ? rawUrl : null;
      const behavior = meta ? freeTierBehaviorOf(meta, spec.layer) : undefined;
      const coldStart = behavior?.idleStopMinutes !== undefined
        ? {
            idleStopMinutes: behavior.idleStopMinutes,
            expectedSeconds:
              behavior.wakeSeconds ??
              (behavior.appStartOnWake ? (spec.layer === "backend" ? (spec.expectedStartSeconds ?? ASSUMED_START_SECONDS) : null) : null),
            note: behavior.wakeSeconds
              ? `sleeps after ${behavior.idleStopMinutes} min · ~${behavior.wakeSeconds} s wake`
              : behavior.appStartOnWake
                ? `sleeps after ${behavior.idleStopMinutes} min · ~${spec.layer === "backend" ? (spec.expectedStartSeconds ?? ASSUMED_START_SECONDS) : ASSUMED_START_SECONDS} s cold start`
                : `sleeps after ${behavior.idleStopMinutes} min`,
          }
        : null;
      const probe = probes.get(name) ?? null;
      const errors: string[] = [];
      if (status === "missing") errors.push(`Resource ${record!.resourceId} is missing on ${providerId}.`);
      else if (status === "unknown" && statusReason) errors.push(statusReason);
      if (probe && !probe.ok) errors.push(probe.error ?? `HTTP ${probe.status}`);
      for (const [edgeId, edge] of Object.entries(state.meshProbe?.edges ?? {})) {
        const [from, to] = edgeId.split(">");
        if ((from === name || to === name) && (edge.status === "unprotected" || edge.status === "rejected" || edge.status === "unverified")) {
          errors.push(`Mesh ${from} → ${to}: ${edge.status}${edge.detail ? ` (${scrubSecrets(edge.detail)})` : ""}`);
        }
      }
      for (const err of recentErrors.get(name) ?? []) errors.push(err);
      blocks[name] = {
        component: name,
        layer: spec.layer,
        provider: providerId,
        status,
        statusReason,
        url,
        consoleUrl: record ? consoleUrl(record.provider, record.layer, record.resourceId, record.outputs, state.accounts[record.provider]) : null,
        coldStart,
        probe,
        errors: errors.map(scrubSecrets),
      };
    }
    return { takenAt: existence!.at.toISOString(), blocks };
  }

  /**
   * On-demand live HTTP probe of one (or every) deployed component with an https:// URL output.
   * Only URLs recorded in state.json are probed (never user-supplied URLs), with redirect: "manual"
   * and a short timeout. Never returns response bodies or headers.
   */
  async function probeHealth(body: Record<string, unknown>): Promise<DashboardResponse> {
    const { stack } = readStack();
    const state = loadState(deps.cwd, envName);
    const wanted = body.component === undefined ? Object.keys(stack.components) : [str(body.component, "component", 40)];
    for (const c of wanted) {
      if (!(c in stack.components)) throw new HttpError(400, `No component "${c}" in stack.yaml.`);
    }
    const doFetch = deps.fetch ?? globalThis.fetch;
    await Promise.all(
      wanted.map(async (name) => {
        const record = state.resources[name];
        const url = record?.outputs.domainUrl ?? record?.outputs.url;
        if (!url || !/^https:\/\//i.test(url)) return;
        const t0 = now().getTime();
        try {
          const r = await doFetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(15_000) });
          const latencyMs = Math.max(0, now().getTime() - t0);
          probes.set(name, {
            checkedAt: now().toISOString(),
            ok: r.status < 500,
            status: r.status,
            latencyMs,
            error: r.status >= 500 ? `HTTP ${r.status}` : null,
          });
        } catch (e) {
          const latencyMs = Math.max(0, now().getTime() - t0);
          probes.set(name, {
            checkedAt: now().toISOString(),
            ok: false,
            status: null,
            latencyMs,
            error: scrubSecrets(e instanceof Error ? e.message : String(e)),
          });
        }
      }),
    );
    return json(200, await healthView(false));
  }

  /** Dry-run relocation plan(s) for one deployed component. Pure: no changes. */
  function relocateView(comp: string | null, to: string | null) {
    if (!comp) throw new HttpError(400, "Query parameter `component` is required.");
    const { stack } = readStack();
    const state = loadState(deps.cwd, envName);
    const spec = hasComponent(stack, comp) ? stack.components[comp] : undefined;
    if (!spec) throw new HttpError(404, `No component "${comp}" in stack.yaml.`);
    const record = state.resources[comp];
    if (!record) throw new HttpError(400, `"${comp}" is not deployed yet.`);
    const registered = new Set(Object.keys(state.accounts));
    const planTo = (target: string) =>
      planRelocation({
        stack,
        component: comp,
        to: target,
        adapters: deps.adapters,
        registered,
        resources: state.resources,
        snapshots: usage?.snapshots ?? {},
        history: state.history,
        inProgress: Object.keys(state.relocations),
        now: now(),
      });
    const inProgress = state.relocations[comp]
      ? { from: state.relocations[comp]!.from, to: state.relocations[comp]!.to, stage: state.relocations[comp]!.stage, startedAt: state.relocations[comp]!.startedAt }
      : null;
    if (to) {
      return { component: comp, current: record.provider, inProgress, plan: planTo(to) };
    }
    const candidates = deps.adapters
      .filter((a) => a.meta.id !== record.provider && a.meta.layers.includes(spec.layer))
      .map((a) => ({ provider: a.meta.id, displayName: a.meta.displayName, plan: planTo(a.meta.id) }));
    return { component: comp, current: record.provider, inProgress, targets: candidates };
  }

  // ---------- writing ----------

  function assertIdle() {
    if (run.running) throw new HttpError(409, "A deploy is running: edits wait until it ends.");
  }

  /** The page sends back the version it read; a file changed since (in an editor, by the CLI) isn't overwritten. */
  function current(body: Record<string, unknown>) {
    const read = readStack();
    if (body.version !== read.version) throw new HttpError(409, `${shownFile} changed since the page loaded it (in an editor or the CLI). Reloaded: try again.`);
    return read;
  }

  async function edit(body: Record<string, unknown>): Promise<DashboardResponse> {
    assertIdle();
    const { text, stack } = current(body);
    if (!Array.isArray(body.changes) || body.changes.length === 0 || body.changes.length > 50) throw new HttpError(400, "Send 1 to 50 changes.");
    // One change at a time, so a later one can name a component an earlier one added; the wiring is
    // checked once, on the result.
    let next = { text, stack };
    for (const op of body.changes) next = editStackYaml(next.text, toChanges(next.stack, op), { wiring: false });
    deployOrder(next.stack);
    writeFileSync(file, next.text);
    checks = null;
    const removed = body.changes.filter((op) => op?.op === "remove").map((op) => String(op.component));
    const state = loadState(deps.cwd, envName);
    const stillDeployed = removed.filter((c) => state.resources[c]);
    const note = stillDeployed.length
      ? `Removed from ${shownFile} only. ${stillDeployed.join(", ")} still ${stillDeployed.length === 1 ? "runs" : "run"} on ${stillDeployed.map((c) => state.resources[c]!.provider).join(", ")}: \`freeweave down ${stillDeployed.join(" ")}\` deletes ${stillDeployed.length === 1 ? "it" : "them"} (data needs the project name typed).`
      : undefined;
    return json(200, { ...view(), note });
  }

  async function setSecret(body: Record<string, unknown>): Promise<DashboardResponse> {
    assertIdle();
    const { text, stack } = current(body);
    const name = body.name;
    if (typeof name !== "string" || !SECRET_NAME.test(name)) throw new HttpError(400, `A secret's name is letters, digits and _, not starting with a digit (it is read as \${env.NAME}).`);
    if (typeof body.value !== "string") throw new HttpError(400, "Send the value as a string.");
    const value = body.value.replace(/\r?\n$/, "");
    if (!value) throw new HttpError(400, "Empty value: nothing saved.");
    // Wire it first (validated, not yet written), so a refused edit stores nothing.
    let next: string | null = null;
    if (body.component !== undefined || body.key !== undefined) {
      next = editStackYaml(text, toChanges(stack, { op: "env", component: body.component, key: body.key, value: `\${${ENV_SOURCE}.${name}}` })).text;
    }
    await storeUserSecret(deps.store, deps.cwd, stack.project, name, value, envName);
    if (next !== null) writeFileSync(file, next);
    checks = null;
    return json(200, { ...view(), saved: name });
  }

  /** Verify a provider API token and store it in the OS keychain. Tokens only ever come in, never out. */
  async function setProviderKey(body: Record<string, unknown>): Promise<DashboardResponse> {
    assertIdle();
    const provider = body.provider;
    if (typeof provider !== "string" || !provider) throw new HttpError(400, "Choose a provider.");
    const adapter = deps.adapters.find((a) => a.meta.id === provider);
    if (!adapter) throw new HttpError(400, `Unknown provider "${provider}".`);
    const state = loadState(deps.cwd);
    if (!state.tosAcceptedAt) throw new HttpError(400, "Run `freeweave init` and accept the ToS notice first.");
    if (typeof body.token !== "string") throw new HttpError(400, "Send the token as a string.");
    const token = body.token.trim();
    if (!token) throw new HttpError(400, "Empty token: nothing saved.");
    const requestedAccount = typeof body.accountId === "string" && body.accountId.trim() ? body.accountId.trim() : undefined;

    let accountId: string;
    let label: string | undefined;
    if (adapter.implemented.verify) {
      try {
        const identity = await adapter.verify({ provider, token, accountId: requestedAccount });
        accountId = identity.accountId;
        label = identity.label;
      } catch (e) {
        const raw = e instanceof Error ? e.message : String(e);
        const safe = scrubSecrets(raw).split(token).join("[redacted]");
        throw new HttpError(400, `Could not verify the token: ${safe}`);
      }
    } else {
      if (!requestedAccount) throw new HttpError(400, `${adapter.meta.displayName} cannot verify tokens yet; provide an account ID.`);
      accountId = requestedAccount;
    }

    try {
      state.accounts = registerAccount(state.accounts, { provider, accountId, label });
    } catch (e) {
      if (e instanceof ComplianceError) throw new HttpError(409, `Refused: ${e.message}`);
      throw e;
    }
    await deps.store.set(provider, token);
    saveState(deps.cwd, state);
    checks = null;
    usage = null;
    return json(200, { ...view(), registered: { provider, accountId, label: label ?? null } });
  }

  /** Forget a provider's token from the keychain and state.json. */
  async function removeProviderKey(body: Record<string, unknown>): Promise<DashboardResponse> {
    assertIdle();
    const provider = body.provider;
    if (typeof provider !== "string" || !provider) throw new HttpError(400, "Choose a provider.");
    if (!deps.adapters.some((a) => a.meta.id === provider)) throw new HttpError(400, `Unknown provider "${provider}".`);
    await deps.store.delete(provider).catch(() => false);
    const state = loadState(deps.cwd);
    delete state.accounts[provider];
    saveState(deps.cwd, state);
    checks = null;
    usage = null;
    return json(200, { ...view(), removed: provider });
  }

  function startTask(
    action: string,
    header: string,
    component: string | null,
    work: (log: (s: string) => void, error: (s: string) => void) => Promise<number>,
  ): DashboardResponse {
    if (run.running) throw new HttpError(409, "An operation is already running.");
    Object.assign(run, { running: true, action, startedAt: now().toISOString(), finishedAt: null, exitCode: null, lines: [] });
    emit({ type: "reset", action });
    const errs: string[] = [];
    const push = (s: string, isErr = false) => {
      for (const line of String(s).split("\n")) {
        const clean = scrubSecrets(line);
        run.lines.push(clean);
        if (run.lines.length > MAX_LOG_LINES) run.lines.shift();
        if (isErr && clean.trim()) errs.push(clean.trim());
        emit({ type: "line", line: clean });
      }
    };
    push(header);
    running = (async () => {
      let code = 1;
      try {
        code = await work(
          (s) => push(s, false),
          (s) => push(s, true),
        );
      } catch (e) {
        const msg = `✗ ${e instanceof Error ? e.message : String(e)}`;
        push(msg, true);
      }
      if (component) {
        if (code === 0) {
          recentErrors.delete(component);
          probes.delete(component);
        } else {
          const tail = errs.length ? errs.slice(-3) : run.lines.filter((l) => l.startsWith("✗")).slice(-3);
          recentErrors.set(component, tail.length ? tail : [`${action} exited with code ${code}`]);
        }
      }
      // Invalidate caches so the next read reflects the deployed/relocated/deleted state.
      existence = null;
      checks = null;
      Object.assign(run, { running: false, finishedAt: now().toISOString(), exitCode: code });
      emit({ type: "done", exitCode: code, action });
      running = null;
    })();
    return json(202, { started: true, action, startedAt: run.startedAt });
  }

  async function startDeploy(body: Record<string, unknown>): Promise<DashboardResponse> {
    if (body.confirm !== "deploy") throw new HttpError(400, 'Confirm in the page first (send {"confirm":"deploy"}).');
    const { stack } = readStack();
    const target = body.component === undefined ? null : str(body.component, "component", 40);
    if (target && !hasComponent(stack, target)) throw new HttpError(400, `No component "${target}" in stack.yaml.`);
    const force = body.force === true;
    const argv = ["--yes", ...(force ? ["--force"] : []), ...(target ? ["--only", target] : []), "-f", file, ...envArgs];
    const label = target ? (force ? `redeploy ${target}` : `deploy ${target}`) : "deploy";
    const cmdLine = `$ freeweave up -f ${shownFile}${envFlagText}${target ? ` --only ${target}` : ""}${force ? " --force" : ""} --yes   (from the dashboard)`;
    const up = deps.up ?? upCommand;
    return startTask(label, cmdLine, target, (log, error) =>
      up(argv, { adapters: deps.adapters, store: deps.store, cwd: deps.cwd, env, log, error }),
    );
  }

  async function startRelocate(body: Record<string, unknown>): Promise<DashboardResponse> {
    const { stack } = readStack();
    const state = loadState(deps.cwd, envName);
    const comp = str(body.component, "component", 40);
    if (!hasComponent(stack, comp)) throw new HttpError(400, `No component "${comp}" in stack.yaml.`);
    const action = str(body.action, "action", 20);
    const noFreeze = body.noFreeze === true;
    const reloc = deps.relocate ?? relocateCommand;

    if (action === "apply") {
      const to = str(body.to, "to", 40);
      const rp = planRelocation({
        stack,
        component: comp,
        to,
        adapters: deps.adapters,
        registered: new Set(Object.keys(state.accounts)),
        resources: state.resources,
        snapshots: usage?.snapshots ?? {},
        history: state.history,
        inProgress: Object.keys(state.relocations),
        now: now(),
      });
      if (!rp.ok) throw new HttpError(400, `Cannot relocate ${comp} to ${to}: ${rp.blockers.map((b) => b.reason).join("; ")}`);
      if (rp.approval === "type-name") {
        if (body.confirm !== comp) throw new HttpError(400, `Type "${comp}" to confirm copying its data to ${to}.`);
      } else if (body.confirm !== "relocate") {
        throw new HttpError(400, 'Confirm in the page first (send {"confirm":"relocate"}).');
      }
      const argv = [comp, "--to", to, "--apply", "--yes", ...(noFreeze ? ["--no-freeze"] : []), "-f", file, ...envArgs];
      const cmdLine = `$ freeweave relocate ${comp} --to ${to} --apply --yes${noFreeze ? " --no-freeze" : ""} -f ${shownFile}${envFlagText}   (from the dashboard)`;
      return startTask(`relocate ${comp} → ${to}`, cmdLine, comp, (log, error) =>
        reloc(argv, { adapters: deps.adapters, store: deps.store, cwd: deps.cwd, env, log, error }),
      );
    }

    const saved = state.relocations[comp];
    if (!saved) throw new HttpError(400, `No relocation of "${comp}" is under way.`);
    if (action === "resume") {
      if (body.confirm !== "resume") throw new HttpError(400, 'Confirm first (send {"confirm":"resume"}).');
      const argv = [comp, "--resume", ...(noFreeze ? ["--no-freeze"] : []), "-f", file, ...envArgs];
      return startTask(`resume relocate ${comp}`, `$ freeweave relocate ${comp} --resume -f ${shownFile}${envFlagText}   (from the dashboard)`, comp, (log, error) =>
        reloc(argv, { adapters: deps.adapters, store: deps.store, cwd: deps.cwd, env, log, error }),
      );
    }
    if (action === "finish") {
      const need = STATEFUL.has(saved.layer) ? comp : "finish";
      if (body.confirm !== need) throw new HttpError(400, STATEFUL.has(saved.layer) ? `Type "${comp}" to delete the original on ${saved.from}.` : 'Confirm first (send {"confirm":"finish"}).');
      const argv = [comp, "--finish", "--yes", "-f", file, ...envArgs];
      return startTask(`finish relocate ${comp}`, `$ freeweave relocate ${comp} --finish --yes -f ${shownFile}${envFlagText}   (from the dashboard)`, comp, (log, error) =>
        reloc(argv, { adapters: deps.adapters, store: deps.store, cwd: deps.cwd, env, log, error }),
      );
    }
    if (action === "rollback") {
      if (body.confirm !== "rollback") throw new HttpError(400, 'Confirm first (send {"confirm":"rollback"}).');
      const argv = [comp, "--rollback", "--yes", "-f", file, ...envArgs];
      return startTask(`rollback relocate ${comp}`, `$ freeweave relocate ${comp} --rollback --yes -f ${shownFile}${envFlagText}   (from the dashboard)`, comp, (log, error) =>
        reloc(argv, { adapters: deps.adapters, store: deps.store, cwd: deps.cwd, env, log, error }),
      );
    }
    throw new HttpError(400, `Unknown relocate action "${action}".`);
  }

  async function startDestroy(body: Record<string, unknown>): Promise<DashboardResponse> {
    const { stack } = readStack();
    const state = loadState(deps.cwd, envName);
    const comp = str(body.component, "component", 40);
    const { targets } = planDestroy(stack, state.resources, { only: [comp] });
    const target = targets[0];
    if (!target) throw new HttpError(400, `"${comp}" is not deployed.`);
    if (target.stateful) {
      const confirmTarget = envName ? `${stack.project}/${envName}` : stack.project;
      if (body.confirm !== confirmTarget) {
        throw new HttpError(400, `Deleting data requires "${confirmTarget}" typed.`);
      }
    } else if (body.confirm !== "delete") {
      throw new HttpError(400, 'Confirm in the page first (send {"confirm":"delete"}).');
    }
    const argv = [comp, "--yes", ...(target.stateful ? ["--delete-data"] : []), "-f", file, ...envArgs];
    const cmdLine = `$ freeweave down ${comp} --yes${target.stateful ? " --delete-data" : ""} -f ${shownFile}${envFlagText}   (from the dashboard)`;
    const down = deps.down ?? downCommand;
    return startTask(`delete ${comp}`, cmdLine, comp, (log, error) =>
      down(argv, { adapters: deps.adapters, store: deps.store, cwd: deps.cwd, env, log, error }),
    );
  }

  return dashboard;
}

// ---------- edit operations → stack.yaml paths ----------

type Op = Record<string, unknown>;

/** Own keys only: a name like "constructor" must not match Object.prototype. */
const hasComponent = (stack: Stack, name: string): boolean => Object.hasOwn(stack.components, name);

function component(stack: Stack, op: Op): [string, ComponentSpec] {
  const name = op.component;
  if (typeof name !== "string" || !hasComponent(stack, name)) throw new HttpError(400, `No component "${String(name)}" in stack.yaml.`);
  return [name, stack.components[name]!];
}

function str(v: unknown, what: string, max = 4096): string {
  if (typeof v !== "string") throw new HttpError(400, `${what} must be text.`);
  if (v.length > max) throw new HttpError(400, `${what} is too long.`);
  return v;
}

/** A field value from the page, as stack.yaml should hold it; undefined deletes the field. */
function fieldValue(def: FieldDef, v: unknown): unknown {
  if (v === null || v === undefined) return undefined;
  switch (def.kind) {
    case "boolean":
      if (typeof v !== "boolean") throw new HttpError(400, `${def.name} must be true or false.`);
      return v;
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v)) throw new HttpError(400, `${def.name} must be a number.`);
      return v;
    case "list": {
      if (!Array.isArray(v)) throw new HttpError(400, `${def.name} must be a list.`);
      const items = v.map((x) => str(x, def.name, 500).trim()).filter(Boolean);
      return items.length ? items : undefined;
    }
    default: {
      const s = str(v, def.name, 1000).trim();
      return s === "" ? undefined : s;
    }
  }
}

function defFor(layer: Layer, field: string): FieldDef {
  if (!editableField(layer, field)) throw new HttpError(400, `${field} can't be edited on a ${layer} here.`);
  return fieldsFor([])[layer].find((f) => f.name === field)!;
}

/**
 * What one edit from the page changes in stack.yaml. Only fields the schema has; parseStack then checks
 * the values, and the wiring check refuses unknown references and cycles.
 */
export function toChanges(stack: Stack, op: Op): StackChange[] {
  if (!op || typeof op !== "object") throw new HttpError(400, "Each change is an object.");
  const c = (...path: string[]) => ["components", ...path];
  switch (op.op) {
    case "add": {
      const name = str(op.name, "The name", 40);
      if (!COMPONENT_NAME.test(name)) throw new HttpError(400, "A component name starts with a letter: letters, digits, - and _ (at most 40).");
      if (name in Object.prototype) throw new HttpError(400, `"${name}" is a reserved name: pick another component name.`);
      if (name === ENV_SOURCE) throw new HttpError(400, `"${ENV_SOURCE}" is reserved for \${env.NAME}.`);
      if (hasComponent(stack, name)) throw new HttpError(400, `There is already a component "${name}".`);
      const layer = op.layer as Layer;
      if (!LAYERS.includes(layer)) throw new HttpError(400, `Unknown layer "${String(op.layer)}".`);
      const spec: Record<string, unknown> = { layer };
      const fields = (op.fields ?? {}) as Record<string, unknown>;
      if (typeof fields !== "object" || Array.isArray(fields)) throw new HttpError(400, "fields must be an object.");
      for (const [k, v] of Object.entries(fields)) {
        const value = fieldValue(defFor(layer, k), v);
        if (value !== undefined) spec[k] = value;
      }
      return [{ path: c(name), value: spec }];
    }
    case "remove": {
      const [name] = component(stack, op);
      return [{ path: c(name) }];
    }
    case "set": {
      const [name, spec] = component(stack, op);
      const field = str(op.field, "The field", 100);
      return [{ path: c(name, field), value: fieldValue(defFor(spec.layer, field), op.value) }];
    }
    case "env": {
      const [name] = component(stack, op);
      const key = str(op.key, "The variable name", 200);
      if (!ENV_KEY.test(key)) throw new HttpError(400, "A variable name is letters, digits and _, not starting with a digit.");
      if (op.value === null) return [{ path: c(name, "env", key) }];
      return [{ path: c(name, "env", key), value: str(op.value, key) }];
    }
    case "proxy": {
      const [name, spec] = component(stack, op);
      if (spec.layer !== "frontend") throw new HttpError(400, "Only a frontend proxies paths.");
      const prefix = str(op.prefix, "The path prefix", 200);
      if (op.value === null) return [{ path: c(name, "proxy", prefix) }];
      return [{ path: c(name, "proxy", prefix), value: str(op.value, prefix) }];
    }
    case "consumes": {
      const [name, spec] = component(stack, op);
      if (spec.layer !== "backend") throw new HttpError(400, "Only a backend consumes a queue.");
      const queue = str(op.queue, "The queue", 40);
      const list = spec.consumes.filter((q) => q !== queue);
      if (op.add === true) list.push(queue);
      return [{ path: c(name, "consumes"), value: list.length ? list : undefined }];
    }
    case "schedule": {
      const [name, spec] = component(stack, op);
      if (spec.layer !== "backend") throw new HttpError(400, "Only a backend can have scheduled calls.");
      const existing = spec.schedules.map((s) => ({
        cron: s.cron,
        path: s.path,
        ...(s.method !== "POST" ? { method: s.method } : {}),
        ...(s.timeZone !== "Etc/UTC" ? { timeZone: s.timeZone } : {}),
        ...(Object.keys(s.headers).length ? { headers: s.headers } : {}),
        ...(s.expectedSeconds !== undefined ? { expectedSeconds: s.expectedSeconds } : {}),
      }));
      if (op.action === "add") {
        const entry: Record<string, unknown> = {
          cron: str(op.cron, "cron", 100).trim(),
          path: str(op.path, "path", 500).trim(),
        };
        if (op.method !== undefined && op.method !== null && op.method !== "") entry.method = str(op.method, "method", 10).trim().toUpperCase();
        if (op.timeZone !== undefined && op.timeZone !== null && String(op.timeZone).trim() !== "") entry.timeZone = str(op.timeZone, "timeZone", 100).trim();
        if (op.expectedSeconds !== undefined && op.expectedSeconds !== null && op.expectedSeconds !== "") {
          if (typeof op.expectedSeconds !== "number" || !Number.isFinite(op.expectedSeconds)) throw new HttpError(400, "expectedSeconds must be a number.");
          entry.expectedSeconds = op.expectedSeconds;
        }
        if (op.headers !== undefined && op.headers !== null) {
          if (typeof op.headers !== "object" || Array.isArray(op.headers)) throw new HttpError(400, "headers must be an object.");
          const hdrs: Record<string, string> = {};
          for (const [hk, hv] of Object.entries(op.headers as Record<string, unknown>)) {
            const k = str(hk, "header name", 200).trim();
            if (!k) continue;
            if (!/^[A-Za-z0-9-]+$/.test(k)) throw new HttpError(400, `Invalid header name "${k}": use letters, digits and hyphens.`);
            hdrs[k] = str(hv, k, 1000);
          }
          if (Object.keys(hdrs).length) entry.headers = hdrs;
        }
        return [{ path: c(name, "schedules"), value: [...existing, entry] }];
      }
      if (op.action === "remove") {
        const idx = op.index;
        if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= existing.length) {
          throw new HttpError(400, "Invalid schedule index.");
        }
        const next = existing.filter((_, i) => i !== idx);
        return [{ path: c(name, "schedules"), value: next.length ? next : undefined }];
      }
      throw new HttpError(400, `Unknown schedule action "${String(op.action)}".`);
    }
    case "top": {
      const field = op.field;
      if (field !== "regionHint" && field !== "usage") throw new HttpError(400, "Only usage and regionHint can be changed at the top level here.");
      const v = op.value === null ? undefined : str(op.value, field, 100).trim() || undefined;
      return [{ path: [field], value: v }];
    }
    default:
      throw new HttpError(400, `Unknown change "${String(op.op)}".`);
  }
}

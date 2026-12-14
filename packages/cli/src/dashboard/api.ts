import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  buildTopology,
  deployOrder,
  editStackYaml,
  ENV_SOURCE,
  freeTierWarnings,
  LAYERS,
  parseStack,
  plan,
  type ComponentSpec,
  type Layer,
  type PlanResult,
  type ProviderAdapter,
  type QuotaSnapshot,
  type Stack,
  type StackChange,
} from "@freeweave/core";
import { quotaLabel } from "../graph/html.js";
import type { SecretStore } from "../secrets.js";
import { storeUserSecret } from "../secretscmd.js";
import { deployedMap, loadState, type State } from "../state.js";
import { collectSnapshots } from "../status.js";
import { blocksDeploy, runPreflight } from "../preflight.js";
import { blocks, chargeable, checkSpendGuards, LAG_NOTE } from "../spendguard.js";
import { upCommand, type UpDeps } from "../up.js";
import { envReferences, literalSecrets, parseDotenv, resolveUserEnv, scrubSecrets, SECRET_NAME } from "../userenv.js";
import { editableField, fieldsFor, knownOutputs, type FieldDef } from "./catalog.js";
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

export type DeployEvent = { type: "reset" } | { type: "line"; line: string } | { type: "done"; exitCode: number };

export interface DashboardDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  /** Where .freeweave/state.json lives (the directory the command runs in). */
  cwd: string;
  /** stack.yaml, relative to cwd or absolute. */
  file: string;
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
  deployStatus(): { running: boolean; startedAt: string | null; finishedAt: string | null; exitCode: number | null; lines: readonly string[] };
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
  const run = { running: false, startedAt: null as string | null, finishedAt: null as string | null, exitCode: null as number | null, lines: [] as string[] };
  let running: Promise<void> | null = null;
  type Usage = { at: Date; snapshots: Record<string, QuotaSnapshot>; problems: string[] };
  let usage: Usage | null = null;
  let usageInFlight: Promise<Usage> | null = null;
  type Checks = Awaited<ReturnType<typeof computeChecks>>;
  let checks: { at: Date; value: Checks } | null = null;
  let checksInFlight: Promise<Checks> | null = null;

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
        if (path === "/api/deploy") return json(200, dashboard.deployStatus());
      } else if (req.method === "POST") {
        const routes: Record<string, (body: Record<string, unknown>) => Promise<DashboardResponse>> = {
          "/api/edit": edit,
          "/api/secret": setSecret,
          "/api/deploy": startDeploy,
        };
        const route = routes[path];
        if (route) return await route(parseBody(req));
      }
      const known = ["/", "/api/stack", "/api/plan", "/api/usage", "/api/deploy", "/api/edit", "/api/secret"].includes(path);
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

  function readStack(): { text: string; version: string; stack: Stack } {
    if (!existsSync(file)) throw new HttpError(404, `${shownFile} not found: run \`freeweave init\` first.`);
    const text = readFileSync(file, "utf8");
    const stack = parseStack(text);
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
      stack = parseStack(text);
      deployOrder(stack);
    } catch (e) {
      return { file: shownFile, version, error: `${e instanceof Error ? e.message : String(e)}\nFix ${shownFile} by hand, then reload.`, deploying: run.running };
    }
    const state = loadState(deps.cwd);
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
      components[name] = {
        layer: spec.layer,
        fields: pickFields(spec, fields[spec.layer]),
        env,
        hidden,
        proxy: spec.layer === "frontend" ? spec.proxy : undefined,
        consumes: spec.layer === "backend" ? spec.consumes : undefined,
        provider: node.provider,
        status: node.status,
        outputs: knownOutputs(spec.layer, node.provider, record?.outputs),
        deployed: record ? { provider: record.provider, resourceId: record.resourceId, outputs: record.outputs, at: record.at } : null,
        warnings: pathWarnings(spec),
      };
    }
    return {
      file: shownFile,
      version,
      project: stack.project,
      usage: stack.usage,
      regionHint: stack.regionHint ?? null,
      preview,
      components,
      topology: { clusters: topology.clusters, nodes: topology.nodes, edges: topology.edges, unplaced: topology.unplaced, summary: topology.summary },
      secrets: secretsView(stack, state),
      schema: {
        layers: LAYERS,
        fields,
        regions: [...new Set(metas.flatMap((m) => m.regions))].sort(),
        providers: Object.fromEntries(metas.map((m) => [m.id, m.displayName])),
      },
      deploying: run.running,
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
    if (spec.layer === "backend" && !spec.repo) check("main", spec.main);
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

  function planView() {
    const { stack } = readStack();
    const state = loadState(deps.cwd);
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
    const state = loadState(deps.cwd);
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
          return { key: q.key, label: quotaLabel(q.key), used: q.used, limit: q.limit, ratio, warn: ratio >= warnAt, resetsAt: q.resetsAt ?? null };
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
    const state = loadState(deps.cwd);
    const { result } = planFor(stack, state);
    const placed = [...new Set(result.placements.map((p) => p.provider))];
    const registered = placed.filter((p) => p in state.accounts);
    const todo: { text: string; command?: string }[] = [];
    const clean = (xs: readonly string[] | undefined) => (xs ?? []).map(scrubSecrets);

    for (const p of placed.filter((x) => !(x in state.accounts))) todo.push({ text: `Register ${p}: the plan puts components there`, command: `freeweave keys add ${p} --setup` });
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
    const userEnv = await resolveUserEnv(stack, baseDir, env, deps.store).catch(() => null);
    for (const [name, source] of userEnv?.sources ?? []) {
      if (!source) todo.push({ text: `Set \${env.${name}}: stack.yaml uses it and it has no value yet (Secrets tab)`, command: `freeweave secrets set ${name}` });
    }
    return {
      takenAt: now().toISOString(),
      todo: todo.map((t) => ({ text: scrubSecrets(t.text), command: t.command ? scrubSecrets(t.command) : null })),
      guards,
      unregisteredBilling,
      lagNote: LAG_NOTE,
      permissions,
      freeTier: { warnings: freeTier.warnings.map((w) => ({ ...w, message: scrubSecrets(w.message) })), assumptions: freeTier.assumptions },
    };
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
    const removed = body.changes.filter((op) => op?.op === "remove").map((op) => String(op.component));
    const state = loadState(deps.cwd);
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
    await storeUserSecret(deps.store, deps.cwd, stack.project, name, value);
    if (next !== null) writeFileSync(file, next);
    return json(200, { ...view(), saved: name });
  }

  async function startDeploy(body: Record<string, unknown>): Promise<DashboardResponse> {
    if (body.confirm !== "deploy") throw new HttpError(400, 'Confirm in the page first (send {"confirm":"deploy"}).');
    if (run.running) throw new HttpError(409, "A deploy is already running.");
    readStack();
    Object.assign(run, { running: true, startedAt: now().toISOString(), finishedAt: null, exitCode: null, lines: [] });
    emit({ type: "reset" });
    const push = (s: string) => {
      for (const line of String(s).split("\n")) {
        const clean = scrubSecrets(line);
        run.lines.push(clean);
        if (run.lines.length > MAX_LOG_LINES) run.lines.shift();
        emit({ type: "line", line: clean });
      }
    };
    push(`$ freeweave up -f ${shownFile} --yes   (from the dashboard)`);
    const up = deps.up ?? upCommand;
    running = (async () => {
      let code = 1;
      try {
        code = await up(["--yes", "-f", file], { adapters: deps.adapters, store: deps.store, cwd: deps.cwd, env, log: push, error: push });
      } catch (e) {
        push(`✗ ${e instanceof Error ? e.message : String(e)}`);
      }
      Object.assign(run, { running: false, finishedAt: now().toISOString(), exitCode: code });
      emit({ type: "done", exitCode: code });
      running = null;
    })();
    return json(202, { started: true, startedAt: run.startedAt });
  }

  return dashboard;
}

// ---------- edit operations → stack.yaml paths ----------

type Op = Record<string, unknown>;

function component(stack: Stack, op: Op): [string, ComponentSpec] {
  const name = op.component;
  if (typeof name !== "string" || !stack.components[name]) throw new HttpError(400, `No component "${String(name)}" in stack.yaml.`);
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
      if (name === ENV_SOURCE) throw new HttpError(400, `"${ENV_SOURCE}" is reserved for \${env.NAME}.`);
      if (stack.components[name]) throw new HttpError(400, `There is already a component "${name}".`);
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

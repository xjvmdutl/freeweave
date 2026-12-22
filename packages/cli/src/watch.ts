import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  computeReadings,
  dedupeAlerts,
  evaluateAlerts,
  evaluateInactivityAlerts,
  parseStack,
  relocationHint,
  toRecords,
  type Alert,
  type ComputeReading,
  type FetchLike,
  type ProviderAdapter,
  type Stack,
  type UsageRecord,
} from "@freeweave/core";
import { findMetricsTarget, pushQuotaMetrics } from "./otlp.js";
import { resolveToken, type SecretStore } from "./secrets.js";
import { loadState, stateDir, type State } from "./state.js";
import { collectSnapshots } from "./status.js";

export interface WatchDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  fetch?: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (s: string) => void;
  error?: (s: string) => void;
  /** Stop the loop after this many ticks (tests). */
  maxTicks?: number;
}

/** Days of readings kept in .freeweave/usage.jsonl. */
const KEEP_DAYS = 35;

const usagePath = (cwd: string) => join(stateDir(cwd), "usage.jsonl");
const alertsPath = (cwd: string) => join(stateDir(cwd), "alerts.json");

/** Recent readings from .freeweave/usage.jsonl (written by watch), for trend forecasts. */
export function readHistory(cwd: string, now: Date): UsageRecord[] {
  const p = usagePath(cwd);
  if (!existsSync(p)) return [];
  const cutoff = now.getTime() - KEEP_DAYS * 86_400_000;
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as UsageRecord)
    .filter((r) => Date.parse(r.at) >= cutoff);
}

function writeHistory(cwd: string, history: UsageRecord[]): void {
  mkdirSync(stateDir(cwd), { recursive: true });
  writeFileSync(usagePath(cwd), history.map((r) => JSON.stringify(r)).join("\n") + (history.length ? "\n" : ""));
}

/** Discord and Slack each want their own field; anything else gets both plus the alerts. */
export function webhookBody(url: string, alerts: readonly Alert[], project: string): unknown {
  const text = [`FreeWeave · ${project}`, ...alerts.map((a) => `• ${a.message}`)].join("\n");
  const host = new URL(url).hostname;
  if (host.endsWith("discord.com") || host.endsWith("discordapp.com")) return { content: text };
  if (host === "hooks.slack.com") return { text };
  return { text, content: text, alerts };
}

const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const pctOf = (r: number) => `${r < 0.1 ? (r * 100).toFixed(1) : Math.round(r * 100)}%`;

/**
 * One line per provider for its compute-time quotas (Cloud Run vCPU-s and GiB-s, Render instance hours), with the
 * month-to-date pace and whether the numbers are measured by the provider or estimated.
 */
export function renderCompute(readings: readonly ComputeReading[], display: (id: string) => string): string[] {
  const byProvider = new Map<string, ComputeReading[]>();
  for (const r of readings) byProvider.set(r.provider, [...(byProvider.get(r.provider) ?? []), r]);
  return [...byProvider.entries()].map(([provider, rs]) => {
    const parts = rs.map((r) => {
      const pace = r.projected === undefined ? "" : `, on pace for ${fmt(r.projected)} this month${r.projected >= r.limit ? " — over the free tier" : ""}`;
      return `${fmt(r.used)} / ${fmt(r.limit)} ${r.unit} (${pctOf(r.ratio)}${pace})`;
    });
    return `  compute · ${display(provider)}: ${parts.join(" · ")} · ${rs[0]!.confidence}`;
  });
}

/**
 * freeweave watch — read free-tier usage on an interval, keep a usage log, and
 * send a heads-up (stdout, plus a Discord/Slack webhook) before a limit runs out.
 */
export async function watchCommand(args: string[], deps: WatchDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const fetchImpl = deps.fetch ?? (globalThis.fetch as unknown as FetchLike);
  // --no-metrics turns off the push to the stack's observability component.
  const noMetrics = args.includes("--no-metrics");
  const { values } = parseArgs({
    args: args.filter((a) => a !== "--no-metrics"),
    options: {
      once: { type: "boolean" },
      health: { type: "boolean" },
      interval: { type: "string", default: "60" },
      webhook: { type: "string" },
      providers: { type: "string" },
      "warn-at": { type: "string" },
      file: { type: "string", short: "f", default: "stack.yaml" },
    },
  });

  const minutes = Number(values.interval);
  if (!Number.isFinite(minutes) || minutes < 5) {
    error("--interval is in minutes and must be at least 5 (provider APIs have rate limits).");
    return 1;
  }
  const stackFile = resolve(deps.cwd, values.file!);
  const stack = existsSync(stackFile) ? parseStack(readFileSync(stackFile, "utf8")) : null;
  const warnAt = values["warn-at"] ? Number(values["warn-at"]) : (stack?.policy.warnAt ?? 0.8);
  const project = stack?.project ?? "freeweave";
  const webhook = values.webhook ?? env.FREEWEAVE_WEBHOOK_URL;

  // Providers: registered ones, plus --providers (CI has no state.json, so look their accounts up).
  const state: State = loadState(deps.cwd);
  const accounts = { ...state.accounts };
  for (const p of (values.providers ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (accounts[p]) continue;
    const adapter = deps.adapters.find((a) => a.meta.id === p);
    const tok = await resolveToken(p, deps.store, env).catch(() => null);
    if (!adapter || !tok || !adapter.implemented.verify) {
      error(`- ${p}: needs an adapter that can verify and a token (FREEWEAVE_${p.toUpperCase()}_TOKEN)`);
      continue;
    }
    try {
      accounts[p] = (await adapter.verify({ provider: p, token: tok.token })).accountId;
    } catch (e) {
      error(`- ${p}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (Object.keys(accounts).length === 0) {
    error("Nothing to watch. Register providers with `freeweave keys add` or pass --providers.");
    return 1;
  }
  const metrics = noMetrics ? null : await findMetricsTarget(stack, state, deps.store, env);
  const display = (id: string) => deps.adapters.find((a) => a.meta.id === id)?.meta.displayName ?? id;

  const tick = async () => {
    const t = now();
    const { snapshots, problems } = await collectSnapshots({ ...state, accounts }, deps.adapters, deps.store, env);
    for (const p of problems) error(`- ${p}`);
    const history = readHistory(deps.cwd, t);
    const alerts = [
      ...evaluateAlerts(snapshots, history, { warnAt, now: t, displayName: display }),
      ...evaluateInactivityAlerts({
        adapters: deps.adapters.map((a) => a.meta),
        resources: state.resources,
        history,
        snapshots,
        now: t,
        displayName: display,
      }),
      ...(values.health && stack ? await probeEndpoints(stack, state, fetchImpl) : []),
    ];
    writeHistory(deps.cwd, [...history, ...toRecords(snapshots)]);

    const sentFile = alertsPath(deps.cwd);
    const prev = existsSync(sentFile) ? (JSON.parse(readFileSync(sentFile, "utf8")) as Record<string, string>) : {};
    const deduped = dedupeAlerts(alerts, prev, t);
    const { sent } = deduped;
    // Point over/forecast alerts at a move the user could plan (never run here).
    const toSend = stack
      ? deduped.toSend.map((a) => {
          const hint = relocationHint(a, {
            stack,
            adapters: deps.adapters.map((x) => x.meta),
            registered: new Set(Object.keys(accounts)),
            resources: state.resources,
            history: state.history,
            now: t,
          });
          return hint ? { ...a, message: `${a.message} — ${hint}` } : a;
        })
      : deduped.toSend;
    writeFileSync(sentFile, JSON.stringify(sent, null, 2) + "\n");

    const readings = Object.values(snapshots).reduce((n, s) => n + s.usages.length, 0);
    log(`${t.toISOString().slice(0, 16).replace("T", " ")} UTC · ${readings} readings · ${alerts.length} alert(s), ${toSend.length} new`);
    for (const line of renderCompute(computeReadings(snapshots, deps.adapters.map((a) => a.meta), t), display)) log(line);
    for (const a of toSend) log(`  ! ${a.message}`);
    if (metrics) {
      try {
        const series = await pushQuotaMetrics(metrics, snapshots, project, t, fetchImpl);
        if (series) log(`  → ${series} series to ${metrics.component} (OTLP)`);
      } catch (e) {
        error(`- metrics to ${metrics.component} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (toSend.length && webhook) {
      try {
        const res = await fetchImpl(webhook, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(webhookBody(webhook, toSend, project)),
        });
        if (!res.ok) error(`- webhook answered ${res.status}`);
      } catch (e) {
        error(`- webhook failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  };

  if (values.once) {
    await tick();
    return 0;
  }
  log(
    `Watching ${Object.keys(accounts).join(", ")} every ${minutes} min${webhook ? " (webhook on)" : ""}${metrics ? ` (metrics to ${metrics.component})` : ""}. Ctrl-C to stop.`,
  );
  for (let i = 0; deps.maxTicks === undefined || i < deps.maxTicks; i++) {
    await tick();
    if (deps.maxTicks !== undefined && i + 1 >= deps.maxTicks) break;
    await sleep(minutes * 60_000);
  }
  return 0;
}

/** Probe deployed public https:// endpoints (non-redirecting) and return alerts for 5xx or unreachable URLs. */
async function probeEndpoints(stack: Stack, state: State, fetchImpl: FetchLike): Promise<Alert[]> {
  const alerts: Alert[] = [];
  for (const [name, rec] of Object.entries(state.resources)) {
    const spec = stack.components[name];
    if (!spec || (spec.layer !== "frontend" && spec.layer !== "backend")) continue;
    if (spec.layer === "backend" && spec.ingress === "internal") continue;
    const url = (spec.domain ? `https://${spec.domain}` : undefined) ?? rec.outputs.url;
    if (!url || !url.startsWith("https://")) continue;
    try {
      const res = await fetchImpl(url, { method: "GET", headers: {} });
      if (res.status >= 500) {
        alerts.push({
          id: `${rec.provider}:${name}:down`,
          kind: "over",
          provider: rec.provider,
          message: `${name} (${url}) returned HTTP ${res.status}.`,
        });
      }
    } catch (e) {
      alerts.push({
        id: `${rec.provider}:${name}:down`,
        kind: "over",
        provider: rec.provider,
        message: `${name} (${url}) is unreachable: ${e instanceof Error ? e.message : String(e)}.`,
      });
    }
  }
  return alerts;
}

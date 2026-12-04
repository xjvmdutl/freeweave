import { forecastExhaustion, type UsageSample } from "./forecast.js";
import type { QuotaSnapshot } from "./types.js";

/** One recorded reading of one quota. */
export interface UsageRecord {
  at: string;
  provider: string;
  key: string;
  used: number;
  limit: number;
  resetsAt?: string;
}

export type AlertKind = "over" | "warn" | "forecast" | "note";

export interface Alert {
  /** Stable id for de-duplication, e.g. "cloudflare:workerRequests:warn". */
  id: string;
  kind: AlertKind;
  provider: string;
  key?: string;
  message: string;
}

/** Days of history a forecast looks at for quotas that never reset (storage). */
const NO_RESET_WINDOW_DAYS = 7;

const pct = (r: number) => `${Math.round(r * 100)}%`;
const num = (n: number) => (Number.isInteger(n) ? n.toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 2 }));
const utc = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** Flatten snapshots into records to append to the usage log. */
export function toRecords(snapshots: Readonly<Record<string, QuotaSnapshot>>): UsageRecord[] {
  return Object.values(snapshots).flatMap((s) =>
    s.usages.map((u) => ({ at: s.takenAt, provider: s.provider, key: u.key, used: u.used, limit: u.limit, ...(u.resetsAt ? { resetsAt: u.resetsAt } : {}) })),
  );
}

/**
 * What deserves a heads-up now: a quota at or over the warning line, or one whose
 * trend runs out before it resets. Pure — the caller de-duplicates and sends.
 */
export function evaluateAlerts(
  snapshots: Readonly<Record<string, QuotaSnapshot>>,
  history: readonly UsageRecord[],
  opts: { warnAt: number; now: Date; displayName?: (provider: string) => string },
): Alert[] {
  const name = opts.displayName ?? ((p: string) => p);
  const alerts: Alert[] = [];

  for (const snap of Object.values(snapshots)) {
    for (const u of snap.usages) {
      if (u.limit <= 0) continue;
      const ratio = u.used / u.limit;
      const label = `${name(snap.provider)} · ${u.key}`;
      const base = `${snap.provider}:${u.key}`;
      const amount = `${num(u.used)} / ${num(u.limit)}`;

      if (ratio >= 1) {
        alerts.push({ id: `${base}:over`, kind: "over", provider: snap.provider, key: u.key, message: `${label} is at its free-tier limit (${amount}).` });
        continue;
      }
      if (ratio >= opts.warnAt) {
        alerts.push({ id: `${base}:warn`, kind: "warn", provider: snap.provider, key: u.key, message: `${label} is at ${pct(ratio)} (${amount}).` });
        continue;
      }

      // Same period only: samples from before the last reset would bend the trend.
      const windowStart = u.resetsAt ? undefined : opts.now.getTime() - NO_RESET_WINDOW_DAYS * 86_400_000;
      const samples: UsageSample[] = history
        .filter((h) => h.provider === snap.provider && h.key === u.key)
        .filter((h) => (u.resetsAt ? h.resetsAt === u.resetsAt : Date.parse(h.at) >= windowStart!))
        .map((h) => ({ at: h.at, used: h.used }));
      samples.push({ at: snap.takenAt, used: u.used });
      const f = forecastExhaustion(samples, u.limit, u.resetsAt);
      if (f.exhaustsAt && f.exhaustsBeforeReset) {
        const until = u.resetsAt ? `, before the ${utc(u.resetsAt)} reset` : "";
        alerts.push({
          id: `${base}:forecast`,
          kind: "forecast",
          provider: snap.provider,
          key: u.key,
          message: `${label} is at ${pct(ratio)} and on track to run out around ${utc(f.exhaustsAt)}${until}.`,
        });
      }
    }
    for (const w of snap.warnings ?? []) {
      alerts.push({ id: `${snap.provider}:note:${w}`, kind: "note", provider: snap.provider, message: `${name(snap.provider)} · ${w}` });
    }
  }
  return alerts;
}

/** Drop alerts sent within `quietHours`; returns what to send and the updated sent-at map. */
export function dedupeAlerts(
  alerts: readonly Alert[],
  sent: Readonly<Record<string, string>>,
  now: Date,
  quietHours = 6,
): { toSend: Alert[]; sent: Record<string, string> } {
  const next: Record<string, string> = {};
  const cutoff = now.getTime() - quietHours * 3_600_000;
  // Keep only entries still inside the quiet window, so a cleared alert can fire again later.
  for (const [id, at] of Object.entries(sent)) if (Date.parse(at) >= cutoff) next[id] = at;
  const toSend = alerts.filter((a) => !(a.id in next));
  for (const a of toSend) next[a.id] = now.toISOString();
  return { toSend, sent: next };
}

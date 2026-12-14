import type { Stack } from "./stack.js";
import type { AdapterMeta, FreeTierBehavior, Layer, QuotaSnapshot } from "./types.js";

/** How long one scheduled call runs when `schedules[].expectedSeconds` is not set. */
export const ASSUMED_CALL_SECONDS = 1;
/** How long the app takes to start when `expectedStartSeconds` is not set. */
export const ASSUMED_START_SECONDS = 10;
/** An average month. */
const DAYS_PER_MONTH = 365 / 12;
/** Cron runs are counted over this (non-leap) year, in UTC, and averaged per month. */
const REFERENCE_YEAR = 2025;
const YEAR_MINUTES = 365 * 24 * 60;

export interface FreeTierWarning {
  component: string;
  provider: string;
  kind: "cold-start" | "cpu-throttled" | "wake-ups" | "paused";
  message: string;
}

export interface FreeTierReport {
  warnings: FreeTierWarning[];
  /** The assumptions behind the numbers in `warnings`, to print with them. */
  assumptions: string[];
}

/** The behaviour an adapter declares for a layer, if any. */
export function freeTierBehaviorOf(meta: AdapterMeta, layer: Layer): FreeTierBehavior | undefined {
  return (Array.isArray(meta.freeTier) ? meta.freeTier : []).find((b) => !b.layers || b.layers.includes(layer));
}

const num = (n: number) => Math.round(n).toLocaleString("en-US");
const share = (used: number, limit: number) => {
  const p = (used / limit) * 100;
  return `${p < 10 ? p.toFixed(1) : Math.round(p)}%`;
};
const secs = (s: number) => (s < 1 ? `${s} s` : `${num(s)} s`);
const mins = (m: number) => (m >= 60 && m % 60 === 0 ? `${m / 60} h` : `${m} min`);

/**
 * What the free plan does to each placed component at run time: cold starts after idle, CPU throttled outside
 * requests, what scheduled wake-ups cost in free-tier units, pauses after long idle. Pure: computed from the stack
 * and the adapters' declared `freeTier` behaviour, with the assumptions behind every number listed.
 */
export function freeTierWarnings(
  stack: Stack,
  placements: readonly { component: string; provider: string }[],
  adapters: readonly AdapterMeta[],
): FreeTierReport {
  const warnings: FreeTierWarning[] = [];
  const assumptions = new Set<string>();

  for (const { component, provider } of placements) {
    const spec = stack.components[component];
    const meta = adapters.find((a) => a.id === provider);
    if (!spec || !meta) continue;
    const b = freeTierBehaviorOf(meta, spec.layer);
    if (!b) continue;
    const add = (kind: FreeTierWarning["kind"], message: string) => warnings.push({ component, provider, kind, message });
    const backend = spec.layer === "backend" ? spec : null;
    const startSeconds = backend?.expectedStartSeconds ?? ASSUMED_START_SECONDS;
    const startNote = () => {
      if (backend?.expectedStartSeconds !== undefined) return `~${secs(startSeconds)}, expectedStartSeconds`;
      assumptions.add(`the app starts in ${ASSUMED_START_SECONDS} s (set expectedStartSeconds on the backend)`);
      return `~${secs(startSeconds)} assumed`;
    };

    const traffic = spec.layer === "database" ? "connections" : "requests";
    if (b.idleStopMinutes !== undefined) {
      const first = spec.layer === "database" ? "the next connection" : "the next request";
      let wait: string;
      if (b.wakeSeconds !== undefined) {
        wait = `waits about ${secs(b.wakeSeconds)} while it wakes (${meta.displayName}'s figure)${b.appStartOnWake ? ", longer if the app is slow to start" : ""}`;
      } else if (b.appStartOnWake) {
        wait = `waits for a cold start, the app's own start time included (${startNote()})`;
      } else {
        wait = "waits while it wakes, so keep connect timeouts and retries generous";
      }
      add("cold-start", `scales to zero: after about ${mins(b.idleStopMinutes)} without ${traffic} it stops, and ${first} ${wait}.`);
    }

    if (b.cpuOnlyDuringRequests) {
      add(
        "cpu-throttled",
        "CPU is only allocated while a request is served: startup runners (CommandLineRunner, init scripts), background " +
          "threads and in-process schedulers (@Scheduled, node-cron) crawl or stop between requests, so a readiness check " +
          "that waits on them can stay down while liveness is up." +
          (backend && backend.schedules.length === 0 ? " Move timed jobs to `schedules`." : ""),
      );
    }

    if (backend && backend.schedules.length > 0 && b.instance) {
      const cost = wakeUpCost(backend.schedules, b, startSeconds);
      if (cost) {
        if (backend.schedules.some((s) => s.expectedSeconds === undefined)) {
          assumptions.add(`a scheduled call runs ${ASSUMED_CALL_SECONDS} s (set schedules[].expectedSeconds)`);
        }
        if (cost.coldWakes > 0 && b.appStartOnWake) startNote();
        const i = b.instance;
        const billing = i.billed === "requests" ? "billed only while starting or serving" : "billed while running, idle time included";
        assumptions.add(`${meta.displayName} instance: ${i.vcpu} vCPU, ${i.memoryGiB} GiB, ${billing}`);
        assumptions.add("cron runs counted over a year in UTC, averaged to a month of 30.4 days");
        const parts: string[] = [];
        const quota = (key: string | undefined, used: number, unit: string) => {
          const q = key ? meta.quotas.find((x) => x.key === key) : undefined;
          parts.push(q && q.limit > 0 ? `${num(used)} ${unit} (${share(used, q.limit)} of the ${num(q.limit)} free)` : `${num(used)} ${unit}`);
        };
        if (i.quotaKeys.vcpuSeconds) quota(i.quotaKeys.vcpuSeconds, cost.vcpuSeconds, "vCPU-s");
        if (i.quotaKeys.gibSeconds) quota(i.quotaKeys.gibSeconds, cost.gibSeconds, "GiB-s");
        if (i.quotaKeys.instanceHours) quota(i.quotaKeys.instanceHours, cost.instanceHours, "instance hours");
        const cold =
          b.idleStopMinutes === undefined
            ? ""
            : cost.coldWakes === 0
              ? `; calls come within ${mins(b.idleStopMinutes)} of each other, so it stays warm`
              : `; ${num(cost.coldWakes)} of them come over ${mins(b.idleStopMinutes)} after the last call and start it cold${b.appStartOnWake && i.billed === "requests" ? ", billing the start too" : ""}`;
        add("wake-ups", `schedules wake it about ${num(cost.runs)} times a month: ≈ ${parts.join(" and ")}, before any real traffic${cold}.`);
      } else {
        add("wake-ups", "schedules wake it on a cron that could not be read, so their cost is not estimated.");
      }
    }

    if (b.pausedAfterIdleDays !== undefined) {
      add("paused", `paused after ${b.pausedAfterIdleDays} days without ${traffic}; it stays down until someone resumes it in ${meta.displayName}.`);
    }
  }

  return { warnings, assumptions: [...assumptions] };
}

export interface WakeUpCost {
  /** Scheduled calls a month, every schedule counted. */
  runs: number;
  /** Calls that find the instance stopped (more than idleStopMinutes since the last call). */
  coldWakes: number;
  vcpuSeconds: number;
  gibSeconds: number;
  instanceHours: number;
}

/** What a backend's schedules cost a month on an instance shaped as `behavior.instance`. null when a cron can't be read. */
export function wakeUpCost(
  schedules: readonly { cron: string; expectedSeconds?: number }[],
  behavior: FreeTierBehavior,
  startSeconds: number,
): WakeUpCost | null {
  const instance = behavior.instance;
  if (!instance) return null;
  const crons = schedules.map((s) => parseCron(s.cron));
  if (crons.some((c) => c === null)) return null;
  const idle = behavior.idleStopMinutes ?? Infinity;
  const scale = DAYS_PER_MONTH / 365;

  let callSeconds = 0;
  let runs = 0;
  for (const [i, s] of schedules.entries()) {
    const n = countRuns([crons[i]!], idle).runs;
    runs += n;
    callSeconds += n * (s.expectedSeconds ?? ASSUMED_CALL_SECONDS);
  }
  // Wake-ups are what all schedules together do to one instance.
  const merged = countRuns(crons as Cron[], idle);
  const coldWakes = merged.coldWakes;
  const startBilled = behavior.appStartOnWake ? coldWakes * startSeconds : 0;
  const busySeconds = callSeconds + startBilled;
  // Uptime billing: after each call the instance stays up until the next one or until it stops for idle.
  const upSeconds = merged.upMinutes * 60 + startBilled;
  const billedSeconds = instance.billed === "requests" ? busySeconds : Math.max(busySeconds, upSeconds);
  return {
    runs: runs * scale,
    coldWakes: coldWakes * scale,
    vcpuSeconds: billedSeconds * instance.vcpu * scale,
    gibSeconds: billedSeconds * instance.memoryGiB * scale,
    instanceHours: (billedSeconds / 3600) * scale,
  };
}

interface Cron {
  minutes: number[];
  hours: number[];
  dom: Set<number>;
  months: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

function parseField(field: string, min: number, max: number, names?: string[], nameBase = 0): number[] | null {
  const value = (s: string): number | null => {
    const i = names?.indexOf(s.toUpperCase()) ?? -1;
    if (i >= 0) return i + nameBase;
    return /^\d+$/.test(s) ? Number(s) : null;
  };
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const m = /^(\*|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (step < 1) return null;
    let lo: number;
    let hi: number;
    if (m[1] === "*") {
      lo = min;
      hi = max;
    } else {
      const [a, b] = m[1]!.split("-");
      const va = value(a!);
      const vb = b === undefined ? (m[2] === undefined ? va : max) : value(b);
      if (va === null || vb === null) return null;
      lo = va;
      hi = vb;
    }
    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

/** A five-field unix cron (names like MON and JAN allowed), or null when it can't be read. */
export function parseCron(cron: string): Cron | null {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const minutes = parseField(f[0]!, 0, 59);
  const hours = parseField(f[1]!, 0, 23);
  const dom = parseField(f[2]!, 1, 31);
  const months = parseField(f[3]!, 1, 12, MONTH_NAMES, 1);
  const dowRaw = parseField(f[4]!, 0, 7, DAY_NAMES);
  if (!minutes || !hours || !dom || !months || !dowRaw) return null;
  return {
    minutes,
    hours,
    dom: new Set(dom),
    months: new Set(months),
    dow: new Set(dowRaw.map((d) => d % 7)),
    domAny: f[2]!.startsWith("*"),
    dowAny: f[4]!.startsWith("*"),
  };
}

/**
 * Runs of these crons (merged) over the reference year: how many, how many come more than `idleMinutes` after
 * the previous one (a cold start), and the minutes an instance stays up if it stops `idleMinutes` after a call.
 */
function countRuns(crons: readonly Cron[], idleMinutes: number): { runs: number; coldWakes: number; upMinutes: number } {
  const times: number[] = [];
  const start = Date.UTC(REFERENCE_YEAR, 0, 1);
  for (let day = 0; day < 365; day++) {
    const d = new Date(start + day * 86_400_000);
    const month = d.getUTCMonth() + 1;
    const date = d.getUTCDate();
    const weekday = d.getUTCDay();
    const minutesToday = new Set<number>();
    for (const c of crons) {
      if (!c.months.has(month)) continue;
      // Vixie cron: when both day fields are restricted, either one matching is enough.
      const dayOk = c.domAny || c.dowAny ? c.dom.has(date) && c.dow.has(weekday) : c.dom.has(date) || c.dow.has(weekday);
      if (!dayOk) continue;
      for (const h of c.hours) for (const m of c.minutes) minutesToday.add(h * 60 + m);
    }
    for (const m of [...minutesToday].sort((a, b) => a - b)) times.push(day * 1440 + m);
  }
  if (times.length === 0) return { runs: 0, coldWakes: 0, upMinutes: 0 };
  let coldWakes = 0;
  let upMinutes = 0;
  for (let i = 0; i < times.length; i++) {
    // The year repeats: the first run follows the last one.
    const gapBefore = i === 0 ? times[0]! + YEAR_MINUTES - times.at(-1)! : times[i]! - times[i - 1]!;
    const gapAfter = i === times.length - 1 ? times[0]! + YEAR_MINUTES - times[i]! : times[i + 1]! - times[i]!;
    if (gapBefore > idleMinutes) coldWakes++;
    upMinutes += Math.min(gapAfter, idleMinutes);
  }
  return { runs: times.length, coldWakes, upMinutes };
}

export interface ComputeReading {
  provider: string;
  key: string;
  unit: string;
  used: number;
  limit: number;
  /** used / limit. */
  ratio: number;
  /** Month-to-date usage extrapolated to the reset, once a day of the month has passed. */
  projected?: number;
  confidence: QuotaSnapshot["confidence"];
}

/**
 * The compute-time quotas (vCPU-seconds, GiB-seconds, instance hours) that adapters name in `freeTier`, read from
 * the latest snapshots, with a straight-line projection to the end of the month. Pure.
 */
export function computeReadings(
  snapshots: Readonly<Record<string, QuotaSnapshot>>,
  adapters: readonly AdapterMeta[],
  now: Date,
): ComputeReading[] {
  const out: ComputeReading[] = [];
  for (const meta of adapters) {
    const snap = snapshots[meta.id];
    if (!snap) continue;
    const keys = new Set<string>();
    for (const b of Array.isArray(meta.freeTier) ? meta.freeTier : []) {
      for (const k of Object.values(b.instance?.quotaKeys ?? {})) if (k) keys.add(k);
    }
    for (const key of keys) {
      const u = snap.usages.find((x) => x.key === key);
      const q = meta.quotas.find((x) => x.key === key);
      if (!u || u.limit <= 0) continue;
      const reading: ComputeReading = {
        provider: meta.id,
        key,
        unit: q?.unit ?? key,
        used: u.used,
        limit: u.limit,
        ratio: u.used / u.limit,
        confidence: snap.confidence,
      };
      if (q?.period === "month" && u.resetsAt) {
        const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
        const elapsed = now.getTime() - monthStart;
        const total = Date.parse(u.resetsAt) - monthStart;
        if (elapsed >= 86_400_000 && total > elapsed) reading.projected = (u.used * total) / elapsed;
      }
      out.push(reading);
    }
  }
  return out;
}

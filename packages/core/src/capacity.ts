import type { UsageRecord } from "./alerts.js";
import { commercialCheck } from "./compliance.js";
import { forecastExhaustion, type UsageSample } from "./forecast.js";
import type { Placement } from "./planner.js";
import { expectedUsageOf, type Stack } from "./stack.js";
import type { AdapterMeta, Layer, QuotaSnapshot } from "./types.js";

export type UsageSource = "live" | "estimated" | "expected" | "declared";

export interface Bottleneck {
  component: string;
  layer: Layer;
  provider: string;
  providerName: string;
  quotaKey: string;
  unit: string;
  period: "day" | "month" | "none";
  used: number;
  limit: number;
  remaining: number;
  /** used / limit (0..∞). */
  ratio: number;
  /** How many times current usage fits in the free tier (limit / used), or null when used === 0. */
  growthMultiple: number | null;
  source: UsageSource;
  /** True when `--live` was requested but live usage could not be read for this quota. */
  usageUnavailable?: boolean;
  /** ISO timestamp when linear trend hits the limit, if known from watch history. */
  exhaustsAt?: string;
  exhaustsBeforeReset?: boolean;
  /** Registered alternative provider from the plan, if any. */
  relocateTo?: string;
  /** Unregistered eligible providers that could also host this component within stack terms. */
  otherProviders: string[];
  /** Official limits/pricing page from adapter metadata, for comparing a single-component upgrade. */
  limitsUrl?: string;
}

export interface CapacityReport {
  /** Every placed component's applicable quotas, tightest first. */
  bottlenecks: Bottleneck[];
  /** The single tightest active wall (highest ratio with used > 0), or null when no usage is known. */
  firstWall: Bottleneck | null;
  /** Plain-language notes about where the numbers came from. */
  assumptions: string[];
}

export interface CapacityInput {
  stack: Stack;
  placements: readonly Placement[];
  adapters: readonly AdapterMeta[];
  snapshots?: Readonly<Record<string, QuotaSnapshot>>;
  /** True when the caller asked for live usage (`--live`). */
  live?: boolean;
  /** Providers whose live usage could not be read. */
  failedSnapshots?: ReadonlySet<string>;
  history?: readonly UsageRecord[];
  now?: Date;
}

const NO_RESET_WINDOW_DAYS = 7;

function eligibleOtherProviders(
  stack: Stack,
  component: string,
  currentProvider: string,
  adapters: readonly AdapterMeta[],
  alreadyListed: ReadonlySet<string>,
): string[] {
  const spec = stack.components[component];
  if (!spec) return [];
  const out: string[] = [];
  for (const a of adapters) {
    if (a.id === currentProvider || alreadyListed.has(a.id)) continue;
    if (!a.layers.includes(spec.layer)) continue;
    if (spec.layer === "backend" && a.runtimes && !a.runtimes.includes(spec.runtime)) continue;
    if (spec.layer === "database" && a.engines && !a.engines.includes(spec.engine)) continue;
    if (commercialCheck(a, stack.usage)) continue;
    out.push(a.id);
  }
  return out;
}

/**
 * Rank every placed component's free-tier quotas from tightest to loosest and identify the first wall
 * the stack will hit, how much growth headroom remains, and concrete next steps (relocate vs upgrade).
 * Pure and deterministic.
 */
export function analyzeCapacity(input: CapacityInput): CapacityReport {
  const { stack, placements, adapters } = input;
  const snapshots = input.snapshots ?? {};
  const history = input.history ?? [];
  const now = input.now ?? new Date();
  const byId = new Map(adapters.map((a) => [a.id, a]));
  const bottlenecks: Bottleneck[] = [];
  let hasLive = false;
  let hasEstimated = false;
  let hasExpected = false;
  const unavailableProviders = new Set<string>();

  for (const p of placements) {
    const adapter = byId.get(p.provider);
    const spec = stack.components[p.component];
    if (!adapter || !spec) continue;
    const snap = snapshots[p.provider];
    const expected = expectedUsageOf(spec);
    const altIds = new Set(p.alternatives.map((a) => a.provider));
    const relocateTo = p.alternatives[0]?.provider;
    const otherProviders = eligibleOtherProviders(stack, p.component, p.provider, adapters, altIds);
    const layerAccountQuotas = adapter.quotas.filter((q) => q.scope !== "resource" && q.limit > 0 && (!q.layers || q.layers.includes(p.layer)));
    const providerLiveMissing =
      Boolean(input.live) &&
      ((input.failedSnapshots?.has(p.provider) ?? false) ||
        (snap !== undefined && (snap.warnings?.length ?? 0) > 0 && !layerAccountQuotas.some((q) => snap.usages.some((u) => u.key === q.key))));

    for (const q of adapter.quotas) {
      if (q.layers && !q.layers.includes(p.layer)) continue;
      if (q.limit <= 0) continue;

      const live = snap?.usages.find((u) => u.key === q.key);
      let used = 0;
      let limit = q.limit;
      let source: UsageSource = "declared";
      let usageUnavailable = false;

      if (live) {
        used = live.used;
        limit = live.limit > 0 ? live.limit : q.limit;
        source = snap!.confidence === "estimated" ? "estimated" : "live";
        if (source === "estimated") hasEstimated = true;
        else hasLive = true;
      } else if (expected[q.key] !== undefined) {
        used = expected[q.key]!;
        source = "expected";
        hasExpected = true;
      } else if (providerLiveMissing) {
        usageUnavailable = true;
        unavailableProviders.add(adapter.displayName);
      }

      const ratio = limit > 0 ? used / limit : 0;
      const remaining = Math.max(0, limit - used);
      const growthMultiple = used > 0 && limit > 0 ? limit / used : null;

      let exhaustsAt: string | undefined;
      let exhaustsBeforeReset: boolean | undefined;
      if (live && snap && history.length > 0) {
        const windowStart = live.resetsAt ? undefined : now.getTime() - NO_RESET_WINDOW_DAYS * 86_400_000;
        const samples: UsageSample[] = history
          .filter((h) => h.provider === p.provider && h.key === q.key)
          .filter((h) => (live.resetsAt ? h.resetsAt === live.resetsAt : Date.parse(h.at) >= windowStart!))
          .map((h) => ({ at: h.at, used: h.used }));
        samples.push({ at: snap.takenAt, used: live.used });
        const f = forecastExhaustion(samples, limit, live.resetsAt);
        if (f.exhaustsAt) {
          exhaustsAt = f.exhaustsAt;
          exhaustsBeforeReset = f.exhaustsBeforeReset;
        }
      }

      bottlenecks.push({
        component: p.component,
        layer: p.layer,
        provider: p.provider,
        providerName: adapter.displayName,
        quotaKey: q.key,
        unit: q.unit,
        period: q.period,
        used,
        limit,
        remaining,
        ratio,
        growthMultiple,
        source,
        ...(usageUnavailable ? { usageUnavailable: true } : {}),
        ...(exhaustsAt ? { exhaustsAt, exhaustsBeforeReset } : {}),
        ...(relocateTo ? { relocateTo } : {}),
        otherProviders,
        limitsUrl: adapter.sources?.limits[0],
      });
    }
  }

  // Tightest ratio first; ties break by whether there is a forecast hitting reset, then component + quota key.
  bottlenecks.sort((a, b) => {
    if (b.ratio !== a.ratio) return b.ratio - a.ratio;
    if (Boolean(b.exhaustsBeforeReset) !== Boolean(a.exhaustsBeforeReset)) return b.exhaustsBeforeReset ? 1 : -1;
    if (a.component !== b.component) return a.component.localeCompare(b.component);
    return a.quotaKey.localeCompare(b.quotaKey);
  });

  const firstWall = bottlenecks.find((b) => b.used > 0) ?? null;

  const assumptions: string[] = [];
  if (hasLive) assumptions.push("Live usage comes from each provider's usage API.");
  if (hasEstimated) assumptions.push("Estimated rows are derived from provider telemetry or running services (no billing API).");
  if (hasExpected) assumptions.push("Expected rows use expectedUsage from stack.yaml.");
  if (!hasLive && !hasEstimated) {
    if (input.live) {
      assumptions.push(
        unavailableProviders.size > 0
          ? "Live usage could not be read; showing declared free-tier caps (remaining headroom is unknown)."
          : "No live usage available for the placed providers; showing declared free-tier caps.",
      );
    } else {
      assumptions.push("Offline mode: showing declared free-tier caps (run `freeweave capacity --live` for real headroom).");
    }
  } else if (unavailableProviders.size > 0) {
    assumptions.push(`Live usage could not be read for ${[...unavailableProviders].join(", ")}; their rows show declared caps, not remaining quota.`);
  }

  return { bottlenecks, firstWall, assumptions };
}

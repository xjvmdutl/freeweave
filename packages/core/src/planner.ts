import { autoRelocationAllowed, commercialCheck, pingPongCheck } from "./compliance.js";
import { expectedUsageOf, type ComponentSpec, type Stack } from "./stack.js";
import type { AdapterMeta, Layer, QuotaSnapshot, RelocationRecord } from "./types.js";
import { dependencies, deployOrder, domainOf } from "./wiring.js";

export interface ScoreBreakdown {
  headroom: number;
  latency: number;
  colocation: number;
  reliability: number;
}

export interface Candidate {
  provider: string;
  score: number;
  breakdown: ScoreBreakdown;
  /** True when live usage could not be read for this provider, so headroom is unverified. */
  usageUnknown?: boolean;
}

export interface Placement {
  component: string;
  layer: Layer;
  provider: string;
  score: number;
  breakdown: ScoreBreakdown;
  /** True when live usage could not be read for this provider, so headroom is unverified. */
  usageUnknown?: boolean;
  /** Other eligible providers, best first. */
  alternatives: Candidate[];
  rejected: { provider: string; reason: string }[];
  warnings: string[];
  /** May `watch` move this component without asking? */
  autoRelocatable: boolean;
}

export interface Unplaced {
  component: string;
  layer: Layer;
  rejected: { provider: string; reason: string }[];
}

export interface PlanResult {
  placements: Placement[];
  unplaced: Unplaced[];
}

export interface PlanInput {
  stack: Stack;
  /** Every adapter FreeWeave knows about. */
  adapters: readonly AdapterMeta[];
  /** Providers the user registered a key for. */
  registered: ReadonlySet<string>;
  /** Latest quota snapshot per provider (missing = assume nothing used yet). */
  snapshots?: Readonly<Record<string, QuotaSnapshot>>;
  /**
   * Providers whose live usage was requested (`--live`) but could not be read.
   * Static/expected overflows still reject, but remaining headroom is treated as unknown rather than 100% free.
   */
  failedSnapshots?: ReadonlySet<string>;
  history?: readonly RelocationRecord[];
  /** Providers to exclude for specific components, e.g. the one being relocated away from. */
  exclude?: Readonly<Record<string, readonly string[]>>;
  /** component → provider it is already deployed on (from state.json). */
  deployed?: Readonly<Record<string, string>>;
  now?: Date;
}

/** Stateful layers are placed first: they are the hardest to move later. */
const LAYER_PRIORITY: Record<Layer, number> = { database: 0, storage: 1, queue: 2, observability: 3, email: 4, backend: 5, frontend: 6 };

const RELIABILITY: Record<AdapterMeta["usageApi"], number> = { official: 1, estimated: 0.6, none: 0.3 };

/**
 * Decide where each component goes. Pure and deterministic: no network,
 * same input → same plan. Hard constraints filter; a weighted score ranks.
 */
export function plan(input: PlanInput): PlanResult {
  const { stack, adapters, registered } = input;
  const now = input.now ?? new Date();
  const snapshots = input.snapshots ?? {};
  const history = input.history ?? [];
  const weights = stack.policy.weights;
  const deps = dependencies(stack);
  const topo = deployOrder(stack);

  const order = Object.keys(stack.components).sort((a, b) => {
    const pa = LAYER_PRIORITY[stack.components[a]!.layer];
    const pb = LAYER_PRIORITY[stack.components[b]!.layer];
    return pa !== pb ? pa - pb : topo.indexOf(a) - topo.indexOf(b);
  });

  // Usage already committed by earlier placements in this same plan, per provider → quota key.
  const planned: Record<string, Record<string, number>> = {};
  const placedOn: Record<string, AdapterMeta> = {};
  const result: PlanResult = { placements: [], unplaced: [] };

  for (const name of order) {
    const spec = stack.components[name]!;
    const expected = expectedUsageOf(spec);
    const rejected: { provider: string; reason: string }[] = [];
    const eligible: { meta: AdapterMeta; candidate: Candidate; minHeadroom: number; usage: Record<string, number>; usageUnknown: boolean }[] = [];

    const pool = spec.pin ? adapters.filter((a) => a.id === spec.pin) : adapters;
    if (spec.pin && pool.length === 0) {
      rejected.push({ provider: spec.pin, reason: "pinned provider has no adapter" });
    }

    for (const meta of pool) {
      const reason =
        capabilityCheck(meta, spec) ??
        (registered.has(meta.id) ? null : "no key registered") ??
        commercialCheck(meta, stack.usage) ??
        ((input.exclude?.[name] ?? []).includes(meta.id) ? "excluded for this run" : null) ??
        consumerCheck(meta, spec, placedOn) ??
        urlQueueCheck(meta, name, spec, stack.components) ??
        pingPongCheck(name, meta.id, history, now);
      if (reason) {
        rejected.push({ provider: meta.id, reason });
        continue;
      }

      const usage = withPerComponent(meta, spec.layer, expected, input.deployed?.[name] === meta.id);
      const { headroom, tightest } = headroomDetail(meta, spec.layer, usage, snapshots[meta.id], planned[meta.id] ?? {});
      if (headroom < 0) {
        rejected.push({ provider: meta.id, reason: `not enough free-tier quota left (${tightest})` });
        continue;
      }

      const layerAccountQuotas = meta.quotas.filter((q) => q.scope !== "resource" && q.limit > 0 && (!q.layers || q.layers.includes(spec.layer)));
      const snap = snapshots[meta.id];
      const noLayerUsage =
        snap !== undefined && (snap.warnings?.length ?? 0) > 0 && !layerAccountQuotas.some((q) => snap.usages.some((u) => u.key === q.key));
      const usageUnknown = layerAccountQuotas.length > 0 && ((!snap && (input.failedSnapshots?.has(meta.id) ?? false)) || noLayerUsage);

      const breakdown: ScoreBreakdown = {
        headroom: usageUnknown ? 0 : headroom,
        latency: latencyOf(meta, stack.regionHint),
        colocation: colocationOf(meta, deps[name] ?? [], placedOn),
        reliability: RELIABILITY[meta.usageApi],
      };
      const score =
        weights.headroom * breakdown.headroom +
        weights.latency * breakdown.latency +
        weights.colocation * breakdown.colocation +
        weights.reliability * breakdown.reliability;
      eligible.push({
        meta,
        candidate: { provider: meta.id, score, breakdown, ...(usageUnknown ? { usageUnknown: true } : {}) },
        minHeadroom: headroom,
        usage,
        usageUnknown,
      });
    }

    if (eligible.length === 0) {
      result.unplaced.push({ component: name, layer: spec.layer, rejected });
      continue;
    }

    // Best score first; ties break by provider id for determinism.
    eligible.sort((a, b) => b.candidate.score - a.candidate.score || a.meta.id.localeCompare(b.meta.id));
    const best = eligible[0]!;

    const warnings: string[] = [];
    if (1 - best.minHeadroom >= stack.policy.warnAt) {
      warnings.push(`${best.meta.displayName} would be at ${Math.round((1 - best.minHeadroom) * 100)}% of a free-tier limit`);
    }
    if (best.usageUnknown) {
      warnings.push(`${best.meta.displayName} live usage could not be read; remaining quota is unknown`);
    }
    if (!best.meta.limitsVerified) {
      warnings.push(`${best.meta.displayName} limits are unverified placeholders`);
    }

    // Commit this placement's expected usage so later components see it.
    const committed = (planned[best.meta.id] ??= {});
    for (const [k, v] of Object.entries(best.usage)) committed[k] = (committed[k] ?? 0) + v;
    placedOn[name] = best.meta;

    result.placements.push({
      component: name,
      layer: spec.layer,
      provider: best.meta.id,
      score: best.candidate.score,
      breakdown: best.candidate.breakdown,
      ...(best.usageUnknown ? { usageUnknown: true } : {}),
      alternatives: eligible.slice(1).map((e) => e.candidate),
      rejected,
      warnings,
      // A queue consumer stays with its queue; Durable Objects keep their data where they are; a custom domain's DNS records point at this provider.
      autoRelocatable:
        stack.policy.autoRelocate === "stateless" &&
        autoRelocationAllowed(best.meta, spec.layer) &&
        !(spec.layer === "backend" && (spec.consumes.length > 0 || spec.durableObjects.length > 0)) &&
        domainOf(spec) === undefined,
    });
  }

  return result;
}

export function capabilityCheck(meta: AdapterMeta, spec: ComponentSpec): string | null {
  if (!meta.layers.includes(spec.layer)) return `does not offer ${spec.layer}`;
  if (spec.layer === "backend" && !(meta.runtimes ?? []).includes(spec.runtime)) {
    return `no ${spec.runtime} runtime`;
  }
  if (spec.layer === "backend" && spec.durableObjects.length > 0 && !meta.durableObjects) return "no Durable Objects";
  // A provider offers scheduled jobs by declaring a `scheduledJobs` quota.
  if (spec.layer === "backend" && spec.schedules.length > 0 && !meta.quotas.some((q) => q.key === "scheduledJobs")) {
    return "no scheduled jobs";
  }
  if (spec.layer === "database" && !(meta.engines ?? []).includes(spec.engine)) {
    return `no ${spec.engine} engine`;
  }
  if (domainOf(spec) && !(meta.customDomains ?? []).includes(spec.layer)) {
    return `no custom domains for a ${spec.layer}`;
  }
  return null;
}

/**
 * A queue pushes its messages to a consumer on its own provider (a Cloudflare queue invokes a
 * Worker), so a backend that consumes a queue goes where that queue went. Queues are placed first.
 */
function consumerCheck(meta: AdapterMeta, spec: ComponentSpec, placedOn: Readonly<Record<string, AdapterMeta>>): string | null {
  if (spec.layer !== "backend") return null;
  for (const q of spec.consumes) {
    const at = placedOn[q];
    if (at && at.id !== meta.id) return `consumes ${q}, which is on ${at.displayName}`;
  }
  return null;
}

/**
 * A queue that delivers to URLs (QStash) has no consumer on its platform, so it can't take a queue
 * that a backend `consumes`: that backend would have nowhere to run.
 */
function urlQueueCheck(meta: AdapterMeta, name: string, spec: ComponentSpec, components: Readonly<Record<string, ComponentSpec>>): string | null {
  if (spec.layer !== "queue" || meta.queueDelivery !== "url") return null;
  const consumer = Object.entries(components).find(([, c]) => c.layer === "backend" && c.consumes.includes(name));
  return consumer
    ? `delivers messages to a URL, so ${consumer[0]} can't consume ${name} with consumes (send to its URL instead)`
    : null;
}

/** Expected usage plus what a new component takes just by existing on this provider. */
export function withPerComponent(meta: AdapterMeta, layer: Layer, expected: Readonly<Record<string, number>>, alreadyHere: boolean): Record<string, number> {
  const usage = { ...expected };
  if (alreadyHere) return usage;
  for (const q of meta.quotas) {
    if (q.perComponent && (!q.layers || q.layers.includes(layer))) usage[q.key] = (usage[q.key] ?? 0) + q.perComponent;
  }
  return usage;
}

/**
 * 1 − the tightest quota's projected usage ratio for this layer, and which quota
 * that is ("activeProjects 3/2"). Negative headroom means the component would not fit.
 */
export function headroomDetail(
  meta: AdapterMeta,
  layer: Layer,
  expected: Readonly<Record<string, number>>,
  snapshot: QuotaSnapshot | undefined,
  alreadyPlanned: Readonly<Record<string, number>>,
): { headroom: number; tightest: string } {
  const quotas = meta.quotas.filter((q) => !q.layers || q.layers.includes(layer));
  let worst = -Infinity;
  let tightest = "";
  const fmt = (n: number) => String(Math.round(n * 100) / 100);
  for (const q of quotas) {
    const own = expected[q.key] ?? 0;
    let ratio: number;
    let label: string;
    if (q.scope === "resource") {
      // Per-resource cap: only this component's own size counts.
      if (q.limit <= 0) continue;
      ratio = own / q.limit;
      label = `${q.key} ${fmt(own)}/${fmt(q.limit)} ${q.unit} per resource`;
    } else {
      const live = snapshot?.usages.find((u) => u.key === q.key);
      const limit = live?.limit ?? q.limit;
      if (limit <= 0) continue;
      const used = (live?.used ?? 0) + (alreadyPlanned[q.key] ?? 0) + own;
      ratio = used / limit;
      label = `${q.key} ${fmt(used)}/${fmt(limit)}`;
    }
    if (ratio > worst) {
      worst = ratio;
      tightest = label;
    }
  }
  return { headroom: 1 - Math.max(0, worst), tightest };
}

/** 1 − the tightest quota's projected usage ratio for this layer. Negative = would not fit. */
export function headroomOf(
  meta: AdapterMeta,
  layer: Layer,
  expected: Readonly<Record<string, number>>,
  snapshot: QuotaSnapshot | undefined,
  alreadyPlanned: Readonly<Record<string, number>>,
): number {
  return headroomDetail(meta, layer, expected, snapshot, alreadyPlanned).headroom;
}

/** 1 for a matching region or a global edge, 0.6 same continent, 0.2 otherwise. */
export function latencyOf(meta: AdapterMeta, regionHint: string | undefined): number {
  if (!regionHint) return 1;
  const continent = (r: string) => r.split("-")[0];
  let best = 0.2;
  for (const r of meta.regions) {
    if (r === "global-edge" || r === regionHint) return 1;
    if (continent(r) === continent(regionHint)) best = 0.6;
  }
  return best;
}

/** Share of this component's dependencies already placed on the same network. */
function colocationOf(meta: AdapterMeta, deps: readonly string[], placedOn: Readonly<Record<string, AdapterMeta>>): number {
  const placed = deps.map((d) => placedOn[d]).filter((m): m is AdapterMeta => m !== undefined);
  if (placed.length === 0) return 0;
  return placed.filter((m) => m.network === meta.network).length / placed.length;
}

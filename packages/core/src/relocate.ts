import type { Alert } from "./alerts.js";
import { commercialCheck, PING_PONG_DAYS, pingPongCheck } from "./compliance.js";
import type { ResourceRecord } from "./executor.js";
import { capabilityCheck, headroomDetail, withPerComponent } from "./planner.js";
import { expectedUsageOf, type Stack } from "./stack.js";
import type { AdapterMeta, Layer, ProviderAdapter, QuotaSnapshot, RelocationRecord } from "./types.js";
import { dependencies, deployOrder, domainOf } from "./wiring.js";

/** Why a relocation cannot start. One code per guard in the relocate design. */
export type RelocationGuard =
  | "unknown-component"
  | "not-deployed"
  | "same-provider"
  | "in-progress"
  | "pinned"
  | "no-adapter"
  | "capability"
  | "unsupported"
  | "no-key"
  | "commercial"
  | "ping-pong"
  | "quota"
  | "data";

export type RelocationStep = "create" | "copy" | "verify" | "switch" | "finish";

export interface RelocationPlan {
  component: string;
  layer?: Layer;
  from?: string;
  to: string;
  /** True when no guard blocks the move. */
  ok: boolean;
  blockers: { guard: RelocationGuard; reason: string }[];
  warnings: string[];
  steps: { step: RelocationStep; description: string }[];
  /** Components that read this one's outputs, in deploy order: redeployed at the switch. */
  redeploy: string[];
  /** confirm = a yes/no; type-name = the component name typed (stateful data moves). */
  approval: "confirm" | "type-name";
}

export interface RelocationPlanInput {
  stack: Stack;
  component: string;
  to: string;
  adapters: readonly Pick<ProviderAdapter, "meta" | "implemented">[];
  /** Providers with a registered key (one account each). */
  registered: ReadonlySet<string>;
  /** What `up` deployed (state.json). */
  resources: Readonly<Record<string, ResourceRecord>>;
  /** Live usage of the target provider, when known. */
  snapshots?: Readonly<Record<string, QuotaSnapshot>>;
  /** Target providers whose live usage lookup failed (distinguished from `--offline`). */
  failedSnapshots?: ReadonlySet<string>;
  history?: readonly RelocationRecord[];
  /** Components with a relocation already under way. */
  inProgress?: readonly string[];
  now?: Date;
}

const STATEFUL: ReadonlySet<Layer> = new Set(["database", "storage", "queue", "observability", "email"]);

/**
 * Plan moving one deployed component to another provider. Pure: no network, no
 * changes. Every guard is checked so the user sees all blockers at once.
 */
export function planRelocation(input: RelocationPlanInput): RelocationPlan {
  const { stack, component, to } = input;
  const now = input.now ?? new Date();
  const blockers: RelocationPlan["blockers"] = [];
  const warnings: string[] = [];
  const block = (guard: RelocationGuard, reason: string) => blockers.push({ guard, reason });

  const spec = stack.components[component];
  const record = input.resources[component];
  const base = { component, to, warnings, redeploy: [] as string[], steps: [] as RelocationPlan["steps"] };
  if (!spec) {
    block("unknown-component", `${component} is not in stack.yaml`);
    return { ...base, ok: false, blockers, approval: "confirm" };
  }
  const layer = spec.layer;
  const stateful = STATEFUL.has(layer);
  const approval = stateful ? "type-name" : "confirm";
  if (!record) {
    block("not-deployed", `${component} is not deployed yet; \`freeweave up\` places it`);
    return { ...base, layer, ok: false, blockers, approval };
  }
  const from = record.provider;

  if (from === to) block("same-provider", `${component} is already on ${to}`);
  if (input.inProgress?.includes(component)) {
    block("in-progress", `a relocation of ${component} is under way; use --resume, --rollback or --finish`);
  }
  if (spec.pin && spec.pin !== to) block("pinned", `${component} is pinned to ${spec.pin} in stack.yaml`);

  const target = input.adapters.find((a) => a.meta.id === to);
  const meta: AdapterMeta | undefined = target?.meta;
  if (!target || !meta) {
    block("no-adapter", `no adapter for "${to}"`);
  } else {
    const capability = capabilityCheck(meta, spec);
    if (capability) block("capability", `${meta.displayName} ${capability}`);
    else if (!target.implemented.deploy.includes(layer)) block("unsupported", `${meta.displayName} cannot deploy ${layer} yet`);

    if (spec.layer === "backend") {
      for (const q of spec.consumes) {
        const at = input.resources[q]?.provider;
        if (at && at !== to) block("capability", `${component} consumes ${q} on ${at}; a consumer runs on its queue's provider`);
      }
    }

    if (!input.registered.has(to)) block("no-key", `no ${meta.displayName} key registered (\`freeweave keys add ${to}\`)`);
    const commercial = commercialCheck(meta, stack.usage);
    if (commercial) block("commercial", commercial);
    const pingPong = pingPongCheck(component, to, input.history ?? [], now);
    if (pingPong) block("ping-pong", `${component} ${pingPong}`);

    if (!capability) {
      const usage = withPerComponent(meta, layer, expectedUsageOf(spec), false);
      const { headroom, tightest } = headroomDetail(meta, layer, usage, input.snapshots?.[to], {});
      if (headroom < 0) block("quota", `not enough ${meta.displayName} free-tier quota left (${tightest})`);
      else if (1 - headroom >= stack.policy.warnAt) {
        warnings.push(`${meta.displayName} would be at ${Math.round((1 - headroom) * 100)}% of a free-tier limit`);
      }
      if (!input.snapshots?.[to]) {
        warnings.push(
          input.failedSnapshots?.has(to)
            ? `${meta.displayName} live usage could not be checked; remaining quota is unknown`
            : `${meta.displayName} usage not checked (run without --offline)`,
        );
      } else if (input.failedSnapshots?.has(to)) {
        warnings.push(`${meta.displayName} live usage could not be checked; remaining quota is unknown`);
      }
    }
  }

  // Data moves supported in v1: Postgres to Postgres only.
  if (layer === "storage") block("data", "moving storage objects is not supported yet (planned for v2)");
  if (layer === "queue") block("data", "moving a queue is not supported: messages not yet delivered would be lost");
  if (spec.layer === "backend" && spec.durableObjects.length > 0) {
    block("data", "moving Durable Objects is not supported: their stored data stays behind");
  }
  if (layer === "observability") block("data", "moving an observability stack is not supported: its logs, metrics and traces stay behind");
  if (layer === "email") block("data", "moving an email provider is not supported: each provider has its own API and sender DNS records");
  if (layer === "database" && spec.engine !== "postgres") block("data", `moving ${spec.engine} data is not supported`);

  const source = input.adapters.find((a) => a.meta.id === from);
  if (!source?.implemented.deploy.includes(layer)) {
    warnings.push(`${source?.meta.displayName ?? from} cannot delete ${layer}; --finish will leave the old resource for you to remove`);
  }

  // Direct dependents read this component's outputs and need them again after the move.
  const deps = dependencies(stack);
  const redeploy = deployOrder(stack).filter((name) => deps[name]!.includes(component));
  const notDeployed = redeploy.filter((name) => !input.resources[name]);
  if (notDeployed.length) warnings.push(`${notDeployed.join(", ")} not deployed yet; \`up\` will wire ${notDeployed.length > 1 ? "them" : "it"} later`);
  const rewire = redeploy.filter((name) => input.resources[name]);

  const toName = meta?.displayName ?? to;
  const fromName = source?.meta.displayName ?? from;
  const steps: RelocationPlan["steps"] = [{ step: "create", description: `create ${component} on ${toName} (${from} stays untouched)` }];
  if (layer === "database") {
    steps.push({
      step: "copy",
      description: `make ${fromName} read-only, copy with pg_dump → pg_restore, compare row counts per table`,
    });
    if (from === "supabase") {
      warnings.push("only the public schema is copied; Supabase auth/storage schemas have no equivalent elsewhere");
    }
  } else {
    steps.push({ step: "verify", description: `check the new ${layer === "frontend" ? "site" : "Worker"} answers at its url` });
  }
  const domain = domainOf(spec);
  if (domain) {
    steps.push({
      step: "switch",
      description: `attach ${domain} on ${toName}, stage verification TXT records, then cut over DNS once healthy`,
    });
  }
  steps.push({
    step: "switch",
    description: rewire.length ? `redeploy ${rewire.join(", ")} with the new outputs` : "record the new outputs (nothing reads them yet)",
  });
  steps.push({ step: "finish", description: `--finish: delete it on ${fromName} and start the ${PING_PONG_DAYS}-day no-return window` });

  return { component, layer, from, to, ok: blockers.length === 0, blockers, warnings, steps, redeploy: rewire, approval };
}

export interface HintContext {
  stack: Stack;
  adapters: readonly AdapterMeta[];
  registered: ReadonlySet<string>;
  resources: Readonly<Record<string, ResourceRecord>>;
  history?: readonly RelocationRecord[];
  now?: Date;
}

/** Easiest to move first: no data to copy. */
const MOVE_ORDER: Record<Layer, number> = { frontend: 0, backend: 1, database: 2, storage: 3, queue: 4, observability: 5, email: 6 };

/**
 * For a limit that is over or about to run out: which deployed component uses that
 * quota and one registered provider it could move to. Only a suggestion — the
 * command it names plans the move and changes nothing.
 */
export function relocationHint(alert: Alert, ctx: HintContext): string | null {
  if (alert.kind !== "over" && alert.kind !== "forecast") return null;
  const meta = ctx.adapters.find((a) => a.id === alert.provider);
  if (!meta) return null;
  const quota = meta.quotas.find((q) => q.key === alert.key);
  const now = ctx.now ?? new Date();
  const candidates = Object.entries(ctx.resources)
    .filter(([c, r]) => r.provider === alert.provider && ctx.stack.components[c] && (!quota?.layers || quota.layers.includes(r.layer)))
    .sort(([a, ra], [b, rb]) => MOVE_ORDER[ra.layer] - MOVE_ORDER[rb.layer] || a.localeCompare(b));
  for (const [component] of candidates) {
    const spec = ctx.stack.components[component]!;
    if (spec.pin) continue;
    if (spec.layer === "storage" || spec.layer === "queue" || spec.layer === "observability" || spec.layer === "email" || (spec.layer === "database" && spec.engine !== "postgres")) continue;
    // A queue consumer stays with its queue.
    if (spec.layer === "backend" && (spec.consumes.length > 0 || spec.durableObjects.length > 0)) continue;
    const target = ctx.adapters
      .filter((a) => a.id !== alert.provider && ctx.registered.has(a.id))
      .filter((a) => !capabilityCheck(a, spec) && !commercialCheck(a, ctx.stack.usage) && !pingPongCheck(component, a.id, ctx.history ?? [], now))
      .sort((a, b) => a.id.localeCompare(b.id))[0];
    if (target) return `\`freeweave relocate ${component} --to ${target.id}\` plans moving ${component} to ${target.displayName}`;
  }
  return null;
}

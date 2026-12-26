import { parseArgs } from "node:util";
import { analyzeCapacity, normalizeEnv, plan, type Bottleneck, type ProviderAdapter, type QuotaSnapshot } from "@freeweave/core";
import { loadStackOrError } from "./files.js";
import { table } from "./format.js";
import type { SecretStore } from "./secrets.js";
import { deployedMap, loadState } from "./state.js";
import { collectSnapshots } from "./status.js";
import { readHistory } from "./watch.js";

export interface CapacityDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

const fmtNum = (n: number) => (Number.isInteger(n) ? n.toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 2 }));
const fmtPct = (r: number) => `${Math.round(r * 100)}%`;

function nextStep(b: Bottleneck): string {
  if (b.relocateTo) return `freeweave relocate ${b.component} --to ${b.relocateTo}`;
  if (b.otherProviders.length) return `add key: ${b.otherProviders.slice(0, 2).join(", ")}`;
  if (b.limitsUrl) return `upgrade: ${b.limitsUrl}`;
  return "—";
}

/**
 * `freeweave capacity` — rank the stack's free-tier quotas from tightest to loosest,
 * show the first wall it will hit, and list concrete graduation options (relocate vs upgrade).
 */
export async function capacityCommand(args: string[], deps: CapacityDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const now = (deps.now ?? (() => new Date()))();

  const { values } = parseArgs({
    args,
    options: {
      file: { type: "string", short: "f", default: "stack.yaml" },
      env: { type: "string" },
      live: { type: "boolean" },
      providers: { type: "string" },
    },
  });
  let envName: string | undefined;
  try {
    envName = normalizeEnv(values.env);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  const stack = loadStackOrError(deps.cwd, values.file!, error, envName);
  if (!stack) return 1;
  const state = loadState(deps.cwd, envName);
  const metas = deps.adapters.map((a) => a.meta);
  const extra = values.providers ? values.providers.split(",").filter(Boolean) : [];
  const registered = new Set([...Object.keys(state.accounts), ...extra]);
  const preview = registered.size === 0;
  const effective = preview ? new Set(metas.map((m) => m.id)) : registered;

  let snapshots: Record<string, QuotaSnapshot> = {};
  let failedSnapshots: Set<string> | undefined;
  if (values.live) {
    const live = await collectSnapshots(state, deps.adapters, deps.store, env);
    snapshots = live.snapshots;
    failedSnapshots = live.failed;
    for (const p of live.problems) error(`- ${p}`);
    for (const snap of Object.values(live.snapshots)) {
      for (const w of snap.warnings ?? []) error(`! ${snap.provider}: ${w}`);
    }
  }

  const result = plan({
    stack,
    adapters: metas,
    registered: effective,
    snapshots,
    failedSnapshots,
    history: state.history,
    deployed: deployedMap(state),
    now,
  });

  const history = values.live ? readHistory(deps.cwd, now) : [];
  const report = analyzeCapacity({
    stack,
    placements: result.placements,
    adapters: metas,
    snapshots,
    live: values.live,
    failedSnapshots,
    history,
    now,
  });

  if (report.bottlenecks.length === 0) {
    log("No placed components with declared quotas.");
    return result.unplaced.length > 0 ? 2 : 0;
  }

  if (report.firstWall) {
    const w = report.firstWall;
    const mult = w.growthMultiple !== null ? `, ~${w.growthMultiple.toFixed(1)}x headroom` : "";
    const forecast = w.exhaustsAt ? ` · projected full ${w.exhaustsAt.slice(0, 10)}` : "";
    log(`First wall: ${w.component} (${w.providerName} · ${w.quotaKey}) — ${fmtNum(w.used)} / ${fmtNum(w.limit)} ${w.unit} (${fmtPct(w.ratio)}${mult})${forecast}`);
    if (w.relocateTo) log(`  Free move: freeweave relocate ${w.component} --to ${w.relocateTo}`);
    else if (w.otherProviders.length) log(`  Other free providers: ${w.otherProviders.join(", ")}`);
    if (w.limitsUrl) log(`  Paid upgrade reference: ${w.limitsUrl}`);
    log("");
  }

  log(
    table(
      ["component", "provider", "quota", "used / limit", "share", "headroom", "next step"],
      report.bottlenecks.map((b) => [
        b.component,
        b.providerName,
        `${b.quotaKey}${b.period === "none" ? "" : `/${b.period}`}`,
        b.usageUnavailable
          ? `? / ${fmtNum(b.limit)} ${b.unit}`
          : b.source === "declared"
            ? `— / ${fmtNum(b.limit)} ${b.unit}`
            : `${fmtNum(b.used)} / ${fmtNum(b.limit)} ${b.unit}`,
        b.usageUnavailable ? "?" : b.source === "declared" ? "—" : fmtPct(b.ratio),
        b.usageUnavailable ? "?" : b.growthMultiple !== null ? `${b.growthMultiple.toFixed(1)}x` : "—",
        nextStep(b),
      ]),
    ),
  );

  for (const a of report.assumptions) log(`\nNote: ${a}`);
  return result.unplaced.length > 0 ? 2 : 0;
}

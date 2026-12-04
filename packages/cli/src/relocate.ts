import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseStack, planRelocation, type ProviderAdapter, type QuotaSnapshot, type RelocationPlan } from "@freeweave/core";
import type { SecretStore } from "./secrets.js";
import { loadState } from "./state.js";
import { collectSnapshots } from "./status.js";

export interface RelocateDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

const USAGE = "Usage: freeweave relocate <component> --to <provider> [-f stack.yaml] [--offline]";

/** Human-readable relocation plan. */
export function renderRelocation(p: RelocationPlan, names: (id: string) => string): string {
  const lines: string[] = [];
  const route = p.from ? `${names(p.from)} → ${names(p.to)}` : `→ ${names(p.to)}`;
  lines.push(`Relocate ${p.component}${p.layer ? ` (${p.layer})` : ""}: ${route}`);
  if (p.steps.length) {
    lines.push("", "Steps");
    p.steps.forEach((s, i) => lines.push(`  ${i + 1}. ${s.description}`));
    lines.push(
      "",
      p.approval === "type-name"
        ? `Approval: you will type "${p.component}" (data is copied; the original is kept until --finish)`
        : "Approval: yes/no (the original is kept until --finish)",
    );
  }
  if (p.warnings.length) {
    lines.push("", "Warnings");
    for (const w of p.warnings) lines.push(`  ! ${w}`);
  }
  if (p.blockers.length) {
    lines.push("", "Blocked");
    for (const b of p.blockers) lines.push(`  ✗ ${b.reason} [${b.guard}]`);
  }
  return lines.join("\n");
}

/**
 * `freeweave relocate <component> --to <provider>`: shows what moving a deployed
 * component would take and every guard that blocks it. Changes nothing.
 */
export async function relocateCommand(args: string[], deps: RelocateDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      to: { type: "string" },
      file: { type: "string", short: "f", default: "stack.yaml" },
      offline: { type: "boolean" },
      apply: { type: "boolean" },
      resume: { type: "boolean" },
      rollback: { type: "boolean" },
      finish: { type: "boolean" },
    },
  });
  const [component] = positionals;
  if (values.apply || values.resume || values.rollback || values.finish) {
    error("Running a relocation is not available yet; this release only plans it. Follow https://github.com/xjvmdutl/freeweave/issues/17");
    return 1;
  }
  if (!component || !values.to || positionals.length > 1) {
    error(USAGE);
    return 1;
  }

  const stack = parseStack(readFileSync(resolve(deps.cwd, values.file!), "utf8"));
  const state = loadState(deps.cwd);
  let snapshots: Record<string, QuotaSnapshot> = {};
  if (!values.offline && state.accounts[values.to]) {
    const live = await collectSnapshots({ ...state, accounts: { [values.to]: state.accounts[values.to]! } }, deps.adapters, deps.store, deps.env);
    snapshots = live.snapshots;
    for (const p of live.problems) log(`- ${p}`);
  }

  const result = planRelocation({
    stack,
    component,
    to: values.to,
    adapters: deps.adapters,
    registered: new Set(Object.keys(state.accounts)),
    resources: state.resources,
    snapshots,
    history: state.history,
    now: deps.now,
  });
  const names = (id: string) => deps.adapters.find((a) => a.meta.id === id)?.meta.displayName ?? id;
  log(renderRelocation(result, names));
  log("");
  log(result.ok ? "Dry run: nothing changed. Running the move (--apply) comes in the next release." : "Nothing changed.");
  return result.ok ? 0 : 2;
}

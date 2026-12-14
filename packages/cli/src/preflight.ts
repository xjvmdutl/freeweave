import type { ComponentSpec, PreflightReport, ProviderAdapter } from "@freeweave/core";
import { resolveToken, type SecretStore } from "./secrets.js";
import type { State } from "./state.js";

/**
 * Permission preflight, before anything is created: each provider's adapter asks its own API what the stored
 * credential may do (Google's testIamPermissions, …) and names the exact role for each gap. It lives here, not in
 * the planner, because it calls provider APIs; the planner stays pure.
 */

export interface PreflightOutcome {
  provider: string;
  report?: PreflightReport;
  /** The check itself couldn't run (network, refused token). Not a gap: `up` goes on and the deploy says why. */
  error?: string;
}

/**
 * Run `preflight` for each provider in `providers` (id → the specs that would deploy there) whose adapter has one
 * and whose account and token are registered. Providers without a preflight are skipped silently.
 */
export async function runPreflight(
  providers: ReadonlyMap<string, readonly ComponentSpec[]>,
  state: State,
  adapters: readonly ProviderAdapter[],
  store: SecretStore,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PreflightOutcome[]> {
  const out: PreflightOutcome[] = [];
  for (const [provider, specs] of providers) {
    const adapter = adapters.find((a) => a.meta.id === provider);
    if (!adapter?.preflight || !(provider in state.accounts)) continue;
    const tok = await resolveToken(provider, store, env).catch(() => null);
    if (!tok) continue;
    try {
      out.push({ provider, report: await adapter.preflight({ provider, token: tok.token, accountId: state.accounts[provider] }, specs) });
    } catch (e) {
      out.push({ provider, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

/** Gaps that would make `up` or `down` fail, as opposed to `status` missing part of the usage. */
export const blocksDeploy = (o: PreflightOutcome) => o.report?.gaps.some((g) => g.impact === "deploy") ?? false;

export function renderPreflight(outcomes: readonly PreflightOutcome[]): string[] {
  const lines: string[] = [];
  for (const o of outcomes) {
    if (o.error) {
      lines.push(`? ${o.provider}: couldn't check permissions: ${o.error}`);
      continue;
    }
    const r = o.report!;
    if (r.gaps.length === 0) lines.push(`✓ ${o.provider}: the credential has every permission FreeWeave uses`);
    else {
      const deploy = r.gaps.filter((g) => g.impact === "deploy").length;
      lines.push(`✗ ${o.provider}: ${r.gaps.length} permission${r.gaps.length === 1 ? "" : "s"} missing${deploy ? "" : " (usage only: deploys work)"}`);
      const width = Math.max(...r.gaps.map((g) => g.permission.length));
      for (const g of r.gaps) lines.push(`    ${g.permission.padEnd(width)}  grant ${g.grant}  — ${g.why}${g.impact === "usage" ? " (usage only)" : ""}`);
    }
    if (r.fix.length) {
      lines.push("  To fix (review, then run them yourself):");
      for (const f of r.fix) lines.push(`    ${f}`);
    }
    for (const n of r.notes) lines.push(`  note: ${n}`);
  }
  return lines;
}

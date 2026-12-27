import type { ProviderAdapter, QuotaSnapshot } from "@freeweave/core";
import { table } from "./format.js";
import { resolveToken, type SecretStore } from "./secrets.js";
import type { State } from "./state.js";

/** Fetch live quota snapshots for every registered provider whose adapter can measure usage. */
export async function collectSnapshots(
  state: State,
  adapters: readonly ProviderAdapter[],
  store: SecretStore,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ snapshots: Record<string, QuotaSnapshot>; problems: string[]; unavailable: Set<string>; failed: Set<string> }> {
  const snapshots: Record<string, QuotaSnapshot> = {};
  const problems: string[] = [];
  const unavailable = new Set<string>();
  const failed = new Set<string>();
  for (const [provider, accountId] of Object.entries(state.accounts)) {
    const adapter = adapters.find((a) => a.meta.id === provider);
    if (!adapter) continue;
    if (!adapter.implemented.quota) {
      problems.push(`${provider}: usage tracking not implemented yet`);
      unavailable.add(provider);
      continue;
    }
    const tok = await resolveToken(provider, store, env).catch((e: Error) => {
      problems.push(`${provider}: ${e.message}`);
      return null;
    });
    if (!tok) {
      problems.push(`${provider}: no token (run \`freeweave keys add ${provider}\`)`);
      unavailable.add(provider);
      failed.add(provider);
      continue;
    }
    try {
      const snap = await adapter.quota({ provider, token: tok.token, accountId });
      snapshots[provider] = snap;
      if (snap.usages.length === 0 && (snap.warnings?.length ?? 0) > 0) {
        unavailable.add(provider);
        failed.add(provider);
      }
    } catch (e) {
      problems.push(`${provider}: ${e instanceof Error ? e.message : String(e)}`);
      unavailable.add(provider);
      failed.add(provider);
    }
  }
  return { snapshots, problems, unavailable, failed };
}

export function renderStatus(snapshots: Record<string, QuotaSnapshot>, problems: string[], warnAt: number): string {
  const rows: string[][] = [];
  const notes: string[] = [];
  for (const snap of Object.values(snapshots)) {
    for (const u of snap.usages) {
      const ratio = u.limit > 0 ? u.used / u.limit : 0;
      rows.push([
        snap.provider,
        u.key,
        String(u.used),
        String(u.limit),
        `${Math.round(ratio * 100)}%${ratio >= warnAt ? " !" : ""}`,
        u.resetsAt ? u.resetsAt.replace(".000Z", "Z") : "-",
      ]);
    }
    for (const w of snap.warnings ?? []) notes.push(`! ${snap.provider}: ${w}`);
  }
  const out: string[] = [];
  if (rows.length) out.push(table(["provider", "quota", "used", "limit", "usage", "resets"], rows));
  out.push(...notes, ...problems.map((p) => `- ${p}`));
  return out.join("\n") || "No providers registered.";
}

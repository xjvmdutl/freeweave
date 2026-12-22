import { domainOf, type Credential, type DomainStatus, type ProviderAdapter, type ResourceRecord, type Stack } from "@freeweave/core";
import { table } from "./format.js";

export interface DomainOptions {
  adapters: readonly ProviderAdapter[];
  credentialFor(provider: string): Credential | undefined;
  log(s: string): void;
  error(s: string): void;
  sleep(ms: number): Promise<void>;
  /** How long to keep checking a pending domain. 0 = check once. */
  waitMs: number;
  /** Time between checks. */
  pollMs?: number;
}

/**
 * Attach each deployed component's `domain`, print the DNS records still to add, and check again until every
 * domain is served over https or `waitMs` runs out. A domain still pending is not a failure: the next `up` checks
 * it again without redeploying anything unchanged. Returns false when a domain could not be attached at all.
 */
export async function connectDomains(
  stack: Stack,
  resources: Readonly<Record<string, ResourceRecord>>,
  components: readonly string[],
  opts: DomainOptions,
): Promise<boolean> {
  const targets = components.flatMap((name) => {
    const hostname = domainOf(stack.components[name]!);
    const record = resources[name];
    return hostname && record ? [{ name, hostname, record }] : [];
  });
  if (targets.length === 0) return true;

  let ok = true;
  const shown = new Map<string, string>();
  const check = async (t: (typeof targets)[number]): Promise<DomainStatus | null> => {
    const adapter = opts.adapters.find((a) => a.meta.id === t.record.provider);
    const cred = opts.credentialFor(t.record.provider);
    try {
      if (!adapter?.domain) throw new Error(`${adapter?.meta.displayName ?? t.record.provider} can't attach custom domains`);
      if (!cred) throw new Error(`no token for ${t.record.provider}`);
      const { resourceId, layer, outputs } = t.record;
      return await adapter.domain({ resourceId, layer, outputs }, t.hostname, cred);
    } catch (e) {
      opts.error(`✗ ${t.hostname} (${t.name}): ${e instanceof Error ? e.message : String(e)}`);
      ok = false;
      return null;
    }
  };
  const report = (t: (typeof targets)[number], s: DomainStatus) => {
    if (s.status === "active") {
      const label = t.record.layer === "email" ? `${t.hostname} (${t.name}) is verified` : `https://${t.hostname} (${t.name}) is live`;
      opts.log(`✓ ${label}${s.detail ? ` — ${s.detail}` : ""}`);
      return;
    }
    // Print the records once, and again only if the provider asks for different ones.
    const records = JSON.stringify(s.records);
    if (shown.get(t.hostname) !== records) {
      shown.set(t.hostname, records);
      opts.log(`… ${t.hostname} (${t.name}): ${s.detail ?? "pending"}`);
      if (s.records.length) {
        opts.log(`  Add ${s.records.length === 1 ? "this record" : "these records"} at your DNS host:`);
        const hasPriority = s.records.some((r) => r.priority !== undefined);
        const tbl = hasPriority
          ? table(
              ["type", "name", "priority", "value"],
              s.records.map((r) => [r.type, r.name, r.priority === undefined ? "" : String(r.priority), r.value]),
            )
          : table(["type", "name", "value"], s.records.map((r) => [r.type, r.name, r.value]));
        opts.log(tbl.replace(/^/gm, "    "));
      }
    }
  };

  opts.log("\nCustom domains:");
  let pending: (typeof targets)[number][] = [];
  for (const t of targets) {
    const s = await check(t);
    if (!s) continue;
    report(t, s);
    if (s.status === "pending") pending.push(t);
  }

  const pollMs = opts.pollMs ?? 15_000;
  const rounds = Math.ceil(opts.waitMs / pollMs);
  if (pending.length && rounds > 0) {
    opts.log(`Waiting up to ${Math.round(opts.waitMs / 60_000)} min for DNS and certificates (--domain-wait 0 skips this)…`);
  }
  for (let round = 0; round < rounds && pending.length; round++) {
    await opts.sleep(pollMs);
    const still: typeof pending = [];
    for (const t of pending) {
      const s = await check(t);
      if (!s) continue;
      report(t, s);
      if (s.status === "pending") still.push(t);
    }
    pending = still;
  }
  if (pending.length) {
    opts.log(
      `Still pending: ${pending.map((t) => t.hostname).join(", ")}. Add the records above if you haven't (DNS can take a while to spread); ` +
        "run `freeweave up` again to check: it doesn't redeploy what hasn't changed.",
    );
  }
  return ok;
}

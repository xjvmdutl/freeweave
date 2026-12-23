import {
  domainOf,
  type Credential,
  type DnsRecord,
  type DnsZone,
  type DomainStatus,
  type ProviderAdapter,
  type ResourceRecord,
  type Stack,
} from "@freeweave/core";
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
  /** Automatically upsert DNS records when a registered DNS provider (Cloudflare) manages the zone. Default true. */
  autoDns?: boolean;
}

const ROUTING_TYPES = new Set<DnsRecord["type"]>(["A", "AAAA", "CNAME"]);

function trimTrailingDots(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === ".") end--;
  return s.slice(0, end);
}

/**
 * Guard: FreeWeave never touches DNS records outside the exact hostnames declared in stack.yaml
 * and their provider verification names (subdomains under the hostname, or underscore verification
 * prefixes such as `_vercel.<parent>` on the same parent domain).
 */
export function isAllowedDnsName(recordName: string, declaredHostname: string): boolean {
  const name = trimTrailingDots(recordName.trim()).toLowerCase();
  const host = trimTrailingDots(declaredHostname.trim()).toLowerCase();
  if (!name || !host) return false;
  if (name === host || name.endsWith(`.${host}`)) return true;
  const dot = name.indexOf(".");
  if (dot > 0 && name.startsWith("_")) {
    const verificationParent = name.slice(dot + 1);
    if (host.endsWith(`.${verificationParent}`)) return true;
  }
  return false;
}

/** True when an adapter error indicates missing API permission (401/403). */
export function isDnsPermissionError(e: unknown): boolean {
  if (e && typeof e === "object" && "status" in e) {
    const st = (e as { status?: unknown }).status;
    if (st === 401 || st === 403) return true;
  }
  return e instanceof Error && /\b(401|403|permission|forbidden|unauthorized)\b/i.test(e.message);
}

export interface DnsProviderHandle {
  adapter: ProviderAdapter & { dns: NonNullable<ProviderAdapter["dns"]> };
  cred: Credential;
}

/** Pick the registered adapter that can manage DNS zones (Cloudflare today), if a credential is loaded. */
export function findDnsProvider(
  adapters: readonly ProviderAdapter[],
  credentialFor: (provider: string) => Credential | undefined,
): DnsProviderHandle | null {
  for (const a of adapters) {
    if (!a.dns) continue;
    const cred = credentialFor(a.meta.id);
    if (cred) return { adapter: a as DnsProviderHandle["adapter"], cred };
  }
  return null;
}

function formatRecordsTable(records: readonly DnsRecord[]): string {
  const hasPriority = records.some((r) => r.priority !== undefined);
  const tbl = hasPriority
    ? table(
        ["type", "name", "priority", "value"],
        records.map((r) => [r.type, r.name, r.priority === undefined ? "" : String(r.priority), r.value]),
      )
    : table(["type", "name", "value"], records.map((r) => [r.type, r.name, r.value]));
  return tbl.replace(/^/gm, "    ");
}

/**
 * Attach each deployed component's `domain`, automatically upsert DNS records when Cloudflare manages
 * the zone (unless `autoDns: false`), print any remaining records for manual setup, and check again until
 * every domain is active or `waitMs` runs out.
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
  const synced = new Map<string, string>();
  const zoneCache = new Map<string, DnsZone | null>();
  const dnsHandle = opts.autoDns === false ? null : findDnsProvider(opts.adapters, opts.credentialFor);
  let dnsPermWarned = false;

  const zoneForHost = async (hostname: string): Promise<DnsZone | null> => {
    if (!dnsHandle) return null;
    if (zoneCache.has(hostname)) return zoneCache.get(hostname)!;
    try {
      const z = await dnsHandle.adapter.dns.findZone(hostname, dnsHandle.cred);
      zoneCache.set(hostname, z);
      return z;
    } catch (e) {
      if (isDnsPermissionError(e)) {
        if (!dnsPermWarned) {
          dnsPermWarned = true;
          opts.log(`  Note: ${dnsHandle.adapter.meta.displayName} token lacks Zone:Read / Zone:DNS:Edit — printing DNS records for manual setup.`);
        }
        zoneCache.set(hostname, null);
        return null;
      }
      throw e;
    }
  };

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

  const report = async (t: (typeof targets)[number], s: DomainStatus) => {
    if (s.status === "active") {
      const label = t.record.layer === "email" ? `${t.hostname} (${t.name}) is verified` : `https://${t.hostname} (${t.name}) is live`;
      opts.log(`✓ ${label}${s.detail ? ` — ${s.detail}` : ""}`);
      return;
    }
    const sig = JSON.stringify(s.records);
    let manualRecords: DnsRecord[] = s.records;

    // Try automatic DNS upsert once per distinct record set when a managed zone matches.
    if (dnsHandle && s.records.length > 0 && synced.get(t.hostname) !== sig) {
      const zone = await zoneForHost(t.hostname);
      if (zone && zone.active) {
        const remaining: DnsRecord[] = [];
        let permFailed = false;
        for (const r of s.records) {
          if (r.type === "NS" || !isAllowedDnsName(r.name, t.hostname)) {
            remaining.push(r);
            continue;
          }
          try {
            const change = await dnsHandle.adapter.dns.upsertRecord(zone.id, r, { proxied: false }, dnsHandle.cred);
            const tag = ROUTING_TYPES.has(r.type) ? " (DNS-only)" : "";
            opts.log(`  [${dnsHandle.adapter.meta.displayName} DNS] ${change.action} ${r.type} ${r.name} → ${r.value}${tag}`);
          } catch (e) {
            if (isDnsPermissionError(e)) {
              if (!dnsPermWarned) {
                dnsPermWarned = true;
                opts.log(`  Note: ${dnsHandle.adapter.meta.displayName} token lacks Zone:DNS:Edit — add the DNS records below manually.`);
              }
              permFailed = true;
              remaining.push(r);
            } else {
              throw e;
            }
          }
        }
        if (!permFailed) synced.set(t.hostname, sig);
        manualRecords = remaining;
      }
    } else if (synced.get(t.hostname) === sig) {
      manualRecords = [];
    }

    // Print remaining manual records once, and again only if the provider asks for different ones.
    const manualSig = JSON.stringify(manualRecords);
    if (shown.get(t.hostname) !== `${sig}:${manualSig}`) {
      shown.set(t.hostname, `${sig}:${manualSig}`);
      opts.log(`… ${t.hostname} (${t.name}): ${s.detail ?? "pending"}`);
      if (manualRecords.length) {
        opts.log(`  Add ${manualRecords.length === 1 ? "this record" : "these records"} at your DNS host:`);
        opts.log(formatRecordsTable(manualRecords));
      }
    }
  };

  opts.log("\nCustom domains:");
  let pending: (typeof targets)[number][] = [];
  for (const t of targets) {
    const s = await check(t);
    if (!s) continue;
    await report(t, s);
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
      await report(t, s);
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

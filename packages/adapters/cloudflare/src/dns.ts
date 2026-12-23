import type { Credential, DnsChange, DnsRecord, DnsZone, DnsZoneManager, ManagedDnsRecord } from "@freeweave/core";
import { CloudflareApiError, type CloudflareClient } from "./api.js";
import { zoneFor } from "./domains.js";

interface CfDnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  ttl?: number;
  priority?: number;
}

const DNS_TYPES = new Set<DnsRecord["type"]>(["A", "AAAA", "CNAME", "TXT", "NS", "MX"]);
const ROUTING_TYPES = new Set<DnsRecord["type"]>(["A", "AAAA", "CNAME"]);

function trimTrailingDots(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === ".") end--;
  return s.slice(0, end);
}

const normName = (s: string) => trimTrailingDots(s.trim()).toLowerCase();

function toManaged(r: CfDnsRecord): ManagedDnsRecord | null {
  const type = r.type.toUpperCase() as DnsRecord["type"];
  if (!DNS_TYPES.has(type)) return null;
  return {
    id: r.id,
    type,
    name: normName(r.name),
    value: r.content,
    ...(r.priority !== undefined ? { priority: r.priority } : {}),
    ...(r.proxied !== undefined ? { proxied: r.proxied } : {}),
    ...(r.ttl !== undefined ? { ttl: r.ttl } : {}),
  };
}

/**
 * Cloudflare DNS zone manager (Zone:Read + Zone:DNS:Edit).
 * Strictly operates on the exact record names passed by the caller and defaults routing records
 * to DNS-only (`proxied: false`) so external hosts (Vercel, Netlify, Render, Cloud Run) can run ACME.
 */
export function createCloudflareDnsManager(clientOf: (cred: Credential) => CloudflareClient): DnsZoneManager {
  async function listRecords(zoneId: string, name: string, cred: Credential): Promise<ManagedDnsRecord[]> {
    const api = clientOf(cred);
    const q = encodeURIComponent(normName(name));
    const raw = await api.list<CfDnsRecord>(`/zones/${encodeURIComponent(zoneId)}/dns_records?name=${q}`);
    return raw.map(toManaged).filter((r): r is ManagedDnsRecord => r !== null);
  }

  async function deleteRecord(zoneId: string, recordId: string, cred: Credential): Promise<void> {
    const api = clientOf(cred);
    try {
      await api.request("DELETE", `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`);
    } catch (e) {
      if (e instanceof CloudflareApiError && e.status === 404) return;
      throw e;
    }
  }

  return {
    async findZone(hostname: string, cred: Credential): Promise<DnsZone | null> {
      if (!cred.accountId) throw new Error("findZone() needs the account id from verify().");
      const zone = await zoneFor(clientOf(cred), cred.accountId, normName(hostname));
      if (!zone) return null;
      return { id: zone.id, name: zone.name, active: !zone.status || zone.status === "active" };
    },

    listRecords,
    deleteRecord,

    async upsertRecord(zoneId: string, record: DnsRecord, opts: { proxied?: boolean }, cred: Credential): Promise<DnsChange> {
      const api = clientOf(cred);
      const name = normName(record.name);
      const type = record.type;
      const proxied = ROUTING_TYPES.has(type) ? (opts.proxied ?? false) : undefined;
      const existing = await listRecords(zoneId, name, cred);

      const payload: Record<string, unknown> = {
        type,
        name,
        content: record.value,
        ttl: 1,
        ...(proxied !== undefined ? { proxied } : {}),
        ...(record.priority !== undefined ? { priority: record.priority } : {}),
      };

      // TXT / MX / NS: additive by (type, name, value[, priority]) — never clobber sibling TXT records (SPF, etc.).
      if (!ROUTING_TYPES.has(type)) {
        const match = existing.find(
          (e) => e.type === type && e.value === record.value && (record.priority === undefined || e.priority === record.priority),
        );
        if (match) return { action: "unchanged", record: { ...record, name }, recordId: match.id };
        const created = await api.post<CfDnsRecord>(`/zones/${encodeURIComponent(zoneId)}/dns_records`, payload);
        return { action: "create", record: { ...record, name }, recordId: created.id };
      }

      // Routing records (CNAME / A / AAAA):
      // A CNAME conflicts with any A/AAAA/CNAME at the same name; an A/AAAA conflicts with CNAME or existing same-type records.
      const conflicts = existing.filter((e) => (type === "CNAME" ? ROUTING_TYPES.has(e.type) : e.type === "CNAME" || e.type === type));
      if (
        conflicts.length === 1 &&
        conflicts[0]!.type === type &&
        normName(conflicts[0]!.value) === normName(record.value) &&
        (conflicts[0]!.proxied ?? false) === Boolean(proxied)
      ) {
        return { action: "unchanged", record: { ...record, name }, recordId: conflicts[0]!.id };
      }

      // Same-type single record: update in place with PUT.
      if (conflicts.length === 1 && conflicts[0]!.type === type) {
        const prev = conflicts[0]!;
        const updated = await api.put<CfDnsRecord>(
          `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(prev.id)}`,
          payload,
        );
        return { action: "update", record: { ...record, name }, previous: [prev], recordId: updated.id };
      }

      // Switching record types (e.g. A ↔ CNAME) or replacing multiple records: remove conflicts, then POST new record.
      for (const prev of conflicts) {
        await deleteRecord(zoneId, prev.id, cred);
      }
      const created = await api.post<CfDnsRecord>(`/zones/${encodeURIComponent(zoneId)}/dns_records`, payload);
      return {
        action: conflicts.length > 0 ? "update" : "create",
        record: { ...record, name },
        ...(conflicts.length > 0 ? { previous: conflicts } : {}),
        recordId: created.id,
      };
    },
  };
}

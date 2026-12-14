import type { DomainStatus } from "@freeweave/core";
import { CloudflareApiError, type CloudflareClient } from "./api.js";

interface Zone {
  id: string;
  name: string;
  status?: string;
  name_servers?: string[];
}

interface WorkerDomain {
  id: string;
  hostname: string;
  service: string;
}

interface CertificatePack {
  id: string;
  hosts?: string[];
  status?: string;
}

const denied = (e: unknown) => e instanceof CloudflareApiError && (e.status === 401 || e.status === 403);

/** The zone on this account that holds `hostname`: the longest suffix of it that is a zone. */
export async function zoneFor(api: CloudflareClient, accountId: string, hostname: string): Promise<Zone | null> {
  const labels = hostname.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const name = labels.slice(i).join(".");
    const zones = await api.get<Zone[]>(`/zones?name=${encodeURIComponent(name)}&account.id=${encodeURIComponent(accountId)}`);
    if (Array.isArray(zones) && zones[0]) return zones[0];
  }
  return null;
}

/** A certificate for `hosts` serves `hostname`: listed as is, or under a wildcard one level up. */
export function covers(hosts: readonly string[], hostname: string): boolean {
  const parent = hostname.slice(hostname.indexOf(".") + 1);
  return hosts.some((h) => h.toLowerCase() === hostname || h.toLowerCase() === `*.${parent}`);
}

/**
 * A Workers Custom Domain: Cloudflare creates the DNS record and the certificate itself, so the hostname's zone must
 * be on this account (its nameservers pointing to Cloudflare). Attaches the Worker if it isn't yet, then reads the
 * zone's certificate packs to tell whether the certificate is issued.
 */
export async function workerDomain(api: CloudflareClient, accountId: string, script: string, hostname: string): Promise<DomainStatus> {
  let zone: Zone | null;
  try {
    zone = await zoneFor(api, accountId, hostname);
  } catch (e) {
    if (denied(e)) throw new Error(`${(e as Error).message}. Attaching ${hostname} needs the token's Zone: Read permission to find its zone.`);
    throw e;
  }
  if (!zone) {
    throw new Error(
      `${hostname} is not in a zone on this Cloudflare account. Add the domain to Cloudflare first (its nameservers must ` +
        "point to Cloudflare), or pin this component to a provider that gives you DNS records to add.",
    );
  }
  if (zone.status && zone.status !== "active") {
    return {
      hostname,
      status: "pending",
      records: (zone.name_servers ?? []).map((ns) => ({ type: "NS", name: zone.name, value: ns })),
      detail: `the ${zone.name} zone is ${zone.status} on Cloudflare: set these nameservers at your registrar`,
    };
  }

  const base = `/accounts/${accountId}/workers/domains`;
  try {
    const attached = await api.get<WorkerDomain[]>(`${base}?hostname=${encodeURIComponent(hostname)}`);
    const current = Array.isArray(attached) ? attached.find((d) => d.hostname === hostname) : undefined;
    if (current && current.service !== script) {
      throw new Error(`${hostname} is already the custom domain of the Worker ${current.service}. Detach it there first.`);
    }
    if (!current) await api.put(base, { hostname, service: script, zone_id: zone.id, environment: "production" });
  } catch (e) {
    if (!(e instanceof CloudflareApiError)) throw e;
    throw new Error(
      `Cloudflare couldn't attach ${hostname} to ${script}: ${e.message}` +
        (denied(e) ? ` (the token needs Workers Scripts: Edit and access to the ${zone.name} zone)` : ""),
    );
  }

  try {
    const packs = await api.get<CertificatePack[]>(`/zones/${zone.id}/ssl/certificate_packs?status=all`);
    const pack = (Array.isArray(packs) ? packs : []).find((p) => covers(p.hosts ?? [], hostname));
    if (pack?.status === "active") return { hostname, status: "active", records: [], detail: "Cloudflare manages its DNS record and certificate" };
    return {
      hostname,
      status: "pending",
      records: [],
      detail: `Cloudflare is issuing the certificate${pack?.status ? ` (${pack.status.replace(/_/g, " ")})` : ""}`,
    };
  } catch (e) {
    if (!denied(e)) throw e;
    return {
      hostname,
      status: "active",
      records: [],
      detail: "attached; Cloudflare issues the certificate within minutes (the token can't read it: SSL and Certificates: Read)",
    };
  }
}

/** Detach every custom domain from a Worker about to be deleted. A token that can't read them couldn't have attached any. */
export async function detachWorkerDomains(api: CloudflareClient, accountId: string, script: string): Promise<void> {
  const base = `/accounts/${accountId}/workers/domains`;
  let attached: WorkerDomain[];
  try {
    attached = await api.get<WorkerDomain[]>(`${base}?service=${encodeURIComponent(script)}`);
  } catch (e) {
    if (denied(e)) return;
    throw e;
  }
  for (const d of Array.isArray(attached) ? attached : []) {
    if (d.service === script) await api.request("DELETE", `${base}/${d.id}`);
  }
}

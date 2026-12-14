import { ProviderApiError, type DnsRecord, type DomainStatus, type FetchLike } from "@freeweave/core";
import { vercelApi } from "./frontend.js";

/** Vercel's documented defaults, used when the config endpoint recommends nothing. */
export const VERCEL_APEX_IP = "76.76.21.21";
export const VERCEL_CNAME = "cname.vercel-dns.com";

interface ProjectDomain {
  name: string;
  apexName?: string;
  verified?: boolean;
  /** TXT records proving ownership, when the domain is used by another Vercel account or project. */
  verification?: { type: string; domain: string; value: string; reason?: string }[];
}

interface DomainConfig {
  misconfigured?: boolean;
  recommendedIPv4?: { rank: number; value: string[] }[];
  recommendedCNAME?: { rank: number; value: string }[];
}

const best = <T extends { rank: number }>(xs?: T[]) => [...(xs ?? [])].sort((a, b) => a.rank - b.rank)[0];
const RECORD_TYPES = new Set<string>(["A", "AAAA", "CNAME", "TXT"]);

/**
 * A project domain: added to the project if it isn't yet (POST /v10/projects/{id}/domains), then its ownership
 * (`verified`, with the TXT records Vercel asks for) and its DNS (GET /v6/domains/{domain}/config). Vercel issues the
 * certificate itself once both are right. An apex domain takes an A record, a subdomain a CNAME.
 */
export async function projectDomain(token: string, projectId: string, hostname: string, fetchImpl?: FetchLike): Promise<DomainStatus> {
  const call = vercelApi(token, fetchImpl);
  const project = encodeURIComponent(projectId);
  const path = `/v9/projects/${project}/domains/${encodeURIComponent(hostname)}`;

  let domain: ProjectDomain;
  try {
    domain = await call<ProjectDomain>("GET", path);
  } catch (e) {
    if (!(e instanceof ProviderApiError) || e.status !== 404) throw e;
    try {
      domain = await call<ProjectDomain>("POST", `/v10/projects/${project}/domains`, { name: hostname });
    } catch (e2) {
      if (e2 instanceof ProviderApiError && e2.status === 409) {
        throw new Error(`${e2.message}. ${hostname} belongs to another Vercel project; remove it there first.`);
      }
      throw e2;
    }
  }
  if (!domain.verified) {
    // Vercel checks on its own schedule; ask now. It answers with an error while the TXT record is missing.
    domain = await call<ProjectDomain>("POST", `${path}/verify`).catch((e: unknown) => {
      if (e instanceof ProviderApiError && e.status < 500) return domain;
      throw e;
    });
  }

  const config = await call<DomainConfig>("GET", `/v6/domains/${encodeURIComponent(hostname)}/config`);
  const apex = (domain.apexName ?? hostname) === hostname;
  const records: DnsRecord[] = [
    apex
      ? { type: "A", name: hostname, value: best(config.recommendedIPv4)?.value[0] ?? VERCEL_APEX_IP }
      : { type: "CNAME", name: hostname, value: (best(config.recommendedCNAME)?.value ?? VERCEL_CNAME).replace(/\.$/, "") },
    ...(domain.verified ? [] : (domain.verification ?? []))
      .filter((v) => RECORD_TYPES.has(v.type))
      .map((v) => ({ type: v.type as DnsRecord["type"], name: v.domain, value: v.value })),
  ];
  if (domain.verified && !config.misconfigured) {
    return { hostname, status: "active", records, detail: "DNS points at Vercel, which issues the certificate itself" };
  }
  return {
    hostname,
    status: "pending",
    records,
    detail: !domain.verified ? "waiting for the TXT record that proves you own it" : "waiting for DNS to point at Vercel",
  };
}

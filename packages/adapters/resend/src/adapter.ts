import {
  jsonClient,
  NotImplementedError,
  ProviderApiError,
  type AccountIdentity,
  type Credential,
  type DiscoveredResource,
  type Discovery,
  type DnsRecord,
  type DomainStatus,
  type FetchLike,
  type ProviderAdapter,
  type QuotaSnapshot,
  type QuotaUsage,
  type SetupGuide,
} from "@freeweave/core";
import { meta } from "./meta.js";

export const RESEND_API = "https://api.resend.com";
const USER_AGENT = "freeweave/1.0";

const TOKEN_HELP =
  "Use a Resend Full Access API key (re_… from https://resend.com/api-keys); FreeWeave keeps it only for deploys and mints a sending-only key for your app";

export interface ResendApiKey {
  id: string;
  name: string;
  created_at?: string;
}

export interface ResendDnsRecord {
  record?: string;
  name: string;
  type: string;
  ttl?: string;
  status?: string;
  value: string;
  priority?: number;
}

export interface ResendDomain {
  id: string;
  name: string;
  status?: string;
  region?: string;
  created_at?: string;
  records?: ResendDnsRecord[];
}

interface ResendUsageBucket {
  used: number;
  limit: number | null;
  resets_at?: string | null;
}

interface ResendUsageResponse {
  emails?: {
    daily?: ResendUsageBucket | null;
    monthly?: ResendUsageBucket | null;
  };
  domains?: {
    used: number;
    limit: number | null;
  };
}

export interface ResendAdapterOptions {
  fetch?: FetchLike;
  now?: () => Date;
}

function trimEndChar(s: string, ch: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === ch) end--;
  return s.slice(0, end);
}

function trimChar(s: string, ch: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === ch) start++;
  while (end > start && s[end - 1] === ch) end--;
  return s.slice(start, end);
}

/** Resend API key names are at most 50 characters. */
export function apiKeyNameFor(resourceName: string): string {
  const clean = trimChar(resourceName.toLowerCase().replace(/[^a-z0-9_-]/g, "-"), "-") || "app";
  return `freeweave-${clean}`.slice(0, 50);
}

/** FreeWeave region hint → Resend sending region (us-east-1, eu-west-1, sa-east-1, ap-northeast-1). */
export function resendRegionFor(hint?: string): "us-east-1" | "eu-west-1" | "sa-east-1" | "ap-northeast-1" {
  if (hint?.startsWith("ap-")) return "ap-northeast-1";
  if (hint?.startsWith("eu-")) return "eu-west-1";
  if (hint?.startsWith("sa-")) return "sa-east-1";
  return "us-east-1";
}

/** Qualify a relative DNS record name (e.g. "send", "resend._domainkey") against the sending domain. */
export function qualifyRecordName(recordName: string, hostname: string): string {
  const host = trimEndChar(hostname, ".").toLowerCase();
  const raw = trimEndChar(recordName.trim(), ".");
  if (!raw || raw === "@") return host;
  const lower = raw.toLowerCase();
  if (lower === host || lower.endsWith(`.${host}`)) return raw;
  return `${raw}.${host}`;
}

const DNS_TYPES = new Set<DnsRecord["type"]>(["A", "AAAA", "CNAME", "TXT", "NS", "MX"]);

function toDnsRecords(records: readonly ResendDnsRecord[] | undefined, hostname: string): DnsRecord[] {
  const list = (records ?? []).filter((r) => r.status !== "verified");
  const out: DnsRecord[] = [];
  for (const r of list) {
    const type = r.type.toUpperCase() as DnsRecord["type"];
    if (!DNS_TYPES.has(type)) continue;
    out.push({
      type,
      name: qualifyRecordName(r.name, hostname),
      value: r.value,
      ...(r.priority !== undefined ? { priority: r.priority } : {}),
    });
  }
  return out;
}

export function createResendAdapter(options: ResendAdapterOptions = {}): ProviderAdapter {
  const now = options.now ?? (() => new Date());

  // Resend rejects requests without a User-Agent header (HTTP 403).
  const api = (cred: Credential) =>
    jsonClient({
      provider: "Resend",
      baseUrl: RESEND_API,
      token: cred.token.trim(),
      headers: { "User-Agent": USER_AGENT },
      fetch: options.fetch,
    });

  const explain = (e: unknown): unknown =>
    e instanceof ProviderApiError && (e.status === 401 || e.status === 403) ? new Error(`${e.message}. ${TOKEN_HELP}.`) : e;

  async function listApiKeys(cred: Credential): Promise<ResendApiKey[]> {
    try {
      const { data } = await api(cred).get<{ data?: ResendApiKey[] }>("/api-keys");
      return data.data ?? [];
    } catch (e) {
      throw explain(e);
    }
  }

  async function listDomains(cred: Credential): Promise<ResendDomain[]> {
    try {
      const { data } = await api(cred).get<{ data?: ResendDomain[] }>("/domains");
      return data.data ?? [];
    } catch (e) {
      throw explain(e);
    }
  }

  async function deleteIgnoringMissing(cred: Credential, path: string): Promise<void> {
    try {
      await api(cred).del(path);
    } catch (e) {
      if (!(e instanceof ProviderApiError && e.status === 404)) throw e;
    }
  }

  const limitOf = (key: string) => meta.quotas.find((q) => q.key === key)!.limit;

  return {
    meta,
    implemented: { verify: true, quota: true, deploy: ["email"] },

    /**
     * Resend has no /me or /team endpoint; every API key belongs to one team and GET /api-keys
     * requires Full Access. Sorting by creation time and using the oldest key's server-issued UUID
     * uniquely identifies the team (different Resend accounts never share key UUIDs).
     */
    async verify(cred: Credential): Promise<AccountIdentity> {
      const keys = await listApiKeys(cred);
      if (keys.length === 0) throw new Error(`Resend returned no API keys for this token. ${TOKEN_HELP}.`);
      const oldest = [...keys].sort(
        (a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? "") || a.id.localeCompare(b.id),
      )[0]!;
      let domainLabel: string | undefined;
      try {
        const domains = await listDomains(cred);
        domainLabel = domains[0]?.name;
      } catch {
        // optional label enrichment only
      }
      return {
        provider: meta.id,
        accountId: oldest.id,
        label: domainLabel ? `${domainLabel} (Resend)` : oldest.name || "Resend",
      };
    },

    /**
     * Live email and domain usage from GET /usage (official Usage API), falling back to GET /domains
     * for domain count when /usage is unavailable.
     */
    async quota(cred: Credential): Promise<QuotaSnapshot> {
      const d = now();
      const warnings: string[] = [];
      try {
        const { data } = await api(cred).get<ResendUsageResponse>("/usage");
        const usages: QuotaUsage[] = [];
        const daily = data.emails?.daily;
        const monthly = data.emails?.monthly;
        if (daily) {
          usages.push({
            key: "emailsPerDay",
            used: daily.used,
            limit: daily.limit ?? limitOf("emailsPerDay"),
            ...(daily.resets_at ? { resetsAt: daily.resets_at } : {}),
          });
        } else {
          warnings.push("Resend did not report a daily email cap (this team may be on a paid plan, not Free)");
        }
        if (monthly) {
          const limit = monthly.limit ?? limitOf("emailsPerMonth");
          usages.push({
            key: "emailsPerMonth",
            used: monthly.used,
            limit,
            ...(monthly.resets_at ? { resetsAt: monthly.resets_at } : {}),
          });
          if (monthly.limit !== null && monthly.limit > limitOf("emailsPerMonth")) {
            warnings.push(`Resend monthly limit is ${monthly.limit}, above Free's ${limitOf("emailsPerMonth")}: this team is on a paid plan`);
          }
        }
        if (data.domains) {
          usages.push({ key: "domains", used: data.domains.used, limit: data.domains.limit ?? limitOf("domains") });
        } else {
          const domains = await listDomains(cred);
          usages.push({ key: "domains", used: domains.length, limit: limitOf("domains") });
        }
        return { provider: meta.id, takenAt: d.toISOString(), confidence: "official", usages, warnings };
      } catch (e) {
        if (!(e instanceof ProviderApiError && (e.status === 404 || e.status === 403))) throw explain(e);
        const domains = await listDomains(cred);
        warnings.push(`Couldn't read Resend GET /usage (${e.status}); email counts are not measured`);
        return {
          provider: meta.id,
          takenAt: d.toISOString(),
          confidence: "estimated",
          usages: [{ key: "domains", used: domains.length, limit: limitOf("domains") }],
          warnings,
        };
      }
    },

    /**
     * Provisions (or reuses) the optional sender domain and mints a least-privilege `sending_access`
     * API key scoped to that domain. The key token goes only into `secrets.apiKey` (OS keychain).
     */
    async deploy(input, cred) {
      if (input.spec.layer !== "email") throw new NotImplementedError(meta.id, `deploy(${input.spec.layer})`);
      const region = resendRegionFor(input.regionHint);
      const wantedDomain = input.spec.domain?.toLowerCase();
      let domain: ResendDomain | undefined;
      let createdDomain = false;

      if (wantedDomain) {
        const existing = (await listDomains(cred)).find((d) => d.name.toLowerCase() === wantedDomain);
        if (existing) {
          domain = existing;
          input.log(`Resend domain ${existing.name} already exists (status: ${existing.status ?? "unknown"}); reusing it`);
        } else {
          const { data } = await api(cred).post<ResendDomain>("/domains", { name: wantedDomain, region });
          domain = data;
          createdDomain = true;
          input.log(`Resend domain ${data.name} created in ${data.region ?? region}`);
        }
      }

      try {
        const keyBody: Record<string, string> = {
          name: apiKeyNameFor(input.resourceName),
          permission: "sending_access",
          ...(domain ? { domain_id: domain.id } : {}),
        };
        const { data: key } = await api(cred).post<{ id: string; token: string }>("/api-keys", keyBody);
        if (!key.id || !key.token) throw new Error("Resend did not return an API key id and token.");
        const from = input.spec.from ?? (domain ? `noreply@${domain.name}` : "onboarding@resend.dev");
        if (!domain && !input.spec.from) {
          input.log("No `domain:` set; using onboarding@resend.dev (can only deliver to your own Resend account email until you add a verified domain)");
        }
        input.log(`Resend sending-only API key created${domain ? ` (scoped to ${domain.name})` : ""}`);
        return {
          resourceId: `${key.id}/${domain?.id ?? "-"}/${createdDomain ? "created" : "existing"}`,
          outputs: {
            apiUrl: RESEND_API,
            from,
            keyId: key.id,
            region: domain?.region ?? region,
            ...(domain ? { domain: domain.name, domainId: domain.id } : {}),
          },
          secrets: { apiKey: key.token },
        };
      } catch (e) {
        if (createdDomain && domain) await deleteIgnoringMissing(cred, `/domains/${encodeURIComponent(domain.id)}`).catch(() => {});
        throw explain(e);
      }
    },

    /** Attach or verify a sender domain and return the SPF/DKIM DNS records still to add. Idempotent. */
    async domain({ resourceId, layer, outputs }, hostname, cred): Promise<DomainStatus> {
      if (layer !== "email") throw new Error(`Resend can't attach a domain to a ${layer}`);
      const client = api(cred);
      const [, idFromResource] = resourceId.split("/");
      let domainId = outputs.domainId || (idFromResource && idFromResource !== "-" ? idFromResource : undefined);
      if (!domainId) {
        const existing = (await listDomains(cred)).find((d) => d.name.toLowerCase() === hostname.toLowerCase());
        if (existing) domainId = existing.id;
        else {
          const { data } = await client.post<ResendDomain>("/domains", { name: hostname });
          domainId = data.id;
        }
      }
      const { data: detail } = await client.get<ResendDomain>(`/domains/${encodeURIComponent(domainId)}`);
      if (detail.status === "verified") {
        return { hostname, status: "active", records: [], detail: "SPF and DKIM verified" };
      }
      // Trigger verification check so polling picks up newly added DNS records.
      if (detail.status === "not_started" || detail.status === "pending" || detail.status === "temporary_failure" || detail.status === "partially_verified") {
        await client.post(`/domains/${encodeURIComponent(domainId)}/verify`, {}).catch(() => {});
      }
      const records = toDnsRecords(detail.records, hostname);
      return {
        hostname,
        status: "pending",
        records,
        detail: `waiting for DNS verification (${detail.status ?? "pending"})`,
      };
    },

    /** True while the minted sending API key (and domain, if any) still exist. */
    async exists({ resourceId, layer }, cred): Promise<boolean> {
      if (layer !== "email") return false;
      const [keyId, domainId] = splitId(resourceId);
      const keys = await listApiKeys(cred);
      if (!keys.some((k) => k.id === keyId)) return false;
      if (domainId !== "-") {
        try {
          await api(cred).get(`/domains/${encodeURIComponent(domainId)}`);
        } catch (e) {
          if (e instanceof ProviderApiError && e.status === 404) return false;
          throw e;
        }
      }
      return true;
    },

    /** Deletes the sending API key, and the domain only if deploy() created it. */
    async destroy({ resourceId, layer }, cred): Promise<void> {
      if (layer !== "email") throw new NotImplementedError(meta.id, `destroy(${layer})`);
      const [keyId, domainId, origin] = splitId(resourceId);
      await deleteIgnoringMissing(cred, `/api-keys/${encodeURIComponent(keyId)}`);
      if (origin === "created" && domainId !== "-") {
        await deleteIgnoringMissing(cred, `/domains/${encodeURIComponent(domainId)}`);
      }
    },

    /** Existing Resend domains, for `freeweave adopt`. Read-only. */
    async discover(cred): Promise<Discovery> {
      const domains = await listDomains(cred);
      const resources: DiscoveredResource[] = domains.map((d) => ({
        resourceId: `-/${d.id}/existing`,
        name: d.name,
        layer: "email",
        region: d.region,
        outputs: {
          apiUrl: RESEND_API,
          domain: d.name,
          domainId: d.id,
          from: `noreply@${d.name}`,
          ...(d.region ? { region: d.region } : {}),
        },
        meta: { domain: d.name },
        secretOutputs: [{ key: "apiKey", hint: "Resend sending API key (re_…) from https://resend.com/api-keys" }],
        ...(d.status && d.status !== "verified" ? { notes: [`domain status is ${d.status}`] } : {}),
      }));
      return { resources, warnings: [] };
    },

    setup(): SetupGuide {
      return {
        steps: [
          "Open https://resend.com/api-keys and click Create API Key.",
          "Pick Full access (FreeWeave uses it only at deploy time to mint a scoped sending-only key for your app).",
          "Copy the re_… key and run: freeweave keys add resend",
        ],
      };
    },
  };
}

function splitId(id: string): [string, string, string] {
  const parts = id.split("/");
  if (parts.length !== 3 || parts.some((p) => !p)) {
    throw new Error(`Unexpected Resend resource id "${id}" (expected <keyId>/<domainId|->/<created|existing>).`);
  }
  return parts as [string, string, string];
}

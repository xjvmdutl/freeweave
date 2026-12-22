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
  type SetupGuide,
} from "@freeweave/core";
import { meta } from "./meta.js";

export const BREVO_API = "https://api.brevo.com/v3";

const TOKEN_HELP =
  "Use a Brevo v3 API key (xkeysib-… from https://app.brevo.com/settings/keys/api — not an SMTP key)";

export interface BrevoPlan {
  type?: string;
  isCurrent?: boolean;
  credits?: number;
  creditsType?: string;
}

export interface BrevoAccount {
  email: string;
  firstName?: string;
  lastName?: string;
  companyName?: string;
  user_id?: number;
  organization_id?: string;
  plan?: BrevoPlan[];
  relay?: {
    enabled?: boolean;
    data?: {
      userName?: string;
      relay?: string;
      port?: number;
    };
  };
}

export interface BrevoDnsEntry {
  type?: string;
  value?: string;
  host_name?: string;
  status?: boolean;
}

export interface BrevoDomainConfig {
  domain?: string;
  domain_name?: string;
  verified?: boolean;
  authenticated?: boolean;
  dns_records?: Record<string, BrevoDnsEntry | undefined>;
}

interface BrevoDomainListItem {
  id?: number | string;
  domain_name: string;
  authenticated?: boolean;
  verified?: boolean;
}

interface BrevoSender {
  id: number | string;
  name?: string;
  email: string;
  active?: boolean;
}

export interface BrevoAdapterOptions {
  fetch?: FetchLike;
  now?: () => Date;
}

function trimEndChar(s: string, ch: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === ch) end--;
  return s.slice(0, end);
}

/** Parse `"Acme <hello@example.com>"` or `"noreply@example.com"` into `{ name, email }`. */
export function parseSenderFrom(from: string, fallbackName: string): { name: string; email: string } {
  const trimmed = from.trim();
  const lt = trimmed.indexOf("<");
  const gt = trimmed.lastIndexOf(">");
  if (lt >= 0 && gt === trimmed.length - 1 && gt > lt + 1) {
    const inner = trimmed.slice(lt + 1, gt).trim();
    if (inner.includes("@") && !/\s/.test(inner)) {
      let display = trimmed.slice(0, lt).trim();
      if (display.startsWith('"') && display.endsWith('"') && display.length >= 2) {
        display = display.slice(1, -1).trim();
      }
      return { name: display || fallbackName, email: inner.toLowerCase() };
    }
  }
  return { name: fallbackName, email: trimmed.toLowerCase() };
}

/** Qualify a Brevo `host_name` (often trailing-dot or empty for apex) against `hostname`. */
export function qualifyBrevoHost(hostName: string | undefined, hostname: string): string {
  const host = trimEndChar(hostname, ".").toLowerCase();
  const raw = trimEndChar((hostName ?? "").trim(), ".");
  if (!raw || raw === "@") return host;
  const lower = raw.toLowerCase();
  if (lower === host || lower.endsWith(`.${host}`)) return raw;
  return `${raw}.${host}`;
}

const DNS_TYPES = new Set<DnsRecord["type"]>(["A", "AAAA", "CNAME", "TXT", "NS", "MX"]);

function toDnsRecords(dnsRecords: BrevoDomainConfig["dns_records"], hostname: string): DnsRecord[] {
  if (!dnsRecords) return [];
  const out: DnsRecord[] = [];
  for (const entry of Object.values(dnsRecords)) {
    if (!entry || entry.status === true || !entry.type || !entry.value) continue;
    const type = entry.type.toUpperCase() as DnsRecord["type"];
    if (!DNS_TYPES.has(type)) continue;
    out.push({
      type,
      name: qualifyBrevoHost(entry.host_name, hostname),
      value: entry.value,
    });
  }
  return out;
}

export function createBrevoAdapter(options: BrevoAdapterOptions = {}): ProviderAdapter {
  const now = options.now ?? (() => new Date());

  const api = (cred: Credential) =>
    jsonClient({
      provider: "Brevo",
      baseUrl: BREVO_API,
      token: "",
      auth: "none",
      headers: { "api-key": cred.token.trim() },
      fetch: options.fetch,
    });

  const explain = (e: unknown): unknown =>
    e instanceof ProviderApiError && (e.status === 401 || e.status === 403) ? new Error(`${e.message}. ${TOKEN_HELP}.`) : e;

  async function getAccount(cred: Credential): Promise<BrevoAccount> {
    try {
      const { data } = await api(cred).get<BrevoAccount>("/account");
      if (!data.email) throw new Error(`Brevo returned no account email for this key. ${TOKEN_HELP}.`);
      return data;
    } catch (e) {
      throw explain(e);
    }
  }

  async function listDomains(cred: Credential): Promise<BrevoDomainListItem[]> {
    const { data } = await api(cred).get<{ domains?: BrevoDomainListItem[] }>("/senders/domains");
    return data.domains ?? [];
  }

  async function listSenders(cred: Credential): Promise<BrevoSender[]> {
    const { data } = await api(cred).get<{ senders?: BrevoSender[] }>("/senders");
    return data.senders ?? [];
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

    /** GET /v3/account — returns the real Brevo organization/user account id. */
    async verify(cred: Credential): Promise<AccountIdentity> {
      const account = await getAccount(cred);
      const accountId =
        account.organization_id ||
        (account.user_id !== undefined ? String(account.user_id) : account.email.toLowerCase());
      return {
        provider: meta.id,
        accountId,
        label: account.companyName ? `${account.companyName} (${account.email})` : account.email,
      };
    },

    /**
     * Today's email usage from GET /v3/account (remaining Free daily sendLimit credits) and
     * GET /v3/smtp/statistics/aggregatedReport (today's transactional requests).
     */
    async quota(cred: Credential): Promise<QuotaSnapshot> {
      const d = now();
      const today = d.toISOString().slice(0, 10);
      const nextDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
      const dailyLimit = limitOf("emailsPerDay");
      const account = await getAccount(cred);
      const warnings: string[] = [];

      const freePlan = (account.plan ?? []).find((p) => (p.type ?? "").toLowerCase() === "free");
      if (!freePlan) {
        warnings.push("This Brevo account does not list an active Free plan; usage is still compared against the Free 300/day cap");
      }

      let todayRequests = 0;
      try {
        const { data: stats } = await api(cred).get<{ requests?: number }>(
          `/smtp/statistics/aggregatedReport?startDate=${today}&endDate=${today}`,
        );
        todayRequests = stats.requests ?? 0;
      } catch (e) {
        if (e instanceof ProviderApiError && (e.status === 400 || e.status === 404)) {
          todayRequests = 0;
        } else {
          throw explain(e);
        }
      }

      const fromCredits =
        freePlan?.credits !== undefined && freePlan.credits <= dailyLimit ? Math.max(0, dailyLimit - freePlan.credits) : 0;
      const used = Math.max(todayRequests, fromCredits);

      return {
        provider: meta.id,
        takenAt: d.toISOString(),
        confidence: "official",
        usages: [{ key: "emailsPerDay", used, limit: dailyLimit, resetsAt: nextDay }],
        warnings,
      };
    },

    /**
     * Registers (or reuses) the optional sender domain and sender identity, and returns API/SMTP
     * wiring outputs. The v3 API key is placed in `secrets.apiKey` (OS keychain only, never state.json).
     */
    async deploy(input, cred) {
      if (input.spec.layer !== "email") throw new NotImplementedError(meta.id, `deploy(${input.spec.layer})`);
      const account = await getAccount(cred);
      const wantedDomain = input.spec.domain?.toLowerCase();
      let createdDomain = false;
      let createdSenderId: string | undefined;

      if (wantedDomain) {
        const existing = (await listDomains(cred)).find((d) => d.domain_name.toLowerCase() === wantedDomain);
        if (existing) {
          input.log(`Brevo domain ${existing.domain_name} already exists; reusing it`);
        } else {
          await api(cred).post("/senders/domains", { name: wantedDomain });
          createdDomain = true;
          input.log(`Brevo domain ${wantedDomain} added (authenticate DNS records to send from it)`);
        }
      }

      const from = input.spec.from ?? (wantedDomain ? `noreply@${wantedDomain}` : account.email);
      const parsed = parseSenderFrom(from, input.project);

      try {
        if (wantedDomain || input.spec.from) {
          const senders = await listSenders(cred);
          const hit = senders.find((s) => s.email.toLowerCase() === parsed.email);
          if (!hit) {
            try {
              const { data } = await api(cred).post<{ id?: number | string }>("/senders", {
                name: parsed.name,
                email: parsed.email,
              });
              if (data.id !== undefined) createdSenderId = String(data.id);
              input.log(`Brevo sender ${parsed.email} registered`);
            } catch (e) {
              if (!(e instanceof ProviderApiError && e.status === 400 && /exist|duplicate/i.test(e.detail))) throw e;
            }
          }
        }
      } catch (e) {
        if (createdDomain && wantedDomain) {
          await deleteIgnoringMissing(cred, `/senders/domains/${encodeURIComponent(wantedDomain)}`).catch(() => {});
        }
        throw explain(e);
      }

      const smtpHost = account.relay?.data?.relay ?? "smtp-relay.brevo.com";
      const smtpPort = String(account.relay?.data?.port ?? 587);
      const smtpUser = account.relay?.data?.userName;

      input.log("Brevo Free allows 300 emails/day (outbound HTTP API https://api.brevo.com/v3/smtp/email)");
      return {
        resourceId: `${wantedDomain ?? "-"}/${createdDomain ? "created" : "existing"}/${createdSenderId ?? "-"}`,
        outputs: {
          apiUrl: BREVO_API,
          from,
          smtpHost,
          smtpPort,
          ...(smtpUser ? { smtpUser } : {}),
          ...(wantedDomain ? { domain: wantedDomain } : {}),
        },
        secrets: { apiKey: cred.token.trim() },
      };
    },

    /** Attach/authenticate a Brevo sender domain and return remaining DKIM/DMARC/verification DNS records. */
    async domain({ layer }, hostname, cred): Promise<DomainStatus> {
      if (layer !== "email") throw new Error(`Brevo can't attach a domain to a ${layer}`);
      const client = api(cred);
      const encoded = encodeURIComponent(hostname);
      let config: BrevoDomainConfig;
      try {
        config = (await client.get<BrevoDomainConfig>(`/senders/domains/${encoded}`)).data;
      } catch (e) {
        if (!(e instanceof ProviderApiError && e.status === 404)) throw explain(e);
        await client.post("/senders/domains", { name: hostname });
        config = (await client.get<BrevoDomainConfig>(`/senders/domains/${encoded}`)).data;
      }

      if (config.authenticated) {
        return { hostname, status: "active", records: [], detail: "DKIM and domain authenticated" };
      }

      // Ask Brevo to re-check DNS records; ignore transient verification errors.
      try {
        await client.put(`/senders/domains/${encoded}/authenticate`, {});
        config = (await client.get<BrevoDomainConfig>(`/senders/domains/${encoded}`)).data;
      } catch {
        // Still unauthenticated; report the current DNS records below.
      }

      if (config.authenticated) {
        return { hostname, status: "active", records: [], detail: "DKIM and domain authenticated" };
      }

      return {
        hostname,
        status: "pending",
        records: toDnsRecords(config.dns_records, hostname),
        detail: "waiting for DNS authentication",
      };
    },

    /** True while the domain (if any) or account still exists. */
    async exists({ resourceId, layer }, cred): Promise<boolean> {
      if (layer !== "email") return false;
      const [domain] = splitId(resourceId);
      if (domain !== "-") {
        try {
          await api(cred).get(`/senders/domains/${encodeURIComponent(domain)}`);
          return true;
        } catch (e) {
          if (e instanceof ProviderApiError && e.status === 404) return false;
          throw e;
        }
      }
      await getAccount(cred);
      return true;
    },

    /** Deletes only the sender/domain that deploy() created. Never deletes pre-existing ones. */
    async destroy({ resourceId, layer }, cred): Promise<void> {
      if (layer !== "email") throw new NotImplementedError(meta.id, `destroy(${layer})`);
      const [domain, origin, senderId] = splitId(resourceId);
      if (senderId !== "-") {
        await deleteIgnoringMissing(cred, `/senders/${encodeURIComponent(senderId)}`);
      }
      if (origin === "created" && domain !== "-") {
        await deleteIgnoringMissing(cred, `/senders/domains/${encodeURIComponent(domain)}`);
      }
    },

    /** Existing Brevo sender domains, for `freeweave adopt`. Read-only. */
    async discover(cred): Promise<Discovery> {
      const domains = await listDomains(cred);
      const resources: DiscoveredResource[] = domains.map((d) => ({
        resourceId: `${d.domain_name}/existing/-`,
        name: d.domain_name,
        layer: "email",
        outputs: {
          apiUrl: BREVO_API,
          domain: d.domain_name,
          from: `noreply@${d.domain_name}`,
          smtpHost: "smtp-relay.brevo.com",
          smtpPort: "587",
        },
        meta: { domain: d.domain_name },
        secretOutputs: [{ key: "apiKey", hint: "Brevo v3 API key (xkeysib-…) from https://app.brevo.com/settings/keys/api" }],
        ...(d.authenticated === false ? { notes: ["domain is not yet authenticated"] } : {}),
      }));
      return { resources, warnings: [] };
    },

    setup(): SetupGuide {
      return {
        steps: [
          "Open https://app.brevo.com/settings/keys/api and click Generate a new API key.",
          "Copy the v3 API key (starts with xkeysib-…, not an SMTP key).",
          "Run: freeweave keys add brevo",
        ],
      };
    },
  };
}

function splitId(id: string): [string, string, string] {
  const parts = id.split("/");
  if (parts.length !== 3 || parts.some((p) => !p)) {
    throw new Error(`Unexpected Brevo resource id "${id}" (expected <domain|->/<created|existing>/<senderId|->).`);
  }
  return parts as [string, string, string];
}

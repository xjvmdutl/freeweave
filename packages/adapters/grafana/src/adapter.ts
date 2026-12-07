import {
  base64,
  jsonClient,
  NotImplementedError,
  ProviderApiError,
  type AccountIdentity,
  type Credential,
  type FetchLike,
  type ProviderAdapter,
  type QuotaSnapshot,
  type QuotaUsage,
} from "@freeweave/core";
import { meta } from "./meta.js";

export const GRAFANA_API = "https://grafana.com/api";
/** Access policies and their tokens live on www.grafana.com, per region. */
export const GRAFANA_AUTH_API = "https://www.grafana.com/api/v1";

/** What the stack's own token may do: send telemetry, nothing else. */
export const OTLP_SCOPES = ["metrics:write", "logs:write", "traces:write"] as const;

/** Scopes the Cloud Access Policy behind the key needs (realm: the organization). */
export const REQUIRED_SCOPES = [
  "orgs:read",
  "stacks:read",
  "stacks:write",
  "stacks:delete",
  "accesspolicies:read",
  "accesspolicies:write",
  "accesspolicies:delete",
  "org-billing-info:read",
] as const;

const TOKEN_HELP =
  `Use ORG_SLUG:glc_… — a Cloud Access Policy token for your organization (grafana.com → My Account → Access Policies, realm: your org) with the scopes ${REQUIRED_SCOPES.join(", ")}`;

interface Org {
  id: number | string;
  slug: string;
  name?: string;
}
export interface GrafanaStack {
  id: number;
  slug: string;
  name?: string;
  url?: string;
  status?: string;
  regionSlug?: string;
  labels?: Record<string, string>;
  hmInstancePromCurrentActiveSeries?: number;
}
interface Paged<T> {
  items?: T[];
}
interface Region {
  slug: string;
  status?: string;
  provider?: string;
}
interface BilledItem {
  dimensionId?: string;
  dimensionName?: string;
  unit?: string;
  includedUsage?: number;
  totalUsage?: number;
  overage?: number;
  amountDue?: number;
}
interface Policy {
  id: string;
  name?: string;
}

export interface GrafanaAdapterOptions {
  fetch?: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** How long deploy waits for a new stack to become active. */
  readyTimeoutMs?: number;
}

/**
 * The key is "ORG_SLUG:glc_…". A bare "glc_…" also works when its payload names the org (`"o"`), which
 * Grafana does not document; the slug form is the one to rely on.
 */
export function parseGrafanaToken(key: string): { org: string; token: string } {
  const i = key.indexOf(":");
  if (i > 0) {
    const org = key.slice(0, i).trim();
    const token = key.slice(i + 1).trim();
    if (org && token.startsWith("glc_")) return { org, token };
  } else if (key.trim().startsWith("glc_")) {
    const token = key.trim();
    const org = orgFromPayload(token);
    if (org) return { org, token };
    throw new Error(`Couldn't tell which organization this token belongs to. ${TOKEN_HELP}.`);
  }
  throw new Error(`The Grafana Cloud key isn't ORG_SLUG:glc_…. ${TOKEN_HELP}.`);
}

function orgFromPayload(token: string): string | undefined {
  try {
    const json = JSON.parse(atob(token.slice(4).replace(/-/g, "+").replace(/_/g, "/"))) as { o?: string | number };
    return json.o === undefined ? undefined : String(json.o);
  } catch {
    return undefined;
  }
}

/** Stack slugs: lower-case letters and digits, starting with a letter, at most 29 characters. */
export function stackSlugFor(resourceName: string): string {
  const s = resourceName.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^[0-9]+/, "").slice(0, 29);
  return s || "freeweave";
}

/** Access policy names: lower-case a-z, 0-9, "-" and "_", at most 255 characters. */
export function policyNameFor(resourceName: string): string {
  return `freeweave-${resourceName.toLowerCase().replace(/[^a-z0-9_-]/g, "-")}`.slice(0, 255);
}

/** FreeWeave region hint → patterns for Grafana stack-region slugs, best first. */
export function grafanaRegionPreference(hint?: string): RegExp[] {
  if (hint === "ap-northeast") return [/ap-northeast/, /ap-southeast/, /^au$|au-/];
  if (hint === "ap-south") return [/ap-south(?!east)/, /ap-southeast/];
  if (hint?.startsWith("ap-")) return [/ap-southeast/, /^au$|au-/, /ap-northeast/];
  if (hint === "eu-west") return [/^eu$/, /gb-south|eu-west/, /eu-/];
  if (hint?.startsWith("eu-")) return [/^eu$/, /eu-/];
  if (hint === "us-west") return [/us-west/, /^us$/, /us-/];
  return [/^us$/, /us-east/, /us-/];
}

/** The gateway host from /connections plus /otlp, the base path OTLP/HTTP SDKs append /v1/<signal> to. */
export function otlpBaseUrl(otlpHttpUrl: string): string {
  let u = otlpHttpUrl;
  while (u.endsWith("/")) u = u.slice(0, -1);
  return u.endsWith("/otlp") ? u : `${u}/otlp`;
}

/** The value for OTEL_EXPORTER_OTLP_HEADERS: Basic auth with the stack's instance id as the user. */
export function otlpHeadersFor(instanceId: string | number, token: string): string {
  return `Authorization=Basic ${base64(`${instanceId}:${token}`)}`;
}

const LIVE = (s: GrafanaStack) => !s.status || !/delet/i.test(s.status);

export function createGrafanaAdapter(options: GrafanaAdapterOptions = {}): ProviderAdapter {
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const readyTimeoutMs = options.readyTimeoutMs ?? 5 * 60_000;

  const client = (cred: Credential, baseUrl = GRAFANA_API) =>
    jsonClient({ provider: "Grafana Cloud", baseUrl, token: parseGrafanaToken(cred.token).token, fetch: options.fetch });

  const explain = (e: unknown): unknown =>
    e instanceof ProviderApiError && (e.status === 401 || e.status === 403) ? new Error(`${e.message}. ${TOKEN_HELP}.`) : e;

  async function orgOf(cred: Credential): Promise<Org> {
    const { org } = parseGrafanaToken(cred.token);
    try {
      const { data } = await client(cred).get<Org>(`/orgs/${encodeURIComponent(org)}`);
      return data;
    } catch (e) {
      throw explain(e);
    }
  }

  async function stacksOf(cred: Credential, org: Org): Promise<GrafanaStack[]> {
    const { data } = await client(cred).get<Paged<GrafanaStack>>(`/instances?orgSlug=${encodeURIComponent(org.slug)}`);
    return (data.items ?? []).filter(LIVE);
  }

  /** This month's billed usage, or the reason it can't be read. */
  async function billed(cred: Credential, org: Org): Promise<BilledItem[] | string> {
    const d = now();
    try {
      const { data } = await client(cred).get<Paged<BilledItem>>(
        `/orgs/${encodeURIComponent(org.slug)}/billed-usage?month=${d.getUTCMonth() + 1}&year=${d.getUTCFullYear()}`,
      );
      return data.items ?? [];
    } catch (e) {
      if (e instanceof ProviderApiError) return `Couldn't read Grafana Cloud billed usage (${e.status}); the key needs orgs:read and org-billing-info:read`;
      throw e;
    }
  }

  async function pickRegion(cred: Credential, hint: string | undefined): Promise<string> {
    const { data } = await client(cred).get<Paged<Region>>("/stack-regions");
    const regions = (data.items ?? []).filter((r) => !r.status || r.status === "active");
    for (const re of grafanaRegionPreference(hint)) {
      const hit = regions.find((r) => re.test(r.slug));
      if (hit) return hit.slug;
    }
    return regions.find((r) => r.slug === "us")?.slug ?? regions[0]?.slug ?? "us";
  }

  async function waitActive(cred: Credential, slug: string): Promise<GrafanaStack> {
    const deadline = now().getTime() + readyTimeoutMs;
    for (;;) {
      const { data } = await client(cred).get<GrafanaStack>(`/instances/${encodeURIComponent(slug)}`);
      if (!data.status || data.status === "active") return data;
      if (now().getTime() >= deadline) throw new Error(`Grafana Cloud stack ${slug} wasn't active after ${Math.round(readyTimeoutMs / 60_000)} minutes (still ${data.status}).`);
      await sleep(5_000);
    }
  }

  const auth = (cred: Credential) => client(cred, GRAFANA_AUTH_API);
  const q = (region: string) => `region=${encodeURIComponent(region)}`;

  async function deleteIgnoringMissing(cred: Credential, path: string): Promise<void> {
    try {
      await auth(cred).del(path);
    } catch (e) {
      if (!(e instanceof ProviderApiError && e.status === 404)) throw e;
    }
  }

  return {
    meta,
    implemented: { verify: true, quota: true, deploy: ["observability"] },

    /** The organization named in the key is the account; reading it proves the token works. */
    async verify(cred: Credential): Promise<AccountIdentity> {
      const org = await orgOf(cred);
      return { provider: meta.id, accountId: String(org.id), label: org.name ? `${org.name} (${org.slug})` : org.slug };
    },

    /**
     * Stacks in the org, the stacks' live active series (official: the stack object), and this month's
     * logs and traces from the billed-usage API. Billed usage above the included amount, or any amount
     * due, is a warning: Free should show neither.
     */
    async quota(cred: Credential): Promise<QuotaSnapshot> {
      const org = await orgOf(cred);
      const stacks = await stacksOf(cred, org);
      const limitOf = (k: string) => meta.quotas.find((x) => x.key === k)!.limit;
      const d = now();
      const nextMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
      const usages: QuotaUsage[] = [
        { key: "stacks", used: stacks.length, limit: limitOf("stacks") },
        { key: "activeSeries", used: stacks.reduce((n, s) => n + (s.hmInstancePromCurrentActiveSeries ?? 0), 0), limit: limitOf("activeSeries") },
      ];
      const warnings: string[] = [];
      const items = await billed(cred, org);
      if (typeof items === "string") warnings.push(items);
      else {
        for (const [key, re] of [["logsGB", /^logs?$/i], ["tracesGB", /^traces?$/i]] as const) {
          const item = items.find((i) => re.test(i.dimensionName ?? ""));
          usages.push({ key, used: item?.totalUsage ?? 0, limit: limitOf(key), resetsAt: nextMonth });
        }
        for (const i of items) {
          const name = i.dimensionName ?? i.dimensionId ?? "usage";
          if ((i.overage ?? 0) > 0 || (i.includedUsage !== undefined && (i.totalUsage ?? 0) > i.includedUsage)) {
            warnings.push(
              `Grafana Cloud ${name}: ${i.totalUsage ?? "?"} ${i.unit ?? ""} this month is over the ${i.includedUsage ?? "?"} included; on Free the excess is not billed but may be discarded`.replace(/ {2,}/g, " "),
            );
          }
          if ((i.amountDue ?? 0) > 0) warnings.push(`Grafana Cloud ${name} has ${i.amountDue} due this month: this organization is not on the Free plan`);
        }
      }
      for (const s of stacks) {
        const series = s.hmInstancePromCurrentActiveSeries ?? 0;
        if (series > limitOf("activeSeries")) warnings.push(`Grafana Cloud stack ${s.slug} has ${series} active series, over the Free 10,000; series above it may be discarded`);
      }
      return { provider: meta.id, takenAt: d.toISOString(), confidence: "official", usages, warnings };
    },

    /**
     * Uses the org's one stack, or creates it near the region hint, then makes an access policy limited
     * to that stack with metrics/logs/traces:write and a token for it. Outputs the OTLP endpoint; the
     * token and a ready OTEL_EXPORTER_OTLP_HEADERS value are secrets. Never changes the plan or billing.
     */
    async deploy(input, cred) {
      if (input.spec.layer !== "observability") throw new NotImplementedError(meta.id, `deploy(${input.spec.layer})`);
      const org = await orgOf(cred);
      const items = await billed(cred, org);
      if (typeof items !== "string" && items.some((i) => (i.amountDue ?? 0) > 0)) {
        throw new Error(`Grafana Cloud org ${org.slug} has billed usage due this month, so it isn't on the Free plan; FreeWeave only deploys to Free.`);
      }

      const existing = await stacksOf(cred, org);
      let stack: GrafanaStack;
      let created = false;
      if (existing.length > 0) {
        stack = existing[0]!;
        input.log(`Grafana Cloud stack ${stack.slug} already exists in ${org.slug}; using it (Free allows one stack)`);
        if (existing.length > 1) input.log(`The org has ${existing.length} stacks; FreeWeave sends telemetry to ${stack.slug}`);
      } else {
        const region = await pickRegion(cred, input.regionHint);
        const slug = stackSlugFor(input.resourceName);
        const { data } = await client(cred).post<GrafanaStack>("/instances", {
          name: slug,
          slug,
          region,
          description: `FreeWeave ${input.project}`,
          labels: { "managed-by": "freeweave" },
        });
        created = true;
        input.log(`Grafana Cloud stack ${data.slug ?? slug} creating in ${region}`);
        stack = data;
      }

      let policyId: string | undefined;
      try {
        if (created) stack = await waitActive(cred, stack.slug);
        const region = stack.regionSlug;
        if (!region) throw new Error(`Grafana Cloud didn't say which region stack ${stack.slug} is in.`);
        const name = policyNameFor(input.resourceName);
        const policyBody = {
          name,
          displayName: `FreeWeave ${input.resourceName} (OTLP write)`,
          scopes: [...OTLP_SCOPES],
          realms: [{ type: "stack", identifier: String(stack.id), labelPolicies: [] }],
        };
        try {
          const { data } = await auth(cred).post<Policy>(`/accesspolicies?${q(region)}`, policyBody);
          policyId = data.id;
        } catch (e) {
          if (!(e instanceof ProviderApiError && e.status === 409)) throw explain(e);
          // Left over from an earlier deploy: reuse it, and give it a new token below.
          const { data } = await auth(cred).get<Paged<Policy>>(`/accesspolicies?${q(region)}&name=${encodeURIComponent(name)}`);
          policyId = data.items?.find((p) => p.name === name)?.id;
          if (!policyId) throw e;
        }
        const { data: tok } = await auth(cred).post<{ id: string; token: string }>(`/tokens?${q(region)}`, {
          accessPolicyId: policyId,
          name: `${name}-${now().getTime().toString(36)}`.slice(0, 255),
          displayName: `FreeWeave ${input.resourceName}`,
        });
        const { data: conn } = await client(cred).get<{ otlpHttpUrl?: string }>(`/instances/${encodeURIComponent(stack.slug)}/connections`);
        if (!conn.otlpHttpUrl) throw new Error(`Grafana Cloud stack ${stack.slug} has no OTLP endpoint in its connections.`);
        const otlpUrl = otlpBaseUrl(conn.otlpHttpUrl);
        input.log(`Grafana Cloud OTLP endpoint ${otlpUrl} (token limited to ${OTLP_SCOPES.join(", ")} on ${stack.slug})`);
        input.log("Grafana Cloud Free keeps 14 days of data and has no charges; FreeWeave never adds a payment method or changes the plan");
        return {
          resourceId: [region, policyId, tok.id, stack.slug, created ? "created" : "existing"].join("/"),
          outputs: {
            otlpUrl,
            stack: stack.slug,
            grafanaUrl: stack.url ?? `https://${stack.slug}.grafana.net`,
            instanceId: String(stack.id),
            region,
          },
          secrets: { token: tok.token, otlpHeaders: otlpHeadersFor(stack.id, tok.token) },
        };
      } catch (e) {
        if (policyId && stack.regionSlug) await deleteIgnoringMissing(cred, `/accesspolicies/${encodeURIComponent(policyId)}?${q(stack.regionSlug)}`).catch(() => {});
        if (created) await client(cred).del(`/instances/${encodeURIComponent(stack.slug)}`).catch(() => {});
        throw e;
      }
    },

    /**
     * Deletes the token and access policy deploy made, and the stack only if deploy created it
     * (resourceId "<region>/<policyId>/<tokenId>/<stack>/<created|existing>").
     */
    async destroy(resource, cred) {
      const [region, policyId, tokenId, slug, origin] = splitId(resource.resourceId);
      await deleteIgnoringMissing(cred, `/tokens/${encodeURIComponent(tokenId)}?${q(region)}`);
      await deleteIgnoringMissing(cred, `/accesspolicies/${encodeURIComponent(policyId)}?${q(region)}`);
      if (origin !== "created") return;
      try {
        await client(cred).del(`/instances/${encodeURIComponent(slug)}`);
      } catch (e) {
        if (!(e instanceof ProviderApiError && e.status === 404)) throw e;
      }
    },
  };
}

function splitId(id: string): [string, string, string, string, string] {
  const parts = id.split("/");
  if (parts.length !== 5 || parts.some((p) => !p)) {
    throw new Error(`Unexpected Grafana Cloud resource id "${id}" (expected <region>/<policyId>/<tokenId>/<stack>/<created|existing>).`);
  }
  return parts as [string, string, string, string, string];
}

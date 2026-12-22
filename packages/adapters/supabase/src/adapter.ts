import { randomBytes } from "node:crypto";
import {
  jsonClient,
  NotImplementedError,
  ProviderApiError,
  type AccountIdentity,
  type Credential,
  type DiscoveredResource,
  type Discovery,
  type FetchLike,
  type ProviderAdapter,
  type QuotaSnapshot,
  type QuotaUsage,
} from "@freeweave/core";
import { meta } from "./meta.js";

export const SUPABASE_API = "https://api.supabase.com";
const MB = 1_000_000;
const GB = 1_000_000_000;

/** Projects in these states don't count toward the two-free-projects limit. */
const NOT_ACTIVE = new Set(["INACTIVE", "REMOVED", "PAUSING", "GOING_DOWN"]);

/** Read-only sizes: the database and every object in Supabase Storage. */
export const SIZE_SQL = `select
  pg_database_size(current_database())::bigint as db_bytes,
  coalesce((select sum((metadata->>'size')::bigint) from storage.objects), 0)::bigint as storage_bytes`;

interface SupabaseProject {
  id: string;
  ref?: string;
  name: string;
  status: string;
  region?: string;
}

export interface SupabaseAdapterOptions {
  fetch?: FetchLike;
  now?: () => Date;
  /** Wait between status polls while a new project boots (injected in tests). */
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for ACTIVE_HEALTHY. Default 6 minutes. */
  readyTimeoutMs?: number;
}

export function createSupabaseAdapter(options: SupabaseAdapterOptions = {}): ProviderAdapter {
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const readyTimeoutMs = options.readyTimeoutMs ?? 6 * 60_000;
  const api = (cred: Credential) => jsonClient({ provider: "Supabase", baseUrl: SUPABASE_API, token: cred.token, fetch: options.fetch });

  return {
    meta,
    implemented: { verify: true, quota: true, deploy: ["database"] },

    /** GET /v1/profile — the Supabase user (X-Gotrue-Id) is the account, not an organization. */
    async verify(cred: Credential): Promise<AccountIdentity> {
      const res = await api(cred).get<{ gotrue_id?: string; primary_email?: string; username?: string }>("/v1/profile");
      const accountId = res.header("X-Gotrue-Id") ?? res.data?.gotrue_id;
      if (!accountId) throw new Error("Supabase did not return a user id for this token.");
      return { provider: meta.id, accountId, label: res.data?.primary_email ?? res.data?.username };
    },

    /** Active project count, per-project database size, total Storage size. */
    async quota(cred: Credential): Promise<QuotaSnapshot> {
      const client = api(cred);
      const { data: projects } = await client.get<SupabaseProject[]>("/v1/projects");
      const active = projects.filter((p) => !NOT_ACTIVE.has(p.status));
      const dbCap = meta.quotas.find((q) => q.key === "storageMB" && q.scope === "resource")!.limit;
      const limitOf = (key: string) => meta.quotas.find((q) => q.key === key)!.limit;
      const usages: QuotaUsage[] = [{ key: "activeProjects", used: active.length, limit: limitOf("activeProjects") }];
      const warnings: string[] = [];
      let storageBytes = 0;

      for (const p of active) {
        if (p.status !== "ACTIVE_HEALTHY") {
          warnings.push(`project "${p.name}" is ${p.status}; sizes skipped`);
          continue;
        }
        try {
          const { data: rows } = await client.post<{ db_bytes: number | string; storage_bytes: number | string }[]>(
            `/v1/projects/${p.ref ?? p.id}/database/query`,
            { query: SIZE_SQL, read_only: true },
          );
          const row = rows?.[0];
          const dbMB = round(Number(row?.db_bytes ?? 0) / MB);
          storageBytes += Number(row?.storage_bytes ?? 0);
          usages.push({ key: `storageMB[${p.name}]`, used: dbMB, limit: dbCap });
        } catch (e) {
          if (!(e instanceof ProviderApiError)) throw e;
          warnings.push(`project "${p.name}": ${e.message}`);
        }
      }
      usages.push({ key: "storageGB", used: round(storageBytes / GB, 3), limit: limitOf("storageGB") });
      if (active.length >= limitOf("activeProjects")) {
        warnings.push("both free projects are in use; a new Supabase database needs a paused or deleted project");
      }
      return { provider: meta.id, takenAt: now().toISOString(), confidence: "official", usages, warnings };
    },

    /**
     * New Supabase project with a generated database password. Waits until it is
     * ACTIVE_HEALTHY. The connection string and password are secret outputs.
     */
    async deploy(input, cred) {
      if (input.spec.layer !== "database") throw new NotImplementedError(meta.id, `deploy(${input.spec.layer})`);
      const client = api(cred);
      const { data: orgs } = await client.get<{ id: string; slug?: string; name?: string }[]>("/v1/organizations");
      const org = orgs[0];
      if (!org) throw new Error("This Supabase account has no organization to create a project in.");
      if (orgs.length > 1) input.log(`several Supabase organizations; using ${org.name ?? org.slug ?? org.id}`);

      const password = randomBytes(18).toString("base64url");
      const region = supabaseRegion(input.regionHint);
      const { data: created } = await client.post<{ id: string; ref?: string; name: string }>("/v1/projects", {
        name: input.resourceName,
        organization_slug: org.slug ?? org.id,
        region,
        db_pass: password,
      });
      const ref = created.ref ?? created.id;
      input.log(`Supabase project ${ref} created in ${region}; waiting for it to boot`);

      // Never throw after the project exists: it would be orphaned and the next `up` would create another.
      const deadline = Date.now() + readyTimeoutMs;
      let healthy = false;
      for (;;) {
        const { data: p } = await client.get<{ status: string }>(`/v1/projects/${ref}`);
        if (p.status === "ACTIVE_HEALTHY") {
          healthy = true;
          break;
        }
        if (Date.now() >= deadline) {
          input.log(`project ${ref} is still ${p.status}; recorded anyway — it becomes reachable once healthy`);
          break;
        }
        await sleep(10_000);
      }

      const host = `db.${ref}.supabase.co`;
      const pw = encodeURIComponent(password);
      const directUrl = `postgresql://postgres:${pw}@${host}:5432/postgres`;
      const pooler = healthy ? await poolerUrl(client, ref, pw, sleep) : null;
      if (!pooler) input.log("pooler address not available yet; DATABASE_URL uses the direct (IPv6-only) address");
      return {
        resourceId: ref,
        outputs: { ref, host, apiUrl: `https://${ref}.supabase.co`, region },
        // url: shared pooler (works over IPv4). directUrl: IPv6-only on the free plan.
        secrets: { url: pooler ?? directUrl, directUrl, password },
      };
    },
    /** Active projects, as Postgres databases. The database password can't be read back, so adopt asks for the connection string. */
    async discover(cred: Credential): Promise<Discovery> {
      const { data: projects } = await api(cred).get<SupabaseProject[]>("/v1/projects");
      const resources = (projects ?? [])
        .filter((p) => !NOT_ACTIVE.has(p.status))
        .map((p): DiscoveredResource => {
          const ref = p.ref ?? p.id;
          return {
            resourceId: ref,
            name: p.name,
            layer: "database",
            region: p.region,
            outputs: { ref, host: `db.${ref}.supabase.co`, apiUrl: `https://${ref}.supabase.co`, ...(p.region ? { region: p.region } : {}) },
            meta: { engine: "postgres" },
            secretOutputs: [{ key: "url", hint: "pooler connection string from the Supabase dashboard (Connect → Session pooler), postgresql://…" }],
            notes: p.status === "ACTIVE_HEALTHY" ? [] : [`status ${p.status}`],
          };
        });
      return { resources, warnings: [] };
    },

    /** Deletes the whole Supabase project (database, storage, auth). */
    async destroy(resource, cred) {
      await api(cred).del(`/v1/projects/${encodeURIComponent(resource.resourceId)}`);
    },
  };
}

/** FreeWeave region hint → Supabase (AWS) region. Default us-east-1. */
export function supabaseRegion(hint?: string): string {
  const map: Record<string, string> = {
    "ap-northeast": "ap-northeast-2",
    "ap-southeast": "ap-southeast-1",
    "us-east": "us-east-1",
    "us-west": "us-west-1",
    "eu-west": "eu-west-1",
    "eu-central": "eu-central-1",
  };
  return (hint && map[hint]) ?? "us-east-1";
}

interface PoolerConfig {
  database_type?: string;
  db_user: string;
  db_host: string;
  db_port: number;
  db_name: string;
}

/**
 * Shared-pooler (Supavisor) connection string. The pooler host can't be derived
 * from the region, so it comes from GET /v1/projects/{ref}/config/database/pooler.
 * It may take a moment after the project turns healthy, so retry a few times.
 */
async function poolerUrl(
  client: ReturnType<typeof jsonClient>,
  ref: string,
  encodedPassword: string,
  sleep: (ms: number) => Promise<void>,
): Promise<string | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { data } = await client.get<PoolerConfig[]>(`/v1/projects/${ref}/config/database/pooler`);
      const p = (data ?? []).find((c) => c.database_type === "PRIMARY") ?? data?.[0];
      if (p?.db_host) return `postgresql://${p.db_user}:${encodedPassword}@${p.db_host}:${p.db_port}/${p.db_name}`;
    } catch (e) {
      if (!(e instanceof ProviderApiError)) throw e;
    }
    await sleep(5_000);
  }
  return null;
}

const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;

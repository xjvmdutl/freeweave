import {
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
}

export function createSupabaseAdapter(options: SupabaseAdapterOptions = {}): ProviderAdapter {
  const now = options.now ?? (() => new Date());
  const api = (cred: Credential) => jsonClient({ provider: "Supabase", baseUrl: SUPABASE_API, token: cred.token, fetch: options.fetch });
  const notYet = (method: string) => async (): Promise<never> => {
    throw new NotImplementedError(meta.id, method);
  };

  return {
    meta,
    implemented: { verify: true, quota: true, deploy: false },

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

    plan: (component) => ({ provider: meta.id, component, actions: [`create Supabase project for ${component}`] }),
    deploy: notYet("deploy"),
    destroy: notYet("destroy"),
  };
}

const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;

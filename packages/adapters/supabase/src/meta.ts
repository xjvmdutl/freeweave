import type { AdapterMeta } from "@freeweave/core";

/**
 * Supabase Free plan: Postgres + Storage.
 *
 * Limits verified 2026-12-04 (https://supabase.com/docs/guides/platform/billing-on-supabase):
 * 500 MB database per project, 1 GB file storage, 5 GB egress, 50,000 MAU,
 * two free projects across organizations you own or administer (paused projects do not count).
 *
 * Terms reviewed 2026-12-04:
 * - https://supabase.com/terms: no clause restricting commercial use on the free plan and no
 *   clause about working around usage limits.
 * - https://supabase.com/aup §4.2: no "excessive number of accounts as a single user", no bulk or
 *   automated registration → one-account guard.
 *
 * Regions are not verified.
 */
export const meta: AdapterMeta = {
  id: "supabase",
  displayName: "Supabase",
  network: "supabase",
  layers: ["database", "storage"],
  engines: ["postgres"],
  regions: ["ap-northeast", "ap-southeast", "us-east", "eu-west"],
  quotas: [
    { key: "storageMB", unit: "MB", period: "none", limit: 500, layers: ["database"], scope: "resource" },
    { key: "storageGB", unit: "GB", period: "none", limit: 1, layers: ["storage"] },
    { key: "egressGB", unit: "GB", period: "month", limit: 5 },
    // Every new database is a new project; two free projects at most.
    { key: "activeProjects", unit: "count", period: "none", limit: 2, layers: ["database"], perComponent: 1 },
  ],
  limitsVerified: true,
  tos: {
    url: "https://supabase.com/terms",
    commercialAllowed: true,
    intentClause: false,
    reviewedAt: "2026-12-04",
  },
  usageApi: "official",
  sources: {
    limits: ["https://supabase.com/docs/guides/platform/billing-on-supabase"],
    terms: ["https://supabase.com/terms", "https://supabase.com/aup"],
  },
};

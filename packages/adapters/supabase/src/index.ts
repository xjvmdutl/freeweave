import { createStubAdapter, type AdapterMeta } from "@freeweave/core";

/**
 * Supabase (free plan): Postgres + Storage.
 * AUP forbids automated/bulk sign-up and an excessive number of accounts per user
 * (https://supabase.com/docs/company/aup) — enforced by the one-account guard.
 * Commercial use / intent clause NOT reviewed yet → conservative defaults.
 * Limits and regions are NOT verified.
 */
export const meta: AdapterMeta = {
  id: "supabase",
  displayName: "Supabase",
  network: "supabase",
  layers: ["database", "storage"],
  engines: ["postgres"],
  regions: ["ap-northeast", "ap-southeast", "us-east", "eu-west"],
  quotas: [
    { key: "storageMB", unit: "MB", period: "none", limit: 500, layers: ["database"] },
    { key: "storageGB", unit: "GB", period: "none", limit: 1, layers: ["storage"] },
  ],
  limitsVerified: false,
  tos: {
    url: "https://supabase.com/terms",
    commercialAllowed: false,
    intentClause: true,
    reviewedAt: null,
  },
  usageApi: "estimated",
};

export const adapter = createStubAdapter(meta);
export default adapter;

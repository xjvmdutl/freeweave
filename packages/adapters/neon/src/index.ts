import { createStubAdapter, type AdapterMeta } from "@freeweave/core";

/**
 * Neon Free plan: serverless Postgres.
 *
 * Limits verified 2026-12-04 (https://neon.com/docs/introduction/plans):
 * 1 GB storage per project (20 GB across free projects), 100 projects,
 * 100 CU-hours per project per month, 5 GB egress per project per month.
 *
 * Terms reviewed 2026-12-04:
 * - https://neon.com/terms-of-service: no commercial-use restriction and no clause on limits.
 * - https://neon.com/docs/security/acceptable-use-policy defers to the Databricks Acceptable Use
 *   Policy, which has NOT been reviewed yet → intent clause kept on (conservative).
 *
 * Regions are not verified.
 */
export const meta: AdapterMeta = {
  id: "neon",
  displayName: "Neon",
  network: "neon",
  layers: ["database"],
  engines: ["postgres"],
  regions: ["ap-southeast", "us-east", "us-west", "eu-central"],
  quotas: [
    { key: "storageMB", unit: "MB", period: "none", limit: 1_000, layers: ["database"], scope: "resource" },
    { key: "storageMB", unit: "MB", period: "none", limit: 20_000, layers: ["database"] },
  ],
  limitsVerified: true,
  tos: {
    url: "https://neon.com/terms-of-service",
    commercialAllowed: true,
    intentClause: true,
    reviewedAt: "2026-12-04",
  },
  usageApi: "estimated",
};

export const adapter = createStubAdapter(meta);
export default adapter;

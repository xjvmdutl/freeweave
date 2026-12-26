import type { AdapterMeta } from "@freeweave/core";

/**
 * Neon Free plan: serverless Postgres.
 *
 * Limits verified 2026-12-04 (https://neon.com/docs/introduction/plans):
 * 1 GB storage per project (20 GB across free projects), 100 projects,
 * 100 CU-hours per project per month, 5 GB egress per project per month.
 *
 * Free-tier behaviour (`freeTier`, same page, read 2026-12-14): "Scale to zero is always enabled (computes suspend
 * after 5 minutes of inactivity) and can't be disabled", so the first connection after that waits for the compute.
 *
 * Terms reviewed 2026-12-04:
 * - https://neon.com/terms-of-service: no commercial-use restriction and no clause on limits.
 * - https://neon.com/docs/security/acceptable-use-policy defers to the Databricks AUP
 *   (https://www.databricks.com/legal/acceptable-use-policy). Item 2(c) forbids using
 *   "any means to bypass usage limitations" → intent clause. It says nothing about
 *   commercial use of free plans.
 * - https://neon.com/docs/security/security-overview ("Abuse of resources"): no use outside
 *   "the intended resource usage and limits of the applicable Neon plan".
 * - Multiple accounts: no explicit clause; the one-account guard applies regardless.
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
    { key: "projects", unit: "count", period: "none", limit: 100, layers: ["database"], perComponent: 1 },
    { key: "storageMB", unit: "MB", period: "none", limit: 1_000, layers: ["database"], scope: "resource" },
    { key: "storageMB", unit: "MB", period: "none", limit: 20_000, layers: ["database"] },
  ],
  limitsVerified: true,
  tos: {
    url: "https://www.databricks.com/legal/acceptable-use-policy",
    commercialAllowed: true,
    intentClause: true,
    reviewedAt: "2026-12-04",
  },
  usageApi: "official",
  freeTier: [{ layers: ["database"], idleStopMinutes: 5 }],
  sources: {
    limits: ["https://neon.com/docs/introduction/plans"],
    terms: ["https://neon.com/terms-of-service", "https://neon.com/docs/security/acceptable-use-policy", "https://www.databricks.com/legal/acceptable-use-policy"],
  },
};

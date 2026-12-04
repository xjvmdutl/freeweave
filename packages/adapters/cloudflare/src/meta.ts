import type { AdapterMeta } from "@freeweave/core";

/**
 * Cloudflare Workers / Pages / D1 / R2 — Workers Free plan.
 *
 * Limits verified 2026-12-04:
 * - Workers: 100,000 requests/day, resets 00:00 UTC
 *   https://developers.cloudflare.com/workers/platform/limits/
 * - D1: 500 MB per database, 5 GB per account
 *   https://developers.cloudflare.com/d1/platform/limits/
 * - D1: 5 million rows read and 100,000 rows written per day, reset 00:00 UTC
 *   https://developers.cloudflare.com/d1/platform/pricing/
 * - R2: 10 GB-month storage, 1M Class A / 10M Class B operations per month
 *   https://developers.cloudflare.com/r2/pricing/ (the page does not say when the month
 *   starts; FreeWeave counts the calendar month in UTC)
 * - Hyperdrive: 10 configs per account, 100,000 queries/day, reset 00:00 UTC
 *   https://developers.cloudflare.com/hyperdrive/platform/limits/
 *   https://developers.cloudflare.com/hyperdrive/platform/pricing/
 *
 * Terms reviewed 2026-12-04 (https://www.cloudflare.com/terms/):
 * - No non-commercial restriction on free services; reselling access is barred (§2.2.1(a)).
 * - §2.2.1(c) forbids use "intended to circumvent Service-specific usage limits" → intent clause.
 * - §2.2.1(e) forbids scripts that produce multiple accounts → one-account guard.
 */
export const meta: AdapterMeta = {
  id: "cloudflare",
  displayName: "Cloudflare",
  network: "cloudflare",
  layers: ["frontend", "backend", "database", "storage"],
  runtimes: ["node-edge"],
  engines: ["sqlite"],
  regions: ["global-edge"],
  quotas: [
    { key: "workerRequests", unit: "count", period: "day", limit: 100_000, layers: ["backend"] },
    { key: "storageMB", unit: "MB", period: "none", limit: 500, layers: ["database"], scope: "resource" },
    { key: "storageMB", unit: "MB", period: "none", limit: 5_000, layers: ["database"] },
    { key: "storageGB", unit: "GB", period: "month", limit: 10, layers: ["storage"] },
    { key: "d1RowsRead", unit: "rows", period: "day", limit: 5_000_000, layers: ["database"] },
    { key: "d1RowsWritten", unit: "rows", period: "day", limit: 100_000, layers: ["database"] },
    { key: "r2ClassA", unit: "ops", period: "month", limit: 1_000_000, layers: ["storage"] },
    { key: "r2ClassB", unit: "ops", period: "month", limit: 10_000_000, layers: ["storage"] },
    // A Worker reading an outside Postgres takes one config per database and spends queries on it.
    { key: "hyperdriveConfigs", unit: "count", period: "none", limit: 10, layers: ["backend"] },
    { key: "hyperdriveQueries", unit: "count", period: "day", limit: 100_000, layers: ["backend"] },
  ],
  limitsVerified: true,
  tos: {
    url: "https://www.cloudflare.com/terms/",
    commercialAllowed: true,
    intentClause: true,
    reviewedAt: "2026-12-04",
  },
  usageApi: "official",
  sources: {
    limits: ["https://developers.cloudflare.com/workers/platform/limits/", "https://developers.cloudflare.com/d1/platform/limits/", "https://developers.cloudflare.com/d1/platform/pricing/", "https://developers.cloudflare.com/r2/pricing/", "https://developers.cloudflare.com/hyperdrive/platform/limits/", "https://developers.cloudflare.com/hyperdrive/platform/pricing/"],
    terms: ["https://www.cloudflare.com/terms/"],
  },
};

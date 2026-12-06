import type { AdapterMeta } from "@freeweave/core";

/**
 * Upstash Free plan: serverless Redis with a REST API that works from edge runtimes.
 *
 * Limits verified 2026-12-07 (https://upstash.com/pricing/redis, Free):
 * 1 database per account ("A free account can have 1 database"), 500K commands and 10 GB bandwidth
 * per month, 10,000 commands per second, 10 MB per request, 100 MB per record (not tracked).
 * Data size: the plan card says 250 MB and the comparison table 256 MB; FreeWeave takes the lower.
 * Entering a credit card upgrades a free database to pay-as-you-go, so `deploy` always asks for
 * `plan: "free"` and deletes anything that comes back on another plan.
 *
 * Terms (Terms of Service, last updated April 2025) reviewed 2026-12-07,
 * https://upstash.com/trust/terms.pdf:
 * - No clause restricting commercial use of the free plan → commercialAllowed: true.
 * - B.2 "One person or legal entity may maintain no more than one free account" → one-account guard.
 * - No clause on working around fees or limits → intentClause: false. C.4 forbids reselling or
 *   exploiting the Service; C.6 and C.7 (excessive bandwidth, fair use) let Upstash throttle.
 * - C.8 bans automated access to "Upstash's website" (and producing accounts with scripts), read as
 *   covering the website, not the Developer API, which exists for this automation.
 * - I.5 Resource Inactivity: a free resource with no requests for 1 week may be deleted. The adapter
 *   says so on deploy; treat the database as a cache or queue, not the only copy of your data.
 */
export const meta: AdapterMeta = {
  id: "upstash",
  displayName: "Upstash",
  network: "upstash",
  layers: ["database"],
  engines: ["redis"],
  regions: ["ap-northeast", "ap-southeast", "ap-south", "eu-central", "eu-west", "us-east", "us-west"],
  quotas: [
    { key: "databases", unit: "count", period: "none", limit: 1, layers: ["database"], perComponent: 1 },
    { key: "storageMB", unit: "MB", period: "none", limit: 250, layers: ["database"] },
    { key: "commands", unit: "commands", period: "month", limit: 500_000, layers: ["database"] },
    { key: "bandwidthGB", unit: "GB", period: "month", limit: 10, layers: ["database"] },
  ],
  limitsVerified: true,
  tos: {
    url: "https://upstash.com/trust/terms.pdf",
    commercialAllowed: true,
    intentClause: false,
    reviewedAt: "2026-12-07",
  },
  usageApi: "official",
  sources: {
    limits: ["https://upstash.com/pricing/redis"],
    terms: ["https://upstash.com/trust/terms.pdf"],
  },
};

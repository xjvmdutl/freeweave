import type { AdapterMeta } from "@freeweave/core";

/**
 * Upstash Free plan: serverless Redis with a REST API that works from edge runtimes, and QStash, an
 * HTTP message queue that delivers each message to a URL.
 *
 * Limits verified 2026-12-07 (https://upstash.com/pricing/redis, Free):
 * 1 database per account ("A free account can have 1 database"), 500K commands and 10 GB bandwidth
 * per month, 10,000 commands per second, 10 MB per request, 100 MB per record (not tracked).
 * Data size: the plan card says 250 MB and the comparison table 256 MB; FreeWeave takes the lower.
 * Entering a credit card upgrades a free database to pay-as-you-go, so `deploy` always asks for
 * `plan: "free"` and deletes anything that comes back on another plan.
 *
 * QStash limits checked 2026-12-08 (https://upstash.com/pricing/qstash, Free): 1,000 messages a day,
 * 10 queues, queue parallelism 2, 1 MB per message, 50 GB bandwidth a month, 7-day max delay, 3-day DLQ
 * and log retention. "Each delivery attempt counts as one message", so retries (3 by default,
 * https://upstash.com/docs/qstash/features/retry) count too. The daily limit is soft: Upstash says it
 * may return 429 only when an account keeps exceeding it. QStash lives in one region per account
 * (eu-central-1 or us-east-1, GET /v2/qstash/users); there is no API to create it, so it has to be
 * opened once in the console. Message counts aren't read: the stats endpoint's fields aren't documented
 * well enough to map onto deliveries, so `queueMessages` is planned from `expectedMessagesPerDay`.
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
 * - Nothing QStash-specific beyond these general terms.
 */
export const meta: AdapterMeta = {
  id: "upstash",
  displayName: "Upstash",
  network: "upstash",
  layers: ["database", "queue"],
  engines: ["redis"],
  regions: ["ap-northeast", "ap-southeast", "ap-south", "eu-central", "eu-west", "us-east", "us-west"],
  queueDelivery: "url",
  quotas: [
    { key: "databases", unit: "count", period: "none", limit: 1, layers: ["database"], perComponent: 1 },
    { key: "storageMB", unit: "MB", period: "none", limit: 250, layers: ["database"] },
    { key: "commands", unit: "commands", period: "month", limit: 500_000, layers: ["database"] },
    { key: "bandwidthGB", unit: "GB", period: "month", limit: 10, layers: ["database"] },
    { key: "queues", unit: "count", period: "none", limit: 10, layers: ["queue"], perComponent: 1 },
    { key: "queueMessages", unit: "messages", period: "day", limit: 1_000, layers: ["queue"] },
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
    limits: ["https://upstash.com/pricing/redis", "https://upstash.com/pricing/qstash"],
    terms: ["https://upstash.com/trust/terms.pdf"],
  },
};

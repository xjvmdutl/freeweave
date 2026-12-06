import type { AdapterMeta } from "@freeweave/core";

/**
 * Turso Free plan: hosted SQLite (libSQL).
 *
 * Limits verified 2026-12-05 (https://turso.tech/pricing, Free column):
 * 100 databases, 5 GB storage, 500 million rows read and 10 million rows written per month,
 * 3 GB syncs per month (not tracked), 1 day of point-in-time restore.
 * https://docs.turso.tech/help/usage-and-billing: rows read, rows written and storage are counted
 * "during each calendar month" (FreeWeave assumes UTC); a query over a quota fails with `BLOCKED`.
 * Creating more than one group (location) needs a paid plan, so every database shares one group.
 *
 * Terms (last updated March 2024) reviewed 2026-12-06:
 * - https://turso.tech/terms-of-use, "What are the basics of using Turso?": use is limited to
 *   "internal business, personal, non-commercial use" → commercialAllowed: false.
 * - No clause on working around limits or fees, and none on multiple accounts (accounts can't be
 *   transferred without permission). The one-account guard applies regardless.
 * - No acceptable-use policy is linked from the terms or pricing pages.
 * - The API isn't restricted: the scraping ban targets crawling, and the ban on processes that run
 *   "while you are not logged into the Services" is read as covering abuse, not Turso's own
 *   Platform API, which exists for exactly this kind of automation.
 */
export const meta: AdapterMeta = {
  id: "turso",
  displayName: "Turso",
  network: "turso",
  layers: ["database"],
  engines: ["sqlite"],
  regions: ["ap-northeast", "ap-south", "eu-west", "us-east", "us-west"],
  quotas: [
    { key: "databases", unit: "count", period: "none", limit: 100, layers: ["database"], perComponent: 1 },
    { key: "storageMB", unit: "MB", period: "none", limit: 5_000, layers: ["database"] },
    { key: "rowsRead", unit: "rows", period: "month", limit: 500_000_000, layers: ["database"] },
    { key: "rowsWritten", unit: "rows", period: "month", limit: 10_000_000, layers: ["database"] },
  ],
  limitsVerified: true,
  tos: {
    url: "https://turso.tech/terms-of-use",
    commercialAllowed: false,
    intentClause: false,
    reviewedAt: "2026-12-06",
  },
  usageApi: "official",
  sources: {
    limits: ["https://turso.tech/pricing", "https://docs.turso.tech/help/usage-and-billing"],
    terms: ["https://turso.tech/terms-of-use"],
  },
};

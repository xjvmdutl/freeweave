import type { AdapterMeta } from "@freeweave/core";

/**
 * MongoDB Atlas Free (M0) cluster.
 *
 * Limits verified 2026-12-07:
 * - https://www.mongodb.com/pricing: 512 MB storage, shared RAM and vCPU, up to 100 operations per second.
 * - https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/: at most one Free cluster per
 *   project; 0.5 GB of data plus indexes; 500 connections; 100 ops/s; 10 GB in and 10 GB out per rolling
 *   seven days (not tracked: FreeWeave has no seven-day period); 100 databases and 500 collections; no
 *   backups. Free clusters with no connections for 30 days are paused (they can be resumed), and Atlas
 *   "may deactivate idle Free clusters".
 *
 * Terms (MongoDB Cloud Terms of Service, last updated 2026-10-29) reviewed 2026-12-07,
 * https://www.mongodb.com/legal/terms-and-conditions/cloud:
 * - No clause on commercial use of free clusters → commercialAllowed: true.
 * - §7(b)(iii): no use "in a way intended to avoid incurring fees or exceeding usage limits or quotas"
 *   → intentClause: true. Atlas allows one Free cluster per project, so more projects would mean more
 *   free clusters; FreeWeave reads that as the kind of use §7(b)(iii) forbids and allows one Free
 *   cluster per organization (`freeClusters`), never creating projects to get more.
 * - No clause on multiple accounts; the one-account guard applies regardless.
 * - Acceptable Use Policy (https://www.mongodb.com/legal/acceptable-use-policy): nothing on limits,
 *   accounts or automated access beyond unauthorized access and security.
 * - The Administration API is the documented way to automate Atlas.
 *
 * Free-cluster regions are a subset of each provider's; `deploy` asks the API which AWS regions offer M0.
 */
export const meta: AdapterMeta = {
  id: "atlas",
  displayName: "MongoDB Atlas",
  network: "mongodb",
  layers: ["database"],
  engines: ["mongodb"],
  regions: ["ap-northeast", "ap-southeast", "ap-south", "eu-central", "eu-west", "us-east", "us-west"],
  quotas: [
    { key: "freeClusters", unit: "count", period: "none", limit: 1, layers: ["database"], perComponent: 1 },
    { key: "storageMB", unit: "MB", period: "none", limit: 512, layers: ["database"], scope: "resource" },
  ],
  limitsVerified: true,
  tos: {
    url: "https://www.mongodb.com/legal/terms-and-conditions/cloud",
    commercialAllowed: true,
    intentClause: true,
    reviewedAt: "2026-12-07",
  },
  usageApi: "official",
  // Free clusters with no connections for 30 days are paused (free-shared-limitations, above).
  freeTier: [{ layers: ["database"], pausedAfterIdleDays: 30 }],
  sources: {
    limits: ["https://www.mongodb.com/pricing", "https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/"],
    terms: ["https://www.mongodb.com/legal/terms-and-conditions/cloud", "https://www.mongodb.com/legal/acceptable-use-policy"],
  },
};

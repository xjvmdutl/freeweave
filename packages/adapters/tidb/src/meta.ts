import type { AdapterMeta } from "@freeweave/core";

/**
 * TiDB Cloud Starter (formerly Serverless): MySQL-compatible, free without a payment method.
 *
 * Limits checked 2026-12-08:
 * - https://www.pingcap.com/tidb-cloud-starter-pricing-details/: the first 5 instances "created in each
 *   Organization" get, each month, 5 GiB of row-based storage, 5 GiB of columnar storage and
 *   50 million Request Units. The five count free and scalable instances alike → `clusters` 5.
 * - https://docs.pingcap.com/tidbcloud/select-cluster-tier: "No credit card is required to get
 *   started"; up to 400 connections. When a free instance uses up its quota it is throttled: new
 *   connections are refused until the month resets. Never billed unless a spending limit is set, which
 *   FreeWeave never does (`spendingLimit.monthly` 0).
 * - https://docs.pingcap.com/tidbcloud/serverless-limitations: TLS only, transactions under 30 minutes,
 *   340-second idle timeout on AWS public endpoints.
 * - Storage and Request Units are per instance (`scope: "resource"`). The Starter API returns no usage
 *   (cluster.swagger.json in github.com/tidbcloud/tidbcloud-cli has no usage fields), so `quota` reads
 *   the instance count and plans storage from `expectedSizeMB`; RUs aren't tracked.
 *
 * Terms reviewed 2026-12-08: TiDB Cloud Services Agreement (last updated 2026-09-01),
 * https://www.pingcap.com/legal/tidb-cloud-services-agreement/:
 * - It binds the account "when you create any TiDB Cloud Services cluster", API-created ones included.
 * - §3.2 Acceptable Use: no benchmarking, no "service bureau, outsourcing services offering", no
 *   reselling, leasing or transferring the service, no data extraction tools. A database for your own
 *   app is none of these → commercialAllowed: true (nothing limits commercial use of free instances).
 * - No clause against working around limits or fees, and none on the number of organizations or
 *   accounts → intentClause: false. FreeWeave stays within one organization's five free instances anyway.
 * - §5.2: PingCAP may end the agreement for any reason with 30 days' notice; §5.4: immediate suspension
 *   for an AUP breach; §5.5: content retrievable for 60 days after termination.
 * - The API (HTTP Digest with an organization API key) is the documented way to automate clusters.
 */
export const meta: AdapterMeta = {
  id: "tidb",
  displayName: "TiDB Cloud",
  network: "tidb",
  layers: ["database"],
  engines: ["mysql"],
  regions: ["us-west", "us-east", "ap-southeast", "ap-northeast", "eu-central", "sa-east"],
  // A spending limit (or an Essential cluster) is billed past the free quota. FreeWeave never sets one, but the
  // organization may have one; the guard is that none exists.
  spend: { canCharge: true, guard: "no cluster with a spending limit or a paid plan" },
  quotas: [
    { key: "clusters", unit: "count", period: "none", limit: 5, layers: ["database"], perComponent: 1 },
    { key: "storageMB", unit: "MB", period: "none", limit: 5_120, layers: ["database"], scope: "resource" },
  ],
  limitsVerified: true,
  tos: {
    url: "https://www.pingcap.com/legal/tidb-cloud-services-agreement/",
    commercialAllowed: true,
    intentClause: false,
    reviewedAt: "2026-12-08",
  },
  usageApi: "official",
  sources: {
    limits: [
      "https://www.pingcap.com/tidb-cloud-starter-pricing-details/",
      "https://docs.pingcap.com/tidbcloud/select-cluster-tier",
      "https://docs.pingcap.com/tidbcloud/serverless-limitations",
    ],
    terms: ["https://www.pingcap.com/legal/tidb-cloud-services-agreement/"],
  },
};

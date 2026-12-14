import type { AdapterMeta } from "@freeweave/core";

/**
 * Google Cloud Run services (request-based billing) built from the local source with Cloud Build, images in
 * Artifact Registry, and optional Cloud Scheduler jobs for `schedules`.
 *
 * Limits read 2026-12-12:
 * - https://cloud.google.com/run/pricing, services with request-based billing: the first 180,000 vCPU-seconds,
 *   360,000 GiB-seconds and 2 million requests a month are free. Free-tier usage "is aggregated across projects
 *   by billing account and resets every month", and is applied as a spend-based discount using Tier 1 prices,
 *   so a Tier 2 region (Seoul asia-northeast3, Singapore, London, …) gets fewer free seconds. Billable instance
 *   time is rounded up to 100 ms and, with CPU only during requests, counts while an instance starts, shuts
 *   down or serves at least one request. Minimum instances would add an idle rate, so min stays 0.
 * - Same page, networking: 1 GiB of outbound data transfer a month is free "within North America" only. From
 *   Tokyo or any other continent egress is billed from the first byte, so FreeWeave only deploys to North
 *   American Tier 1 regions.
 * - https://docs.cloud.google.com/free/docs/free-cloud-features: a billing account is required; Cloud Storage's
 *   5 GB-months (5,000 Class A, 50,000 Class B operations) apply only in us-east1, us-west1 and us-central1;
 *   Cloud Logging's first 50 GiB per project; Cloud Monitoring's non-chargeable metrics and first 1 million time
 *   series read per billing account. Together with the egress rule that leaves us-west1, us-central1, us-east1.
 * - https://cloud.google.com/build/pricing: 2,500 free build-minutes a month per billing account, for
 *   e2-standard-2 in the default pool only. Builds use the default pool and machine type (e2-standard-2).
 * - https://cloud.google.com/artifact-registry/pricing: 0.5 GiB-month of storage free per billing account, across
 *   projects; transfer within the same location is free, so the repository sits in the service's region.
 * - https://cloud.google.com/scheduler/pricing: "Each Google billing account gets 3 jobs per month free",
 *   counted at the account level, paused jobs included; executions are not billed.
 *
 * Free-tier math, per backend (CPU only during requests, 1 vCPU, 1 GiB, at most 1 instance):
 * 180,000 vCPU-s ÷ 1 vCPU = 50 h of busy instance time a month; 360,000 GiB-s ÷ 1 GiB = 100 h. CPU runs out
 * first, so 1 GiB costs nothing extra over 512 MiB and gives a JVM room. A backend is planned as busy about an
 * hour a day (30 h = 108,000 vCPU-s and GiB-s, `perComponent`), so a second Cloud Run backend on the same billing
 * account doesn't fit. An image is planned at 300 MB of the 512 MiB Artifact Registry allowance.
 *
 * Free-tier behaviour (`freeTier`, #127), from the same pricing page and Cloud Run's autoscaling docs: with
 * request-based billing "Cloud Run only charges for the CPU and memory allocated to an instance when" it is starting,
 * shutting down or processing at least one request, and CPU is only allocated during requests, so startup work and
 * background threads are throttled in between. With min 0 an instance stops after up to about 15 minutes idle, and
 * the next request waits for a cold start, the app's own start time included. A Cloud Scheduler call is a request:
 * it bills its own duration, plus the start when it finds the instance stopped.
 *
 * Terms reviewed 2026-12-12 (Google Cloud Platform Terms of Service, https://cloud.google.com/terms, last modified
 * 2026-03-24; Service Specific Terms, https://cloud.google.com/terms/service-terms, 2026-04-02):
 * - No clause limits the Free Tier to non-commercial or non-production use. The Service Specific Terms restrict
 *   commercial use only for specific products (Earth Engine's free edition, free evaluation services), none of
 *   Cloud Run, Cloud Build, Artifact Registry or Cloud Scheduler → commercialAllowed: true.
 * - §3.3(d)(iii): the customer won't use the services "in a manner intended to avoid incurring Fees (including
 *   creating multiple Customer Applications, Accounts, or Projects …)" or "to circumvent Service-specific usage
 *   limits or quotas" → intentClause: true.
 * - The free tier is per billing account, so the one-account guard keys on the billing account the key's project
 *   is linked to, not on the project: several projects on one billing account share one free tier and are one
 *   account here; a project on a second billing account is refused.
 * - The Free Trial terms (https://cloud.google.com/terms/free-trial) are a separate $300 credit; FreeWeave
 *   never relies on it. *
 * Spend guard: a billing account is required, so anything past the free tier is billed. `up` wants a budget on the
 * billing account that publishes to Pub/Sub, with a kill switch subscribed that unlinks billing at 100%
 * (https://cloud.google.com/billing/docs/how-to/disable-billing-with-notifications). Billing data lags by hours,
 * so this caps the damage; it can't promise exactly 0.
 */
export const meta: AdapterMeta = {
  id: "cloudrun",
  displayName: "Google Cloud Run",
  network: "gcp",
  layers: ["backend"],
  runtimes: ["docker"],
  regions: ["us-west", "us-east"],
  quotas: [
    { key: "vcpuSeconds", unit: "vCPU-s", period: "month", limit: 180_000, layers: ["backend"], perComponent: 108_000 },
    { key: "gibSeconds", unit: "GiB-s", period: "month", limit: 360_000, layers: ["backend"], perComponent: 108_000 },
    { key: "requests", unit: "requests", period: "month", limit: 2_000_000, layers: ["backend"] },
    { key: "egressGB", unit: "GiB", period: "month", limit: 1, layers: ["backend"] },
    { key: "buildMinutes", unit: "minutes", period: "month", limit: 2_500, layers: ["backend"] },
    { key: "artifactStorageMB", unit: "MiB", period: "none", limit: 512, layers: ["backend"], perComponent: 300 },
    { key: "scheduledJobs", unit: "jobs", period: "none", limit: 3, layers: ["backend"] },
  ],
  limitsVerified: true,
  tos: {
    url: "https://cloud.google.com/terms",
    commercialAllowed: true,
    intentClause: true,
    reviewedAt: "2026-12-12",
  },
  usageApi: "estimated",
  freeTier: [
    {
      layers: ["backend"],
      idleStopMinutes: 15,
      appStartOnWake: true,
      cpuOnlyDuringRequests: true,
      instance: { vcpu: 1, memoryGiB: 1, billed: "requests", quotaKeys: { vcpuSeconds: "vcpuSeconds", gibSeconds: "gibSeconds" } },
    },
  ],
  spend: {
    canCharge: true,
    guard: "budget + billing kill switch",
    manualSteps: [
      "Billing → Budgets & alerts → Create budget: all projects, amount 1 in your currency, alerts from 1%, and \"Connect a Pub/Sub topic to this budget\".",
      "Subscribe a kill switch to that topic that unlinks billing at 100%: https://cloud.google.com/billing/docs/how-to/disable-billing-with-notifications",
    ],
  },
  sources: {
    limits: [
      "https://cloud.google.com/run/pricing",
      "https://docs.cloud.google.com/free/docs/free-cloud-features",
      "https://cloud.google.com/build/pricing",
      "https://cloud.google.com/artifact-registry/pricing",
      "https://cloud.google.com/scheduler/pricing",
    ],
    terms: ["https://cloud.google.com/terms", "https://cloud.google.com/terms/service-terms"],
  },
};

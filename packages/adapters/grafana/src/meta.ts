import type { AdapterMeta } from "@freeweave/core";

/**
 * Grafana Cloud Free: one hosted stack with Grafana, Prometheus-compatible metrics (Mimir), logs
 * (Loki) and traces (Tempo), all reachable through one OTLP gateway.
 *
 * Limits verified 2026-12-07:
 * - https://grafana.com/pricing/ (Free): 10k active metric series, 50 GB of logs, 50 GB of traces and
 *   50 GB of profiles ingested per month, 14-day retention, 3 active users. "No charges ever" and
 *   "No credit card required" (also https://grafana.com/products/cloud/free-tier/).
 * - https://grafana.com/docs/grafana-cloud/platform/pricing-and-usage/stack-plans/: Free accounts
 *   are "limited to one Grafana Cloud Stack" → `stacks` 1. Every Free org starts with one, and `deploy` reuses
 *   it, so a component doesn't count against `stacks` (it would otherwise never fit on a new account).
 * - What happens to data above the Free limits is not stated in the official pages read (pricing,
 *   free tier, usage limits, invoice). A 2023 community answer says free plans are never billed and
 *   the excess is discarded; the pricing page's "No charges ever" supports the first half only.
 *   `quota` warns as soon as billed usage passes the included amount, so the planner stops adding to it.
 * - Profiles (50 GB) are not tracked: FreeWeave's components do not send them.
 *
 * Terms reviewed 2026-12-07: Terms of Service (last updated 2026-07-10), https://grafana.com/legal/terms/,
 * and the Master Services Agreement, https://grafana.com/legal/msa/ (ToS 1.1 points software use,
 * "including with a free trial", to the MSA; MSA 8.3 speaks of "free or trial accounts", so both are
 * read as applying to Free):
 * - ToS 7 and 13.2: use for "personal use and/or internal business operations"; MSA 2.1: "Customer's own
 *   internal business purposes"; MSA 2.2(i): no making it available to third parties, reselling or
 *   commercially exploiting it; ToS 10: no reselling, no building a competing service. Sending your own
 *   app's telemetry to your own stack is internal business operations, commercial app or not →
 *   commercialAllowed: true. Offering the stack to others (a hosted dashboard for clients) is not, and
 *   FreeWeave never does that.
 * - MSA 2.2(vi): no use "to bypass, exploit, defeat, or disable any limitations or restrictions"
 *   → intentClause: true. FreeWeave keeps to the org's one stack and never creates orgs to get more.
 * - No clause limits the number of accounts or organizations; the one-account guard applies regardless.
 * - MSA 13.15 (Free and Beta Services) and 8.3: Grafana "may modify, suspend, discontinue, or
 *   terminate" free use "at any time without notice", with no service levels or liability.
 * - ToS 10 bars scraping, load testing and an "undue burden on the Service"; the Cloud API and access
 *   policies are the documented way to automate stacks and tokens (rate limit 600 requests an hour on
 *   access-policy endpoints).
 * - No acceptable use policy is published separately (https://grafana.com/legal/acceptable-use-policy/ is 404).
 */
export const meta: AdapterMeta = {
  id: "grafana",
  displayName: "Grafana Cloud",
  network: "grafana",
  layers: ["observability"],
  regions: ["us-east", "us-west", "eu-west", "eu-central", "ap-northeast", "ap-southeast", "ap-south"],
  quotas: [
    // No perComponent: deploy reuses the org's one stack, so an observability component adds none.
    { key: "stacks", unit: "count", period: "none", limit: 1, layers: ["observability"] },
    { key: "activeSeries", unit: "series", period: "none", limit: 10_000, layers: ["observability"] },
    { key: "logsGB", unit: "GB", period: "month", limit: 50, layers: ["observability"] },
    { key: "tracesGB", unit: "GB", period: "month", limit: 50, layers: ["observability"] },
  ],
  limitsVerified: true,
  tos: {
    url: "https://grafana.com/legal/terms/",
    commercialAllowed: true,
    intentClause: true,
    reviewedAt: "2026-12-07",
  },
  usageApi: "official",
  sources: {
    limits: ["https://grafana.com/pricing/", "https://grafana.com/docs/grafana-cloud/platform/pricing-and-usage/stack-plans/"],
    terms: ["https://grafana.com/legal/terms/", "https://grafana.com/legal/msa/"],
  },
};

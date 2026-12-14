import type { AdapterMeta } from "@freeweave/core";

/**
 * Vercel Hobby.
 *
 * Limits verified 2026-12-04 (https://vercel.com/docs/limits/fair-use-guidelines,
 * "Typical monthly usage guidelines", Hobby column):
 * 100 GB Fast Data Transfer, 1,000,000 Function Invocations, 4 h Active CPU per month.
 *
 * Usage: Vercel publishes no usage API (none in the official @vercel/sdk), so quota() is not
 * implemented and the planner scores Vercel with reliability "none".
 *
 * Terms reviewed 2026-12-04:
 * - Hobby is non-commercial personal use only (fair use guidelines, "Commercial usage").
 * - "Circumventing or otherwise misusing Vercel's limits or usage guidelines is a
 *   violation of our fair use guidelines" → intent clause.
 */
export const meta: AdapterMeta = {
  id: "vercel",
  displayName: "Vercel",
  network: "vercel",
  layers: ["frontend", "backend"],
  runtimes: ["node", "node-edge"],
  regions: ["global-edge"],
  // Project domains (https://vercel.com/docs/domains/working-with-domains/add-a-domain); only frontends deploy here.
  customDomains: ["frontend"],
  quotas: [
    { key: "bandwidthGB", unit: "GB", period: "month", limit: 100 },
    { key: "functionInvocations", unit: "count", period: "month", limit: 1_000_000, layers: ["backend"] },
    { key: "activeCpuHours", unit: "h", period: "month", limit: 4, layers: ["backend"] },
  ],
  limitsVerified: true,
  tos: {
    url: "https://vercel.com/docs/limits/fair-use-guidelines",
    commercialAllowed: false,
    intentClause: true,
    reviewedAt: "2026-12-04",
  },
  usageApi: "none",
  sources: {
    limits: ["https://vercel.com/docs/limits/fair-use-guidelines"],
    terms: ["https://vercel.com/legal/terms"],
  },
};

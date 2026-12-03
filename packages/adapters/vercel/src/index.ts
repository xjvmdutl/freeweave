import { createStubAdapter, type AdapterMeta } from "@freeweave/core";

/**
 * Vercel Hobby.
 *
 * Limits verified 2026-12-04 (https://vercel.com/docs/limits/fair-use-guidelines,
 * "Typical monthly usage guidelines", Hobby column):
 * 100 GB Fast Data Transfer, 1,000,000 Function Invocations, 4 h Active CPU per month.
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
  usageApi: "estimated",
};

export const adapter = createStubAdapter(meta);
export default adapter;

import { createStubAdapter, type AdapterMeta } from "@freeweave/core";

/**
 * Vercel Hobby.
 * ToS reviewed 2026-12-03: Hobby is non-commercial personal use only, and
 * circumventing limits violates the fair use guidelines (intent clause).
 * https://vercel.com/docs/limits/fair-use-guidelines
 *
 * Limits below are NOT verified — check https://vercel.com/pricing before relying on them.
 */
export const meta: AdapterMeta = {
  id: "vercel",
  displayName: "Vercel",
  network: "vercel",
  layers: ["frontend", "backend"],
  runtimes: ["node", "node-edge"],
  regions: ["global-edge"],
  quotas: [{ key: "bandwidthGB", unit: "GB", period: "month", limit: 100 }],
  limitsVerified: false,
  tos: {
    url: "https://vercel.com/terms",
    commercialAllowed: false,
    intentClause: true,
    reviewedAt: "2026-12-03",
  },
  usageApi: "estimated",
};

export const adapter = createStubAdapter(meta);
export default adapter;

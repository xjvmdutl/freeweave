import { createStubAdapter, type AdapterMeta } from "@freeweave/core";

/**
 * Cloudflare Workers / Pages / D1 / R2 (free plan).
 * ToS NOT reviewed yet → conservative defaults (non-commercial, intent clause).
 * Limits are NOT verified — check https://developers.cloudflare.com before relying on them.
 */
export const meta: AdapterMeta = {
  id: "cloudflare",
  displayName: "Cloudflare",
  network: "cloudflare",
  layers: ["frontend", "backend", "database", "storage"],
  runtimes: ["node-edge"],
  engines: ["sqlite"],
  regions: ["global-edge"],
  quotas: [
    { key: "workerRequests", unit: "count", period: "day", limit: 100_000, layers: ["backend"] },
    { key: "storageMB", unit: "MB", period: "none", limit: 5_000, layers: ["database"] },
    { key: "storageGB", unit: "GB", period: "none", limit: 10, layers: ["storage"] },
  ],
  limitsVerified: false,
  tos: {
    url: "https://www.cloudflare.com/terms/",
    commercialAllowed: false,
    intentClause: true,
    reviewedAt: null,
  },
  usageApi: "estimated",
};

export const adapter = createStubAdapter(meta);
export default adapter;

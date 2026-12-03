import { createStubAdapter, type AdapterMeta } from "@freeweave/core";

/**
 * Neon (free plan): serverless Postgres.
 * AUP warns that creating multiple accounts can get you blocked
 * (https://neon.tech/docs/security/acceptable-use-policy) — enforced by the one-account guard.
 * Commercial use / intent clause NOT reviewed yet → conservative defaults.
 * Limits and regions are NOT verified.
 */
export const meta: AdapterMeta = {
  id: "neon",
  displayName: "Neon",
  network: "neon",
  layers: ["database"],
  engines: ["postgres"],
  regions: ["ap-southeast", "us-east", "us-west", "eu-central"],
  quotas: [{ key: "storageMB", unit: "MB", period: "none", limit: 500, layers: ["database"] }],
  limitsVerified: false,
  tos: {
    url: "https://neon.tech/docs/security/acceptable-use-policy",
    commercialAllowed: false,
    intentClause: true,
    reviewedAt: null,
  },
  usageApi: "estimated",
};

export const adapter = createStubAdapter(meta);
export default adapter;

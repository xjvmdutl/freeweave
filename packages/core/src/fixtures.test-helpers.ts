import type { AdapterMeta } from "./types.js";

const tos = (commercialAllowed: boolean, intentClause = false) => ({
  url: "https://example.com/terms",
  commercialAllowed,
  intentClause,
  reviewedAt: "2026-12-01",
});

export const edge: AdapterMeta = {
  id: "edge",
  displayName: "Edge Co",
  network: "edgenet",
  layers: ["frontend", "backend", "database", "storage"],
  runtimes: ["node-edge"],
  engines: ["sqlite"],
  regions: ["global-edge"],
  quotas: [
    { key: "requests", unit: "count", period: "day", limit: 100_000, layers: ["backend"] },
    { key: "storageMB", unit: "MB", period: "none", limit: 5000, layers: ["database"] },
    { key: "storageGB", unit: "GB", period: "none", limit: 10, layers: ["storage"] },
  ],
  limitsVerified: true,
  tos: tos(true),
  usageApi: "official",
};

export const hobby: AdapterMeta = {
  id: "hobby",
  displayName: "Hobby Host",
  network: "hobbynet",
  layers: ["frontend", "backend"],
  runtimes: ["node", "node-edge"],
  regions: ["global-edge"],
  quotas: [{ key: "bandwidthGB", unit: "GB", period: "month", limit: 100 }],
  limitsVerified: true,
  tos: tos(false, true),
  usageApi: "official",
};

export const pg: AdapterMeta = {
  id: "pg",
  displayName: "PG Cloud",
  network: "pgnet",
  layers: ["database"],
  engines: ["postgres"],
  regions: ["ap-northeast", "us-east"],
  quotas: [{ key: "storageMB", unit: "MB", period: "none", limit: 500 }],
  limitsVerified: false,
  tos: tos(true),
  usageApi: "estimated",
};

export const all = [edge, hobby, pg];

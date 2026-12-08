import { createTidbAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export {
  clusterNameFor,
  connectionUrls,
  createTidbAdapter,
  digestAuthorization,
  parseDigestChallenge,
  parseTidbKey,
  TIDB_API,
  TIDB_IAM_API,
  tidbRegionPreference,
  type TidbAdapterOptions,
  type TidbCluster,
} from "./adapter.js";

export const adapter = createTidbAdapter();
export default adapter;

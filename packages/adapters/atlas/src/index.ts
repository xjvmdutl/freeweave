import { createAtlasAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export {
  atlasRegionPreference,
  ATLAS_BASE,
  clusterNameFor,
  createAtlasAdapter,
  isFreeCluster,
  parseAtlasToken,
  type AtlasAdapterOptions,
} from "./adapter.js";

export const adapter = createAtlasAdapter();
export default adapter;

import { createB2Adapter } from "./adapter.js";

export { meta } from "./meta.js";
export {
  B2_AUTH_URL,
  BUCKET_KEY_CAPABILITIES,
  bucketNameFor,
  createB2Adapter,
  keyNameFor,
  parseB2Key,
  regionOf,
  REQUIRED_CAPABILITIES,
  type B2AdapterOptions,
} from "./adapter.js";

export const adapter = createB2Adapter();
export default adapter;

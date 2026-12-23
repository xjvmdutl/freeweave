import { createCloudflareAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { AccountSelectionError, createCloudflareAdapter, type CloudflareAdapterOptions } from "./adapter.js";
export { bindingName, COMPATIBILITY_DATE, r2LocationHint } from "./deploy.js";
export { assetHash, ENV_PATH, mimeOf } from "./frontend.js";
export { CloudflareApiError, CloudflareClient, type FetchLike } from "./api.js";
export { createCloudflareDnsManager } from "./dns.js";

export const adapter = createCloudflareAdapter();
export default adapter;

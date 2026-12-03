import { createCloudflareAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { AccountSelectionError, createCloudflareAdapter, type CloudflareAdapterOptions } from "./adapter.js";
export { CloudflareApiError, CloudflareClient, type FetchLike } from "./api.js";

export const adapter = createCloudflareAdapter();
export default adapter;

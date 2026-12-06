import { createUpstashAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { createUpstashAdapter, parseUpstashToken, UPSTASH_API, upstashRegion, type UpstashAdapterOptions } from "./adapter.js";

export const adapter = createUpstashAdapter();
export default adapter;

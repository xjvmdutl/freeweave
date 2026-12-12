import { createCloudRunAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { cloudRunRegion, createCloudRunAdapter, FREE_JOBS, FREE_REGIONS, parseServiceName, type CloudRunAdapterOptions } from "./adapter.js";

export const adapter = createCloudRunAdapter();
export default adapter;

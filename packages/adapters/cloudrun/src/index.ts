import { createCloudRunAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { APIS, PERMISSIONS, PROJECT_ROLES, setupGuide } from "./permissions.js";
export { parseKey, type GoogleKey } from "./google.js";
export { cloudRunRegion, createCloudRunAdapter, FREE_JOBS, FREE_REGIONS, parseServiceName, type CloudRunAdapterOptions } from "./adapter.js";

export const adapter = createCloudRunAdapter();
export default adapter;

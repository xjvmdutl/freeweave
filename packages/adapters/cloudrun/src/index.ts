import { createCloudRunAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { APIS, PERMISSIONS, PROJECT_ROLES, setupGuide } from "./permissions.js";
export { parseKey, type GoogleKey } from "./google.js";
export { cloudRunRegion, createCloudRunAdapter, FREE_JOBS, FREE_REGIONS, parseServiceName, type CloudRunAdapterOptions } from "./adapter.js";

export { GUARD_APIS, GUARD_BUDGET, GUARD_TOPIC, KILL_SWITCH_GUIDE } from "./spendguard.js";

export const adapter = createCloudRunAdapter();
export default adapter;

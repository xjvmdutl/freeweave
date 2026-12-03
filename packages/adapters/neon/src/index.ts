import { createNeonAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { createNeonAdapter, NEON_API, neonRegion, type NeonAdapterOptions } from "./adapter.js";

export const adapter = createNeonAdapter();
export default adapter;

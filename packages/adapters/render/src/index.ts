import { createRenderAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { createRenderAdapter, RENDER_API, RENDER_APEX_IP, renderRegion, type RenderAdapterOptions } from "./adapter.js";

export const adapter = createRenderAdapter();
export default adapter;

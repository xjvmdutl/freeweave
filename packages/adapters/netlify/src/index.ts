import { createNetlifyAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { createNetlifyAdapter, NETLIFY_API, type NetlifyAdapterOptions } from "./adapter.js";
export { deployFrontend, sha1 } from "./frontend.js";

export const adapter = createNetlifyAdapter();
export default adapter;

import { createVercelAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { createVercelAdapter, VERCEL_API, type VercelAdapterOptions } from "./adapter.js";
export { deployFrontend, sha1 } from "./frontend.js";

export const adapter = createVercelAdapter();
export default adapter;

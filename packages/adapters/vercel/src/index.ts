import { createVercelAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { createVercelAdapter, VERCEL_API, type VercelAdapterOptions } from "./adapter.js";
export { deployFrontend, sha1 } from "./frontend.js";
export { projectDomain, VERCEL_APEX_IP, VERCEL_CNAME } from "./domains.js";

export const adapter = createVercelAdapter();
export default adapter;

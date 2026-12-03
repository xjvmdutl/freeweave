import { createSupabaseAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { createSupabaseAdapter, SIZE_SQL, supabaseRegion, SUPABASE_API, type SupabaseAdapterOptions } from "./adapter.js";

export const adapter = createSupabaseAdapter();
export default adapter;

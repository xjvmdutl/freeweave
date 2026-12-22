import { createBrevoAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export {
  BREVO_API,
  createBrevoAdapter,
  parseSenderFrom,
  qualifyBrevoHost,
  type BrevoAccount,
  type BrevoAdapterOptions,
  type BrevoDnsEntry,
  type BrevoDomainConfig,
  type BrevoPlan,
} from "./adapter.js";

export const adapter = createBrevoAdapter();
export default adapter;

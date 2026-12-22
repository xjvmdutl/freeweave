import { createResendAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export {
  apiKeyNameFor,
  createResendAdapter,
  qualifyRecordName,
  RESEND_API,
  resendRegionFor,
  type ResendAdapterOptions,
  type ResendApiKey,
  type ResendDnsRecord,
  type ResendDomain,
} from "./adapter.js";

export const adapter = createResendAdapter();
export default adapter;

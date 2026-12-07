import { createGrafanaAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export {
  createGrafanaAdapter,
  GRAFANA_API,
  GRAFANA_AUTH_API,
  grafanaRegionPreference,
  OTLP_SCOPES,
  otlpBaseUrl,
  otlpHeadersFor,
  parseGrafanaToken,
  policyNameFor,
  REQUIRED_SCOPES,
  stackSlugFor,
  type GrafanaAdapterOptions,
  type GrafanaStack,
} from "./adapter.js";

export const adapter = createGrafanaAdapter();
export default adapter;

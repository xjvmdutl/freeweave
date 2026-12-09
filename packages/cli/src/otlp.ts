import type { FetchLike, QuotaSnapshot, Stack } from "@freeweave/core";
import type { SecretStore } from "./secrets.js";
import type { State } from "./state.js";

/** Where `watch` sends its gauges: an OTLP/HTTP base URL (…/otlp) and the headers to send. */
export interface MetricsTarget {
  component: string;
  url: string;
  headers: Record<string, string>;
}

/** `OTEL_EXPORTER_OTLP_HEADERS` format: comma-separated key=value pairs, values URL-encoded. */
export function parseOtlpHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const i = pair.indexOf("=");
    if (i <= 0) continue;
    out[decodeURIComponent(pair.slice(0, i).trim())] = decodeURIComponent(pair.slice(i + 1).trim());
  }
  return out;
}

/**
 * The stack's observability component, if `up` deployed one: its `otlpUrl` from state and its
 * `otlpHeaders` from the keychain. Without a keychain (CI), OTEL_EXPORTER_OTLP_ENDPOINT and
 * OTEL_EXPORTER_OTLP_HEADERS are used instead.
 */
export async function findMetricsTarget(
  stack: Stack | null,
  state: Pick<State, "resources">,
  store: SecretStore,
  env: Readonly<Record<string, string | undefined>>,
): Promise<MetricsTarget | null> {
  const component = stack ? Object.entries(stack.components).find(([, s]) => s.layer === "observability")?.[0] : undefined;
  if (!stack || !component) return null;
  const url = state.resources[component]?.outputs.otlpUrl ?? env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!url) return null;
  let rawHeaders = env.OTEL_EXPORTER_OTLP_HEADERS;
  const saved = await store.get(`output:${stack.project}/${component}`).catch(() => null);
  if (saved) {
    try {
      rawHeaders = (JSON.parse(saved) as { otlpHeaders?: string }).otlpHeaders ?? rawHeaders;
    } catch {
      /* not JSON: ignore */
    }
  }
  if (!rawHeaders) return null;
  return { component, url, headers: parseOtlpHeaders(rawHeaders) };
}

const str = (key: string, value: string) => ({ key, value: { stringValue: value } });

/**
 * One OTLP/JSON metrics request: per (provider, quota key) the gauges freeweave_quota_used,
 * freeweave_quota_limit and freeweave_quota_ratio, three series each. Hand-written so the CLI needs
 * no OpenTelemetry SDK.
 */
export function quotaMetrics(snapshots: Readonly<Record<string, QuotaSnapshot>>, project: string, at: Date): unknown {
  const timeUnixNano = `${BigInt(at.getTime()) * 1_000_000n}`;
  const points = (value: (u: { used: number; limit: number }) => number) =>
    Object.values(snapshots).flatMap((s) =>
      s.usages.map((u) => ({
        timeUnixNano,
        asDouble: value(u),
        attributes: [str("provider", s.provider), str("key", u.key), str("confidence", s.confidence)],
      })),
    );
  const gauge = (name: string, description: string, unit: string, value: (u: { used: number; limit: number }) => number) => ({
    name,
    description,
    unit,
    gauge: { dataPoints: points(value) },
  });
  return {
    resourceMetrics: [
      {
        resource: { attributes: [str("service.name", "freeweave"), str("freeweave.project", project)] },
        scopeMetrics: [
          {
            scope: { name: "freeweave" },
            metrics: [
              gauge("freeweave_quota_used", "Free-tier usage FreeWeave read from the provider", "1", (u) => u.used),
              gauge("freeweave_quota_limit", "The free-tier limit for that quota", "1", (u) => u.limit),
              gauge("freeweave_quota_ratio", "used / limit", "1", (u) => (u.limit > 0 ? u.used / u.limit : 0)),
            ],
          },
        ],
      },
    ],
  };
}

/** POST the gauges to `<otlpUrl>/v1/metrics`. Returns the number of series sent. */
export async function pushQuotaMetrics(
  target: MetricsTarget,
  snapshots: Readonly<Record<string, QuotaSnapshot>>,
  project: string,
  at: Date,
  fetchImpl: FetchLike,
): Promise<number> {
  const series = Object.values(snapshots).reduce((n, s) => n + s.usages.length, 0) * 3;
  if (series === 0) return 0;
  const res = await fetchImpl(`${target.url.replace(/\/+$/, "")}/v1/metrics`, {
    method: "POST",
    headers: { ...target.headers, "Content-Type": "application/json" },
    body: JSON.stringify(quotaMetrics(snapshots, project, at)),
  });
  if (!res.ok) throw new Error(`the OTLP endpoint answered ${res.status}`);
  return series;
}

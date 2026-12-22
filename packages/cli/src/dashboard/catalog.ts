import type { AdapterMeta, Layer } from "@freeweave/core";

/** How the dashboard edits a component field. The core schema (parseStack) still decides what is valid. */
export type FieldKind = "string" | "boolean" | "number" | "list" | "choice";

export interface FieldDef {
  name: string;
  kind: FieldKind;
  help: string;
  choices?: string[];
}

/**
 * The stack.yaml fields the dashboard shows and edits per layer: the ones the schema in @freeweave/core
 * has (env, proxy and consumes are edited as wires). Nothing here is a new field: an unknown key would be
 * dropped by the schema, so the page can't write one.
 */
const FIELDS: Record<Layer, FieldDef[]> = {
  frontend: [
    { name: "dist", kind: "string", help: "Static build folder to upload, relative to stack.yaml (e.g. ./web/dist)" },
    { name: "spa", kind: "boolean", help: "Serve index.html for unknown paths (client-side routing)" },
    { name: "path", kind: "string", help: "Source folder (informational)" },
    { name: "framework", kind: "string", help: "Framework (informational)" },
    { name: "domain", kind: "string", help: "Custom domain, e.g. app.example.com: up attaches it and prints the DNS records to add" },
  ],
  backend: [
    { name: "runtime", kind: "choice", help: "node-edge (a Worker), node, python, or docker (built from repo/path, or a prebuilt image)" },
    { name: "image", kind: "string", help: "Prebuilt Docker image (e.g. nginx:latest, ghcr.io/org/app:1.0) with runtime: docker" },
    { name: "main", kind: "string", help: "Entry file, relative to stack.yaml (TS/JS, or .py for python)" },
    { name: "path", kind: "string", help: "Folder to build from (inside repo for docker, node or python on Render)" },
    { name: "repo", kind: "string", help: "https Git URL the provider builds from (docker, or node/python on Render)" },
    { name: "branch", kind: "string", help: "Branch of repo (default: the repo's default)" },
    { name: "dockerfile", kind: "string", help: "Dockerfile, relative to path (default ./Dockerfile)" },
    { name: "build", kind: "string", help: "Build command (node/python on Render; default from package.json or the framework)" },
    { name: "start", kind: "string", help: "Start command (node/python on Render)" },
    { name: "bundle", kind: "boolean", help: "Bundle main with esbuild before uploading" },
    { name: "hyperdrive", kind: "boolean", help: "On Cloudflare, reach an outside Postgres through Hyperdrive" },
    { name: "ingress", kind: "choice", help: "internal: only wired components may call it (docs: Private wiring)", choices: ["public", "internal"] },
    { name: "publicPaths", kind: "list", help: "With ingress internal, paths still open to anyone (/health, /webhooks/*)" },
    { name: "domain", kind: "string", help: "Custom domain, e.g. api.example.com: up attaches it and prints the DNS records to add" },
    { name: "expectedStartSeconds", kind: "number", help: "How long the app takes to start (Checks uses it for cold starts and wake-up cost; default 10)" },
  ],
  database: [
    { name: "engine", kind: "choice", help: "Database engine" },
    { name: "expectedSizeMB", kind: "number", help: "Expected size in MB (counts against storage quotas)" },
  ],
  storage: [{ name: "expectedSizeGB", kind: "number", help: "Expected size in GB" }],
  queue: [{ name: "expectedMessagesPerDay", kind: "number", help: "Messages sent a day (about three queue operations each)" }],
  observability: [
    { name: "expectedLogsGBPerMonth", kind: "number", help: "Logs ingested a month, GB" },
    { name: "expectedTracesGBPerMonth", kind: "number", help: "Traces ingested a month, GB" },
    { name: "expectedActiveSeries", kind: "number", help: "Metric series active at once" },
  ],
  email: [
    { name: "domain", kind: "string", help: "Optional sender domain (e.g. mail.example.com): up prints the SPF/DKIM records to add" },
    { name: "from", kind: "string", help: "Default From address (e.g. noreply@mail.example.com)" },
    { name: "expectedEmailsPerDay", kind: "number", help: "Expected transactional emails sent a day" },
    { name: "expectedEmailsPerMonth", kind: "number", help: "Expected transactional emails sent a month" },
  ],
};

const PIN: FieldDef = { name: "pin", kind: "choice", help: "Force a provider (empty: the planner chooses)" };

/** Field definitions with choices filled in from the adapters FreeWeave knows. */
export function fieldsFor(metas: readonly AdapterMeta[]): Record<Layer, FieldDef[]> {
  const uniq = (xs: string[]) => [...new Set(xs)].sort();
  const out = {} as Record<Layer, FieldDef[]>;
  for (const [layer, defs] of Object.entries(FIELDS) as [Layer, FieldDef[]][]) {
    const providers = metas.filter((m) => m.layers.includes(layer)).map((m) => m.id);
    out[layer] = [...defs, { ...PIN, choices: providers }].map((f) => {
      if (f.name === "runtime") return { ...f, choices: uniq(metas.flatMap((m) => m.runtimes ?? [])) };
      if (f.name === "engine") return { ...f, choices: uniq(metas.flatMap((m) => m.engines ?? [])) };
      return f;
    });
  }
  return out;
}

/** May the dashboard set this field on a component of this layer? */
export const editableField = (layer: Layer, name: string) => name === "pin" || FIELDS[layer].some((f) => f.name === name);

/**
 * Outputs each provider gives a component, per layer, for `${component.output}`. Mirrors the adapter pages
 * (docs/scripts/adapter-extras.json; a test keeps the two equal). "secret" outputs live in the keychain only.
 */
export const PROVIDER_OUTPUTS: Record<string, Partial<Record<Layer, string[]>>> = {
  cloudflare: {
    frontend: ["url", "script"],
    backend: ["url", "script", "hyperdrive_<DB>"],
    database: ["id", "name", "binding"],
    storage: ["bucket", "endpoint", "binding"],
    queue: ["id", "name", "binding"],
  },
  supabase: { database: ["ref", "host", "apiUrl", "region", "url (secret)", "directUrl (secret)", "password (secret)"] },
  neon: { database: ["projectId", "region", "url (secret)"] },
  atlas: { database: ["projectId", "cluster", "host", "database", "region", "url (secret)", "password (secret)"] },
  render: { backend: ["url", "serviceId"] },
  cloudrun: { backend: ["url", "service", "region", "image"] },
  turso: { database: ["name", "hostname", "url", "region", "authToken (secret)"] },
  upstash: {
    database: ["name", "url", "host", "port", "region", "token (secret)", "readOnlyToken (secret)", "redisUrl (secret)"],
    queue: ["name", "url", "enqueueUrl", "region", "token (secret)", "currentSigningKey (secret)", "nextSigningKey (secret)"],
  },
  vercel: { frontend: ["url", "project"] },
  grafana: { observability: ["otlpUrl", "stack", "grafanaUrl", "instanceId", "region", "token (secret)", "otlpHeaders (secret)"] },
  b2: { storage: ["bucket", "endpoint", "region", "accessKeyId", "secretAccessKey (secret)"] },
  tidb: { database: ["clusterId", "host", "port", "user", "database", "region", "url (secret)", "prismaUrl (secret)", "password (secret)"] },
  netlify: { frontend: ["url", "site"] },
  resend: { email: ["apiUrl", "from", "keyId", "region", "domain", "domainId", "apiKey (secret)"] },
  brevo: { email: ["apiUrl", "from", "smtpHost", "smtpPort", "smtpUser", "domain", "apiKey (secret)"] },
};

export interface KnownOutput {
  name: string;
  /** Kept in the keychain; passed to the dependent component as a secret. A frontend can't take one. */
  secret: boolean;
}

/**
 * Outputs another component can reference on this one: its provider's list when the provider is known
 * (deployed or planned), otherwise every provider's for the layer, plus what `up` actually recorded.
 * Names only: values of secret outputs never leave the keychain.
 */
export function knownOutputs(layer: Layer, provider: string | null, deployed: Readonly<Record<string, string>> = {}): KnownOutput[] {
  const lists = provider && PROVIDER_OUTPUTS[provider]?.[layer] ? [PROVIDER_OUTPUTS[provider]![layer]!] : Object.values(PROVIDER_OUTPUTS).map((p) => p[layer] ?? []);
  const out = new Map<string, boolean>();
  for (const raw of lists.flat()) {
    const name = raw.replace(/ \(secret\)$/, "");
    if (!/^[A-Za-z0-9_]+$/.test(name)) continue;
    out.set(name, (out.get(name) ?? false) || raw.endsWith("(secret)"));
  }
  for (const name of Object.keys(deployed)) if (!out.has(name)) out.set(name, false);
  return [...out].map(([name, secret]) => ({ name, secret }));
}

/**
 * Link to this deployed resource in its provider's web console, or null when none is known.
 * Uses only public identifiers (accountId, resourceId, public outputs) and always returns https:// or null.
 */
export function consoleUrl(
  provider: string,
  layer: Layer,
  resourceId: string,
  outputs: Readonly<Record<string, string>> = {},
  accountId?: string,
): string | null {
  const enc = encodeURIComponent;
  let url: string | null = null;
  switch (provider) {
    case "cloudflare": {
      const base = accountId ? `https://dash.cloudflare.com/${enc(accountId)}` : "https://dash.cloudflare.com";
      if (!accountId) url = base;
      else if (layer === "frontend" || layer === "backend") url = `${base}/workers/services/view/${enc(resourceId)}/production`;
      else if (layer === "database") url = `${base}/workers/d1/databases/${enc(resourceId)}`;
      else if (layer === "storage") url = `${base}/r2/default/buckets/${enc(resourceId)}`;
      else if (layer === "queue") url = `${base}/workers/queues/queues/${enc(resourceId)}`;
      else url = base;
      break;
    }
    case "cloudrun": {
      const m = /^projects\/([^/]+)\/locations\/([^/]+)\/services\/([^/]+)$/.exec(resourceId);
      url = m
        ? `https://console.cloud.google.com/run/detail/${enc(m[2]!)}/${enc(m[3]!)}/metrics?project=${enc(m[1]!)}`
        : "https://console.cloud.google.com/run";
      break;
    }
    case "render":
      url = `https://dashboard.render.com/web/${enc(resourceId)}`;
      break;
    case "vercel":
      url = "https://vercel.com/dashboard";
      break;
    case "netlify":
      url = outputs.site ? `https://app.netlify.com/sites/${enc(outputs.site)}` : "https://app.netlify.com";
      break;
    case "supabase":
      url = `https://supabase.com/dashboard/project/${enc(outputs.ref ?? resourceId)}`;
      break;
    case "neon":
      url = `https://console.neon.tech/app/projects/${enc(outputs.projectId ?? resourceId)}`;
      break;
    case "turso":
      url = "https://app.turso.tech";
      break;
    case "atlas": {
      const projectId = outputs.projectId ?? resourceId.split("/")[0];
      url = projectId ? `https://cloud.mongodb.com/v2/${enc(projectId)}#/clusters` : "https://cloud.mongodb.com";
      break;
    }
    case "tidb":
      url = "https://tidbcloud.com/console/clusters";
      break;
    case "upstash":
      url = layer === "queue" ? "https://console.upstash.com/qstash" : `https://console.upstash.com/redis/${enc(resourceId)}`;
      break;
    case "b2":
      url = "https://secure.backblaze.com/b2_buckets.htm";
      break;
    case "grafana":
      url = outputs.grafanaUrl && /^https:\/\//i.test(outputs.grafanaUrl) ? outputs.grafanaUrl : "https://grafana.com/profile/org";
      break;
    case "resend":
      url = outputs.domainId ? `https://resend.com/domains/${enc(outputs.domainId)}` : "https://resend.com/api-keys";
      break;
    case "brevo":
      url = "https://app.brevo.com/settings/keys/api";
      break;
    default:
      url = null;
  }
  return url && /^https:\/\//i.test(url) ? url : null;
}

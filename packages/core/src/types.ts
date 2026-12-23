import type { ComponentSpec } from "./stack.js";

/** Which part of an app a component is. */
export type Layer = "frontend" | "backend" | "database" | "storage" | "queue" | "observability" | "email";

export const LAYERS: readonly Layer[] = ["frontend", "backend", "database", "storage", "queue", "observability", "email"];

/** One free-tier limit, e.g. 100 GB bandwidth per month. */
export interface QuotaDef {
  key: string;
  unit: string;
  period: "day" | "month" | "none";
  limit: number;
  /** Layers this quota is consumed by. Omit = every layer the adapter serves. */
  layers?: Layer[];
  /**
   * "account" (default): shared by everything on the account, e.g. 5 GB total.
   * "resource": a cap on each single resource, e.g. 500 MB per database —
   * only the component's own expected usage counts against it.
   */
  scope?: "account" | "resource";
  /**
   * Each new component of these layers takes this much of the quota just by
   * existing, e.g. one of Supabase's two free projects per database. A component
   * already deployed on the provider is counted in live usage, not again.
   */
  perComponent?: number;
}

/** Terms-of-service facts the planner enforces. */
export interface TosMeta {
  url: string;
  /** May the free plan run commercial workloads? Unverified adapters must say false. */
  commercialAllowed: boolean;
  /**
   * The terms forbid use "intended to avoid fees or limits" (or similar).
   * Such providers are never auto-relocated; a human approves every move.
   */
  intentClause: boolean;
  /** ISO date a maintainer last read the terms. null = never reviewed. */
  reviewedAt: string | null;
}

export type UsageApi = "official" | "estimated" | "none";

/**
 * How a free plan changes the way a component runs, beyond its quotas: it stops when idle, its CPU is throttled
 * between requests, each wake-up costs compute. Declarative facts from the provider's docs; `plan` turns them into
 * warnings (`freeTierWarnings`), and `watch` shows the compute quotas named in `instance`.
 */
export interface FreeTierBehavior {
  /** Layers this describes. Omit = every layer the adapter serves. */
  layers?: Layer[];
  /** Instances stop after about this many minutes without traffic; the next request waits for a cold start. */
  idleStopMinutes?: number;
  /** Seconds the provider says a wake takes, when it publishes a number (Render: up to a minute). */
  wakeSeconds?: number;
  /** The app's own start time is part of every cold start (a container or a process, not a serverless database). */
  appStartOnWake?: boolean;
  /**
   * CPU is only allocated while a request is being served: startup work, background threads and in-process
   * schedulers run throttled between requests.
   */
  cpuOnlyDuringRequests?: boolean;
  /** Paused, not just stopped, after this many days without use; it stays down until someone resumes it. */
  pausedAfterIdleDays?: number;
  /** One instance as FreeWeave deploys it, and the quotas its running time counts against. */
  instance?: {
    vcpu: number;
    memoryGiB: number;
    /**
     * "requests": billed only while starting or serving (Cloud Run, request-based billing).
     * "uptime": billed while running, idle time included, until it stops (Render's instance hours).
     */
    billed: "requests" | "uptime";
    /** Quota keys (in `quotas`) the running time counts against. */
    quotaKeys: { vcpuSeconds?: string; gibSeconds?: string; instanceHours?: string };
  };
}

export interface AdapterMeta {
  id: string;
  displayName: string;
  /** Company/network; components on the same network get the colocation bonus. */
  network: string;
  layers: Layer[];
  /** Backend runtimes supported (backend layer only). */
  runtimes?: string[];
  /** Database engines supported (database layer only). */
  engines?: string[];
  /** Region ids such as "ap-northeast", or "global-edge". */
  regions: string[];
  /**
   * How queues reach their consumer (queue layer only). "consumer" (default): the provider invokes a
   * consumer on its own platform, which a backend declares with `consumes`. "url": each message is sent
   * to an HTTPS URL the producer names (Upstash QStash), so there is no `consumes` link.
   */
  queueDelivery?: "consumer" | "url";
  /** Can a backend here host Durable Objects (`durableObjects` in stack.yaml)? Cloudflare only. */
  durableObjects?: boolean;
  /**
   * Layers whose resources can take a custom domain (`domain:` in stack.yaml), through the adapter's
   * `domain()`. Omit = none: the planner won't place a component with a domain here.
   */
  customDomains?: Layer[];
  quotas: QuotaDef[];
  /** false until someone checks the numbers against the provider's pricing page. */
  limitsVerified: boolean;
  tos: TosMeta;
  usageApi: UsageApi;
  /** Side effects of the free plan on a running component (cold starts, throttled CPU), per layer. */
  freeTier?: FreeTierBehavior[];
  /** Pages the limits and terms were read from; a monthly job reports when they change. */
  sources?: { limits: string[]; terms: string[] };
  /**
   * Whether the account can be billed, and the guard that keeps it from being billed. Omit for a plan that
   * can't charge (no payment method, or usage past the limit is refused instead of billed).
   */
  spend?: SpendMeta;
}

/** A provider that can bill the account, and the guard `up` wants in place first (docs/guide/spend-guards.md). */
export interface SpendMeta {
  /**
   * true: a payment method is required or may be on file, and usage past the free tier is billed. `up` refuses
   * to deploy to such a provider until its spend guard is in place (or the user says otherwise, by name).
   */
  canCharge: boolean;
  /** The guard in a few words, e.g. "budget + billing kill switch". */
  guard: string;
  /** Exact steps to set the guard up by hand, for a provider with no API to create or check it. */
  manualSteps?: string[];
}

/**
 * present: the guard is in place. missing: the provider says it isn't. unknown: it couldn't be checked
 * (no permission, no API), so only the user can say.
 */
export type SpendGuardState = "present" | "missing" | "unknown";

/** What the CLI can lend `setupSpendGuard` beyond the provider's own API. */
export interface SpendGuardExtras {
  /**
   * Deploy a kill switch somewhere outside the guarded provider (FreeWeave: a Worker on the registered Cloudflare
   * account) and return its https URL. Keys of `env` in `secretKeys` are secrets: never log them.
   */
  deployKillSwitch?(env: Record<string, string>, secretKeys: string[]): Promise<string>;
}

export interface SpendGuardStatus {
  status: SpendGuardState;
  /** What was found, one line each. Never secrets. */
  details: string[];
  /** Spend risks that don't make the guard missing, e.g. a service scaled past the free shape. */
  warnings?: string[];
  /** When not present: exact steps to put it in place, one per line. */
  steps?: string[];
}

export interface AccountIdentity {
  provider: string;
  accountId: string;
  label?: string;
}

export interface QuotaUsage {
  key: string;
  used: number;
  limit: number;
  resetsAt?: string;
}

export interface QuotaSnapshot {
  provider: string;
  takenAt: string;
  confidence: "official" | "estimated";
  usages: QuotaUsage[];
  /** Parts that could not be measured (e.g. the token lacks a read permission). */
  warnings?: string[];
}

export interface Credential {
  provider: string;
  token: string;
  /** Selected account when the token can see several. Set after verify(). */
  accountId?: string;
}

/** Values a deploy produces (URLs, ids) that Wiring injects downstream. */
export type Outputs = Record<string, string>;

/** A component already deployed, as seen by the components that depend on it. */
export interface DeployedDependency {
  component: string;
  layer: Layer;
  provider: string;
  resourceId: string;
  outputs: Outputs;
  /**
   * The dependency's secret outputs (connection strings). An adapter may hand them
   * to its provider, e.g. as a Hyperdrive origin, but never logs or returns them.
   */
  secrets?: Outputs;
}

export interface DeployInput {
  project: string;
  component: string;
  spec: ComponentSpec;
  /** Resource name to use: `<project>-<component>`, lower-case, [a-z0-9-]. */
  resourceName: string;
  /** env with every ${component.output} resolved. */
  env: Record<string, string>;
  /** Keys of `env` whose value came from a secret output — store them as secrets, never print them. */
  secretEnvKeys: string[];
  /** A frontend's proxy with every ${component.output} resolved: path prefix → URL. */
  proxy?: Record<string, string>;
  /**
   * Private wiring: the frontend's name and, per proxied prefix that points at an internal backend, the key
   * its proxy signs with (docs/guide/mesh.md). Secret: bind it as one, never publish it with the frontend's env.
   * An adapter whose proxy can't sign must refuse to deploy when this has keys.
   */
  meshProxy?: { caller: string; keys: Record<string, string> };
  /** A backend's `schedules` with every `${env.NAME}` in their headers resolved. Header values are secrets. */
  schedules?: ScheduledCall[];
  /** Direct dependencies already deployed (for provider-native bindings, e.g. a Worker → D1). */
  dependencies: DeployedDependency[];
  regionHint?: string;
  /** Directory of stack.yaml; relative paths in the spec resolve against it. */
  baseDir: string;
  /** Read a file relative to baseDir (injected so adapters stay testable). */
  readFile(path: string): Promise<Uint8Array>;
  /** Every file under a directory relative to baseDir, as paths relative to that directory with "/" separators. */
  listFiles(dir: string): Promise<string[]>;
  /**
   * Bundle an entry (relative to baseDir) and its imports into one ES module for an
   * edge runtime. `nodeBuiltins` is true when the bundle imports node:* modules.
   * Absent when no bundler is available; adapters then upload the file as it is.
   */
  bundle?(entry: string): Promise<{ code: Uint8Array; nodeBuiltins: boolean }>;
  log(message: string): void;
}

/** One HTTP call a backend's provider makes on a schedule (stack.yaml `schedules`). */
export interface ScheduledCall {
  cron: string;
  path: string;
  method: "GET" | "POST";
  timeZone: string;
  headers: Record<string, string>;
}

export interface DeployResult {
  resourceId: string;
  /** Safe to print and to keep in .freeweave/state.json. */
  outputs: Outputs;
  /** Passwords and connection strings: kept in the OS keychain only. */
  secrets: Outputs;
}

/** Provider-specific scope for `keys add <provider> --setup`. */
export interface SetupOptions {
  /** The provider's project, e.g. a Google Cloud project id. Absent: the script works it out. */
  project?: string;
  /** Prefer a credential with no long-lived key where the provider has one (e.g. service-account impersonation). */
  keyless?: boolean;
}

/** How to create the credential an adapter needs, with the right scopes. Printed, never run by FreeWeave. */
export interface SetupGuide {
  /** What to do, in order: console pages, the scopes or roles to pick, the `keys add` command. */
  steps: string[];
  /** A shell script that does the provider side in one go (e.g. gcloud in Cloud Shell), for the user to review and run. */
  script?: string;
}

/** One permission a credential lacks, and exactly what to grant so it has it. */
export interface PermissionGap {
  /** The provider's permission, scope or capability, e.g. "run.services.create". */
  permission: string;
  /** The exact role or scope that grants it, e.g. "roles/run.admin". */
  grant: string;
  /** What needs it, e.g. "create and update the Cloud Run service". */
  why: string;
  /** "deploy": `up` or `down` would fail. "usage": `status` can't read part of the usage. */
  impact: "deploy" | "usage";
}

/** What `preflight` found. No gaps = the credential can do everything FreeWeave will ask of it. */
export interface PreflightReport {
  provider: string;
  gaps: PermissionGap[];
  /** Commands that close every gap (grants, API enables), for the user to run. FreeWeave never runs them. */
  fix: string[];
  /** What the check could not tell, e.g. a permission it has no way to test. */
  notes: string[];
}

/** A DNS record the user adds at their DNS host (or registrar, for NS). */
export interface DnsRecord {
  type: "A" | "AAAA" | "CNAME" | "TXT" | "NS" | "MX";
  /** Fully qualified name, e.g. api.example.com or _vercel.example.com. */
  name: string;
  value: string;
  /** Priority for MX records (e.g. 10). */
  priority?: number;
}

/** One DNS record currently present in a managed DNS zone (e.g. Cloudflare). */
export interface ManagedDnsRecord extends DnsRecord {
  id: string;
  proxied?: boolean;
  ttl?: number;
}

/** One planned or applied DNS mutation in a managed DNS zone. */
export interface DnsChange {
  action: "create" | "update" | "delete" | "unchanged";
  record: DnsRecord;
  /** Previous record(s) replaced on update/delete, so rollback can restore them. */
  previous?: ManagedDnsRecord[];
  /** Provider-assigned record id of the created/updated/existing record. */
  recordId?: string;
}

/** An active or pending DNS zone managed by a DNS provider. */
export interface DnsZone {
  id: string;
  name: string;
  active: boolean;
}

/**
 * Optional DNS zone management capability on an adapter (e.g. Cloudflare).
 * Used to automatically upsert custom-domain records during `up` and cut over DNS during `relocate`.
 */
export interface DnsZoneManager {
  /** Find the zone managing `hostname` on this account, or null when hosted elsewhere. */
  findZone(hostname: string, cred: Credential): Promise<DnsZone | null>;
  /** List existing DNS records for exact FQDN `name` in `zoneId`. */
  listRecords(zoneId: string, name: string, cred: Credential): Promise<ManagedDnsRecord[]>;
  /** Create or update a DNS record in `zoneId`. `proxied: false` enforces DNS-only for ACME verification. */
  upsertRecord(zoneId: string, record: DnsRecord, opts: { proxied?: boolean }, cred: Credential): Promise<DnsChange>;
  /** Delete one DNS record by id in `zoneId` (ignores 404). */
  deleteRecord(zoneId: string, recordId: string, cred: Credential): Promise<void>;
}

/** Where a custom domain stands on the provider. */
export interface DomainStatus {
  hostname: string;
  /** active: the provider serves it over https. pending: waiting for DNS, ownership verification or the certificate. */
  status: "active" | "pending";
  /** Records that must exist for the domain to work. Empty when the provider manages DNS itself. */
  records: DnsRecord[];
  /** What it is waiting for, or a note, in a few words. */
  detail?: string;
}

/** One runtime log entry returned by an adapter's `logs()`. */
export interface LogEntry {
  /** ISO-8601 timestamp. */
  at: string;
  level: "debug" | "info" | "warn" | "error";
  message: string;
}

export interface LogsOptions {
  /** Only return entries at or after this instant. */
  since?: Date;
  /** Maximum number of entries to return (oldest first). */
  limit?: number;
  /** "error" filters to warn/error entries; "all" returns everything. */
  level?: "error" | "all";
}

/**
 * A resource that already exists at the provider, found by `discover()` for `freeweave adopt`.
 * Holds public values only: never passwords or connection strings.
 */
export interface DiscoveredResource {
  /** The id `destroy()`, `exists()` and `domain()` take, the same one `deploy()` would have returned. */
  resourceId: string;
  /** The provider's own name for it. */
  name: string;
  layer: Layer;
  region?: string;
  /** Public outputs, keyed as `deploy()` would key them (url, projectId, ...). */
  outputs: Outputs;
  /** Facts that help draft the stack.yaml component, e.g. { engine: "postgres" } or { runtime: "docker" }. */
  meta?: Record<string, string>;
  /**
   * Secret outputs `deploy()` would have returned that the API can't give back (a database's `url`):
   * `adopt` asks the user for them and keeps them in the OS keychain.
   */
  secretOutputs?: { key: string; hint: string }[];
  /** Something the user should know before adopting it, e.g. it sits outside the free regions. */
  notes?: string[];
}

/** What `discover()` found, and the parts it couldn't read (a token without that permission). */
export interface Discovery {
  resources: DiscoveredResource[];
  warnings: string[];
}

export interface ProviderAdapter {
  meta: AdapterMeta;
  /** Which methods are real. The CLI uses this to explain what works today. */
  implemented: { verify: boolean; quota: boolean; deploy: Layer[] };
  /**
   * Validate the token and return the account it belongs to. Must return the
   * provider's real account id — the one-account-per-provider guard relies on it.
   */
  verify(cred: Credential): Promise<AccountIdentity>;
  quota(cred: Credential): Promise<QuotaSnapshot>;
  /** Create (or update, for code) the component's resource. Needs cred.accountId. */
  deploy(input: DeployInput, cred: Credential): Promise<DeployResult>;
  /** Delete a resource that deploy() created. Layers in implemented.deploy can be destroyed. */
  destroy(resource: { resourceId: string; layer: Layer }, cred: Credential): Promise<void>;
  /**
   * Whether a resource deploy() created is still there. Read-only. Return false only when the provider says
   * it doesn't exist (a 404) and throw on anything else (permission, network): `up` deploys code again on
   * false. Optional: without it, `up` trusts its own record.
   */
  exists?(resource: { resourceId: string; layer: Layer }, cred: Credential): Promise<boolean>;
  /**
   * How to create the credential, for `keys add <id> --setup`. Pure: no network, no secrets. Optional: without it
   * the CLI points to the adapter's docs page.
   */
  setup?(options: SetupOptions): SetupGuide;
  /**
   * Read-only check that the credential may do what deploying `components` (the ones placed on this provider) and
   * reading usage take, before `up` creates anything. Reports each gap with the exact role to grant; throws only
   * when it can't check at all (network, refused token). Optional.
   */
  preflight?(cred: Credential, components: readonly ComponentSpec[]): Promise<PreflightReport>;
  /**
   * Is the spend guard (`meta.spend`) in place on the account? Read-only; never creates anything. Optional:
   * without it, the guard counts as unknown and the CLI prints `meta.spend.manualSteps`.
   */
  spendGuard?(cred: Credential): Promise<SpendGuardStatus>;
  /**
   * Create what the provider's documented API allows of the guard, leave what exists as it is, then return
   * its status (with steps for whatever is left to do by hand). Only `freeweave guard setup` calls it.
   */
  setupSpendGuard?(cred: Credential, log: (message: string) => void, extras?: SpendGuardExtras): Promise<SpendGuardStatus>;
  /**
   * Attach `hostname` to a resource deploy() created, if it isn't yet, and say where it stands: the DNS records
   * the user must add and whether the certificate is issued. Idempotent: `up` calls it again to poll until the
   * domain is active. Only for layers in `meta.customDomains`. Optional: without it, no custom domains.
   */
  domain?(resource: { resourceId: string; layer: Layer; outputs: Outputs }, hostname: string, cred: Credential): Promise<DomainStatus>;
  /**
   * Read recent runtime logs for a deployed resource. Read-only.
   * Optional: without it, `freeweave logs` tells the user this provider has no log reader yet.
   */
  logs?(resource: { resourceId: string; layer: Layer; outputs: Outputs }, opts: LogsOptions, cred: Credential): Promise<LogEntry[]>;
  /**
   * List the resources that already exist on the account, for `freeweave adopt`. Strictly read-only: never
   * creates, changes or deletes anything. Optional: without it, `adopt` can't see this provider.
   */
  discover?(cred: Credential): Promise<Discovery>;
  /**
   * Optional DNS zone management (e.g. Cloudflare): automatically upserts DNS records for custom domains
   * hosted on external providers and handles zero-downtime DNS cutover during `relocate`.
   */
  dns?: DnsZoneManager;
}

/** One past relocation, used by the ping-pong guard. */
export interface RelocationRecord {
  component: string;
  from: string;
  to: string;
  at: string;
}

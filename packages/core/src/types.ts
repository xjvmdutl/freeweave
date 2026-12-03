/** Which part of an app a component is. */
export type Layer = "frontend" | "backend" | "database" | "storage";

export const LAYERS: readonly Layer[] = ["frontend", "backend", "database", "storage"];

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
  quotas: QuotaDef[];
  /** false until someone checks the numbers against the provider's pricing page. */
  limitsVerified: boolean;
  tos: TosMeta;
  usageApi: UsageApi;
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

export interface DeployPlan {
  provider: string;
  component: string;
  actions: string[];
}

/** Values a deploy produces (URLs, connection strings) that Wiring injects downstream. */
export type Outputs = Record<string, string>;

export interface ProviderAdapter {
  meta: AdapterMeta;
  /** Which methods are real. The CLI uses this to explain what works today. */
  implemented: { verify: boolean; quota: boolean; deploy: boolean };
  /**
   * Validate the token and return the account it belongs to. Must return the
   * provider's real account id — the one-account-per-provider guard relies on it.
   */
  verify(cred: Credential): Promise<AccountIdentity>;
  quota(cred: Credential): Promise<QuotaSnapshot>;
  plan(component: string, spec: unknown): DeployPlan;
  deploy(plan: DeployPlan, inputs: Record<string, string>, cred: Credential): Promise<Outputs>;
  destroy(resourceId: string, cred: Credential): Promise<void>;
}

/** One past relocation, used by the ping-pong guard. */
export interface RelocationRecord {
  component: string;
  from: string;
  to: string;
  at: string;
}

import {
  NotImplementedError,
  ProviderApiError,
  type AccountIdentity,
  type Credential,
  type DeployInput,
  type DiscoveredResource,
  type Discovery,
  type PermissionGap,
  type PreflightReport,
  type FetchLike,
  type LogEntry,
  type LogsOptions,
  type ProviderAdapter,
  type QuotaSnapshot,
  type QuotaUsage,
  type ScheduledCall,
} from "@freeweave/core";
import { googleClient, isStatus, parseKey, type GoogleKey } from "./google.js";
import { meta } from "./meta.js";
import { APIS, grantCommand, PERMISSIONS, roleFor, RUNTIME_SA, runtimeEmail, SERVICES, setupGuide, type PermissionNeed } from "./permissions.js";
import { buildContext, tarGz } from "./source.js";
import { createSpendGuard } from "./spendguard.js";

const RUN = "https://run.googleapis.com/v2";
const BUILD = "https://cloudbuild.googleapis.com/v1";
const AR = "https://artifactregistry.googleapis.com/v1";
const STORAGE = "https://storage.googleapis.com/storage/v1";
const UPLOAD = "https://storage.googleapis.com/upload/storage/v1";
const SCHEDULER = "https://cloudscheduler.googleapis.com/v1";
const BILLING = "https://cloudbilling.googleapis.com/v1";
const USAGE = "https://serviceusage.googleapis.com/v1";
const IAM = "https://iam.googleapis.com/v1";
const MONITORING = "https://monitoring.googleapis.com/v3";
const LOGGING = "https://logging.googleapis.com/v2";
const RESOURCE_MANAGER = "https://cloudresourcemanager.googleapis.com/v1";

/** Free regions: Tier 1 Cloud Run prices, North American egress, Cloud Storage's free tier (see meta.ts). */
export const FREE_REGIONS = ["us-west1", "us-central1", "us-east1"] as const;
/** Cloud Scheduler: 3 free jobs per billing account. */
export const FREE_JOBS = 3;
/** The service's shape, which the free-tier math in meta.ts assumes. */
export const CPU = "1";
export const MEMORY = "1Gi";
const MEMORY_GIB = 1;
/** Largest image FreeWeave keeps: 0.5 GiB is free, and an update holds the old and new images for a few minutes. */
export const MAX_IMAGE_BYTES = 450 * 1024 * 1024;
const REPO = "freeweave";

export { SERVICES };

const BUILD_FAILED = new Set(["FAILURE", "INTERNAL_ERROR", "TIMEOUT", "CANCELLED", "EXPIRED"]);

interface Operation {
  name: string;
  done?: boolean;
  error?: { code?: number; message?: string };
  metadata?: { build?: Build };
}

interface Build {
  id: string;
  status?: string;
  logUrl?: string;
  createTime?: string;
  startTime?: string;
  finishTime?: string;
  results?: { images?: { name?: string; digest?: string }[] };
}

interface Service {
  name: string;
  uri?: string;
  urls?: string[];
  reconciling?: boolean;
  terminalCondition?: { state?: string; message?: string };
}

interface Job {
  name: string;
}

interface IamPolicy {
  bindings?: { role: string; members: string[] }[];
  etag?: string;
}

export interface CloudRunAdapterOptions {
  fetch?: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for a Cloud Build build. JVM images take a few minutes on e2-standard-2. */
  buildTimeoutMs?: number;
  /** Reads a Workload Identity Federation token file (tests). */
  readFile?: (path: string) => Promise<Uint8Array>;
}

/** A deployed service, from its resource id `projects/<p>/locations/<r>/services/<name>`. */
export function parseServiceName(resourceId: string): { project: string; region: string; service: string } {
  const m = /^projects\/([^/]+)\/locations\/([^/]+)\/services\/([^/]+)$/.exec(resourceId);
  if (!m) throw new Error(`Not a Cloud Run service name: ${resourceId}`);
  return { project: m[1]!, region: m[2]!, service: m[3]! };
}

/** FreeWeave region hint → free Cloud Run region. Asia and everything west goes to Oregon, Europe to South Carolina. */
export function cloudRunRegion(hint?: string): (typeof FREE_REGIONS)[number] {
  if (!hint) return "us-west1";
  if (hint === "us-east" || hint.startsWith("eu-") || hint.startsWith("sa-") || hint.startsWith("af-")) return "us-east1";
  if (hint === "us-central") return "us-central1";
  return "us-west1";
}

export function createCloudRunAdapter(options: CloudRunAdapterOptions = {}): ProviderAdapter {
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const buildTimeout = options.buildTimeoutMs ?? 20 * 60_000;
  const g = googleClient({ fetch: options.fetch, now, readFile: options.readFile });

  /** Explain the errors a fresh project hits, instead of Google's raw message. */
  function explain(e: unknown, key: GoogleKey, what: string): never {
    if (e instanceof ProviderApiError) {
      if (/SERVICE_DISABLED|has not been used in project|is disabled/i.test(e.detail)) {
        throw new Error(`${e.message}. Enable the APIs once: gcloud services enable ${APIS.join(" ")} --project ${key.project_id}`);
      }
      if (e.status === 403) {
        // Google names the missing permission; say which role grants it, and where.
        const need = roleFor(e.detail);
        const grant = need ? `: ${grantCommand(key.project_id, `serviceAccount:${key.client_email}`, need.role, need.on)}` : "";
        throw new Error(
          `${e.message}. ${key.client_email} may not ${what}${grant}. \`freeweave plan --live\` lists every missing role; \`freeweave keys add cloudrun --setup\` prints a script that grants them all.`,
        );
      }
    }
    throw e;
  }

  async function verify(cred: Credential): Promise<AccountIdentity> {
    const key = parseKey(cred.token);
    let info: { billingAccountName?: string; billingEnabled?: boolean };
    try {
      info = await g.get(key, `${BILLING}/projects/${key.project_id}/billingInfo`);
    } catch (e) {
      explain(e, key, "read the project's billing account (grant it Browser, roles/browser)");
    }
    const billing = info.billingAccountName?.replace(/^billingAccounts\//, "");
    if (!billing || info.billingEnabled === false) {
      throw new Error(
        `Project ${key.project_id} has no billing account. Cloud Run's free tier needs one: link a billing account (and set a budget alert) in the console under Billing.`,
      );
    }
    // The free tier is per billing account, so that is the account the one-account guard checks.
    return { provider: meta.id, accountId: billing, label: `${key.project_id} (${key.client_email})` };
  }

  async function waitOperation(key: GoogleKey, base: string, op: Operation, what: string): Promise<Operation> {
    const started = now().getTime();
    while (!op.done) {
      if (now().getTime() - started > 10 * 60_000) throw new Error(`${what} still running after 10 min (${op.name}).`);
      await sleep(2_000);
      op = await g.get<Operation>(key, `${base}/${op.name}`);
    }
    if (op.error) throw new Error(`${what} failed: ${op.error.message ?? `code ${op.error.code}`}`);
    return op;
  }

  /** The APIs in `ids` that are not enabled on the key's project. */
  async function disabledApis(key: GoogleKey, ids: readonly string[]): Promise<string[]> {
    const q = new URLSearchParams();
    for (const id of ids) q.append("names", `projects/${key.project_id}/services/${id}`);
    const r = await g.get<{ services?: { name: string; state?: string }[] }>(key, `${USAGE}/projects/${key.project_id}/services:batchGet?${q}`);
    const on = new Set((r.services ?? []).filter((s) => s.state === "ENABLED").map((s) => s.name.slice(s.name.lastIndexOf("/") + 1)));
    return ids.filter((id) => !on.has(id));
  }

  /** Enable only the APIs that are off, so a key without Service Usage Admin works once they are on. */
  async function enableApis(key: GoogleKey, services: readonly string[] = SERVICES): Promise<void> {
    try {
      const off = await disabledApis(key, services);
      if (!off.length) return;
      const op = await g.post<Operation>(key, `${USAGE}/projects/${key.project_id}/services:batchEnable`, { serviceIds: off });
      await waitOperation(key, USAGE, op, "Enabling the Google Cloud APIs");
    } catch (e) {
      explain(e, key, "enable APIs (Service Usage Admin, or enable them yourself)");
    }
  }

  /**
   * testIamPermissions on the project and on the two service accounts (it needs no permission itself), and the
   * API states. A permission granted on the project also counts for the service accounts.
   */
  async function preflight(cred: Credential, components: readonly DeployInput["spec"][]): Promise<PreflightReport> {
    const key = parseKey(cred.token);
    const project = key.project_id;
    const member = `serviceAccount:${key.client_email}`;
    const notes: string[] = [];
    const fix: string[] = [];
    const schedules = components.some((c) => c.layer === "backend" && (c.schedules?.length ?? 0) > 0);
    const needs = PERMISSIONS.filter((p) => !(p.permission.startsWith("cloudscheduler.jobs.") && p.permission !== "cloudscheduler.jobs.list" && !schedules));

    let off: string[] = [];
    try {
      off = await disabledApis(key, APIS);
    } catch (e) {
      if (!(e instanceof ProviderApiError)) throw e;
      notes.push(`Couldn't read which APIs are enabled (${e.detail || e.status}).`);
    }
    if (off.length) fix.push(`gcloud services enable ${off.join(" ")} --project ${project}`);
    const disabled = new Set(off);
    if (disabled.has("cloudresourcemanager.googleapis.com")) {
      notes.push("Permissions can't be checked until cloudresourcemanager.googleapis.com is enabled: run the fix, then check again.");
      return { provider: meta.id, gaps: [], fix, notes };
    }

    const test = async (url: string, permissions: string[]): Promise<Set<string> | "missing"> => {
      try {
        const r = await g.post<{ permissions?: string[] }>(key, url, { permissions });
        return new Set(r.permissions ?? []);
      } catch (e) {
        if (isStatus(e, 404)) return "missing";
        throw e;
      }
    };
    const unique = (on: PermissionNeed["on"]) => [...new Set(needs.filter((p) => (p.on ?? "project") === on || on === "project").map((p) => p.permission))];
    const onProject = await test(`${RESOURCE_MANAGER}/projects/${project}:testIamPermissions`, unique("project"));
    if (onProject === "missing") throw new Error(`Project ${project} not found, or the key can't see it.`);
    const sa = async (email: string, on: "runtime" | "self") => {
      try {
        return await test(`${IAM}/projects/${project}/serviceAccounts/${email}:testIamPermissions`, unique(on));
      } catch (e) {
        if (!isStatus(e, 403)) throw e;
        return new Set<string>();
      }
    };
    const iamOff = disabled.has("iam.googleapis.com");
    if (iamOff) notes.push("Service-account grants are checked on the project only until iam.googleapis.com is enabled.");
    const onRuntime = iamOff ? new Set<string>() : await sa(runtimeEmail(project), "runtime");
    const onSelf = iamOff ? new Set<string>() : await sa(key.client_email, "self");
    const runtimeMissing = onRuntime === "missing";

    const gaps: PermissionGap[] = [];
    const has = (p: PermissionNeed) => {
      if (onProject.has(p.permission)) return true;
      const own = p.on === "runtime" ? onRuntime : p.on === "self" ? onSelf : undefined;
      return own instanceof Set && own.has(p.permission);
    };
    for (const p of needs) {
      if (p.when === "apis-off" && !off.some((id) => SERVICES.includes(id))) continue;
      if (p.when === "no-runtime" && !runtimeMissing) continue;
      if (has(p)) continue;
      const on = p.on ?? "project";
      gaps.push({ permission: p.permission, grant: on === "project" ? p.role : `${p.role} on ${on === "runtime" ? runtimeEmail(project) : key.client_email}`, why: p.why, impact: p.impact });
    }

    // Least privilege: enabling the APIs and creating the runtime account yourself beats granting the admin roles.
    const roles = new Map<string, PermissionNeed["on"]>();
    for (const p of needs) {
      if (!gaps.some((g) => g.permission === p.permission && g.why === p.why)) continue;
      if (p.when === "apis-off") continue; // `gcloud services enable` above
      if (p.when === "no-runtime") {
        fix.push(`gcloud iam service-accounts create ${RUNTIME_SA} --project ${project} --display-name "FreeWeave Cloud Run runtime (no roles)"`);
        continue;
      }
      roles.set(`${p.on ?? "project"} ${p.role}`, p.on ?? "project");
    }
    for (const [k, on] of roles) fix.push(grantCommand(project, member, k.slice(k.indexOf(" ") + 1), on));
    return { provider: meta.id, gaps, fix, notes };
  }

  async function ensureRepository(key: GoogleKey, region: string): Promise<void> {
    const parent = `projects/${key.project_id}/locations/${region}`;
    try {
      await g.get(key, `${AR}/${parent}/repositories/${REPO}`);
      return;
    } catch (e) {
      if (!isStatus(e, 404)) explain(e, key, "read Artifact Registry repositories");
    }
    const op = await g.post<Operation>(key, `${AR}/${parent}/repositories?repositoryId=${REPO}`, {
      format: "DOCKER",
      description: "Images built by FreeWeave. Only the deployed image of each service is kept (0.5 GiB is free).",
      // A daily safety net next to the deletes after each deploy: keep the newest version of each image.
      cleanupPolicyDryRun: false,
      cleanupPolicies: {
        "keep-newest": { id: "keep-newest", action: "KEEP", mostRecentVersions: { keepCount: 1 } },
        "delete-older": { id: "delete-older", action: "DELETE", condition: { tagState: "ANY" } },
      },
    });
    await waitOperation(key, AR, op, "Creating the Artifact Registry repository");
  }

  /** A bucket for build sources in a free Cloud Storage region; objects are deleted after the build, and after a day at most. */
  async function ensureBucket(key: GoogleKey, region: string): Promise<string> {
    const bucket = `${key.project_id}-freeweave-src`;
    try {
      await g.get(key, `${STORAGE}/b/${bucket}`);
      return bucket;
    } catch (e) {
      if (!isStatus(e, 404)) explain(e, key, "read Cloud Storage buckets");
    }
    await g.post(key, `${STORAGE}/b?project=${encodeURIComponent(key.project_id)}`, {
      name: bucket,
      location: region.toUpperCase(),
      storageClass: "STANDARD",
      lifecycle: { rule: [{ action: { type: "Delete" }, condition: { age: 1 } }] },
      // Soft delete keeps deleted objects (and bills them) for 7 days by default.
      softDeletePolicy: { retentionDurationSeconds: "0" },
      iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: "enforced" },
      labels: { "managed-by": "freeweave" },
    });
    return bucket;
  }

  /** The service runs as its own account with no roles, not as the deploy key. */
  async function ensureRuntimeAccount(key: GoogleKey): Promise<string> {
    const email = runtimeEmail(key.project_id);
    try {
      await g.get(key, `${IAM}/projects/${key.project_id}/serviceAccounts/${email}`);
      return email;
    } catch (e) {
      if (!isStatus(e, 404)) explain(e, key, "read service accounts");
    }
    try {
      await g.post(key, `${IAM}/projects/${key.project_id}/serviceAccounts`, {
        accountId: RUNTIME_SA,
        serviceAccount: { displayName: "FreeWeave Cloud Run runtime (no roles)" },
      });
    } catch (e) {
      if (!isStatus(e, 409)) explain(e, key, "create service accounts (Service Account Admin)");
    }
    return email;
  }

  async function runBuild(key: GoogleKey, input: DeployInput, bucket: string, object: string, image: string, dockerfile: string): Promise<string> {
    const op = await g.post<Operation>(key, `${BUILD}/projects/${key.project_id}/builds`, {
      source: { storageSource: { bucket, object } },
      steps: [{ name: "gcr.io/cloud-builders/docker", args: ["build", "--tag", image, "--file", dockerfile, "."] }],
      images: [image],
      timeout: `${Math.round(buildTimeout / 1000)}s`,
      // Default pool and machine type (e2-standard-2): the only ones the 2,500 free build-minutes cover.
      serviceAccount: `projects/${key.project_id}/serviceAccounts/${key.client_email}`,
      options: { logging: "CLOUD_LOGGING_ONLY" },
      tags: ["freeweave", input.resourceName],
    });
    const id = op.metadata?.build?.id;
    if (!id) throw new Error("Cloud Build accepted the build but returned no build id.");
    const started = now().getTime();
    let last = "";
    for (;;) {
      const b = await g.get<Build>(key, `${BUILD}/projects/${key.project_id}/builds/${id}`);
      const status = b.status ?? "QUEUED";
      if (status !== last) input.log(`build ${status.toLowerCase()}`);
      last = status;
      if (status === "SUCCESS") {
        const digest = b.results?.images?.find((i) => i.name === image)?.digest ?? b.results?.images?.[0]?.digest;
        if (!digest) throw new Error(`Cloud Build finished but reported no image digest. Logs: ${b.logUrl ?? id}`);
        return digest;
      }
      if (BUILD_FAILED.has(status)) throw new Error(`Cloud Build ${status.toLowerCase().replace(/_/g, " ")}. Logs: ${b.logUrl ?? `build ${id}`}`);
      if (now().getTime() - started > buildTimeout) {
        throw new Error(`Cloud Build still ${status.toLowerCase()} after ${Math.round(buildTimeout / 60_000)} min. Logs: ${b.logUrl ?? id}`);
      }
      await sleep(5_000);
    }
  }

  function packageUrl(key: GoogleKey, region: string, name: string): string {
    return `${AR}/projects/${key.project_id}/locations/${region}/repositories/${REPO}/packages/${encodeURIComponent(name)}`;
  }

  /** Delete every version of the image except `keep`, so Artifact Registry holds one image per service. */
  async function deleteOldImages(key: GoogleKey, region: string, name: string, keep: string, input: DeployInput): Promise<void> {
    const { versions = [] } = await g.get<{ versions?: { name: string }[] }>(key, `${packageUrl(key, region, name)}/versions?pageSize=100`);
    let deleted = 0;
    for (const v of versions) {
      if (v.name.endsWith(`/versions/${keep}`)) continue;
      const id = v.name.slice(v.name.lastIndexOf("/") + 1);
      try {
        await g.del(key, `${packageUrl(key, region, name)}/versions/${encodeURIComponent(id)}?force=true`);
        deleted++;
      } catch (e) {
        if (!isStatus(e, 404)) throw e;
      }
    }
    if (deleted) input.log(`deleted ${deleted} old image${deleted === 1 ? "" : "s"} from Artifact Registry`);
  }

  async function imageSize(key: GoogleKey, region: string, name: string, digest: string): Promise<number | undefined> {
    const url = `${AR}/projects/${key.project_id}/locations/${region}/repositories/${REPO}/dockerImages/${encodeURIComponent(`${name}@${digest}`)}`;
    const img = await g.get<{ imageSizeBytes?: string }>(key, url);
    return img.imageSizeBytes === undefined ? undefined : Number(img.imageSizeBytes);
  }

  async function allowPublic(key: GoogleKey, serviceName: string): Promise<void> {
    const policy = await g.get<IamPolicy>(key, `${RUN}/${serviceName}:getIamPolicy`);
    const bindings = policy.bindings ?? [];
    if (bindings.some((b) => b.role === "roles/run.invoker" && b.members.includes("allUsers"))) return;
    const invoker = bindings.find((b) => b.role === "roles/run.invoker");
    if (invoker) invoker.members.push("allUsers");
    else bindings.push({ role: "roles/run.invoker", members: ["allUsers"] });
    try {
      await g.post(key, `${RUN}/${serviceName}:setIamPolicy`, { policy: { ...policy, bindings } });
    } catch (e) {
      if (e instanceof ProviderApiError && /permitted customer|domain restricted|allowedPolicyMemberDomains/i.test(e.detail)) {
        throw new Error(
          `${e.message}. An organization policy (Domain restricted sharing) forbids allUsers, so the service can't be public. Deploy from a project outside that organization, or relax iam.allowedPolicyMemberDomains for it.`,
        );
      }
      explain(e, key, "make the service public (Cloud Run Admin)");
    }
  }

  function jobsParent(key: GoogleKey, region: string): string {
    return `projects/${key.project_id}/locations/${region}`;
  }

  async function listJobs(key: GoogleKey, region: string): Promise<Job[]> {
    const jobs: Job[] = [];
    let page = "";
    do {
      const q = new URLSearchParams({ pageSize: "500", ...(page ? { pageToken: page } : {}) });
      const r = await g.get<{ jobs?: Job[]; nextPageToken?: string }>(key, `${SCHEDULER}/${jobsParent(key, region)}/jobs?${q}`);
      jobs.push(...(r.jobs ?? []));
      page = r.nextPageToken ?? "";
    } while (page);
    return jobs;
  }

  const jobPrefix = (key: GoogleKey, region: string, resourceName: string) => `${jobsParent(key, region)}/jobs/${resourceName}--`;

  /** Refuse before building anything when the schedules wouldn't fit the free jobs. */
  async function checkSchedules(key: GoogleKey, region: string, input: DeployInput, calls: readonly ScheduledCall[]): Promise<Job[]> {
    if (calls.length > FREE_JOBS) {
      throw new Error(`${input.component} has ${calls.length} schedules; Cloud Scheduler gives each billing account ${FREE_JOBS} free jobs, so nothing was deployed. Combine them into fewer calls.`);
    }
    let jobs: Job[];
    try {
      jobs = await listJobs(key, region);
    } catch (e) {
      if (!calls.length) return [];
      explain(e, key, "list Cloud Scheduler jobs (Cloud Scheduler Admin)");
    }
    const prefix = jobPrefix(key, region, input.resourceName);
    const others = jobs.filter((j) => !j.name.startsWith(prefix));
    if (calls.length && others.length + calls.length > FREE_JOBS) {
      throw new Error(
        `${input.component} needs ${calls.length} Cloud Scheduler job${calls.length === 1 ? "" : "s"} and ${key.project_id} already has ${others.length} in ${region}; only ${FREE_JOBS} are free per billing account, so nothing was deployed.`,
      );
    }
    return jobs.filter((j) => j.name.startsWith(prefix));
  }

  async function syncSchedules(key: GoogleKey, region: string, input: DeployInput, url: string, calls: readonly ScheduledCall[], existing: readonly Job[]): Promise<void> {
    const prefix = jobPrefix(key, region, input.resourceName);
    const have = new Set(existing.map((j) => j.name));
    for (const [i, call] of calls.entries()) {
      const name = `${prefix}${i + 1}`;
      const job = {
        name,
        description: `FreeWeave: ${call.method} ${call.path} for ${input.component}`,
        schedule: call.cron,
        timeZone: call.timeZone,
        attemptDeadline: "180s",
        // A retry is another request (and possibly a cold start); the next run comes soon enough.
        retryConfig: { retryCount: 0 },
        httpTarget: { uri: `${url.replace(/\/$/, "")}${call.path}`, httpMethod: call.method, headers: call.headers },
      };
      if (have.has(name)) await g.patch(key, `${SCHEDULER}/${name}`, job);
      else await g.post(key, `${SCHEDULER}/${jobsParent(key, region)}/jobs`, job);
      // Header values are secrets: log the schedule and path only.
      input.log(`schedule ${call.cron} (${call.timeZone}) → ${call.method} ${call.path}`);
    }
    const wanted = new Set(calls.map((_, i) => `${prefix}${i + 1}`));
    for (const j of existing) if (!wanted.has(j.name)) await g.del(key, `${SCHEDULER}/${j.name}`);
  }

  async function deleteJobs(key: GoogleKey, region: string, resourceName: string): Promise<void> {
    const prefix = jobPrefix(key, region, resourceName);
    let jobs: Job[] = [];
    try {
      jobs = await listJobs(key, region);
    } catch (e) {
      if (isStatus(e, 404)) return;
      throw e;
    }
    for (const j of jobs) if (j.name.startsWith(prefix)) await g.del(key, `${SCHEDULER}/${j.name}`);
  }

  const spend = createSpendGuard({ g, regions: FREE_REGIONS, enableApis, fetch: options.fetch ?? (globalThis.fetch as unknown as FetchLike) });

  return {
    meta,
    implemented: { verify: true, quota: true, deploy: ["backend"] },

    /** The billing account linked to the key's project: the free tier is counted per billing account. */
    verify,

    /**
     * This month's usage from Cloud Monitoring (free to read): billable instance time × 1 vCPU / 1 GiB, requests,
     * bytes sent; build minutes from Cloud Build's history; Artifact Registry storage and Cloud Scheduler jobs as
     * they are now. It covers the key's project only, while the free tier is shared by every project on the
     * billing account, so it is reported as estimated.
     */
    async quota(cred: Credential): Promise<QuotaSnapshot> {
      const key = parseKey(cred.token);
      const t = now();
      const monthStart = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1));
      const resetsAt = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1)).toISOString();
      const usages: QuotaUsage[] = [];
      const warnings: string[] = [
        `Counts project ${key.project_id} only; the free tier is shared by every project on its billing account${cred.accountId ? ` (${cred.accountId})` : ""}.`,
      ];
      const limit = (k: string) => meta.quotas.find((q) => q.key === k)!.limit;

      const metric = async (type: string): Promise<number> => {
        const seconds = Math.max(60, Math.ceil((t.getTime() - monthStart.getTime()) / 1000));
        const q = new URLSearchParams({
          filter: `metric.type="run.googleapis.com/${type}" AND resource.type="cloud_run_revision"`,
          "interval.startTime": monthStart.toISOString(),
          "interval.endTime": t.toISOString(),
          "aggregation.alignmentPeriod": `${seconds}s`,
          "aggregation.perSeriesAligner": "ALIGN_SUM",
          "aggregation.crossSeriesReducer": "REDUCE_SUM",
        });
        const r = await g.get<{ timeSeries?: { points?: { value: { doubleValue?: number; int64Value?: string } }[] }[] }>(
          key,
          `${MONITORING}/projects/${key.project_id}/timeSeries?${q}`,
        );
        let sum = 0;
        for (const s of r.timeSeries ?? []) for (const p of s.points ?? []) sum += p.value.doubleValue ?? Number(p.value.int64Value ?? 0);
        return sum;
      };
      try {
        const instanceSeconds = await metric("container/billable_instance_time");
        const requests = await metric("request_count");
        const sent = await metric("container/network/sent_bytes_count");
        usages.push(
          { key: "vcpuSeconds", used: Math.round(instanceSeconds * Number(CPU)), limit: limit("vcpuSeconds"), resetsAt },
          { key: "gibSeconds", used: Math.round(instanceSeconds * MEMORY_GIB), limit: limit("gibSeconds"), resetsAt },
          { key: "requests", used: Math.round(requests), limit: limit("requests"), resetsAt },
          // Bytes sent include traffic to Google services, which is free: an over-count, the safe side.
          { key: "egressGB", used: Math.round((sent / 1024 ** 3) * 1000) / 1000, limit: limit("egressGB"), resetsAt },
        );
      } catch (e) {
        warnings.push(`Cloud Monitoring could not be read (${e instanceof Error ? e.message : String(e)}): grant Monitoring Viewer to see CPU, memory, requests and egress.`);
      }

      try {
        let minutes = 0;
        let page = "";
        do {
          const q = new URLSearchParams({ filter: `create_time>="${monthStart.toISOString()}"`, pageSize: "200", ...(page ? { pageToken: page } : {}) });
          const r = await g.get<{ builds?: Build[]; nextPageToken?: string }>(key, `${BUILD}/projects/${key.project_id}/builds?${q}`);
          for (const b of r.builds ?? []) {
            if (!b.startTime) continue;
            const end = b.finishTime ? Date.parse(b.finishTime) : t.getTime();
            minutes += Math.max(0, end - Date.parse(b.startTime)) / 60_000;
          }
          page = r.nextPageToken ?? "";
        } while (page);
        usages.push({ key: "buildMinutes", used: Math.ceil(minutes), limit: limit("buildMinutes"), resetsAt });
      } catch (e) {
        warnings.push(`Cloud Build history could not be read (${e instanceof Error ? e.message : String(e)}).`);
      }

      try {
        let bytes = 0;
        let jobs = 0;
        for (const region of FREE_REGIONS) {
          const { repositories = [] } = await g.get<{ repositories?: { sizeBytes?: string }[] }>(
            key,
            `${AR}/projects/${key.project_id}/locations/${region}/repositories`,
          );
          for (const r of repositories) bytes += Number(r.sizeBytes ?? 0);
          jobs += (await listJobs(key, region)).length;
        }
        usages.push(
          { key: "artifactStorageMB", used: Math.round(bytes / 1024 ** 2), limit: limit("artifactStorageMB") },
          { key: "scheduledJobs", used: jobs, limit: limit("scheduledJobs") },
        );
      } catch (e) {
        warnings.push(`Artifact Registry or Cloud Scheduler could not be read (${e instanceof Error ? e.message : String(e)}).`);
      }

      return { provider: meta.id, takenAt: t.toISOString(), confidence: "estimated", usages, warnings };
    },

    /**
     * Build the backend's Docker image from the local `path` with Cloud Build, then create or update a Cloud Run
     * service with at most one instance, none when idle, and CPU only during requests. Old images are deleted,
     * and `schedules` become Cloud Scheduler jobs. Anything that wouldn't be free is refused before it is created.
     */
    async deploy(input, cred) {
      const spec = input.spec;
      if (spec.layer !== "backend") throw new NotImplementedError(meta.id, `deploy(${spec.layer})`);
      if (spec.runtime !== "docker") throw new Error(`Cloud Run deploys runtime: docker backends; ${input.component} is ${spec.runtime}.`);
      if (!/^[a-z]([a-z0-9-]{0,47}[a-z0-9])?$/.test(input.resourceName)) {
        throw new Error(`Cloud Run service names are at most 49 lower-case letters, digits and hyphens; ${input.resourceName} isn't one. Shorten the project or component name.`);
      }
      const key = parseKey(cred.token);
      const region = cloudRunRegion(input.regionHint);
      const calls = input.schedules ?? [];
      if (!spec.image && spec.repo) input.log(`building the local ${spec.path ?? "."}, not ${spec.repo}: Cloud Run builds from the files next to stack.yaml`);

      await enableApis(key);
      const ownJobs = await checkSchedules(key, region, input, calls);
      const runtimeAccount = await ensureRuntimeAccount(key);

      let containerImage: string;
      let builtDigest: string | null = null;
      if (spec.image) {
        containerImage = spec.image;
        input.log(`deploying prebuilt image ${spec.image}`);
      } else {
        await ensureRepository(key, region);
        const bucket = await ensureBucket(key, region);

        // Build context: `path` (relative to stack.yaml) as the Docker context, `dockerfile` relative to it.
        const dir = (spec.path ?? "").replace(/^\.\/?/, "").replace(/\/$/, "");
        const files = await buildContext(input, dir);
        const dockerfile = (spec.dockerfile ?? "Dockerfile").replace(/^\.\//, "");
        if (!files.some((f) => f.path === dockerfile)) {
          throw new Error(`No ${dir ? `${dir}/` : ""}${dockerfile} to build ${input.component} from (a .dockerignore must not exclude it).`);
        }
        const archive = tarGz(files);
        const stamp = now().toISOString().replace(/\D/g, "").slice(0, 14);
        const object = `source/${input.resourceName}-${stamp}.tar.gz`;
        await g.upload(key, `${UPLOAD}/b/${bucket}/o?uploadType=media&name=${encodeURIComponent(object)}`, archive, "application/gzip");
        input.log(`uploaded ${files.length} files (${(archive.length / 1024 / 1024).toFixed(1)} MB) for Cloud Build`);

        const image = `${region}-docker.pkg.dev/${key.project_id}/${REPO}/${input.resourceName}:${stamp}`;
        let digest: string;
        try {
          digest = await runBuild(key, input, bucket, object, image, dockerfile);
        } finally {
          await g.del(key, `${STORAGE}/b/${bucket}/o/${encodeURIComponent(object)}`).catch(() => undefined);
        }

        const size = await imageSize(key, region, input.resourceName, digest);
        if (size !== undefined && size > MAX_IMAGE_BYTES) {
          // Only the new image: the one the service runs now stays.
          await g.del(key, `${packageUrl(key, region, input.resourceName)}/versions/${encodeURIComponent(digest)}?force=true`).catch(() => undefined);
          throw new Error(
            `The image is ${Math.round(size / 1024 ** 2)} MB; Artifact Registry stores 0.5 GiB for free, so it was deleted and nothing was deployed. Use a smaller base image (a JRE, not a JDK; distroless or alpine) and a multi-stage build.`,
          );
        }
        builtDigest = digest;
        containerImage = `${image.slice(0, image.lastIndexOf(":"))}@${digest}`;
      }

      const parent = `projects/${key.project_id}/locations/${region}`;
      const serviceName = `${parent}/services/${input.resourceName}`;
      const env = Object.entries(input.env)
        .filter(([k]) => k !== "PORT")
        .map(([name, value]) => ({ name, value }));
      if ("PORT" in input.env) input.log("PORT is set by Cloud Run (8080) and was left out of env");
      const body = {
        labels: { "managed-by": "freeweave" },
        ingress: "INGRESS_TRAFFIC_ALL",
        template: {
          serviceAccount: runtimeAccount,
          // Free-tier math in meta.ts: never more than one instance, none when idle.
          scaling: { minInstanceCount: 0, maxInstanceCount: 1 },
          maxInstanceRequestConcurrency: 80,
          containers: [
            {
              image: containerImage,
              env,
              ports: [{ containerPort: 8080 }],
              // cpuIdle: CPU only during requests (request-based billing). No startup boost: it would bill extra vCPU.
              resources: { limits: { cpu: CPU, memory: MEMORY }, cpuIdle: true, startupCpuBoost: false },
            },
          ],
        },
      };

      let exists = true;
      try {
        await g.get(key, `${RUN}/${serviceName}`);
      } catch (e) {
        if (!isStatus(e, 404)) explain(e, key, "read Cloud Run services");
        exists = false;
      }
      try {
        const op = exists
          ? await g.patch<Operation>(key, `${RUN}/${serviceName}`, body)
          : await g.post<Operation>(key, `${RUN}/${parent}/services?serviceId=${input.resourceName}`, body);
        input.log(exists ? `updating Cloud Run service ${input.resourceName}` : `creating Cloud Run service ${input.resourceName} in ${region}`);
        await waitOperation(key, RUN, op, `Cloud Run ${exists ? "update" : "create"}`);
      } catch (e) {
        if (e instanceof Error && !(e instanceof ProviderApiError)) {
          throw new Error(`${e.message}. Logs: https://console.cloud.google.com/run/detail/${region}/${input.resourceName}/logs?project=${key.project_id}`);
        }
        explain(e, key, "deploy Cloud Run services (Cloud Run Admin and Service Account User)");
      }
      await allowPublic(key, serviceName);
      const service = await g.get<Service>(key, `${RUN}/${serviceName}`);
      const url = service.uri ?? service.urls?.[0];
      if (!url) throw new Error(`Cloud Run service ${input.resourceName} is ready but has no URL.`);

      if (builtDigest) await deleteOldImages(key, region, input.resourceName, builtDigest, input);
      await syncSchedules(key, region, input, url, calls, ownJobs);

      return {
        resourceId: serviceName,
        outputs: { url, service: input.resourceName, region, image: containerImage },
        secrets: {},
      };
    },

    /** The service, its Cloud Scheduler jobs and its images. The shared repository and source bucket stay. */
    async destroy(resource, cred) {
      if (resource.layer !== "backend") throw new Error(`Cloud Run cannot destroy ${resource.layer}`);
      const key = parseKey(cred.token);
      const { region, service } = parseServiceName(resource.resourceId);
      await deleteJobs(key, region, service);
      const op = await g.del<Operation>(key, `${RUN}/${resource.resourceId}`);
      await waitOperation(key, RUN, op, "Deleting the Cloud Run service");
      try {
        await g.del(key, packageUrl(key, region, service));
      } catch (e) {
        if (!isStatus(e, 404)) throw e;
      }
    },

    /** `keys add cloudrun --setup`: one gcloud script with exactly the roles in permissions.ts. */
    setup: setupGuide,

    preflight,

    /**
     * A budget covering the project whose Pub/Sub topic has a subscriber (the kill switch), and FreeWeave's services
     * still at min 0 / max 1 with CPU only during requests (a warning when not). Read-only. See spendguard.ts.
     */
    spendGuard: (cred) => spend.status(parseKey(cred.token)),

    /** Enables the Budget and Pub/Sub APIs, creates the topic and a budget of 1 on the billing account. Not the kill switch. */
    setupSpendGuard: (cred, log, extras) => spend.setup(parseKey(cred.token), log, extras),

    /** Services in the key's project, every region (locations/-). Outside the free regions they are flagged. */
    async discover(cred: Credential): Promise<Discovery> {
      const key = parseKey(cred.token);
      const found: DiscoveredResource[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < 20; page++) {
        const q = new URLSearchParams({ pageSize: "100" });
        if (pageToken) q.set("pageToken", pageToken);
        const r = await g.get<{ services?: (Service & { containers?: { image?: string }[]; template?: { containers?: { image?: string }[] } })[]; nextPageToken?: string }>(
          key,
          `${RUN}/projects/${key.project_id}/locations/-/services?${q}`,
        );
        for (const s of r.services ?? []) {
          const { region, service } = parseServiceName(s.name);
          const url = s.uri ?? s.urls?.[0];
          const image = s.template?.containers?.[0]?.image;
          found.push({
            resourceId: s.name,
            name: service,
            layer: "backend",
            region,
            outputs: { ...(url ? { url } : {}), service, region, ...(image ? { image } : {}) },
            meta: { runtime: "docker" },
            notes: (FREE_REGIONS as readonly string[]).includes(region) ? [] : [`${region} is outside the free regions (${FREE_REGIONS.join(", ")})`],
          });
        }
        pageToken = r.nextPageToken;
        if (!pageToken) break;
      }
      return { resources: found, warnings: [] };
    },

    async exists(resource, cred) {
      const key = parseKey(cred.token);
      try {
        await g.get(key, `${RUN}/${resource.resourceId}`);
        return true;
      } catch (e) {
        if (isStatus(e, 404)) return false;
        throw e;
      }
    },

    /** Recent Cloud Run revision logs via Cloud Logging API. */
    async logs(resource, opts: LogsOptions, cred): Promise<LogEntry[]> {
      const key = parseKey(cred.token);
      const { region, service } = parseServiceName(resource.resourceId);
      const clauses = [
        'resource.type="cloud_run_revision"',
        `resource.labels.service_name=${JSON.stringify(service)}`,
        `resource.labels.location=${JSON.stringify(region)}`,
      ];
      if (opts.since) clauses.push(`timestamp>="${opts.since.toISOString()}"`);
      if (opts.level === "error") clauses.push("severity>=WARNING");
      type GcpLogEntry = {
        timestamp?: string;
        severity?: string;
        textPayload?: string;
        jsonPayload?: Record<string, unknown>;
        httpRequest?: { requestMethod?: string; requestUrl?: string; status?: number; latency?: string };
      };
      const res = await g.post<{ entries?: GcpLogEntry[] }>(key, `${LOGGING}/entries:list`, {
        resourceNames: [`projects/${key.project_id}`],
        filter: clauses.join(" AND "),
        orderBy: "timestamp desc",
        pageSize: Math.min(Math.max(opts.limit ?? 100, 1), 500),
      });
      const mapSeverity = (s?: string): LogEntry["level"] => {
        const u = (s ?? "").toUpperCase();
        if (u === "ERROR" || u === "CRITICAL" || u === "ALERT" || u === "EMERGENCY") return "error";
        if (u === "WARNING" || u === "WARN") return "warn";
        if (u === "DEBUG") return "debug";
        return "info";
      };
      const formatMessage = (e: GcpLogEntry): string => {
        if (e.textPayload) return e.textPayload.trimEnd();
        if (e.jsonPayload) {
          const msg = e.jsonPayload.message ?? e.jsonPayload.msg;
          if (typeof msg === "string" && msg.length > 0) return msg.trimEnd();
          return JSON.stringify(e.jsonPayload);
        }
        if (e.httpRequest) {
          const { requestMethod, requestUrl, status, latency } = e.httpRequest;
          return `${requestMethod ?? "HTTP"} ${requestUrl ?? "/"} → ${status ?? "?"}${latency ? ` (${latency})` : ""}`;
        }
        return "";
      };
      return (res.entries ?? [])
        .map((e) => ({
          at: e.timestamp ?? new Date().toISOString(),
          level: mapSeverity(e.severity),
          message: formatMessage(e),
        }))
        .filter((e) => e.message.length > 0)
        .reverse();
    },
  };
}

import {
  domainOf,
  NotImplementedError,
  type AccountIdentity,
  type ComponentSpec,
  type Credential,
  type DiscoveredResource,
  type Discovery,
  type PermissionGap,
  type PreflightReport,
  type ProviderAdapter,
  type QuotaSnapshot,
  type QuotaUsage,
} from "@freeweave/core";
import { CloudflareApiError, CloudflareClient, type FetchLike } from "./api.js";
import { deployD1, deployR2, deployWorker } from "./deploy.js";
import { createCloudflareDnsManager } from "./dns.js";
import { detachWorkerDomains, workerDomain, zoneFor } from "./domains.js";
import { deployFrontend } from "./frontend.js";
import { deleteHyperdrive, listHyperdrives } from "./hyperdrive.js";
import { meta } from "./meta.js";
import { scriptNamespaces } from "./durable-objects.js";
import { bindingName } from "./deploy.js";
import { deployQueue, listQueues, removeConsumersOf } from "./queues.js";

/** Token permissions, all on the account: deploys need the Edit ones, `status` the Read ones (Edit includes Read). */
export const TOKEN_PERMISSIONS = {
  deploy: ["Account Settings: Read", "Workers Scripts: Edit", "D1: Edit", "Workers R2 Storage: Edit", "Hyperdrive: Edit", "Queues: Edit"],
  usage: ["Account Analytics: Read"],
} as const;

export class AccountSelectionError extends Error {
  constructor(readonly accounts: { id: string; name: string }[]) {
    super(
      `This token can see ${accounts.length} Cloudflare accounts. Pick the one you use with --account:\n` +
        accounts.map((a) => `  ${a.id}  ${a.name}`).join("\n"),
    );
    this.name = "AccountSelectionError";
  }
}

const WORKERS_QUERY = `query FreeWeaveWorkers($accountTag: string!, $start: string!, $end: string!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(limit: 10000, filter: { datetime_geq: $start, datetime_leq: $end }) {
        sum { requests }
      }
    }
  }
}`;

const R2_QUERY = `query FreeWeaveR2($accountTag: string!, $start: Time, $end: Time) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      r2StorageAdaptiveGroups(limit: 10000, filter: { datetime_geq: $start, datetime_leq: $end }, orderBy: [datetime_DESC]) {
        max { payloadSize metadataSize }
        dimensions { datetime bucketName }
      }
    }
  }
}`;

const D1_ROWS_QUERY = `query FreeWeaveD1Rows($accountTag: string!, $start: Date, $end: Date) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $start, date_leq: $end }) {
        sum { rowsRead rowsWritten }
      }
    }
  }
}`;

const R2_OPS_QUERY = `query FreeWeaveR2Ops($accountTag: string!, $start: Time, $end: Time) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $start, datetime_leq: $end }) {
        sum { requests }
        dimensions { actionType }
      }
    }
  }
}`;

const QUEUE_OPS_QUERY = `query FreeWeaveQueueOps($accountTag: string!, $start: Time, $end: Time) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      queueMessageOperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $start, datetime_leq: $end }) {
        sum { billableOperations }
      }
    }
  }
}`;

const HYPERDRIVE_QUERY = `query FreeWeaveHyperdrive($accountTag: string!, $start: Time, $end: Time) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      hyperdriveQueriesAdaptiveGroups(limit: 10000, filter: { datetime_geq: $start, datetime_leq: $end }) {
        count
      }
    }
  }
}`;

/** R2 operation classes, from https://developers.cloudflare.com/r2/pricing/. Anything else is free. */
export const R2_CLASS_A = new Set([
  "ListBuckets", "PutBucket", "ListObjects", "PutObject", "CopyObject", "CompleteMultipartUpload", "CreateMultipartUpload",
  "LifecycleStorageTierTransition", "ListMultipartUploads", "UploadPart", "UploadPartCopy", "ListParts",
  "PutBucketEncryption", "PutBucketCors", "PutBucketLifecycleConfiguration",
]);
export const R2_CLASS_B = new Set([
  "HeadBucket", "HeadObject", "GetObject", "UsageSummary", "GetBucketEncryption", "GetBucketLocation", "GetBucketCors",
  "GetBucketLifecycleConfiguration",
]);

type Accounts<T> = { viewer: { accounts: T[] } };

const MB = 1_000_000;
const GB = 1_000_000_000;

export interface CloudflareAdapterOptions {
  fetch?: FetchLike;
  now?: () => Date;
}

export function createCloudflareAdapter(options: CloudflareAdapterOptions = {}): ProviderAdapter {
  const now = options.now ?? (() => new Date());
  const client = (cred: Credential) => new CloudflareClient(cred.token, options.fetch);

  return {
    meta,
    implemented: { verify: true, quota: true, deploy: ["frontend", "backend", "database", "storage", "queue"] },

    setup: () => ({
      steps: [
        "Open https://dash.cloudflare.com/profile/api-tokens → Create Token → Custom token → Get started.",
        `Permissions, each under Account: ${[...TOKEN_PERMISSIONS.deploy, ...TOKEN_PERMISSIONS.usage].join(", ")}. Edit includes Read.`,
        "Optional (for custom domains & automatic DNS management): under Zone, add Zone: Read and DNS: Edit for the zones you want FreeWeave to manage.",
        "Account Resources: Include → the one account you deploy to, not All accounts (FreeWeave uses one account per provider).",
        "Continue to summary → Create Token. It is shown once: paste it into `freeweave keys add cloudflare` (hidden prompt), or pipe it to `--token-stdin`.",
      ],
    }),

    dns: createCloudflareDnsManager(client),

    async preflight(cred: Credential, components: readonly ComponentSpec[]): Promise<PreflightReport> {
      const gaps: PermissionGap[] = [];
      const notes: string[] = [];
      const domains = components.map((c) => domainOf(c)).filter((d): d is string => Boolean(d));
      if (domains.length > 0 && cred.accountId) {
        const api = client(cred);
        try {
          const zone = await zoneFor(api, cred.accountId, domains[0]!);
          if (zone) {
            try {
              await api.get(`/zones/${encodeURIComponent(zone.id)}/dns_records?per_page=1`);
              notes.push(`Cloudflare manages zone ${zone.name}; automatic DNS record updates require Zone:DNS:Edit`);
            } catch (e) {
              if (e instanceof CloudflareApiError && (e.status === 401 || e.status === 403)) {
                gaps.push({
                  permission: "zone:dns:edit",
                  grant: "Zone: DNS: Edit",
                  why: `automatically upsert DNS records in ${zone.name} (without it, FreeWeave prints records for manual setup)`,
                  impact: "usage",
                });
              } else {
                throw e;
              }
            }
          }
        } catch (e) {
          if (e instanceof CloudflareApiError && (e.status === 401 || e.status === 403)) {
            gaps.push({
              permission: "zone:read",
              grant: "Zone: Read + Zone: DNS: Edit",
              why: "detect Cloudflare-hosted zones for automatic DNS management",
              impact: "usage",
            });
          } else {
            throw e;
          }
        }
      }
      return { provider: meta.id, gaps, fix: [], notes };
    },

    /** Valid token + the account it belongs to (GET /accounts). */
    async verify(cred: Credential): Promise<AccountIdentity> {
      const accounts = await client(cred).list<{ id: string; name: string }>("/accounts");
      if (accounts.length === 0) {
        throw new Error("The token works but can see no account. Give it the 'Account Settings: Read' permission.");
      }
      const chosen = cred.accountId ? accounts.find((a) => a.id === cred.accountId) : accounts.length === 1 ? accounts[0] : undefined;
      if (cred.accountId && !chosen) {
        throw new Error(`The token cannot see account ${cred.accountId}.`);
      }
      if (!chosen) throw new AccountSelectionError(accounts);
      return { provider: meta.id, accountId: chosen.id, label: chosen.name };
    },

    /**
     * Workers, Hyperdrive and queue operations today, D1 storage and rows today, R2 storage and
     * operations this month, queue and Hyperdrive config counts. Each part fails independently.
     */
    async quota(cred: Credential): Promise<QuotaSnapshot> {
      if (!cred.accountId) throw new Error("quota() needs the account id from verify().");
      const api = client(cred);
      const accountTag = cred.accountId;
      const t = now();
      const dayStart = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
      const nextReset = new Date(dayStart.getTime() + 86_400_000);
      const usages: QuotaUsage[] = [];
      const warnings: string[] = [];
      const limitOf = (key: string, resource = false) =>
        meta.quotas.find((q) => q.key === key && (q.scope === "resource") === resource)!.limit;

      const part = async (name: string, permission: string, fn: () => Promise<void>) => {
        try {
          await fn();
        } catch (e) {
          if (e instanceof CloudflareApiError) {
            warnings.push(`${name}: ${e.message} (the token may need '${permission}')`);
          } else {
            throw e;
          }
        }
      };

      const monthStart = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1));
      const nextMonth = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1));
      const today = dayStart.toISOString().slice(0, 10);

      await Promise.all([
        part("D1 rows", "Account Analytics: Read", async () => {
          const data = await api.graphql<Accounts<{ d1AnalyticsAdaptiveGroups: { sum: { rowsRead: number; rowsWritten: number } }[] }>>(
            D1_ROWS_QUERY,
            { accountTag, start: today, end: today },
          );
          const rows = data.viewer.accounts[0]?.d1AnalyticsAdaptiveGroups ?? [];
          const read = rows.reduce((n, r) => n + (r.sum.rowsRead ?? 0), 0);
          const written = rows.reduce((n, r) => n + (r.sum.rowsWritten ?? 0), 0);
          usages.push({ key: "d1RowsRead", used: read, limit: limitOf("d1RowsRead"), resetsAt: nextReset.toISOString() });
          usages.push({ key: "d1RowsWritten", used: written, limit: limitOf("d1RowsWritten"), resetsAt: nextReset.toISOString() });
        }),

        part("R2 operations", "Account Analytics: Read", async () => {
          const data = await api.graphql<Accounts<{ r2OperationsAdaptiveGroups: { sum: { requests: number }; dimensions: { actionType: string } }[] }>>(
            R2_OPS_QUERY,
            { accountTag, start: monthStart.toISOString(), end: t.toISOString() },
          );
          let a = 0;
          let b = 0;
          for (const r of data.viewer.accounts[0]?.r2OperationsAdaptiveGroups ?? []) {
            if (R2_CLASS_A.has(r.dimensions.actionType)) a += r.sum.requests ?? 0;
            else if (R2_CLASS_B.has(r.dimensions.actionType)) b += r.sum.requests ?? 0;
          }
          usages.push({ key: "r2ClassA", used: a, limit: limitOf("r2ClassA"), resetsAt: nextMonth.toISOString() });
          usages.push({ key: "r2ClassB", used: b, limit: limitOf("r2ClassB"), resetsAt: nextMonth.toISOString() });
        }),

        part("Hyperdrive queries", "Account Analytics: Read", async () => {
          const data = await api.graphql<Accounts<{ hyperdriveQueriesAdaptiveGroups: { count: number }[] }>>(HYPERDRIVE_QUERY, {
            accountTag,
            start: dayStart.toISOString(),
            end: t.toISOString(),
          });
          const used = (data.viewer.accounts[0]?.hyperdriveQueriesAdaptiveGroups ?? []).reduce((s, r) => s + (r.count ?? 0), 0);
          usages.push({ key: "hyperdriveQueries", used, limit: limitOf("hyperdriveQueries"), resetsAt: nextReset.toISOString() });
        }),

        part("Hyperdrive configs", "Hyperdrive: Read", async () => {
          const configs = await api.list<{ id: string }>(`/accounts/${accountTag}/hyperdrive/configs`);
          usages.push({ key: "hyperdriveConfigs", used: configs.length, limit: limitOf("hyperdriveConfigs") });
        }),

        part("Queue operations", "Account Analytics: Read", async () => {
          const data = await api.graphql<Accounts<{ queueMessageOperationsAdaptiveGroups: { sum: { billableOperations: number } }[] }>>(
            QUEUE_OPS_QUERY,
            { accountTag, start: dayStart.toISOString(), end: t.toISOString() },
          );
          const rows = data.viewer.accounts[0]?.queueMessageOperationsAdaptiveGroups ?? [];
          const used = rows.reduce((s, r) => s + (r.sum.billableOperations ?? 0), 0);
          usages.push({ key: "queueOps", used, limit: limitOf("queueOps"), resetsAt: nextReset.toISOString() });
        }),

        part("Queues", "Queues: Read", async () => {
          const queues = await listQueues(api, accountTag);
          usages.push({ key: "queues", used: queues.length, limit: limitOf("queues") });
        }),

        part("Workers requests", "Account Analytics: Read", async () => {
          const data = await api.graphql<Accounts<{ workersInvocationsAdaptive: { sum: { requests: number } }[] }>>(WORKERS_QUERY, {
            accountTag,
            start: dayStart.toISOString(),
            end: t.toISOString(),
          });
          const rows = data.viewer.accounts[0]?.workersInvocationsAdaptive ?? [];
          const used = rows.reduce((s, r) => s + (r.sum.requests ?? 0), 0);
          usages.push({ key: "workerRequests", used, limit: limitOf("workerRequests"), resetsAt: nextReset.toISOString() });
        }),

        part("D1 storage", "D1: Read", async () => {
          const dbs = await api.list<{ name?: string; file_size?: number }>(`/accounts/${accountTag}/d1/database`);
          const bytes = dbs.reduce((s, d) => s + (d.file_size ?? 0), 0);
          usages.push({ key: "d1Databases", used: dbs.length, limit: limitOf("d1Databases") });
          usages.push({ key: "storageMB", used: round(bytes / MB), limit: limitOf("storageMB") });
          const cap = limitOf("storageMB", true);
          for (const d of dbs) {
            if ((d.file_size ?? 0) / MB >= cap * 0.8) {
              warnings.push(`D1 database "${d.name ?? "?"}" is at ${round((d.file_size ?? 0) / MB)} MB of the ${cap} MB per-database cap`);
            }
          }
        }),

        part("R2 storage", "Account Analytics: Read", async () => {
          const start = new Date(t.getTime() - 2 * 86_400_000);
          const data = await api.graphql<
            Accounts<{
              r2StorageAdaptiveGroups: { max: { payloadSize: number; metadataSize: number }; dimensions: { datetime: string; bucketName: string } }[];
            }>
          >(R2_QUERY, { accountTag, start: start.toISOString(), end: t.toISOString() });
          const rows = data.viewer.accounts[0]?.r2StorageAdaptiveGroups ?? [];
          // Rows are newest first; keep the latest size per bucket, then add buckets up.
          const latest = new Map<string, number>();
          for (const r of rows) {
            if (!latest.has(r.dimensions.bucketName)) {
              latest.set(r.dimensions.bucketName, (r.max.payloadSize ?? 0) + (r.max.metadataSize ?? 0));
            }
          }
          const bytes = [...latest.values()].reduce((s, b) => s + b, 0);
          usages.push({ key: "storageGB", used: round(bytes / GB, 3), limit: limitOf("storageGB") });
        }),
      ]);

      usages.sort((a, b) => a.key.localeCompare(b.key));
      return { provider: meta.id, takenAt: t.toISOString(), confidence: "official", usages, warnings };
    },

    /** D1 for databases, R2 for storage, a queue for queues, a Worker for backends, Workers static assets for frontends. */
    async deploy(input, cred) {
      if (!cred.accountId) throw new Error("deploy() needs the account id from verify().");
      const api = client(cred);
      switch (input.spec.layer) {
        case "database":
          return deployD1(api, input, cred);
        case "storage":
          return deployR2(api, input, cred);
        case "queue":
          return deployQueue(api, input, cred, bindingName(input.component));
        case "backend":
          return deployWorker(api, input, cred);
        case "frontend":
          return deployFrontend(api, input, cred, options.fetch);
        default:
          throw new NotImplementedError(meta.id, `deploy(${(input.spec as { layer: string }).layer})`);
      }
    },
    /** D1 database, R2 bucket (must be empty), queue or Worker, by the layer it was deployed for. */
    async destroy(resource, cred) {
      if (!cred.accountId) throw new Error("destroy() needs the account id from verify().");
      const api = client(cred);
      const base = `/accounts/${cred.accountId}`;
      try {
        if (resource.layer === "database") await api.request("DELETE", `${base}/d1/database/${resource.resourceId}`);
        else if (resource.layer === "storage") await api.request("DELETE", `${base}/r2/buckets/${resource.resourceId}`);
        else if (resource.layer === "queue") await api.request("DELETE", `${base}/queues/${resource.resourceId}`);
        else {
          if (resource.layer === "backend") {
            // Detach it from the queues it consumes first. A token without Queues access could not have attached any.
            await removeConsumersOf(api, cred.accountId, resource.resourceId).catch((e: unknown) => {
              if (e instanceof CloudflareApiError && (e.status === 401 || e.status === 403)) return;
              throw e;
            });
          }
          await detachWorkerDomains(api, cred.accountId, resource.resourceId);
          // A Worker with Durable Objects can only be deleted with force, which deletes its classes and their data too.
          const hasClasses =
            resource.layer === "backend" &&
            (await scriptNamespaces(api, cred.accountId, resource.resourceId).catch((e: unknown) => {
              if (e instanceof CloudflareApiError && (e.status === 401 || e.status === 403)) return [];
              throw e;
            })).length > 0;
          await api.request("DELETE", `${base}/workers/scripts/${resource.resourceId}${hasClasses ? "?force=true" : ""}`);
          if (resource.layer === "backend") {
            // A token without Hyperdrive access could not have made any configs.
            const configs = await listHyperdrives(api, cred.accountId, resource.resourceId).catch((e: unknown) => {
              if (e instanceof CloudflareApiError && (e.status === 401 || e.status === 403)) return [];
              throw e;
            });
            for (const c of configs) await deleteHyperdrive(api, cred.accountId, c.id);
          }
        }
      } catch (e) {
        if (e instanceof CloudflareApiError && resource.layer === "storage" && /not empty/i.test(e.message)) {
          throw new Error(`R2 bucket ${resource.resourceId} is not empty. Empty it in the dashboard (or with rclone/wrangler) and run down again.`);
        }
        throw e;
      }
    },

    /** A Workers Custom Domain on the Worker (frontend or backend); its zone must be on this account. */
    async domain(resource, hostname, cred) {
      if (!cred.accountId) throw new Error("domain() needs the account id from verify().");
      if (resource.layer !== "frontend" && resource.layer !== "backend") throw new Error(`Cloudflare can't attach a domain to a ${resource.layer}`);
      return workerDomain(client(cred), cred.accountId, resource.resourceId, hostname);
    },

    /**
     * Workers (with static assets: frontends; else backends), D1 databases, R2 buckets and queues. Read-only: the
     * workers.dev subdomain is read, never created. A part the token can't read is skipped, not fatal, unless all are.
     */
    async discover(cred: Credential): Promise<Discovery> {
      if (!cred.accountId) throw new Error("discover() needs the account id from verify().");
      const api = client(cred);
      const base = `/accounts/${cred.accountId}`;
      const found: DiscoveredResource[] = [];
      const failures: string[] = [];
      const part = async (name: string, fn: () => Promise<void>) => {
        try {
          await fn();
        } catch (e) {
          if (!(e instanceof CloudflareApiError)) throw e;
          failures.push(`${name}: ${e.message}`);
        }
      };
      await part("Workers", async () => {
        let subdomain: string | undefined;
        try {
          subdomain = (await api.get<{ subdomain?: string } | null>(`${base}/workers/subdomain`))?.subdomain;
        } catch (e) {
          if (!(e instanceof CloudflareApiError)) throw e;
        }
        const scripts = await api.get<{ id: string; has_assets?: boolean }[]>(`${base}/workers/scripts`);
        for (const s of scripts ?? []) {
          found.push({
            resourceId: s.id,
            name: s.id,
            layer: s.has_assets ? "frontend" : "backend",
            outputs: { script: s.id, ...(subdomain ? { url: `https://${s.id}.${subdomain}.workers.dev` } : {}) },
            meta: s.has_assets ? {} : { runtime: "node" },
          });
        }
      });
      await part("D1", async () => {
        for (const d of await api.list<{ uuid: string; name: string }>(`${base}/d1/database`)) {
          found.push({
            resourceId: d.uuid,
            name: d.name,
            layer: "database",
            outputs: { id: d.uuid, name: d.name, url: `d1://${d.uuid}` },
            meta: { engine: "sqlite" },
          });
        }
      });
      await part("R2", async () => {
        const r = await api.get<{ buckets?: { name: string; location?: string }[] }>(`${base}/r2/buckets`);
        for (const b of r?.buckets ?? []) {
          found.push({
            resourceId: b.name,
            name: b.name,
            layer: "storage",
            region: b.location,
            outputs: { bucket: b.name, endpoint: `https://${cred.accountId}.r2.cloudflarestorage.com/${b.name}` },
          });
        }
      });
      await part("Queues", async () => {
        for (const q of await listQueues(api, cred.accountId!)) {
          found.push({ resourceId: q.queue_id, name: q.queue_name, layer: "queue", outputs: { id: q.queue_id, name: q.queue_name } });
        }
      });
      if (failures.length === 4) throw new Error(`Cloudflare listed nothing: ${failures.join("; ")}`);
      return { resources: found, warnings: failures.map((f) => `${f} (the token may lack that Read permission)`) };
    },

    async exists(resource, cred) {
      if (!cred.accountId) throw new Error("exists() needs the account id from verify().");
      const id = encodeURIComponent(resource.resourceId);
      const path =
        resource.layer === "database"
          ? `d1/database/${id}`
          : resource.layer === "storage"
            ? `r2/buckets/${id}`
            : resource.layer === "queue"
              ? `queues/${id}`
              : `workers/scripts/${id}/settings`; // the script itself comes back as code, not JSON
      try {
        await client(cred).get(`/accounts/${cred.accountId}/${path}`);
        return true;
      } catch (e) {
        // 7000 and 7003 ("no route") mean a wrong account id or path, not a deleted resource.
        if (e instanceof CloudflareApiError && e.status === 404 && !e.details.some((d) => /^700[03]\b/.test(d))) return false;
        throw e;
      }
    },
  };
}

const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;

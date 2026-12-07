import { randomBytes } from "node:crypto";
import {
  base64,
  jsonClient,
  NotImplementedError,
  ProviderApiError,
  type AccountIdentity,
  type Credential,
  type FetchLike,
  type ProviderAdapter,
  type QuotaSnapshot,
} from "@freeweave/core";
import { meta } from "./meta.js";

export const ATLAS_BASE = "https://cloud.mongodb.com";
const API = `${ATLAS_BASE}/api/atlas/v2`;
/** Media-type versions: most resources take 2023-01-01; clusters use the 2024-08-05 shape. */
const V_DEFAULT = "application/vnd.atlas.2023-01-01+json";
const V_CLUSTERS = "application/vnd.atlas.2024-08-05+json";
const V_CLUSTER_DELETE = "application/vnd.atlas.2023-02-01+json";
const DB_USER = "freeweave";

interface Org {
  id: string;
  name?: string;
}
interface Project {
  id: string;
  name?: string;
}
interface RegionConfig {
  providerName?: string;
  backingProviderName?: string;
  regionName?: string;
  electableSpecs?: { instanceSize?: string };
}
interface Cluster {
  name: string;
  stateName?: string;
  paused?: boolean;
  connectionStrings?: { standardSrv?: string };
  replicationSpecs?: { regionConfigs?: RegionConfig[] }[];
}
interface Paged<T> {
  results?: T[];
}

export interface AtlasAdapterOptions {
  fetch?: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** How long deploy waits for a new cluster and destroy for a deleted one. */
  readyTimeoutMs?: number;
}

const TOKEN_HELP =
  "Use an organization service account as CLIENT_ID:CLIENT_SECRET (Atlas → Organization Access Manager → Applications → Service Accounts, with Organization Project Creator to deploy)";

/** The token is "CLIENT_ID:CLIENT_SECRET" of a service account. */
export function parseAtlasToken(token: string): { clientId: string; clientSecret: string } {
  const i = token.indexOf(":");
  const clientId = token.slice(0, i).trim();
  const clientSecret = token.slice(i + 1).trim();
  if (i <= 0 || !clientId || !clientSecret) throw new Error(`The Atlas token isn't CLIENT_ID:CLIENT_SECRET. ${TOKEN_HELP}.`);
  return { clientId, clientSecret };
}

/** A Free cluster: a TENANT region config with instance size M0. */
export function isFreeCluster(c: Cluster): boolean {
  return (c.replicationSpecs ?? []).some((s) =>
    (s.regionConfigs ?? []).some((r) => r.providerName === "TENANT" && r.electableSpecs?.instanceSize === "M0"),
  );
}

export function createAtlasAdapter(options: AtlasAdapterOptions = {}): ProviderAdapter {
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const readyTimeoutMs = options.readyTimeoutMs ?? 10 * 60_000;
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const tokens = new Map<string, { accessToken: string; expiresAt: number }>();

  /** OAuth client-credentials exchange; a token lasts an hour and is reused until a minute before it expires. */
  async function accessToken(cred: Credential): Promise<string> {
    const cached = tokens.get(cred.token);
    if (cached && cached.expiresAt - 60_000 > now().getTime()) return cached.accessToken;
    const { clientId, clientSecret } = parseAtlasToken(cred.token);
    const res = await fetchImpl(`${ATLAS_BASE}/api/oauth/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${base64(`${clientId}:${clientSecret}`)}`,
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });
    const data = (await res.json().catch(() => undefined)) as { access_token?: string; expires_in?: number } | undefined;
    if (!res.ok || !data?.access_token) {
      throw new Error(`Atlas refused the service account (${res.status}). ${TOKEN_HELP}.`);
    }
    tokens.set(cred.token, { accessToken: data.access_token, expiresAt: now().getTime() + (data.expires_in ?? 3600) * 1000 });
    return data.access_token;
  }

  async function api(cred: Credential, version = V_DEFAULT) {
    return jsonClient({
      provider: "Atlas",
      baseUrl: API,
      token: await accessToken(cred),
      headers: { Accept: version, "Content-Type": version },
      fetch: options.fetch,
    });
  }

  async function orgOf(cred: Credential): Promise<Org> {
    let orgs: Org[];
    try {
      const { data } = await (await api(cred)).get<Paged<Org>>("/orgs");
      orgs = data.results ?? [];
    } catch (e) {
      if (e instanceof ProviderApiError && (e.status === 401 || e.status === 403)) throw new Error(`${e.message}. ${TOKEN_HELP}.`);
      throw e;
    }
    const org = (cred.accountId && orgs.find((o) => o.id === cred.accountId)) || orgs[0];
    if (!org) throw new Error(`This Atlas service account can't see an organization. ${TOKEN_HELP}.`);
    return org;
  }

  /** Every Free cluster in the organization, with the project it is in. */
  async function freeClusters(cred: Credential, orgId: string): Promise<{ project: Project; cluster: Cluster }[]> {
    const { data } = await (await api(cred)).get<Paged<Project>>(`/orgs/${orgId}/groups?itemsPerPage=500`);
    const clusters = await api(cred, V_CLUSTERS);
    const out: { project: Project; cluster: Cluster }[] = [];
    for (const project of data.results ?? []) {
      const { data: list } = await clusters.get<Paged<Cluster>>(`/groups/${project.id}/clusters?itemsPerPage=500`);
      for (const cluster of list.results ?? []) if (isFreeCluster(cluster)) out.push({ project, cluster });
    }
    return out;
  }

  /** The AWS region offering M0 that best matches the hint. */
  async function pickRegion(cred: Credential, projectId: string, hint: string | undefined): Promise<string> {
    const { data } = await (await api(cred)).get<Paged<{ provider?: string; instanceSizes?: { name: string; availableRegions?: { name: string; default?: boolean }[] }[] }>>(
      `/groups/${projectId}/clusters/provider/regions?providers=AWS&tier=M0`,
    );
    const regions = (data.results ?? [])
      .filter((p) => !p.provider || p.provider === "AWS")
      .flatMap((p) => p.instanceSizes ?? [])
      .filter((s) => s.name === "M0")
      .flatMap((s) => s.availableRegions ?? []);
    const names = new Set(regions.map((r) => r.name));
    const preferred = atlasRegionPreference(hint).find((r) => names.has(r));
    return preferred ?? regions.find((r) => r.default)?.name ?? regions[0]?.name ?? "US_EAST_1";
  }

  return {
    meta,
    implemented: { verify: true, quota: true, deploy: ["database"] },

    /** The service account's organization is the account. */
    async verify(cred: Credential): Promise<AccountIdentity> {
      const org = await orgOf(cred);
      return { provider: meta.id, accountId: org.id, label: org.name ?? org.id };
    },

    /** Free clusters across the organization's projects (official: the Clusters API). Storage is a per-cluster cap. */
    async quota(cred: Credential): Promise<QuotaSnapshot> {
      const orgId = cred.accountId ?? (await orgOf(cred)).id;
      const free = await freeClusters(cred, orgId);
      return {
        provider: meta.id,
        takenAt: now().toISOString(),
        confidence: "official",
        usages: [{ key: "freeClusters", used: free.length, limit: meta.quotas.find((q) => q.key === "freeClusters")!.limit }],
        warnings: free.filter((f) => f.cluster.paused).map((f) => `Atlas cluster ${f.cluster.name} in ${f.project.name ?? f.project.id} is paused (no connections for 30 days)`),
      };
    },

    /**
     * A project named after the component holding one Free (M0) cluster, a database user with a
     * generated password, and an access list open to any address (serverless backends have no fixed
     * IP). Waits until the cluster is ready; the connection string is a secret.
     */
    async deploy(input, cred) {
      if (input.spec.layer !== "database") throw new NotImplementedError(meta.id, `deploy(${input.spec.layer})`);
      if (input.spec.engine !== "mongodb") throw new Error(`MongoDB Atlas serves MongoDB, not ${input.spec.engine}.`);
      const org = await orgOf(cred);
      const existing = await freeClusters(cred, org.id);
      if (existing.length > 0) {
        const at = existing.map((f) => `${f.cluster.name} (project ${f.project.name ?? f.project.id})`).join(", ");
        throw new Error(
          `This Atlas organization already has a Free cluster: ${at}. FreeWeave uses one per organization (Cloud Terms §7(b)(iii)); delete it or place ${input.component} elsewhere.`,
        );
      }
      const client = await api(cred);
      const { data: project } = await client.post<Project>("/groups", { name: input.resourceName, orgId: org.id });
      const clusterName = clusterNameFor(input.resourceName);
      // From here on a failure must not leave the project behind: delete what was made, then rethrow.
      try {
        const region = await pickRegion(cred, project.id, input.regionHint);
        const clusters = await api(cred, V_CLUSTERS);
        await clusters.post(`/groups/${project.id}/clusters`, {
          name: clusterName,
          clusterType: "REPLICASET",
          replicationSpecs: [
            {
              regionConfigs: [
                { providerName: "TENANT", backingProviderName: "AWS", regionName: region, priority: 7, electableSpecs: { instanceSize: "M0" } },
              ],
            },
          ],
        });
        input.log(`Atlas Free cluster ${clusterName} creating in AWS ${region} (project ${input.resourceName}); waiting for it`);

        const password = randomBytes(18).toString("base64url");
        await client.post(`/groups/${project.id}/databaseUsers`, {
          groupId: project.id,
          databaseName: "admin",
          username: DB_USER,
          password,
          roles: [{ databaseName: "admin", roleName: "readWriteAnyDatabase" }],
          scopes: [{ name: clusterName, type: "CLUSTER" }],
        });
        await client.post(`/groups/${project.id}/accessList`, [
          { cidrBlock: "0.0.0.0/0", comment: "FreeWeave: serverless backends have no fixed IP" },
        ]);
        input.log("Atlas access list allows any IP; the database user's password is the only gate");

        const deadline = now().getTime() + readyTimeoutMs;
        let cluster: Cluster | undefined;
        for (;;) {
          const { data } = await clusters.get<Cluster>(`/groups/${project.id}/clusters/${encodeURIComponent(clusterName)}`);
          if (data.stateName === "IDLE" && data.connectionStrings?.standardSrv) {
            cluster = data;
            break;
          }
          if (now().getTime() >= deadline) throw new Error(`Atlas cluster ${clusterName} wasn't ready after ${Math.round(readyTimeoutMs / 60_000)} minutes (still ${data.stateName ?? "unknown"}).`);
          await sleep(10_000);
        }

        const srv = cluster.connectionStrings!.standardSrv!;
        const host = srv.replace(/^mongodb\+srv:\/\//, "").replace(/\/.*$/, "");
        const database = input.component;
        input.log(`Atlas cluster ${clusterName} ready at ${host}`);
        input.log("Atlas pauses a Free cluster after 30 days with no connections; resume it in the Atlas UI");
        return {
          resourceId: `${project.id}/${clusterName}`,
          outputs: { projectId: project.id, cluster: clusterName, host, database, region },
          secrets: {
            url: `mongodb+srv://${DB_USER}:${encodeURIComponent(password)}@${host}/${encodeURIComponent(database)}?retryWrites=true&w=majority&appName=${encodeURIComponent(clusterName)}`,
            password,
          },
        };
      } catch (e) {
        await cleanUp(cred, project.id, clusterName).catch(() => {});
        throw e;
      }
    },

    /** Deletes the cluster, waits until it is gone, then deletes its project (resourceId "<projectId>/<cluster>"). */
    async destroy(resource, cred) {
      const [projectId, clusterName] = splitId(resource.resourceId);
      await cleanUp(cred, projectId, clusterName);
    },
  };

  async function cleanUp(cred: Credential, projectId: string, clusterName: string): Promise<void> {
    const del = await api(cred, V_CLUSTER_DELETE);
    try {
      await del.del(`/groups/${projectId}/clusters/${encodeURIComponent(clusterName)}`);
    } catch (e) {
      if (!(e instanceof ProviderApiError && e.status === 404)) throw e;
    }
    const clusters = await api(cred, V_CLUSTERS);
    const deadline = now().getTime() + readyTimeoutMs;
    for (;;) {
      try {
        await clusters.get(`/groups/${projectId}/clusters/${encodeURIComponent(clusterName)}`);
      } catch (e) {
        if (e instanceof ProviderApiError && e.status === 404) break;
        throw e;
      }
      if (now().getTime() >= deadline) throw new Error(`Atlas cluster ${clusterName} is still deleting; delete project ${projectId} once it is gone.`);
      await sleep(10_000);
    }
    await (await api(cred)).del(`/groups/${projectId}`);
  }
}

/** Cluster names: letters, digits and hyphens, at most 23 characters for M0's hostname prefix. */
export function clusterNameFor(resourceName: string): string {
  const name = resourceName.replace(/[^A-Za-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 23).replace(/-$/, "");
  return name || "freeweave";
}

/** FreeWeave region hint → Atlas AWS regions to try, best first. */
export function atlasRegionPreference(hint?: string): string[] {
  if (hint === "ap-south") return ["AP_SOUTH_1", "AP_SOUTHEAST_1"];
  if (hint === "ap-southeast") return ["AP_SOUTHEAST_1", "AP_SOUTHEAST_2"];
  if (hint?.startsWith("ap-")) return ["AP_NORTHEAST_1", "AP_NORTHEAST_2", "AP_SOUTHEAST_1"];
  if (hint === "eu-west") return ["EU_WEST_1", "EU_WEST_2", "EU_CENTRAL_1"];
  if (hint?.startsWith("eu-")) return ["EU_CENTRAL_1", "EU_WEST_1"];
  if (hint === "us-west") return ["US_WEST_2", "US_WEST_1", "US_EAST_1"];
  return ["US_EAST_1", "US_EAST_2"];
}

function splitId(id: string): [string, string] {
  const i = id.indexOf("/");
  if (i <= 0 || i === id.length - 1) throw new Error(`Unexpected Atlas resource id "${id}" (expected <projectId>/<cluster>).`);
  return [id.slice(0, i), id.slice(i + 1)];
}

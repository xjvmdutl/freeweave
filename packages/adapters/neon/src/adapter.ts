import {
  jsonClient,
  NotImplementedError,
  ProviderApiError,
  type AccountIdentity,
  type Credential,
  type DiscoveredResource,
  type Discovery,
  type FetchLike,
  type ProviderAdapter,
  type QuotaSnapshot,
} from "@freeweave/core";
import { meta } from "./meta.js";

export const NEON_API = "https://console.neon.tech/api/v2";
const MB = 1_000_000;
const PAGE = 100;

interface NeonProject {
  id: string;
  name: string;
  region_id: string;
  synthetic_storage_size?: number;
}

export interface NeonAdapterOptions {
  fetch?: FetchLike;
  now?: () => Date;
}

export function createNeonAdapter(options: NeonAdapterOptions = {}): ProviderAdapter {
  const now = options.now ?? (() => new Date());
  const api = (cred: Credential) => jsonClient({ provider: "Neon", baseUrl: NEON_API, token: cred.token, fetch: options.fetch });

  /** All projects the key can see: personal ones plus each organization's, de-duplicated. */
  async function listProjects(cred: Credential): Promise<NeonProject[]> {
    const client = api(cred);
    const scopes: (string | undefined)[] = [undefined];
    try {
      const { data } = await client.get<{ organizations?: { id: string }[] }>("/users/me/organizations");
      scopes.push(...(data.organizations ?? []).map((o) => o.id));
    } catch (e) {
      if (!(e instanceof ProviderApiError)) throw e;
    }
    const byId = new Map<string, NeonProject>();
    for (const org of scopes) {
      let cursor: string | undefined;
      for (let i = 0; i < 50; i++) {
        const q = new URLSearchParams({ limit: String(PAGE) });
        if (org) q.set("org_id", org);
        if (cursor) q.set("cursor", cursor);
        let page: { projects?: NeonProject[]; pagination?: { cursor?: string } };
        try {
          page = (await client.get<typeof page>(`/projects?${q}`)).data;
        } catch (e) {
          // A personal listing can be refused for org-only accounts; the org listings still count.
          if (e instanceof ProviderApiError && org === undefined) break;
          throw e;
        }
        for (const p of page.projects ?? []) byId.set(p.id, p);
        cursor = page.pagination?.cursor;
        if (!cursor || (page.projects ?? []).length < PAGE) break;
      }
    }
    return [...byId.values()];
  }

  return {
    meta,
    implemented: { verify: true, quota: true, deploy: ["database"] },

    /** GET /users/me — the Neon user is the account. Needs a personal API key. */
    async verify(cred: Credential): Promise<AccountIdentity> {
      try {
        const { data } = await api(cred).get<{ id: string; email?: string; login?: string }>("/users/me");
        return { provider: meta.id, accountId: data.id, label: data.email ?? data.login };
      } catch (e) {
        if (e instanceof ProviderApiError && (e.status === 401 || e.status === 403 || e.status === 404)) {
          throw new Error(`${e.message}. Use a personal API key (Account settings → API keys); org keys can't identify the account.`);
        }
        throw e;
      }
    },

    /** Project count and storage across projects (synthetic_storage_size) vs the 100-project, 20 GB total and 1 GB per-project caps. */
    async quota(cred: Credential): Promise<QuotaSnapshot> {
      const projects = await listProjects(cred);
      const total = projects.reduce((s, p) => s + (p.synthetic_storage_size ?? 0), 0);
      const projectLimit = meta.quotas.find((q) => q.key === "projects")!.limit;
      const cap = meta.quotas.find((q) => q.key === "storageMB" && q.scope === "resource")!.limit;
      const accountLimit = meta.quotas.find((q) => q.key === "storageMB" && q.scope !== "resource")!.limit;
      const warnings: string[] = [];
      for (const p of projects) {
        const mb = (p.synthetic_storage_size ?? 0) / MB;
        if (mb >= cap * 0.8) warnings.push(`project "${p.name}" is at ${round(mb)} MB of the ${cap} MB per-project cap`);
      }
      if (projects.length >= projectLimit) {
        warnings.push(`all ${projectLimit} free projects are in use; delete a project before creating another`);
      }
      return {
        provider: meta.id,
        takenAt: now().toISOString(),
        confidence: "official",
        usages: [
          { key: "projects", used: projects.length, limit: projectLimit },
          { key: "storageMB", used: round(total / MB), limit: accountLimit },
        ],
        warnings,
      };
    },

    /** New Neon project; its connection string is a secret output. */
    async deploy(input, cred) {
      if (input.spec.layer !== "database") throw new NotImplementedError(meta.id, `deploy(${input.spec.layer})`);
      const client = api(cred);
      let orgId: string | undefined;
      try {
        const { data } = await client.get<{ organizations?: { id: string; name?: string }[] }>("/users/me/organizations");
        const orgs = data.organizations ?? [];
        orgId = orgs[0]?.id;
        if (orgs.length > 1) input.log(`several Neon organizations; using ${orgs[0]!.name ?? orgs[0]!.id}`);
      } catch (e) {
        if (!(e instanceof ProviderApiError)) throw e;
      }
      const region = neonRegion(input.regionHint);
      const { data } = await client.post<{
        project: { id: string; region_id: string };
        connection_uris?: { connection_uri: string }[];
      }>("/projects", { project: { name: input.resourceName, ...(region ? { region_id: region } : {}), ...(orgId ? { org_id: orgId } : {}) } });
      const url = data.connection_uris?.[0]?.connection_uri;
      if (!url) throw new Error(`Neon created project ${data.project.id} but returned no connection string.`);
      input.log(`Neon project ${data.project.id} created in ${data.project.region_id}`);
      return { resourceId: data.project.id, outputs: { projectId: data.project.id, region: data.project.region_id }, secrets: { url } };
    },
    /** Every project the key can see, as a Postgres database. The connection string can't be read back, so adopt asks for it. */
    async discover(cred: Credential): Promise<Discovery> {
      const resources = (await listProjects(cred)).map((p): DiscoveredResource => ({
        resourceId: p.id,
        name: p.name,
        layer: "database",
        region: p.region_id,
        outputs: { projectId: p.id, region: p.region_id },
        meta: { engine: "postgres" },
        secretOutputs: [{ key: "url", hint: "connection string from the Neon console (Connect), postgresql://…" }],
      }));
      return { resources, warnings: [] };
    },

    /** Deletes the whole Neon project (all its branches and data). */
    async destroy(resource, cred) {
      await api(cred).del(`/projects/${encodeURIComponent(resource.resourceId)}`);
    },

    async exists(resource, cred) {
      try {
        await api(cred).get(`/projects/${encodeURIComponent(resource.resourceId)}`);
        return true;
      } catch (e) {
        if (e instanceof ProviderApiError && e.status === 404) return false;
        throw e;
      }
    },
  };
}

/** FreeWeave region hint → Neon region id (AWS). Unknown hints use Neon's default. */
export function neonRegion(hint?: string): string | undefined {
  if (!hint) return undefined;
  if (hint.startsWith("ap-")) return "aws-ap-southeast-1";
  if (hint === "us-west") return "aws-us-west-2";
  if (hint.startsWith("us-")) return "aws-us-east-2";
  if (hint.startsWith("eu-")) return "aws-eu-central-1";
  return undefined;
}

const round = (n: number) => Math.round(n * 10) / 10;

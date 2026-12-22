import {
  jsonClient,
  NotImplementedError,
  type AccountIdentity,
  type Credential,
  type DeployInput,
  type DeployResult,
  type DiscoveredResource,
  type Discovery,
  type FetchLike,
  type Layer,
  type ProviderAdapter,
} from "@freeweave/core";
import { projectDomain } from "./domains.js";
import { deployFrontend, VERCEL_API, vercelApi } from "./frontend.js";
import { meta } from "./meta.js";

export { VERCEL_API };

interface VercelProject {
  id: string;
  name: string;
  framework?: string | null;
  targets?: { production?: { alias?: string[] } };
}

export interface VercelAdapterOptions {
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

/** Vercel: token verify and static frontends. No public usage API exists, so quota() stays unimplemented. */
export function createVercelAdapter(options: VercelAdapterOptions = {}): ProviderAdapter {
  return {
    meta,
    implemented: { verify: true, quota: false, deploy: ["frontend"] },

    /** GET /v2/user — the Vercel user is the account. */
    async verify(cred: Credential): Promise<AccountIdentity> {
      const { data } = await jsonClient({ provider: "Vercel", baseUrl: VERCEL_API, token: cred.token, fetch: options.fetch }).get<{
        user?: { id: string; username?: string; email?: string };
      }>("/v2/user");
      if (!data.user?.id) throw new Error("Vercel did not return a user for this token.");
      return { provider: meta.id, accountId: data.user.id, label: data.user.username ?? data.user.email };
    },

    async quota(): Promise<never> {
      throw new NotImplementedError(meta.id, "quota");
    },

    deploy(input: DeployInput, cred: Credential): Promise<DeployResult> {
      return deployFrontend(input, cred.token, { fetch: options.fetch, sleep: options.sleep });
    },

    /** A project domain on the frontend's project. */
    async domain({ resourceId, layer }, hostname, cred) {
      if (layer !== "frontend") throw new Error(`Vercel can't attach a domain to a ${layer}`);
      return projectDomain(cred.token, resourceId, hostname, options.fetch);
    },

    /** The user's projects, as frontends (GET /v10/projects, cursor-paginated). */
    async discover(cred: Credential): Promise<Discovery> {
      const call = vercelApi(cred.token, options.fetch);
      const found: DiscoveredResource[] = [];
      let until: number | undefined;
      for (let page = 0; page < 20; page++) {
        const q = new URLSearchParams({ limit: "100" });
        if (until !== undefined) q.set("until", String(until));
        const data = await call<{ projects?: VercelProject[]; pagination?: { next?: number | null } }>("GET", `/v10/projects?${q}`);
        for (const p of data.projects ?? []) {
          const alias = p.targets?.production?.alias?.find((a) => a.endsWith(".vercel.app")) ?? p.targets?.production?.alias?.[0];
          found.push({
            resourceId: p.id,
            name: p.name,
            layer: "frontend",
            outputs: { url: `https://${alias ?? `${p.name}.vercel.app`}`, project: p.name },
            meta: p.framework ? { framework: p.framework } : {},
          });
        }
        const next = data.pagination?.next;
        if (next === undefined || next === null) break;
        until = next;
      }
      return { resources: found, warnings: [] };
    },

    /** Deleting the project removes its deployments, *.vercel.app aliases and project domains. */
    async destroy({ resourceId, layer }: { resourceId: string; layer: Layer }, cred: Credential): Promise<void> {
      if (layer !== "frontend") throw new Error(`Vercel cannot destroy ${layer}`);
      await vercelApi(cred.token, options.fetch)("DELETE", `/v9/projects/${encodeURIComponent(resourceId)}`);
    },
  };
}

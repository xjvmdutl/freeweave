import {
  jsonClient,
  NotImplementedError,
  type AccountIdentity,
  type Credential,
  type DeployInput,
  type DeployResult,
  type FetchLike,
  type Layer,
  type ProviderAdapter,
} from "@freeweave/core";
import { projectDomain } from "./domains.js";
import { deployFrontend, VERCEL_API, vercelApi } from "./frontend.js";
import { meta } from "./meta.js";

export { VERCEL_API };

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

    /** Deleting the project removes its deployments, *.vercel.app aliases and project domains. */
    async destroy({ resourceId, layer }: { resourceId: string; layer: Layer }, cred: Credential): Promise<void> {
      if (layer !== "frontend") throw new Error(`Vercel cannot destroy ${layer}`);
      await vercelApi(cred.token, options.fetch)("DELETE", `/v9/projects/${encodeURIComponent(resourceId)}`);
    },
  };
}

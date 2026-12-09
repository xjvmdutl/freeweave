import {
  NotImplementedError,
  type AccountIdentity,
  type Credential,
  type DeployInput,
  type DeployResult,
  type FetchLike,
  type Layer,
  type ProviderAdapter,
} from "@freeweave/core";
import { deployFrontend, NETLIFY_API, netlifyApi } from "./frontend.js";
import { meta } from "./meta.js";

export { NETLIFY_API };

export interface NetlifyAdapterOptions {
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  suffix?: () => string;
}

/** Netlify: token verify and static frontends. No public usage API exists, so quota() stays unimplemented. */
export function createNetlifyAdapter(options: NetlifyAdapterOptions = {}): ProviderAdapter {
  return {
    meta,
    implemented: { verify: true, quota: false, deploy: ["frontend"] },

    /** GET /user — the Netlify user is the account (the one-account guard keys on its id). */
    async verify(cred: Credential): Promise<AccountIdentity> {
      const user = await netlifyApi(cred.token, options.fetch)<{ id?: string; email?: string; full_name?: string }>("GET", "/user");
      if (!user?.id) throw new Error("Netlify did not return a user for this token.");
      return { provider: meta.id, accountId: user.id, label: user.full_name || user.email };
    },

    async quota(): Promise<never> {
      throw new NotImplementedError(meta.id, "quota");
    },

    deploy(input: DeployInput, cred: Credential): Promise<DeployResult> {
      return deployFrontend(input, cred.token, options);
    },

    /** Deleting the site removes its deploys and its *.netlify.app address. */
    async destroy({ resourceId, layer }: { resourceId: string; layer: Layer }, cred: Credential): Promise<void> {
      if (layer !== "frontend") throw new Error(`Netlify cannot destroy ${layer}`);
      await netlifyApi(cred.token, options.fetch)("DELETE", `/sites/${encodeURIComponent(resourceId)}`);
    },
  };
}

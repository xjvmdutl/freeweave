import {
  jsonClient,
  NotImplementedError,
  type AccountIdentity,
  type Credential,
  type FetchLike,
  type ProviderAdapter,
} from "@freeweave/core";
import { meta } from "./meta.js";

export const VERCEL_API = "https://api.vercel.com";

export interface VercelAdapterOptions {
  fetch?: FetchLike;
}

/** Vercel: token verify only. No public usage API exists, so quota() stays unimplemented. */
export function createVercelAdapter(options: VercelAdapterOptions = {}): ProviderAdapter {
  const notYet = (method: string) => async (): Promise<never> => {
    throw new NotImplementedError(meta.id, method);
  };

  return {
    meta,
    implemented: { verify: true, quota: false, deploy: false },

    /** GET /v2/user — the Vercel user is the account. */
    async verify(cred: Credential): Promise<AccountIdentity> {
      const { data } = await jsonClient({ provider: "Vercel", baseUrl: VERCEL_API, token: cred.token, fetch: options.fetch }).get<{
        user?: { id: string; username?: string; email?: string };
      }>("/v2/user");
      if (!data.user?.id) throw new Error("Vercel did not return a user for this token.");
      return { provider: meta.id, accountId: data.user.id, label: data.user.username ?? data.user.email };
    },

    quota: notYet("quota"),
    plan: (component) => ({ provider: meta.id, component, actions: [`create Vercel project for ${component}`] }),
    deploy: notYet("deploy"),
    destroy: notYet("destroy"),
  };
}

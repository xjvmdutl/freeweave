import type { Credential, ProviderAdapter, ResourceRecord } from "@freeweave/core";
import { table } from "./format.js";
import { resolveToken, type SecretStore } from "./secrets.js";
import type { State } from "./state.js";

export interface ResourceCheck {
  component: string;
  record: ResourceRecord;
  /**
   * missing: the provider says it's gone, and the token is for the account it was deployed on.
   * unknown: couldn't ask (no token, no permission, network). unsupported: the adapter can't check yet.
   */
  status: "ok" | "missing" | "unknown" | "unsupported";
  reason?: string;
}

/** Ask each provider whether what `up` deployed is still there. Read-only; never throws. */
export async function checkResources(
  state: State,
  adapters: readonly ProviderAdapter[],
  store: SecretStore,
  env: NodeJS.ProcessEnv = process.env,
  only: (component: string) => boolean = () => true,
): Promise<ResourceCheck[]> {
  async function check(component: string, record: ResourceRecord): Promise<ResourceCheck> {
    const adapter = adapters.find((a) => a.meta.id === record.provider);
    if (typeof adapter?.exists !== "function") {
      return { component, record, status: "unsupported", reason: `the ${record.provider} adapter can't check yet` };
    }
    try {
      const tok = await resolveToken(record.provider, store, env);
      if (!tok) return { component, record, status: "unknown", reason: `no token (run \`freeweave keys add ${record.provider}\`)` };
      const accountId = state.accounts[record.provider];
      const cred: Credential = { provider: record.provider, token: tok.token, accountId };
      if (await adapter.exists({ resourceId: record.resourceId, layer: record.layer }, cred)) return { component, record, status: "ok" };
      // A token for another account doesn't find it either: that is not the same as deleted.
      const id = await adapter.verify(cred);
      if (id.accountId !== accountId) {
        return { component, record, status: "unknown", reason: `the token is for account ${id.accountId}, not ${accountId ?? "the registered one"}` };
      }
      return { component, record, status: "missing" };
    } catch (e) {
      return { component, record, status: "unknown", reason: e instanceof Error ? e.message : String(e) };
    }
  }

  return Promise.all(
    Object.entries(state.resources)
      .filter(([c]) => only(c))
      .map(([c, r]) => check(c, r)),
  );
}

const LABEL: Record<ResourceCheck["status"], string> = { ok: "ok", missing: "MISSING", unknown: "couldn't check", unsupported: "not checked" };

export function renderResources(checks: readonly ResourceCheck[]): string {
  return table(
    ["component", "provider", "layer", "resource", "state"],
    checks.map((c) => [c.component, c.record.provider, c.record.layer, c.record.resourceId, LABEL[c.status] + (c.reason ? `: ${c.reason}` : "")]),
  );
}

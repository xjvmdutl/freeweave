import { CloudflareApiError, type CloudflareClient } from "./api.js";

/**
 * The account's workers.dev subdomain, created if the account has none yet.
 *
 * A new Cloudflare account has no subdomain until someone opens Workers & Pages in the dashboard,
 * and without one a Worker gets no URL, so nothing can call it. Creating it takes
 * PUT /accounts/{id}/workers/subdomain (Workers Scripts: Edit, which deploys need anyway).
 * The name is derived from the account id and can be changed in the dashboard later.
 * Call this before uploading anything, so a failure leaves no half-deployed Worker behind.
 */
export async function ensureWorkersSubdomain(api: CloudflareClient, accountId: string, log: (msg: string) => void): Promise<string> {
  const base = `/accounts/${accountId}/workers/subdomain`;
  try {
    const current = await api.get<{ subdomain?: string } | null>(base);
    if (current?.subdomain) return current.subdomain;
  } catch (e) {
    if (!(e instanceof CloudflareApiError)) throw e;
  }

  const id = accountId.toLowerCase().replace(/[^a-z0-9]/g, "");
  const candidates = [`fw-${id.slice(0, 8)}`, `fw-${id.slice(0, 16)}`];
  let last: unknown;
  for (const name of candidates) {
    try {
      const created = await api.put<{ subdomain?: string } | null>(base, { subdomain: name });
      const subdomain = created?.subdomain || name;
      log(`created the account's workers.dev subdomain: ${subdomain}.workers.dev (change it in the dashboard under Workers & Pages any time)`);
      return subdomain;
    } catch (e) {
      if (!(e instanceof CloudflareApiError)) throw e;
      last = e;
    }
  }
  throw new Error(
    `This Cloudflare account has no workers.dev subdomain yet, and creating one failed (${(last as Error).message}). ` +
      "Open Workers & Pages in the Cloudflare dashboard once to choose one, then run up again.",
  );
}

/** Turns on the Worker's workers.dev route and returns its URL. */
export async function enableWorkersDev(api: CloudflareClient, accountId: string, script: string, subdomain: string): Promise<string> {
  await api.post(`/accounts/${accountId}/workers/scripts/${script}/subdomain`, { enabled: true });
  return `https://${script}.${subdomain}.workers.dev`;
}

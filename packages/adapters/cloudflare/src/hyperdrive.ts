import { CloudflareApiError, type CloudflareClient } from "./api.js";

/**
 * Hyperdrive: Cloudflare's connection pool in front of an outside Postgres.
 * A Worker that reads a Neon or Supabase database gets one config per database,
 * bound under the database's component name (pg → env.PG.connectionString).
 *
 * Free plan (verified 2026-12-04): 10 configs per account, 100,000 queries per day.
 * https://developers.cloudflare.com/hyperdrive/platform/limits/
 * https://developers.cloudflare.com/hyperdrive/platform/pricing/
 */

export interface HyperdriveOrigin {
  scheme: "postgres" | "postgresql";
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

/** Origin fields from a postgres:// URL, or null when the URL is not one Hyperdrive can take. */
export function parsePostgresUrl(url: string): HyperdriveOrigin | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const scheme = u.protocol.slice(0, -1);
  if (scheme !== "postgres" && scheme !== "postgresql") return null;
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!u.hostname || !u.username || !u.password || !database) return null;
  return {
    scheme,
    host: u.hostname.replace(/^\[|\]$/g, ""),
    port: u.port ? Number(u.port) : 5432,
    database,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
}

/** Config name for a Worker's link to one database. `--` keeps one Worker's prefix from matching another's. */
export const hyperdriveName = (worker: string, component: string) => `${worker}--${component}`;

interface Config {
  id: string;
  name: string;
}

const base = (accountId: string) => `/accounts/${accountId}/hyperdrive/configs`;

export async function listHyperdrives(api: CloudflareClient, accountId: string, worker: string): Promise<Config[]> {
  const all = await api.list<Config>(base(accountId));
  return all.filter((c) => c.name.startsWith(`${worker}--`));
}

/** Create the config, or replace its origin when it exists (the password may have changed after a relocate). */
export async function upsertHyperdrive(
  api: CloudflareClient,
  accountId: string,
  name: string,
  origin: HyperdriveOrigin,
  existing: readonly Config[],
): Promise<string> {
  const found = existing.find((c) => c.name === name);
  if (found) {
    await api.put(`${base(accountId)}/${found.id}`, { name, origin });
    return found.id;
  }
  const created = await api.post<Config>(base(accountId), { name, origin });
  return created.id;
}

export async function deleteHyperdrive(api: CloudflareClient, accountId: string, id: string): Promise<void> {
  try {
    await api.request("DELETE", `${base(accountId)}/${id}`);
  } catch (e) {
    if (e instanceof CloudflareApiError && e.status === 404) return;
    throw e;
  }
}

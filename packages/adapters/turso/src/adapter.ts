import {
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

export const TURSO_API = "https://api.turso.tech/v1";
const MB = 1_000_000;

interface TursoUser {
  username: string;
  name?: string;
  email?: string;
}

interface UsageTotals {
  rows_read?: number;
  rows_written?: number;
  storage_bytes?: number;
}

interface TursoGroup {
  name: string;
  primary?: string;
}

export interface TursoAdapterOptions {
  fetch?: FetchLike;
  now?: () => Date;
}

export function createTursoAdapter(options: TursoAdapterOptions = {}): ProviderAdapter {
  const now = options.now ?? (() => new Date());
  const api = (cred: Credential) => jsonClient({ provider: "Turso", baseUrl: TURSO_API, token: cred.token, fetch: options.fetch });

  /** GET /user — the username is also the slug of the personal organization. */
  async function currentUser(cred: Credential): Promise<TursoUser> {
    try {
      const { data } = await api(cred).get<{ user: TursoUser }>("/user");
      if (!data.user?.username) throw new Error("Turso returned no username for this token.");
      return data.user;
    } catch (e) {
      if (e instanceof ProviderApiError && (e.status === 401 || e.status === 403)) {
        throw new Error(`${e.message}. Use a Turso platform API token for your personal account (turso auth api-tokens mint <name>).`);
      }
      throw e;
    }
  }

  const org = (slug: string) => `/organizations/${encodeURIComponent(slug)}`;

  /** The group every database goes into. The free plan allows one, so an existing group is reused. */
  async function ensureGroup(cred: Credential, slug: string, regionHint: string | undefined, log: (m: string) => void): Promise<string> {
    const client = api(cred);
    const { data } = await client.get<{ groups?: TursoGroup[] }>(`${org(slug)}/groups`);
    const groups = data.groups ?? [];
    const existing = groups.find((g) => g.name === "default") ?? groups[0];
    if (existing) {
      const wanted = tursoLocation(regionHint);
      if (existing.primary && existing.primary !== wanted) {
        log(`Turso group "${existing.name}" is in ${existing.primary}; the free plan allows one group, so the database goes there`);
      }
      return existing.name;
    }
    const location = tursoLocation(regionHint);
    await client.post(`${org(slug)}/groups`, { name: "default", location });
    log(`Turso group "default" created in ${location}`);
    return "default";
  }

  return {
    meta,
    implemented: { verify: true, quota: true, deploy: ["database"] },

    /** The Turso user is the account; its username is unique and is the personal organization's slug. */
    async verify(cred: Credential): Promise<AccountIdentity> {
      const user = await currentUser(cred);
      return { provider: meta.id, accountId: user.username, label: user.email ?? user.name ?? user.username };
    },

    /**
     * Usage of the personal organization this calendar month: rows read and written and storage, summed
     * over its databases (GET /organizations/{slug}/usage; the organization-level figures there are the
     * plan's allowances, not usage), and the number of databases.
     */
    async quota(cred: Credential): Promise<QuotaSnapshot> {
      const slug = cred.accountId ?? (await currentUser(cred)).username;
      const client = api(cred);
      const { data } = await client.get<{ databases?: { uuid?: string; total?: UsageTotals }[] }>(`${org(slug)}/usage`);
      const dbs = data.databases ?? [];
      const sum = (k: keyof UsageTotals) => dbs.reduce((s, d) => s + (d.total?.[k] ?? 0), 0);
      // Count from the database list: the usage report may leave out a database with no usage yet.
      const { data: list } = await client.get<{ databases?: unknown[] }>(`${org(slug)}/databases`);
      const count = Math.max(list.databases?.length ?? 0, dbs.length);
      const t = now();
      const resetsAt = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1)).toISOString();
      const limitOf = (key: string) => meta.quotas.find((q) => q.key === key)!.limit;
      return {
        provider: meta.id,
        takenAt: t.toISOString(),
        confidence: "official",
        usages: [
          { key: "databases", used: count, limit: limitOf("databases") },
          { key: "storageMB", used: round(sum("storage_bytes") / MB), limit: limitOf("storageMB") },
          { key: "rowsRead", used: sum("rows_read"), limit: limitOf("rowsRead"), resetsAt },
          { key: "rowsWritten", used: sum("rows_written"), limit: limitOf("rowsWritten"), resetsAt },
        ],
        warnings: [],
      };
    },

    /** New database in the personal organization, plus a full-access token for it (secret). */
    async deploy(input, cred) {
      if (input.spec.layer !== "database") throw new NotImplementedError(meta.id, `deploy(${input.spec.layer})`);
      const client = api(cred);
      const slug = cred.accountId ?? (await currentUser(cred)).username;
      const group = await ensureGroup(cred, slug, input.regionHint, input.log);
      const name = input.resourceName;
      await client.post(`${org(slug)}/databases`, { name, group });
      const resourceId = `${slug}/${name}`;
      // From here on a failure must not orphan the database: delete it before rethrowing.
      try {
        const { data: got } = await client.get<{ database: { Hostname: string; primaryRegion?: string } }>(
          `${org(slug)}/databases/${encodeURIComponent(name)}`,
        );
        const hostname = got.database?.Hostname;
        if (!hostname) throw new Error(`Turso created database ${name} but returned no hostname.`);
        const { data: tok } = await client.post<{ jwt: string }>(
          `${org(slug)}/databases/${encodeURIComponent(name)}/auth/tokens?expiration=never&authorization=full-access`,
          undefined,
        );
        if (!tok.jwt) throw new Error(`Turso returned no auth token for database ${name}.`);
        input.log(`Turso database ${name} created in group ${group}`);
        return {
          resourceId,
          outputs: { name, hostname, url: `libsql://${hostname}`, ...(got.database.primaryRegion ? { region: got.database.primaryRegion } : {}) },
          secrets: { authToken: tok.jwt },
        };
      } catch (e) {
        await client.del(`${org(slug)}/databases/${encodeURIComponent(name)}`).catch(() => {});
        throw e;
      }
    },

    /** Deletes the database (resourceId is "<organization>/<database>"). */
    async destroy(resource, cred) {
      const [slug, name] = splitId(resource.resourceId);
      await api(cred).del(`${org(slug)}/databases/${encodeURIComponent(name)}`);
    },
  };
}

/** FreeWeave region hint → Turso location. Unknown hints use US East. */
export function tursoLocation(hint?: string): string {
  if (!hint) return "aws-us-east-1";
  if (hint === "ap-south") return "aws-ap-south-1";
  if (hint.startsWith("ap-")) return "aws-ap-northeast-1";
  if (hint.startsWith("eu-")) return "aws-eu-west-1";
  if (hint === "us-west") return "aws-us-west-2";
  return "aws-us-east-1";
}

function splitId(id: string): [string, string] {
  const i = id.indexOf("/");
  if (i <= 0 || i === id.length - 1) throw new Error(`Unexpected Turso resource id "${id}" (expected <organization>/<database>).`);
  return [id.slice(0, i), id.slice(i + 1)];
}

const round = (n: number) => Math.round(n * 10) / 10;

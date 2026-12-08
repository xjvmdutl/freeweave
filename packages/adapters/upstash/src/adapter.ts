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

export const UPSTASH_API = "https://api.upstash.com/v2";
const MB = 1_000_000;
const GB = 1_000_000_000;

/** A Redis database as the Developer API returns it (fields FreeWeave reads). */
interface UpstashDatabase {
  database_id: string;
  database_name?: string;
  /** "free", "Pay as You Go", "Enterprise", … */
  database_type?: string;
  region?: string;
  primary_region?: string;
  endpoint?: string;
  port?: number;
  password?: string;
  rest_token?: string;
  read_only_rest_token?: string;
}

interface UpstashStats {
  total_monthly_requests?: number;
  total_monthly_bandwidth?: number;
  current_storage?: number;
}

/** The account's QStash, from GET /qstash/users (fields FreeWeave reads). */
export interface QStashUser {
  id: string;
  token: string;
  /** "eu-central-1" or "us-east-1". */
  region?: string;
  /** "free" or "paid". */
  type?: string;
  state?: string;
  active?: boolean;
}
interface QStashQueue {
  name: string;
}

/** QStash's API host for a region. */
export function qstashUrl(region: string | undefined): string {
  return `https://qstash-${region ?? "eu-central-1"}.upstash.io`;
}

/** Queue names: FreeWeave resource names, at most 100 characters of a-z, 0-9, "-" and "_". */
export function queueNameFor(resourceName: string): string {
  return resourceName.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 100);
}

/** Of the account's QStash regions, the one nearest the hint: us-east-1 for the Americas, else eu-central-1. */
export function pickQStash(users: QStashUser[], hint?: string): QStashUser | undefined {
  const live = users.filter((u) => u.active !== false && u.token);
  const want = hint?.startsWith("us-") || hint?.startsWith("sa-") || hint?.startsWith("ca-") ? "us-east-1" : "eu-central-1";
  return live.find((u) => u.region === want) ?? live[0];
}

export interface UpstashAdapterOptions {
  fetch?: FetchLike;
  now?: () => Date;
}

const TOKEN_HELP =
  "Use your Upstash account email and a Developer API key (Console → Account → Developer API) as EMAIL:API_KEY";

/** The token is "EMAIL:API_KEY": the email is the account. */
export function parseUpstashToken(token: string): { email: string; apiKey: string } {
  const i = token.indexOf(":");
  const email = token.slice(0, i).trim();
  const apiKey = token.slice(i + 1).trim();
  if (i <= 0 || !email.includes("@") || !apiKey) throw new Error(`The Upstash token isn't EMAIL:API_KEY. ${TOKEN_HELP}.`);
  return { email, apiKey };
}

export function createUpstashAdapter(options: UpstashAdapterOptions = {}): ProviderAdapter {
  const now = options.now ?? (() => new Date());
  const api = (cred: Credential) => {
    const { email, apiKey } = parseUpstashToken(cred.token);
    return jsonClient({ provider: "Upstash", baseUrl: UPSTASH_API, token: `${email}:${apiKey}`, auth: "basic", fetch: options.fetch });
  };

  async function listDatabases(cred: Credential): Promise<UpstashDatabase[]> {
    try {
      const { data } = await api(cred).get<UpstashDatabase[] | null>("/redis/databases");
      return Array.isArray(data) ? data : [];
    } catch (e) {
      if (e instanceof ProviderApiError && (e.status === 401 || e.status === 403)) {
        throw new Error(`${e.message}. ${TOKEN_HELP}. Accounts created through Vercel or Fly.io can't use the Developer API.`);
      }
      throw e;
    }
  }

  /** The account's QStash regions; none until QStash is opened once in the console. */
  async function listQStash(cred: Credential): Promise<QStashUser[]> {
    const { data } = await api(cred).get<QStashUser[] | null>("/qstash/users");
    return Array.isArray(data) ? data : [];
  }

  const qstash = (user: QStashUser) =>
    jsonClient({ provider: "Upstash QStash", baseUrl: qstashUrl(user.region), token: user.token, fetch: options.fetch });

  async function deployQueue(input: Parameters<ProviderAdapter["deploy"]>[0], cred: Credential) {
    const users = await listQStash(cred);
    const user = pickQStash(users, input.regionHint);
    if (!user) throw new Error("This Upstash account has no QStash yet: open QStash once in the Upstash console, then run this again.");
    if ((user.type ?? "free").toLowerCase() !== "free") {
      throw new Error(`QStash on this Upstash account is on the ${user.type} plan, not free; FreeWeave only places queues on the free plan.`);
    }
    const client = qstash(user);
    const name = queueNameFor(input.resourceName);
    const { data: queues } = await client.get<QStashQueue[] | null>("/v2/queues");
    const others = (queues ?? []).filter((q) => q.name !== name);
    if (others.length >= limitOf("queues")) {
      throw new Error(`The QStash free plan allows ${limitOf("queues")} queues and this account has ${others.length}. Delete one or place ${input.component} elsewhere.`);
    }
    await client.post("/v2/queues", { queueName: name, parallelism: 1, paused: false });
    const { data: keys } = await client.get<{ current: string; next: string }>("/v2/keys");
    const url = qstashUrl(user.region);
    input.log(`QStash queue ${name} created in ${user.region ?? "eu-central-1"} (free plan: 1,000 messages a day, retries count)`);
    return {
      resourceId: `qstash/${user.id}/${name}`,
      outputs: { name, url, enqueueUrl: `${url}/v2/enqueue/${name}/`, region: user.region ?? "eu-central-1" },
      secrets: { token: user.token, currentSigningKey: keys.current, nextSigningKey: keys.next },
    };
  }

  const isFree = (db: UpstashDatabase) => (db.database_type ?? "").toLowerCase() === "free";

  return {
    meta,
    implemented: { verify: true, quota: true, deploy: ["database", "queue"] },

    /** A request that needs the key proves it; the account is the email the key belongs to. */
    async verify(cred: Credential): Promise<AccountIdentity> {
      const { email } = parseUpstashToken(cred.token);
      await listDatabases(cred);
      return { provider: meta.id, accountId: email.toLowerCase(), label: email };
    },

    /**
     * Usage this calendar month from each database's stats (GET /redis/stats/{id}): requests,
     * bandwidth and current storage, summed. Databases on a paid plan are counted but warned about,
     * since their usage isn't free-plan usage.
     */
    async quota(cred: Credential): Promise<QuotaSnapshot> {
      const dbs = await listDatabases(cred);
      const client = api(cred);
      const warnings: string[] = [];
      let commands = 0;
      let bandwidth = 0;
      let storage = 0;
      for (const db of dbs) {
        if (!isFree(db)) {
          warnings.push(`Upstash database ${db.database_name ?? db.database_id} is on the ${db.database_type ?? "unknown"} plan, not free`);
        }
        try {
          const { data } = await client.get<UpstashStats>(`/redis/stats/${encodeURIComponent(db.database_id)}`);
          commands += data.total_monthly_requests ?? 0;
          bandwidth += data.total_monthly_bandwidth ?? 0;
          storage += data.current_storage ?? 0;
        } catch (e) {
          if (!(e instanceof ProviderApiError)) throw e;
          warnings.push(`Stats for Upstash database ${db.database_name ?? db.database_id}: ${e.message}`);
        }
      }
      let queues = 0;
      try {
        for (const user of await listQStash(cred)) {
          if ((user.type ?? "free").toLowerCase() !== "free") warnings.push(`QStash in ${user.region ?? "?"} is on the ${user.type} plan, not free`);
          const { data } = await qstash(user).get<QStashQueue[] | null>("/v2/queues");
          queues += (data ?? []).length;
        }
      } catch (e) {
        // 404: the account never opened QStash.
        if (!(e instanceof ProviderApiError)) throw e;
        if (e.status !== 404) warnings.push(`QStash queues: ${e.message}`);
      }
      const t = now();
      const resetsAt = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1)).toISOString();
      return {
        provider: meta.id,
        takenAt: t.toISOString(),
        confidence: "official",
        usages: [
          { key: "databases", used: dbs.length, limit: limitOf("databases") },
          { key: "storageMB", used: round(storage / MB), limit: limitOf("storageMB") },
          { key: "commands", used: commands, limit: limitOf("commands"), resetsAt },
          { key: "bandwidthGB", used: round(bandwidth / GB, 3), limit: limitOf("bandwidthGB"), resetsAt },
          { key: "queues", used: queues, limit: limitOf("queues") },
        ],
        warnings,
      };
    },

    /**
     * New Redis database on the free plan near the region hint. Outputs the REST URL; the REST tokens
     * and a rediss:// URL (it carries the password) are secrets.
     */
    async deploy(input, cred) {
      if (input.spec.layer === "queue") return deployQueue(input, cred);
      if (input.spec.layer !== "database") throw new NotImplementedError(meta.id, `deploy(${input.spec.layer})`);
      if (input.spec.engine !== "redis") throw new Error(`Upstash serves Redis, not ${input.spec.engine}.`);
      const existing = await listDatabases(cred);
      if (existing.length >= limitOf("databases")) {
        const names = existing.map((d) => d.database_name ?? d.database_id).join(", ");
        throw new Error(`The Upstash free plan allows one database and this account has ${names}. Delete it or place ${input.component} elsewhere.`);
      }
      const client = api(cred);
      const region = upstashRegion(input.regionHint);
      const { data: created } = await client.post<UpstashDatabase>("/redis/database", {
        database_name: input.resourceName,
        platform: "aws",
        primary_region: region,
        plan: "free",
        tls: true,
      });
      if (!created?.database_id) throw new Error(`Upstash returned no database id for ${input.resourceName}.`);
      const id = created.database_id;
      // From here on a failure must not leave a database behind: delete it before rethrowing.
      try {
        if (!isFree(created)) throw new Error(`Upstash created ${input.resourceName} on the ${created.database_type ?? "unknown"} plan, not free.`);
        let db = created;
        if (!db.rest_token || !db.password || !db.endpoint) {
          db = (await client.get<UpstashDatabase>(`/redis/database/${encodeURIComponent(id)}`)).data;
        }
        if (!db.endpoint) throw new Error(`Upstash returned no endpoint for ${input.resourceName}.`);
        if (!db.rest_token || !db.password) {
          throw new Error(
            "Upstash withheld the database's credentials: use a Read/Write Developer API key and turn off credential protection.",
          );
        }
        const host = db.endpoint.includes(".") ? db.endpoint : `${db.endpoint}.upstash.io`;
        const port = db.port ?? 6379;
        input.log(`Upstash Redis ${input.resourceName} created in ${db.primary_region ?? region} (free plan)`);
        input.log("Upstash may delete a free database that gets no requests for a week (Terms I.5)");
        return {
          resourceId: id,
          outputs: { name: input.resourceName, url: `https://${host}`, host, port: String(port), region: db.primary_region ?? region },
          secrets: {
            token: db.rest_token,
            ...(db.read_only_rest_token ? { readOnlyToken: db.read_only_rest_token } : {}),
            redisUrl: `rediss://default:${encodeURIComponent(db.password)}@${host}:${port}`,
          },
        };
      } catch (e) {
        await client.del(`/redis/database/${encodeURIComponent(id)}`).catch(() => {});
        throw e;
      }
    },

    /** Deletes the database (resourceId is its database_id), or the QStash queue (`qstash/<user id>/<name>`). */
    async destroy(resource, cred) {
      if (resource.resourceId.startsWith("qstash/")) {
        const [, userId, name] = resource.resourceId.split("/");
        const user = (await listQStash(cred)).find((u) => u.id === userId);
        if (!user) return; // QStash itself is gone, and its queues with it.
        await qstash(user)
          .del(`/v2/queues/${encodeURIComponent(name!)}`)
          .catch((e: unknown) => {
            if (!(e instanceof ProviderApiError && e.status === 404)) throw e;
          });
        return;
      }
      await api(cred).del(`/redis/database/${encodeURIComponent(resource.resourceId)}`);
    },
  };
}

const limitOf = (key: string) => meta.quotas.find((q) => q.key === key)!.limit;

/** FreeWeave region hint → Upstash AWS region. Unknown hints use US East. */
export function upstashRegion(hint?: string): string {
  if (!hint) return "us-east-1";
  if (hint === "ap-south") return "ap-south-1";
  if (hint === "ap-southeast") return "ap-southeast-1";
  if (hint.startsWith("ap-")) return "ap-northeast-1";
  if (hint === "eu-west") return "eu-west-1";
  if (hint.startsWith("eu-")) return "eu-central-1";
  if (hint === "us-west") return "us-west-2";
  return "us-east-1";
}

const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;

import { createHash, randomBytes } from "node:crypto";
import {
  ProviderApiError,
  type AccountIdentity,
  type Credential,
  type FetchLike,
  type ProviderAdapter,
  type QuotaSnapshot,
  type SpendGuardStatus,
} from "@freeweave/core";
import { meta } from "./meta.js";

export const TIDB_API = "https://serverless.tidbapi.com/v1beta1";
export const TIDB_IAM_API = "https://iam.tidbapi.com/v1beta1";

const KEY_HELP =
  "Use PUBLIC_KEY:PRIVATE_KEY — an organization API key (TiDB Cloud console → Organization Settings → API Keys, role Organization Owner or Project Owner of the default project)";

export interface TidbCluster {
  clusterId: string;
  displayName?: string;
  state?: string;
  region?: { name?: string; regionId?: string; displayName?: string };
  endpoints?: { public?: { host?: string; port?: number; disabled?: boolean } };
  userPrefix?: string;
  spendingLimit?: { monthly?: number };
  servicePlan?: string;
  clusterPlan?: string;
  labels?: Record<string, string>;
}
interface Project {
  id: string;
  org_id?: string;
  name?: string;
}

export interface TidbAdapterOptions {
  fetch?: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** How long deploy waits for a new cluster to become ACTIVE. */
  readyTimeoutMs?: number;
  /** Root password generator (tests). */
  password?: () => string;
}

/** "PUBLIC_KEY:PRIVATE_KEY". */
export function parseTidbKey(key: string): { publicKey: string; privateKey: string } {
  const i = key.indexOf(":");
  const publicKey = i > 0 ? key.slice(0, i).trim() : "";
  const privateKey = i > 0 ? key.slice(i + 1).trim() : "";
  if (!publicKey || !privateKey) throw new Error(`The TiDB Cloud key isn't PUBLIC_KEY:PRIVATE_KEY. ${KEY_HELP}.`);
  return { publicKey, privateKey };
}

/** HTTP Digest (RFC 7616) signs each request with MD5 hashes; nothing here stores a password hash. */
const md5 = (s: string) => createHash("md5").update(s).digest("hex");

/** The fields of a `WWW-Authenticate: Digest …` challenge. */
export function parseDigestChallenge(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  let rest = header.trim();
  if (rest.slice(0, 7).toLowerCase() === "digest ") rest = rest.slice(7);
  // key=value or key="value", separated by commas; a quoted value may hold commas.
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && (rest[i] === "," || rest[i] === " ")) i++;
    const eq = rest.indexOf("=", i);
    if (eq < 0) break;
    const key = rest.slice(i, eq).trim().toLowerCase();
    let value: string;
    if (rest[eq + 1] === '"') {
      const close = rest.indexOf('"', eq + 2);
      value = rest.slice(eq + 2, close < 0 ? rest.length : close);
      i = close < 0 ? rest.length : close + 1;
    } else {
      const comma = rest.indexOf(",", eq + 1);
      value = rest.slice(eq + 1, comma < 0 ? rest.length : comma).trim();
      i = comma < 0 ? rest.length : comma;
    }
    if (key) out[key] = value;
  }
  return out;
}

/** RFC 7616 Digest `Authorization` header (MD5, qop=auth), as TiDB Cloud's API expects. */
export function digestAuthorization(
  challenge: Record<string, string>,
  user: string,
  password: string,
  method: string,
  uri: string,
  cnonce: string,
  nc = "00000001",
): string {
  const ha1 = md5(`${user}:${challenge.realm ?? ""}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = (challenge.qop ?? "").split(",").map((q) => q.trim()).includes("auth") ? "auth" : "";
  const response = qop ? md5(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${challenge.nonce}:${ha2}`);
  const parts = [
    `username="${user}"`,
    `realm="${challenge.realm ?? ""}"`,
    `nonce="${challenge.nonce ?? ""}"`,
    `uri="${uri}"`,
    `response="${response}"`,
    ...(challenge.algorithm ? [`algorithm=${challenge.algorithm}`] : []),
    ...(challenge.opaque !== undefined ? [`opaque="${challenge.opaque}"`] : []),
    ...(qop ? [`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`] : []),
  ];
  return `Digest ${parts.join(", ")}`;
}

function errorDetail(body: unknown): string {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    for (const k of ["message", "error", "detail"]) if (typeof b[k] === "string") return b[k] as string;
  }
  return "";
}

/** Cluster display names: 4–64 letters, digits and hyphens, starting with a letter or digit. */
export function clusterNameFor(resourceName: string): string {
  const s = resourceName.replace(/[^A-Za-z0-9-]/g, "-").replace(/^-+/, "").slice(0, 64).replace(/-+$/, "");
  return s.length >= 4 ? s : `freeweave-${s}`.replace(/-+$/, "");
}

/** FreeWeave region hint → AWS regions with Starter, best first. */
export function tidbRegionPreference(hint?: string): string[] {
  if (hint === "ap-northeast") return ["aws-ap-northeast-1", "aws-ap-southeast-1"];
  if (hint?.startsWith("ap-")) return ["aws-ap-southeast-1", "aws-ap-northeast-1"];
  if (hint?.startsWith("eu-")) return ["aws-eu-central-1"];
  if (hint === "us-west") return ["aws-us-west-2", "aws-us-east-1"];
  if (hint?.startsWith("sa-")) return ["aws-sa-east-1", "aws-us-east-1"];
  return ["aws-us-east-1", "aws-us-west-2"];
}

/** 24 base64url characters (144 random bits): within the 8–64 limit and safe in a URL. */
function randomPassword(): string {
  return randomBytes(18).toString("base64url");
}

/** Connection strings for the `test` database over verified TLS: mysql2/Drizzle, and Prisma. */
export function connectionUrls(user: string, password: string, host: string, port: number, database = "test") {
  const base = `mysql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${database}`;
  return {
    url: `${base}?ssl=${encodeURIComponent('{"rejectUnauthorized":true}')}`,
    prismaUrl: `${base}?sslaccept=strict`,
  };
}

const isFreeStarter = (c: TidbCluster) => !c.spendingLimit?.monthly;

export function createTidbAdapter(options: TidbAdapterOptions = {}): ProviderAdapter {
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const readyTimeoutMs = options.readyTimeoutMs ?? 5 * 60_000;
  const newPassword = options.password ?? randomPassword;

  /** One request with Digest auth: an unauthenticated try for the challenge, then the signed request. */
  async function call<T>(cred: Credential, method: string, url: string, body?: unknown): Promise<T> {
    const { publicKey, privateKey } = parseTidbKey(cred.token);
    const headers: Record<string, string> = { Accept: "application/json", "Content-Type": "application/json" };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    let res = await fetchImpl(url, { method, headers, body: payload });
    if (res.status === 401) {
      const challenge = res.headers?.get("www-authenticate");
      if (!challenge || !/^\s*Digest/i.test(challenge)) throw new ProviderApiError("TiDB Cloud", 401, `no Digest challenge. ${KEY_HELP}`);
      const u = new URL(url);
      const authorization = digestAuthorization(parseDigestChallenge(challenge), publicKey, privateKey, method, `${u.pathname}${u.search}`, randomBytes(8).toString("hex"));
      res = await fetchImpl(url, { method, headers: { ...headers, Authorization: authorization }, body: payload });
    }
    const data = await res.json().catch(() => undefined);
    if (!res.ok) {
      const detail = errorDetail(data);
      throw new ProviderApiError("TiDB Cloud", res.status, res.status === 401 || res.status === 403 ? `${detail || "unauthorized"}. ${KEY_HELP}` : detail);
    }
    return data as T;
  }

  async function listClusters(cred: Credential): Promise<TidbCluster[]> {
    // Only Starter counts toward the five; Essential clusters are always paid.
    return (await listLive(cred)).filter((c) => (c.servicePlan ?? c.clusterPlan ?? "Starter").toLowerCase() === "starter");
  }

  /** Every cluster in the organization that isn't being deleted, whatever its plan. */
  async function listLive(cred: Credential): Promise<TidbCluster[]> {
    const out: TidbCluster[] = [];
    let token = "";
    for (let page = 0; page < 20; page++) {
      const q = `pageSize=100${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`;
      const data = await call<{ clusters?: TidbCluster[]; nextPageToken?: string }>(cred, "GET", `${TIDB_API}/clusters?${q}`);
      out.push(...(data.clusters ?? []));
      token = data.nextPageToken ?? "";
      if (!token) break;
    }
    return out.filter((c) => c.state !== "DELETED" && c.state !== "DELETING");
  }

  async function pickRegion(cred: Credential, hint?: string): Promise<string> {
    const data = await call<{ regions?: { name?: string; regionId?: string }[] }>(cred, "GET", `${TIDB_API}/regions?cloudProvider=aws&servicePlan=Starter`);
    const ids = new Set((data.regions ?? []).map((r) => r.regionId ?? r.name?.replace(/^regions\//, "")));
    const want = tidbRegionPreference(hint).find((id) => ids.has(id)) ?? [...ids].find((id): id is string => !!id) ?? "aws-us-east-1";
    return `regions/${want}`;
  }

  async function waitActive(cred: Credential, id: string): Promise<TidbCluster> {
    const deadline = now().getTime() + readyTimeoutMs;
    for (;;) {
      const c = await call<TidbCluster>(cred, "GET", `${TIDB_API}/clusters/${encodeURIComponent(id)}`);
      if (c.state === "ACTIVE" && c.endpoints?.public?.host && c.userPrefix) return c;
      if (now().getTime() > deadline) throw new Error(`TiDB Cloud cluster ${id} wasn't ACTIVE after ${Math.round(readyTimeoutMs / 1000)}s (state ${c.state ?? "unknown"}).`);
      await sleep(5_000);
    }
  }

  const limitOf = (key: string) => meta.quotas.find((q) => q.key === key)!.limit;

  return {
    meta,
    implemented: { verify: true, quota: true, deploy: ["database"] },

    setup: () => ({
      steps: [
        "Open https://tidbcloud.com → your organization → Organization Settings → API Keys → Create API Key.",
        "Role: Organization Owner, or Project Owner of the default project (FreeWeave creates and deletes Starter clusters there). A read-only role is enough for `status` only.",
        "The private key is shown once: `freeweave keys add tidb`, then paste PUBLIC_KEY:PRIVATE_KEY.",
      ],
    }),

    /** The key's projects; the organization they belong to is the account. */
    async verify(cred: Credential): Promise<AccountIdentity> {
      const data = await call<{ projects?: Project[] }>(cred, "GET", `${TIDB_IAM_API}/projects?pageSize=100`);
      const p = data.projects?.[0];
      if (!p) throw new Error(`The TiDB Cloud key sees no project. ${KEY_HELP}.`);
      return { provider: meta.id, accountId: p.org_id ?? p.id, label: p.org_id ? `org ${p.org_id}` : p.name };
    },

    /**
     * Nothing in the organization can be billed: every cluster is Starter with no spending limit. A paid plan or a
     * spending limit is set by hand in the console, so the fix is there too.
     */
    async spendGuard(cred: Credential): Promise<SpendGuardStatus> {
      const clusters = await listLive(cred);
      const paid = clusters.filter((c) => (c.servicePlan ?? c.clusterPlan ?? "Starter").toLowerCase() !== "starter" || !isFreeStarter(c));
      const name = (c: TidbCluster) => c.displayName ?? c.clusterId;
      if (!paid.length) return { status: "present", details: [`${clusters.length} Starter cluster${clusters.length === 1 ? "" : "s"}, none with a spending limit`] };
      return {
        status: "missing",
        details: [`Billable: ${paid.map((c) => `${name(c)} (${c.spendingLimit?.monthly ? `spending limit ${c.spendingLimit.monthly}` : (c.servicePlan ?? c.clusterPlan)})`).join(", ")}`],
        steps: ["In the TiDB Cloud console, set each listed cluster's monthly spending limit to 0, or delete it.", "Check it: freeweave guard tidb"],
      };
    },

    /** Starter instances in the organization (five free); the API returns no storage or RU usage. */
    async quota(cred: Credential): Promise<QuotaSnapshot> {
      const clusters = await listClusters(cred);
      const warnings = clusters
        .filter((c) => !isFreeStarter(c))
        .map((c) => `TiDB Cloud cluster ${c.displayName ?? c.clusterId} has a spending limit, so it is billed past the free quota`);
      return {
        provider: meta.id,
        takenAt: now().toISOString(),
        confidence: "official",
        usages: [{ key: "clusters", used: clusters.length, limit: limitOf("clusters") }],
        warnings,
      };
    },

    /**
     * A Starter cluster with no spending limit near the region hint, waited on until ACTIVE. The root user
     * is `<userPrefix>.root` with a generated password; connections must use TLS.
     */
    async deploy(input, cred) {
      if (input.spec.layer !== "database") throw new Error(`TiDB Cloud only provides databases, not ${input.spec.layer}.`);
      if (input.spec.engine !== "mysql") throw new Error(`TiDB Cloud serves MySQL, not ${input.spec.engine}.`);
      const existing = await listClusters(cred);
      if (existing.length >= limitOf("clusters")) {
        throw new Error(
          `TiDB Cloud gives an organization ${limitOf("clusters")} free Starter instances and this one has ${existing.length}. ` +
            `Delete one or place ${input.component} elsewhere.`,
        );
      }
      const region = await pickRegion(cred, input.regionHint);
      const password = newPassword();
      const created = await call<TidbCluster>(cred, "POST", `${TIDB_API}/clusters`, {
        displayName: clusterNameFor(input.resourceName),
        region: { name: region },
        rootPassword: password,
        spendingLimit: { monthly: 0 },
      });
      if (!created?.clusterId) throw new Error(`TiDB Cloud returned no cluster id for ${input.resourceName}.`);
      input.log(`TiDB Cloud Starter cluster ${created.displayName ?? input.resourceName} creating in ${region.replace(/^regions\//, "")}`);
      try {
        const c = await waitActive(cred, created.clusterId);
        const host = c.endpoints!.public!.host!;
        const port = c.endpoints!.public!.port ?? 4000;
        const user = `${c.userPrefix}.root`;
        input.log("TiDB Cloud requires TLS; a free instance past its monthly quota refuses new connections until the month resets");
        return {
          resourceId: c.clusterId,
          outputs: { clusterId: c.clusterId, host, port: String(port), user, database: "test", region: region.replace(/^regions\//, "") },
          secrets: { ...connectionUrls(user, password, host, port), password },
        };
      } catch (e) {
        await call(cred, "DELETE", `${TIDB_API}/clusters/${encodeURIComponent(created.clusterId)}`).catch(() => {});
        throw e;
      }
    },

    /** Deletes the cluster (resourceId is its clusterId). One that is already gone is fine. */
    async destroy(resource, cred) {
      await call(cred, "DELETE", `${TIDB_API}/clusters/${encodeURIComponent(resource.resourceId)}`).catch((e: unknown) => {
        if (!(e instanceof ProviderApiError && e.status === 404)) throw e;
      });
    },
  };
}

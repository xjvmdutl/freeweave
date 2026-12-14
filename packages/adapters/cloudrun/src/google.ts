import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ProviderApiError, type FetchLike } from "@freeweave/core";

/**
 * Google credentials and a small REST client for Google APIs, with node:crypto only (no Google SDK). The token
 * FreeWeave keeps is one of three JSON files, each exchanged for a one-hour OAuth access token:
 * - a service-account key (`type: service_account`): a signed JWT (RFC 7523 JWT bearer grant,
 *   https://developers.google.com/identity/protocols/oauth2/service-account#httprest);
 * - keyless, on a laptop (`type: impersonated_service_account`, written by
 *   `gcloud auth application-default login --impersonate-service-account`): the user's refresh token, then
 *   IAM Credentials generateAccessToken for the service account;
 * - keyless, in CI (`type: external_account`, Workload Identity Federation, e.g. google-github-actions/auth): the
 *   CI's OIDC token exchanged at STS (https://cloud.google.com/iam/docs/reference/sts/rest/v1/TopLevel/token), then
 *   generateAccessToken for the service account.
 * Either way every call runs as the service account, so its project and roles are the same.
 */

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
const STS_URL = "https://sts.googleapis.com/v1/token";
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const PROVIDER = "Google Cloud";

export interface ServiceAccountKey {
  type: "service_account";
  project_id: string;
  private_key_id: string;
  private_key: string;
  client_email: string;
  token_uri?: string;
}

/** A service account reached without a key: `source` proves who is asking, IAM Credentials mints its token. */
export interface ImpersonatedKey {
  type: "impersonated_service_account" | "external_account";
  project_id: string;
  client_email: string;
  impersonationUrl: string;
  source:
    | { kind: "user"; clientId: string; clientSecret: string; refreshToken: string }
    | { kind: "federated"; audience: string; subjectTokenType: string; tokenUrl: string; credentialSource: CredentialSource };
}

interface CredentialSource {
  file?: string;
  url?: string;
  headers?: Record<string, string>;
  format?: { type?: "json" | "text"; subject_token_field_name?: string };
  environment_id?: string;
  executable?: unknown;
}

/** What the adapter needs from any credential: the project it deploys to and the service account it acts as. */
export type GoogleKey = ServiceAccountKey | ImpersonatedKey;

const KEY_HELP =
  "The Cloud Run token is a service-account JSON key file (`freeweave keys add cloudrun --token-stdin < key.json`), or, " +
  "without a key, the file `gcloud auth application-default login --impersonate-service-account` writes, or a " +
  "Workload Identity Federation config in CI. `freeweave keys add cloudrun --setup` prints a script that makes either.";

/** Parse the JSON `keys add cloudrun --token-stdin` was given. Never echoes it. */
export function parseKey(token: string): GoogleKey {
  let key: Record<string, unknown>;
  try {
    key = JSON.parse(token) as Record<string, unknown>;
  } catch {
    throw new Error(`${KEY_HELP} (IAM & Admin → Service Accounts → Keys → Add key → JSON).`);
  }
  if (key.type === "service_account") {
    if (!key.private_key || !key.client_email || !key.project_id) {
      throw new Error("That JSON is not a service-account key (it needs type: service_account, project_id, client_email and private_key).");
    }
    return key as unknown as ServiceAccountKey;
  }
  if (key.type === "impersonated_service_account" || key.type === "external_account") return parseImpersonated(key);
  if (key.type === "authorized_user") {
    throw new Error(
      "That is your own user credential. FreeWeave acts as a service account: run `gcloud auth application-default login --impersonate-service-account <deployer>` and give it the file that writes.",
    );
  }
  throw new Error(`That JSON is not a credential FreeWeave can use. ${KEY_HELP}`);
}

function parseImpersonated(key: Record<string, unknown>): ImpersonatedKey {
  const url = typeof key.service_account_impersonation_url === "string" ? key.service_account_impersonation_url : "";
  const email = /\/serviceAccounts\/([^/:]+):generateAccessToken$/.exec(url)?.[1];
  if (!email) {
    throw new Error(
      "The credential doesn't impersonate a service account (no service_account_impersonation_url). Create it for the deployer: `--impersonate-service-account` (gcloud) or `--service-account` (create-cred-config).",
    );
  }
  const decoded = decodeURIComponent(email);
  // The deployer is a user-made account, name@PROJECT.iam.gserviceaccount.com; a project_id field wins if there is one.
  const project = (typeof key.project_id === "string" && key.project_id) || projectOfServiceAccount(decoded);
  if (!project) throw new Error(`Can't tell the project of ${decoded}; add "project_id": "<project>" to the JSON.`);
  if (key.type === "impersonated_service_account") {
    const src = (key.source_credentials ?? {}) as Record<string, string>;
    if (src.type !== "authorized_user" || !src.refresh_token || !src.client_id || !src.client_secret) {
      throw new Error("The impersonation credential's source_credentials must be a user login (gcloud auth application-default login).");
    }
    return {
      type: "impersonated_service_account",
      project_id: project,
      client_email: decoded,
      impersonationUrl: url,
      source: { kind: "user", clientId: src.client_id, clientSecret: src.client_secret, refreshToken: src.refresh_token },
    };
  }
  const cs = (key.credential_source ?? {}) as CredentialSource;
  if (!cs.file && !cs.url) {
    throw new Error("This Workload Identity Federation config gets its token from AWS or a program; FreeWeave reads a file or a URL (GitHub Actions, GitLab, other OIDC).");
  }
  if (cs.url && cs.format?.type !== "json") throw new Error('A credential_source.url must answer JSON: set format: { type: "json", subject_token_field_name: … }.');
  return {
    type: "external_account",
    project_id: project,
    client_email: decoded,
    impersonationUrl: url,
    source: {
      kind: "federated",
      audience: String(key.audience ?? ""),
      subjectTokenType: String(key.subject_token_type ?? "urn:ietf:params:oauth:token-type:jwt"),
      tokenUrl: typeof key.token_url === "string" ? key.token_url : STS_URL,
      credentialSource: cs,
    },
  };
}

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** A signed RS256 JWT asserting the service account, for the token endpoint. */
export function signAssertion(key: ServiceAccountKey, nowSeconds: number): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.private_key_id }));
  const claims = b64url(
    JSON.stringify({ iss: key.client_email, scope: SCOPE, aud: key.token_uri ?? TOKEN_URL, iat: nowSeconds, exp: nowSeconds + 3600 }),
  );
  const signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(key.private_key);
  return `${header}.${claims}.${b64url(signature)}`;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

export interface GoogleOptions {
  fetch?: FetchLike;
  now?: () => Date;
  /** Reads a Workload Identity Federation token file (injected in tests). */
  readFile?: (path: string) => Promise<Uint8Array>;
}

export type Body = unknown;

/** One authenticated client per credential; access tokens are cached until five minutes before they expire. */
export function googleClient(options: GoogleOptions) {
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const now = options.now ?? (() => new Date());
  const cache = new Map<string, CachedToken>();

  async function accessToken(key: GoogleKey): Promise<string> {
    const id = key.type === "service_account" ? `${key.client_email}#${key.private_key_id}` : `${key.client_email}#${key.type}`;
    const hit = cache.get(id);
    if (hit && hit.expiresAt > now().getTime() + 300_000) return hit.token;
    const minted = key.type === "service_account" ? await fromKey(key) : await impersonate(key);
    cache.set(id, minted);
    return minted.token;
  }

  async function fromKey(key: ServiceAccountKey): Promise<CachedToken> {
    const assertion = signAssertion(key, Math.floor(now().getTime() / 1000));
    const data = await tokenRequest(key.token_uri ?? TOKEN_URL, { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }, "The service-account key was refused: it may have been deleted or disabled; create a new JSON key.");
    return { token: data.access_token, expiresAt: now().getTime() + (data.expires_in ?? 3600) * 1000 };
  }

  /** The source credential's token, then a one-hour token for the service account from IAM Credentials. */
  async function impersonate(key: ImpersonatedKey): Promise<CachedToken> {
    let source: string;
    if (key.source.kind === "user") {
      const s = key.source;
      source = (
        await tokenRequest(TOKEN_URL, { grant_type: "refresh_token", client_id: s.clientId, client_secret: s.clientSecret, refresh_token: s.refreshToken }, "Your gcloud login was refused or has expired: run `gcloud auth application-default login --impersonate-service-account` again and re-add the file.")
      ).access_token;
    } else {
      const s = key.source;
      const subject = await subjectToken(s.credentialSource);
      source = (
        await tokenRequest(s.tokenUrl, {
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          audience: s.audience,
          scope: SCOPE,
          requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
          subject_token: subject,
          subject_token_type: s.subjectTokenType,
        }, "Workload Identity Federation refused the CI token: check the pool provider's audience and attribute condition.")
      ).access_token;
    }
    const res = await fetchImpl(key.impersonationUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${source}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ scope: [SCOPE], lifetime: "3600s" }),
    });
    const data = (await res.json().catch(() => undefined)) as { accessToken?: string; expireTime?: string } | undefined;
    if (!res.ok || !data?.accessToken) {
      throw new ProviderApiError(PROVIDER, res.status, `${errorDetail(data)}${errorDetail(data) ? ". " : ""}Couldn't act as ${key.client_email}: grant the signed-in identity Service Account Token Creator (roles/iam.serviceAccountTokenCreator) on it.`);
    }
    const expires = data.expireTime ? Date.parse(data.expireTime) : now().getTime() + 3600_000;
    return { token: data.accessToken, expiresAt: expires };
  }

  /** The CI's OIDC token, from a file or a URL, as the Workload Identity Federation config says. */
  async function subjectToken(cs: CredentialSource): Promise<string> {
    const field = cs.format?.type === "json" ? (cs.format.subject_token_field_name ?? "") : "";
    let body: unknown;
    if (cs.file) {
      const text = new TextDecoder().decode(await (options.readFile ?? readFile)(cs.file));
      body = field ? JSON.parse(text) : text.trim();
    } else {
      const res = await fetchImpl(cs.url!, { method: "GET", headers: { Accept: "application/json", ...cs.headers } });
      if (!res.ok) throw new ProviderApiError(PROVIDER, res.status, "The CI's OIDC token couldn't be fetched (in GitHub Actions the job needs `permissions: id-token: write`).");
      body = await res.json();
    }
    const token = field ? (body as Record<string, unknown>)?.[field] : body;
    if (typeof token !== "string" || !token) throw new Error(`The CI's OIDC token was empty${field ? ` (no "${field}" field)` : ""}.`);
    return token;
  }

  async function tokenRequest(url: string, form: Record<string, string>, refused: string): Promise<{ access_token: string; expires_in?: number }> {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(form).toString(),
    });
    const data = (await res.json().catch(() => undefined)) as { access_token?: string; expires_in?: number; error?: string; error_description?: string } | undefined;
    if (!res.ok || !data?.access_token) {
      const detail = data?.error_description ?? data?.error ?? "";
      throw new ProviderApiError(PROVIDER, res.status, `${detail}${detail ? ". " : ""}${refused}`);
    }
    return { access_token: data.access_token, expires_in: data.expires_in };
  }

  /** JSON request to a Google API. `raw` sends bytes as they are (object uploads). */
  async function request<T>(key: GoogleKey, method: string, url: string, body?: Body, raw?: { contentType: string }): Promise<T> {
    const token = await accessToken(key);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    let payload: string | Uint8Array | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = raw?.contentType ?? "application/json";
      payload = raw ? (body as Uint8Array) : JSON.stringify(body);
    }
    const res = await fetchImpl(url, { method, headers, ...(payload !== undefined ? { body: payload } : {}) });
    const data = await res.json().catch(() => undefined);
    if (!res.ok) throw new ProviderApiError(PROVIDER, res.status, errorDetail(data));
    return (data ?? {}) as T;
  }

  return {
    accessToken,
    get: <T>(key: GoogleKey, url: string) => request<T>(key, "GET", url),
    post: <T>(key: GoogleKey, url: string, body: Body = {}) => request<T>(key, "POST", url, body),
    patch: <T>(key: GoogleKey, url: string, body: Body) => request<T>(key, "PATCH", url, body),
    put: <T>(key: GoogleKey, url: string, body: Body) => request<T>(key, "PUT", url, body),
    del: <T>(key: GoogleKey, url: string) => request<T>(key, "DELETE", url),
    upload: <T>(key: GoogleKey, url: string, data: Uint8Array, contentType: string) => request<T>(key, "POST", url, data, { contentType }),
  };
}

export type GoogleClient = ReturnType<typeof googleClient>;

/** Google's error body: { error: { code, message, status, details: [{ reason }] } }. */
function errorDetail(body: unknown): string {
  const e = (body as { error?: { message?: string; status?: string; details?: { reason?: string }[] } | string } | undefined)?.error;
  if (!e) return "";
  if (typeof e === "string") return e;
  const reason = e.details?.find((d) => d.reason)?.reason;
  return [e.message, reason && !e.message?.includes(reason) ? `(${reason})` : ""].filter(Boolean).join(" ");
}

export const isStatus = (e: unknown, ...statuses: number[]) => e instanceof ProviderApiError && statuses.includes(e.status);

/** PROJECT of a user-made service account, name@PROJECT.iam.gserviceaccount.com (string ops: no regex backtracking on input). */
function projectOfServiceAccount(email: string): string | undefined {
  const suffix = ".iam.gserviceaccount.com";
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (!email.includes("@") || !domain.endsWith(suffix)) return undefined;
  const project = domain.slice(0, -suffix.length);
  return project && !project.includes(".") ? project : undefined;
}

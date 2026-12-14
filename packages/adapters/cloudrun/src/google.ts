import { createSign } from "node:crypto";
import { ProviderApiError, type FetchLike } from "@freeweave/core";

/**
 * Service-account key auth and a small REST client for Google APIs, with node:crypto only (no Google SDK).
 * The token FreeWeave keeps is the whole JSON key file; it is exchanged for a one-hour OAuth access token
 * (RFC 7523 JWT bearer grant, https://developers.google.com/identity/protocols/oauth2/service-account#httprest).
 */

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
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

/** Parse the key file `keys add cloudrun --token-stdin` was given. Never echoes the key. */
export function parseKey(token: string): ServiceAccountKey {
  let key: Partial<ServiceAccountKey>;
  try {
    key = JSON.parse(token) as Partial<ServiceAccountKey>;
  } catch {
    throw new Error(
      "The Cloud Run token is a service-account JSON key file: `freeweave keys add cloudrun --token-stdin < key.json` (IAM & Admin → Service Accounts → Keys → Add key → JSON).",
    );
  }
  if (key.type !== "service_account" || !key.private_key || !key.client_email || !key.project_id) {
    throw new Error("That JSON is not a service-account key (it needs type: service_account, project_id, client_email and private_key).");
  }
  return key as ServiceAccountKey;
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
}

export type Body = unknown;

/** One authenticated client per key; access tokens are cached until five minutes before they expire. */
export function googleClient(options: GoogleOptions) {
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const now = options.now ?? (() => new Date());
  const cache = new Map<string, CachedToken>();

  async function accessToken(key: ServiceAccountKey): Promise<string> {
    const id = `${key.client_email}#${key.private_key_id}`;
    const hit = cache.get(id);
    if (hit && hit.expiresAt > now().getTime() + 300_000) return hit.token;
    const assertion = signAssertion(key, Math.floor(now().getTime() / 1000));
    const res = await fetchImpl(key.token_uri ?? TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    });
    const data = (await res.json().catch(() => undefined)) as { access_token?: string; expires_in?: number; error?: string; error_description?: string } | undefined;
    if (!res.ok || !data?.access_token) {
      const detail = data?.error_description ?? data?.error ?? "";
      throw new ProviderApiError(PROVIDER, res.status, `${detail}${detail ? ". " : ""}The service-account key was refused: it may have been deleted or disabled; create a new JSON key.`);
    }
    cache.set(id, { token: data.access_token, expiresAt: now().getTime() + (data.expires_in ?? 3600) * 1000 });
    return data.access_token;
  }

  /** JSON request to a Google API. `raw` sends bytes as they are (object uploads). */
  async function request<T>(key: ServiceAccountKey, method: string, url: string, body?: Body, raw?: { contentType: string }): Promise<T> {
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
    get: <T>(key: ServiceAccountKey, url: string) => request<T>(key, "GET", url),
    post: <T>(key: ServiceAccountKey, url: string, body: Body = {}) => request<T>(key, "POST", url, body),
    patch: <T>(key: ServiceAccountKey, url: string, body: Body) => request<T>(key, "PATCH", url, body),
    put: <T>(key: ServiceAccountKey, url: string, body: Body) => request<T>(key, "PUT", url, body),
    del: <T>(key: ServiceAccountKey, url: string) => request<T>(key, "DELETE", url),
    upload: <T>(key: ServiceAccountKey, url: string, data: Uint8Array, contentType: string) => request<T>(key, "POST", url, data, { contentType }),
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

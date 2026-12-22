/** Tiny fetch abstraction shared by adapters. Inject a fake in tests. */

export interface HttpResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  headers?: { get(name: string): string | null };
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string | FormData | Uint8Array },
) => Promise<HttpResponse>;

export class ProviderApiError extends Error {
  constructor(
    readonly provider: string,
    readonly status: number,
    readonly detail: string,
  ) {
    super(`${provider} API error (${status})${detail ? `: ${detail}` : ""}`);
    this.name = "ProviderApiError";
  }
}

/** Pull a human message out of common error body shapes. Never echoes request headers. */
function errorDetail(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const b = body as Record<string, unknown>;
  for (const k of ["message", "error_description", "msg", "detail"]) if (typeof b[k] === "string") return b[k] as string;
  if (b.error && typeof b.error === "object" && typeof (b.error as Record<string, unknown>).message === "string") {
    return (b.error as Record<string, string>).message!;
  }
  if (typeof b.error === "string") return b.error;
  return "";
}

export interface JsonClientOptions {
  provider: string;
  baseUrl: string;
  token: string;
  /** "bearer" (default) sends `Bearer <token>`; "basic" sends `user:password` as HTTP Basic; "none" omits Authorization. */
  auth?: "bearer" | "basic" | "none";
  /** Extra headers, or replacements for Accept and Content-Type (e.g. a versioned media type). */
  headers?: Record<string, string>;
  fetch?: FetchLike;
}

/** JSON client with a bearer token (or HTTP Basic). Throws ProviderApiError on non-2xx. */
export function jsonClient(opts: JsonClientOptions) {
  const fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const headers: Record<string, string> = {
    ...(opts.auth === "none" ? {} : { Authorization: opts.auth === "basic" ? `Basic ${base64(opts.token)}` : `Bearer ${opts.token}` }),
    Accept: "application/json",
    "Content-Type": "application/json",
    ...opts.headers,
  };

  async function request<T>(method: string, path: string, body?: unknown): Promise<{ data: T; header(name: string): string | null }> {
    const res = await fetchImpl(`${opts.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => undefined);
    if (!res.ok) throw new ProviderApiError(opts.provider, res.status, errorDetail(data));
    return { data: data as T, header: (name) => res.headers?.get(name) ?? null };
  }

  return {
    get: <T>(path: string) => request<T>("GET", path),
    post: <T>(path: string, body: unknown) => request<T>("POST", path, body),
    put: <T>(path: string, body: unknown) => request<T>("PUT", path, body),
    patch: <T>(path: string, body: unknown) => request<T>("PATCH", path, body),
    del: <T>(path: string) => request<T>("DELETE", path),
  };
}

/** UTF-8 → base64, with no Node-only APIs. */
export function base64(s: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin);
}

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
  for (const k of ["message", "error_description", "msg"]) if (typeof b[k] === "string") return b[k] as string;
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
  fetch?: FetchLike;
}

/** Bearer-token JSON client. Throws ProviderApiError on non-2xx. */
export function jsonClient(opts: JsonClientOptions) {
  const fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const headers = {
    Authorization: `Bearer ${opts.token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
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
    del: <T>(path: string) => request<T>("DELETE", path),
  };
}

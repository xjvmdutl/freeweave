/** Minimal Cloudflare REST + GraphQL client. Uses fetch; inject one for tests. */

import type { FetchLike } from "@freeweave/core";

export type { FetchLike };

export const API_BASE = "https://api.cloudflare.com/client/v4";

export class CloudflareApiError extends Error {
  constructor(
    readonly status: number,
    readonly details: string[],
  ) {
    super(`Cloudflare API error (${status}): ${details.join("; ") || "unknown error"}`);
    this.name = "CloudflareApiError";
  }
}

interface Envelope<T> {
  success?: boolean;
  errors?: { code?: number; message?: string }[];
  result?: T;
  data?: T;
}

export class CloudflareClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
    private readonly base = API_BASE,
  ) {}

  private headers(json = true): Record<string, string> {
    const h: Record<string, string> = { Authorization: `Bearer ${this.token}`, Accept: "application/json" };
    if (json) h["Content-Type"] = "application/json";
    return h;
  }

  /** REST call with the v4 envelope. FormData bodies are sent as multipart (fetch sets the boundary). */
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const multipart = typeof FormData !== "undefined" && body instanceof FormData;
    const res = await this.fetchImpl(`${this.base}${path}`, {
      method,
      headers: this.headers(!multipart),
      body: body === undefined ? undefined : multipart ? (body as FormData) : JSON.stringify(body),
    });
    const parsed = (await res.json().catch(() => ({}))) as Envelope<T>;
    if (!res.ok || parsed.success === false) {
      throw new CloudflareApiError(res.status, (parsed.errors ?? []).map((e) => `${e.code ?? ""} ${e.message ?? ""}`.trim()));
    }
    return parsed.result as T;
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  put<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("PUT", path, body);
  }

  /** GET every page of a v4 page-paginated list endpoint. */
  async list<T>(path: string, perPage = 50): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= 100; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const batch = await this.get<T[]>(`${path}${sep}page=${page}&per_page=${perPage}`);
      all.push(...batch);
      if (batch.length < perPage) break;
    }
    return all;
  }

  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await this.fetchImpl(`${this.base}/graphql`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ query, variables }),
    });
    const body = (await res.json()) as Envelope<T> & { errors?: { message?: string }[] | null };
    if (!res.ok || (body.errors && body.errors.length > 0)) {
      throw new CloudflareApiError(res.status, (body.errors ?? []).map((e) => e.message ?? ""));
    }
    return body.data as T;
  }
}

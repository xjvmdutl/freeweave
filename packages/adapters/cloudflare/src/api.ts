/** Minimal Cloudflare REST + GraphQL client. Uses fetch; inject one for tests. */

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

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

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    };
  }

  async get<T>(path: string): Promise<T> {
    const res = await this.fetchImpl(`${this.base}${path}`, { method: "GET", headers: this.headers() });
    const body = (await res.json()) as Envelope<T>;
    if (!res.ok || body.success === false) {
      throw new CloudflareApiError(res.status, (body.errors ?? []).map((e) => `${e.code ?? ""} ${e.message ?? ""}`.trim()));
    }
    return body.result as T;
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

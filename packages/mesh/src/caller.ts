import { HEADER, signatureHeader } from "./protocol.js";

/** What FreeWeave injects into a backend that calls internal backends, as FREEWEAVE_MESH. */
export interface CallerConfig {
  caller: string;
  /** component name → its URL and this caller's key for it. */
  peers: Record<string, { url: string; key: string }>;
}

type EnvLike = Readonly<Record<string, unknown>>;

export function callerConfigFromEnv(env: EnvLike | undefined): CallerConfig | null {
  const raw = env?.FREEWEAVE_MESH;
  if (typeof raw !== "string" || !raw) return null;
  try {
    const v = JSON.parse(raw) as CallerConfig;
    if (typeof v.caller !== "string" || typeof v.peers !== "object" || v.peers === null) return null;
    return v;
  } catch {
    return null;
  }
}

/**
 * Where a request goes and with which key: `http://api/users` → the `api` peer's URL;
 * a URL on a peer's origin → that peer; anything else → no peer (sent unsigned).
 */
export function resolvePeer(cfg: CallerConfig, url: URL): { url: URL; key: string } | null {
  const byName = cfg.peers[url.hostname];
  if (byName && !url.hostname.includes(".") && !url.port) {
    const base = new URL(byName.url);
    return { url: new URL(url.pathname + url.search, base.origin), key: byName.key };
  }
  for (const p of Object.values(cfg.peers)) {
    if (new URL(p.url).origin === url.origin) return { url, key: p.key };
  }
  return null;
}

/** Add the signature header to a request bound for `url`. */
export async function signRequest(request: Request, caller: string, key: string, now = Date.now()): Promise<Request> {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.delete(HEADER);
  headers.set(
    HEADER,
    await signatureHeader(key, {
      caller,
      ts: Math.floor(now / 1000),
      method: request.method,
      host: url.host,
      target: url.pathname + url.search,
      headers: [],
    }),
  );
  return new Request(request, { headers });
}

/**
 * fetch that reaches peers by component name and signs calls to them.
 * `env` holds FREEWEAVE_MESH (a Worker's `env`); defaults to process.env. Without it, plain fetch.
 */
export function createMeshFetch(env?: EnvLike, baseFetch: typeof fetch = (...a) => fetch(...a)): typeof fetch {
  const cfg = callerConfigFromEnv(env ?? (typeof process === "undefined" ? undefined : process.env));
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (!cfg) return baseFetch(request);
    const peer = resolvePeer(cfg, new URL(request.url));
    if (!peer) return baseFetch(request);
    const target = peer.url.href === request.url ? request : new Request(peer.url, request);
    return baseFetch(await signRequest(target, cfg.caller, peer.key));
  }) as typeof fetch;
}

let defaultFetch: typeof fetch | undefined;

/** `meshFetch("http://api/users/42")`, configured from process.env. On Workers use createMeshFetch(env). */
export const meshFetch: typeof fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  (defaultFetch ??= createMeshFetch())(input, init)) as typeof fetch;

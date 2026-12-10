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
export function resolvePeer(cfg: CallerConfig, url: URL): { name: string; url: URL; key: string } | null {
  // URL lower-cases the hostname, so http://Api/ arrives as "api"; names that differ only in case are ambiguous.
  const named = Object.keys(cfg.peers).filter((n) => n.toLowerCase() === url.hostname);
  const name = named.includes(url.hostname) ? url.hostname : named.length === 1 ? named[0]! : undefined;
  const byName = name === undefined ? undefined : cfg.peers[name];
  if (name !== undefined && byName && !url.hostname.includes(".") && !url.port) {
    const base = new URL(byName.url);
    return { name, url: new URL(url.pathname + url.search, base.origin), key: byName.key };
  }
  for (const [name, p] of Object.entries(cfg.peers)) {
    if (new URL(p.url).origin === url.origin) return { name, url, key: p.key };
  }
  return null;
}

/**
 * On Cloudflare a Worker reaches another Worker of the stack through a service binding named after the
 * component (`api` → env.API), because fetching its workers.dev URL from the same account fails (1042).
 */
function serviceBinding(env: EnvLike | undefined, name: string): { fetch: typeof fetch } | null {
  const b = env?.[name.toUpperCase().replace(/[^A-Z0-9]/g, "_")] as { fetch?: unknown } | undefined;
  return b && typeof b === "object" && typeof b.fetch === "function" ? (b as { fetch: typeof fetch }) : null;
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
  const source = env ?? (typeof process === "undefined" ? undefined : process.env);
  const cfg = callerConfigFromEnv(source);
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (!cfg) return baseFetch(request);
    const peer = resolvePeer(cfg, new URL(request.url));
    if (!peer) return baseFetch(request);
    const target = peer.url.href === request.url ? request : new Request(peer.url, request);
    const signed = await signRequest(target, cfg.caller, peer.key);
    const service = serviceBinding(source, peer.name);
    return service ? service.fetch(signed) : baseFetch(signed);
  }) as typeof fetch;
}

let defaultFetch: typeof fetch | undefined;

/** `meshFetch("http://api/users/42")`, configured from process.env. On Workers use createMeshFetch(env). */
export const meshFetch: typeof fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  (defaultFetch ??= createMeshFetch())(input, init)) as typeof fetch;

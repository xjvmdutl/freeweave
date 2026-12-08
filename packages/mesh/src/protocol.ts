/**
 * The v1 request signature shared by every caller and receiver (see docs/guide/mesh.md).
 * Uses only WebCrypto, so it runs the same on Node 20+, Cloudflare Workers and Deno.
 */

export const HEADER = "x-freeweave-mesh";
/** Answered by the receiver's middleware itself, so `freeweave` can prove the mesh is installed. */
export const PROBE_PATH = "/__freeweave/mesh";
/** A signature older or newer than this many seconds is rejected. */
export const WINDOW_SECONDS = 60;

const NAME = /^[A-Za-z0-9_-]+$/;
const HEADER_NAME = /^[a-z0-9-]+$/;
const B64URL = /^[A-Za-z0-9_-]+$/;

export interface SignatureInput {
  caller: string;
  /** Unix seconds. */
  ts: number;
  method: string;
  /** Host the request is sent to (`api-x.onrender.com`, with a port only if it isn't the default). */
  host: string;
  /** Path and query exactly as sent: `/users/42?x=1`. */
  target: string;
  /** Lower-case names of the headers covered, in order, and their values ("" when absent). */
  headers: readonly (readonly [string, string])[];
}

/** "API.example:443" → "api.example". */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/:(443|80)$/, "");
}

/** The exact bytes that get signed. */
export function canonical(s: SignatureInput): string {
  return ["v1", s.caller, String(s.ts), s.method.toUpperCase(), normalizeHost(s.host), s.target, ...s.headers.map(([, v]) => v)].join("\n");
}

const enc = new TextEncoder();

export function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const keyCache = new Map<string, Promise<CryptoKey>>();

/** Import a base64url key once per process (or Worker isolate). */
export function hmacKey(key: string): Promise<CryptoKey> {
  let k = keyCache.get(key);
  if (!k) {
    k = crypto.subtle.importKey("raw", fromBase64Url(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    keyCache.set(key, k);
  }
  return k;
}

/** The value of the `X-FreeWeave-Mesh` header for one request. */
export async function signatureHeader(key: string, s: SignatureInput): Promise<string> {
  if (!NAME.test(s.caller)) throw new Error(`mesh: invalid caller name "${s.caller}"`);
  for (const [name] of s.headers) if (!HEADER_NAME.test(name)) throw new Error(`mesh: invalid header name "${name}"`);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(key), enc.encode(canonical(s))));
  const h = s.headers.length ? `;h=${s.headers.map(([n]) => n).join(",")}` : "";
  return `v1;caller=${s.caller};ts=${s.ts}${h};sig=${toBase64Url(sig)}`;
}

export interface ParsedHeader {
  caller: string;
  ts: number;
  headers: string[];
  sig: Uint8Array<ArrayBuffer>;
}

/** Parse a header value strictly; null when it isn't a well-formed v1 signature. */
export function parseHeader(value: string | null | undefined): ParsedHeader | null {
  if (!value) return null;
  const [version, ...parts] = value.split(";");
  if (version !== "v1") return null;
  const fields = new Map<string, string>();
  for (const p of parts) {
    const i = p.indexOf("=");
    if (i <= 0) return null;
    const k = p.slice(0, i);
    if (fields.has(k)) return null;
    fields.set(k, p.slice(i + 1));
  }
  const caller = fields.get("caller");
  const ts = fields.get("ts");
  const sig = fields.get("sig");
  const h = fields.get("h");
  if (!caller || !NAME.test(caller) || !ts || !/^\d{1,12}$/.test(ts) || !sig || !B64URL.test(sig)) return null;
  const headers = h === undefined ? [] : h.split(",");
  if (headers.some((n) => !HEADER_NAME.test(n))) return null;
  for (const k of fields.keys()) if (!["caller", "ts", "sig", "h"].includes(k)) return null;
  return { caller, ts: Number(ts), headers, sig: fromBase64Url(sig) };
}

/** Constant-time check of a parsed signature against one key (WebCrypto's HMAC verify). */
export async function verifySignature(key: string, parsed: ParsedHeader, s: Omit<SignatureInput, "caller" | "ts">): Promise<boolean> {
  const data = enc.encode(canonical({ ...s, caller: parsed.caller, ts: parsed.ts }));
  return crypto.subtle.verify("HMAC", await hmacKey(key), parsed.sig, data);
}

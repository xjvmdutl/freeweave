import type { Credential, ProviderAdapter } from "@freeweave/core";

/**
 * The Google Cloud kill switch: a Cloudflare Worker that receives budget notifications (Pub/Sub push) and unlinks
 * the project's billing account once the month's cost reaches the budget. Same API call as Google's own example
 * (https://cloud.google.com/billing/docs/how-to/disable-billing-with-notifications), run on Cloudflare's free plan
 * so it doesn't use the free tier it protects.
 *
 * env: GCP_SA_KEY (secret: freeweave-guard's JSON key, which may only change the billing link), PUSH_SA (the
 * account Pub/Sub signs pushes as; any other caller gets 403), GCP_PROJECT, and optional KILL_AT (an amount in the
 * budget's currency; default: the budget itself).
 *
 * Kept free of template literals so it can live in this string.
 */
export const KILL_SWITCH_SOURCE = String.raw`const BILLING = "https://cloudbilling.googleapis.com/v1";
const SCOPE = "https://www.googleapis.com/auth/cloud-billing";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return text("ok");
    if (request.method !== "POST") return text("not found", 404);
    const jwt = (request.headers.get("authorization") || "").replace(/^Bearer /, "");
    if (!(await verifyPush(jwt, [url.origin, url.origin + "/"], env.PUSH_SA))) return text("forbidden", 403);

    let note;
    try {
      const body = await request.json();
      note = JSON.parse(atob((body && body.message && body.message.data) || ""));
    } catch {
      // Not a budget notification: acknowledge it so Pub/Sub doesn't send it again.
      return text("ignored: not a budget notification");
    }
    const cost = Number(note.costAmount);
    const killAt = env.KILL_AT ? Number(env.KILL_AT) : Number(note.budgetAmount);
    if (!Number.isFinite(cost) || !Number.isFinite(killAt)) return text("ignored: no costAmount or budgetAmount");
    if (cost < killAt) return text("ok: cost " + cost + " < " + killAt + " " + (note.currencyCode || ""));

    try {
      const token = await accessToken(JSON.parse(env.GCP_SA_KEY));
      const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
      const info = BILLING + "/projects/" + env.GCP_PROJECT + "/billingInfo";
      // If the read fails, assume billing is on and cut it (as Google's example does): never read an error as "off".
      const got = await fetch(info, { headers });
      const current = got.ok ? await got.json() : null;
      if (current && current.billingEnabled === false) return text("billing already disabled");
      const res = await fetch(info, { method: "PUT", headers, body: JSON.stringify({ billingAccountName: "" }) });
      const out = await res.text();
      // A 5xx makes Pub/Sub retry.
      if (!res.ok) return text("disable failed " + res.status + ": " + out, 502);
      console.log("billing disabled for " + env.GCP_PROJECT + " at cost " + cost);
      return text("billing disabled for " + env.GCP_PROJECT + " (cost " + cost + " >= " + killAt + ")");
    } catch (e) {
      return text("error: " + e, 500);
    }
  },
};

function text(body, status) {
  return new Response(body, { status: status || 200, headers: { "content-type": "text/plain; charset=utf-8" } });
}

function fromB64url(s) {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

// The Google-signed OIDC token Pub/Sub sends: signature (Google's JWKS), issuer, audience, expiry, account.
async function verifyPush(jwt, audiences, pushSa) {
  try {
    if (!pushSa) return false;
    const [h, p, sig] = jwt.split(".");
    if (!sig) return false;
    const header = JSON.parse(new TextDecoder().decode(fromB64url(h)));
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(p)));
    const now = Math.floor(Date.now() / 1000);
    if (!["https://accounts.google.com", "accounts.google.com"].includes(claims.iss)) return false;
    if (!audiences.includes(claims.aud) || claims.exp < now || claims.email !== pushSa || claims.email_verified !== true) return false;
    const { keys } = await fetch("https://www.googleapis.com/oauth2/v3/certs").then((r) => r.json());
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk || header.alg !== "RS256") return false;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromB64url(sig), new TextEncoder().encode(h + "." + p));
  } catch {
    return false;
  }
}

function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function accessToken(key) {
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const aud = key.token_uri || "https://oauth2.googleapis.com/token";
  const header = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64url(enc.encode(JSON.stringify({ iss: key.client_email, scope: SCOPE, aud, iat: now, exp: now + 3600 })));
  const pem = key.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const k = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", k, enc.encode(header + "." + claims));
  const res = await fetch(aud, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: header + "." + claims + "." + b64url(sig) }),
  });
  const data = await res.json();
  if (!data.access_token) throw new Error("token exchange failed: " + res.status);
  return data.access_token;
}
`;

/** Worker name on the user's Cloudflare account. */
export const KILL_SWITCH_WORKER = "freeweave-gcp-guard";

/** Deploy (or update) the kill switch as a Worker with the Cloudflare adapter; returns its https URL. */
export async function deployKillSwitchOnCloudflare(
  cloudflare: ProviderAdapter,
  cred: Credential,
  env: Record<string, string>,
  secretKeys: string[],
  log: (s: string) => void,
): Promise<{ url: string; resourceId: string }> {
  const code = new TextEncoder().encode(KILL_SWITCH_SOURCE);
  const result = await cloudflare.deploy(
    {
      project: "freeweave",
      component: "gcp-guard",
      spec: {
        layer: "backend",
        runtime: "node-edge",
        main: "killswitch.js",
        bundle: false,
        hyperdrive: false,
        consumes: [],
        durableObjects: [],
        ingress: "public",
        publicPaths: [],
        schedules: [],
        env: {},
      } as never,
      resourceName: KILL_SWITCH_WORKER,
      env,
      secretEnvKeys: secretKeys,
      dependencies: [],
      baseDir: ".",
      readFile: async () => code,
      listFiles: async () => [],
      log,
    },
    cred,
  );
  const url = result.outputs.url;
  if (!url?.startsWith("https://")) throw new Error("The Cloudflare adapter returned no https URL for the kill switch.");
  return { url, resourceId: result.resourceId };
}

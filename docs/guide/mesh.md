# Private wiring (mesh)

::: tip Node, Workers, Python, and Java
Private wiring supports Node, Express, Hono, and Cloudflare Workers (`@freeweave/mesh`), **automatic Worker wrapping**
when `bundle: true`, **Python** (`packages/mesh/python/` for FastAPI, Flask, Django), **Java / Spring Boot**
(`packages/mesh/java/` Jakarta Servlet filter + `HttpClient` signer), and **zero-downtime key rotation**
(`freeweave mesh rotate`). Install the JS/TS package with `npm i @freeweave/mesh`.
:::

Free tiers give every service a public URL, and providers share no private network. FreeWeave can't make the
network private, but it can make the wiring behave like one: **only the components wired to a backend in
`stack.yaml` can call it**, and they reach it by name. Every request is checked by who sent it, not by where it
came from (zero trust).

The graph's edges become the network policy. An edge in `stack.yaml` gives the caller a key; no edge, no key.

## What it protects, and what it doesn't

| Threat | Protected? |
| --- | --- |
| Someone on the internet calls a backend's public URL (`*.onrender.com`, `*.workers.dev`) directly, skipping the frontend | **Yes**: no signature, no access (in `enforce`) |
| Someone calls a path the frontend doesn't expose (`/admin` when only `/api` is proxied) | **Yes**: the proxy only signs paths under its prefixes |
| A component calls a backend it isn't wired to | **Yes**: it has no key for that edge |
| A compromised component impersonates another caller | **Yes**: keys are per edge, and a key only works against its own receiver |
| Someone goes *through* the frontend proxy | No: that is the front door. The app's own user auth still applies |
| A compromised component misuses the edges it does have | No: it holds those keys legitimately |
| Unsigned requests burning free-tier quota or waking a sleeping Render instance | No: the request still reaches the service before it is rejected |
| Database access | Unchanged: the password plus TLS (see below) |

The mesh is service identity, not user authentication. The proxy forwards cookies and `Authorization` untouched;
the app still decides who the user is.

## Configuration

```yaml
mesh:
  mode: report          # report (default): let unsigned requests through and log them; enforce: answer 401

components:
  web:
    layer: frontend
    dist: ./web/dist
    proxy: { "/api": "${api.url}" }   # web → api: the proxy Worker signs
  worker:
    layer: backend
    runtime: node-edge
    main: ./worker/src/index.ts
    env: { API_URL: "${api.url}" }    # worker → api: meshFetch signs
  api:
    layer: backend
    runtime: node
    ingress: internal                  # only wired components may call it (default: public)
    publicPaths: ["/health", "/webhooks/*"]
    env: { DATABASE_URL: "${db.url}" }
  db: { layer: database, engine: postgres }
```

- `ingress: internal` applies to backends. Databases, storage and queues are reached with their own credentials.
- `publicPaths` stay open to anyone: health checks, and third-party webhooks that carry their own signature
  (Stripe, GitHub). An entry is an exact path, or a prefix when it ends in `/*`. It is matched against the path as
  the app's router sees it (after decoding and removing `.` and `..`), so `/health/../admin` is not public.
- `mesh.mode` is one switch for the stack. Start with `report`, read the logs, then switch to `enforce`. Switching
  changes the receivers' env, so the next `up` redeploys them.

## Keys

**One master key per project, one derived key per edge.**

- The first `up` with an internal backend creates a random 256-bit *master key* and keeps it in the OS keychain
  (`master:<project>`). It never leaves the machine, except to CI when you export it (see [Secrets](./secrets.md)).
- Each edge's key is derived, not stored:
  `key = HKDF-SHA256(master, salt = "freeweave-mesh", info = "v1|<project>|<caller>|<callee>|<epoch>")`.
- `epoch` starts at 1 and lives in `.freeweave/state.json` (it isn't secret). Rotating an edge bumps it.

Why derive instead of storing a random key per edge:
- Only one secret has to travel to CI or a second machine, instead of one per edge.
- Adding an edge needs no new secret, and the same `stack.yaml` always gives the same keys, so `up` never rotates by
  accident and never redeploys for no reason.
- A compromised service still learns only its own edges' keys: HKDF can't be run backwards to the master.

## Injection

All of these are secret env (secret bindings on Cloudflare): never printed, never in `state.json` or the graph.

| Who | Gets | Contents |
| --- | --- | --- |
| Receiver (`ingress: internal`) | `FREEWEAVE_MESH_KEYS` | `{"web": ["<key>"], "worker": ["<key>"]}`: a list per caller, so rotation can hold two |
| | `FREEWEAVE_MESH_MODE` | `report` or `enforce` (plain) |
| | `FREEWEAVE_MESH_PUBLIC_PATHS` | `["/health", "/webhooks/*"]` (plain) |
| Backend caller | `FREEWEAVE_MESH` | `{"caller": "worker", "peers": {"api": {"url": "https://api-…", "key": "<key>"}}}` |
| Frontend caller | `FREEWEAVE_MESH_PROXY` (secret binding on its proxy Worker) | the keys for the backends its `proxy` points at |

A new edge changes the receiver's key list and the caller's env, so `up` redeploys exactly those two. The
receiver is deployed first (deploy order follows the wiring, and `up` waits until a Render deploy is live), so a
caller never signs with a key its receiver doesn't know yet.

Turning the mesh on redeploys every component on an internal edge once.

## Calling by name

`meshFetch` resolves a peer by component name, so code can use the names from `stack.yaml` the way it would on
an internal network:

```ts
import { meshFetch } from "@freeweave/mesh";
const res = await meshFetch("http://api/users/42");   // → https://api-xxxx.onrender.com/users/42, signed
```

A full URL whose origin matches a peer is signed too, so code that reads `API_URL` keeps working. Anything else is
sent unsigned, as plain `fetch`.

## Signature (v1)

The caller adds one header:

```
X-FreeWeave-Mesh: v1;caller=web;ts=1765180800;h=x-freeweave-client-ip;sig=<base64url>
```

`sig` is HMAC-SHA256 with the edge's key over these lines, joined with `\n`:

```
v1
<caller>
<ts>                      unix seconds
<METHOD>                  upper case
<host>                    lower case, no default port
<path?query>              exactly as sent, not re-encoded
<value of each header in h, in that order; empty when absent>
```

- **Host** binds a signature to one receiver URL.
- **Signed headers** let the receiver trust `X-FreeWeave-Client-IP` from the proxy, so it can rate-limit by the real
  client IP. `X-Forwarded-*` are not signed: a load balancer in front of the backend may append to or replace them,
  which would break the signature. Unsigned forwarding headers can't be trusted, as before.
- **The body is not signed in v1.** TLS protects it in transit, and signing it means buffering streams, which
  costs CPU time on Workers' free plan. The risk is a leaked header: whoever reads it can send *any* body to the
  same method and path until the window closes. So the window is short (60 s), the helpers never log the header,
  and tracing must not record it. `bh=` (a body hash, for bodies the caller has whole) is reserved for v2.
- **No nonce in v1.** A replay cache doesn't work across Worker isolates or restarts. Within 60 s a captured
  request can be repeated; requests that must not repeat need their own idempotency key.

The repository carries test vectors (`packages/mesh/spec/mesh-v1.json`) that every helper (Node, Python, Java) is tested
against, so callers and receivers in different languages agree byte for byte.

## Checking

The receiver's middleware, in order:

1. `FREEWEAVE_MESH_MODE` unset → off (local development: the app runs as before).
2. Path in `publicPaths` → pass.
3. `/__freeweave/mesh` → answered by the middleware itself, never by the app (see *Proving it works*).
4. No header, bad format, unknown caller, `|now − ts| > 60`, or no key in the caller's list matches (constant-time
   compare) → in `report`, log one line (method, path without the query, caller, reason) and pass; in `enforce`,
   401 with no detail.
5. Otherwise pass, with the caller's name available to the app (`req.freeweaveCaller`).

The mode is `enforce` but the key list is missing or unreadable → every request gets 401. It fails closed.

## Using the helpers

### Node & Cloudflare Workers (`@freeweave/mesh`)

For bundled Cloudflare Workers (`bundle: true`, the default), FreeWeave **automatically wraps** the entrypoint during
`freeweave up` whenever the Worker is an internal receiver or calls an internal backend — verifying incoming
`X-FreeWeave-Mesh` headers before user code runs, and signing outgoing `fetch("http://api/...")` / peer URL calls
(routing through Cloudflare service bindings automatically). Named exports such as Durable Object classes are
preserved. Set `meshWrap: false` on a backend in `stack.yaml` if you prefer to wire `@freeweave/mesh` manually:

```ts
// Receiver (Express, Connect, node:http): first, before body parsers and routes
import { freeweaveMesh } from "@freeweave/mesh";
app.use(freeweaveMesh());                 // req.freeweaveCaller is the verified caller

// Receiver (Hono)
import { honoMesh } from "@freeweave/mesh";
app.use(honoMesh());

// Receiver (a Worker, when bundle: false or meshWrap: false)
import { withMesh } from "@freeweave/mesh";
export default { fetch: withMesh(async (request, env, ctx) => new Response("ok")) };

// Caller (Node): reads FREEWEAVE_MESH from process.env
import { meshFetch } from "@freeweave/mesh";
await meshFetch("http://api/users/42");

// Caller (a Worker, when bundle: false or meshWrap: false): its env holds FREEWEAVE_MESH
import { createMeshFetch } from "@freeweave/mesh";
const res = await createMeshFetch(env)("http://api/users/42");
```

### Python (`packages/mesh/python/`, zero dependencies)

Install `pip install ./packages/mesh/python` or copy `freeweave_mesh/` into your repo (Python 3.9+ stdlib only):

```python
# FastAPI / Starlette (ASGI)
from freeweave_mesh import MeshASGIMiddleware
app.add_middleware(MeshASGIMiddleware)

# Flask (WSGI)
from freeweave_mesh import MeshWSGIMiddleware
app.wsgi_app = MeshWSGIMiddleware(app.wsgi_app)

# Django (first in MIDDLEWARE): "freeweave_mesh.FreeWeaveMeshDjangoMiddleware"

# Caller (urllib, or sign_headers() for requests / httpx)
from freeweave_mesh import mesh_fetch, sign_headers
with mesh_fetch("http://api/users/42") as res:
    data = res.read()
url, headers = sign_headers("POST", "http://api/orders", {"Content-Type": "application/json"})
```

### Java / Spring Boot (`packages/mesh/java/`, zero dependencies)

Copy `FreeWeaveMesh.java` and `FreeWeaveMeshFilter.java` into your Spring Boot 3 project and register the Jakarta
Servlet filter at `Ordered.HIGHEST_PRECEDENCE` via `FilterRegistrationBean`. Verified callers are stored on
`request.getAttribute("freeweaveCaller")`. Outgoing `java.net.http.HttpRequest.Builder` calls can be signed with
`FreeWeaveMesh.signRequest(...)`.

Without FreeWeave's env (running locally) every receiver lets requests through and caller helpers send plain unsigned requests.

## Who signs, who checks

| Where | Signing (caller) | Checking (receiver) |
| --- | --- | --- |
| Cloudflare frontend `proxy` | Automatic: the proxy Worker FreeWeave writes. It drops any `X-FreeWeave-Mesh` from the browser and sets `X-FreeWeave-Client-IP` (signed) and `X-Forwarded-For` from Cloudflare's client IP | — |
| Cloudflare Worker → Cloudflare Worker | Automatic (`bundle: true`): wrapped `fetch` signs and routes via service binding (avoids error 1042) | Automatic (`bundle: true`), or `withMesh()` |
| Cloudflare Worker backend, other targets | Automatic (`bundle: true`): `up` wraps `fetch`, `queue`, and `scheduled` | Automatic (`bundle: true`): `up` wraps `fetch` |
| Render / Docker, Node | `meshFetch()` from `@freeweave/mesh` | `freeweaveMesh()` for Express, Hono or a plain `Request` |
| Render / Docker, Python | `freeweave_mesh` (`mesh_fetch`, `sign_headers`) | `freeweave_mesh` (FastAPI/ASGI, Flask/WSGI, Django) |
| Render / Docker, Java | `FreeWeaveMesh.signRequest()` (`HttpClient`) | `FreeWeaveMeshFilter` (Spring Boot / Jakarta Servlet) |
| Vercel or Netlify frontend `proxy` | Not possible: their rewrites can't add a secret header | — |
| Browser code | Never: anything in the browser is public | — |

Code FreeWeave writes or bundles is signed and checked for you. A backend that a provider builds from your
repository needs the helper, because free tiers have no sidecar to put in front of it and its public URL can't be
turned off.

## Checks before deploying

`up` stops before touching anything when:

- a frontend on **Vercel** or **Netlify** proxies to an internal backend (it can't sign);
- a **frontend's env** references an internal backend's URL: the browser would call it directly and couldn't sign.
  The fix is `proxy` (one origin, no CORS);
- an internal backend's **caller is on a runtime with no helper yet** (a Java caller, say), in `enforce`.

In `report` these are warnings, so you can turn the mesh on before fixing everything. A frontend on Vercel or Netlify
then deploys and its calls go unsigned.

## Proving it works

The mesh must not give a false sense of security: an `ingress: internal` backend without the middleware is still
wide open. So:

- After deploying a receiver, `up` calls `/__freeweave/mesh` unsigned (expects 401, or `report` in the body) and
  signed (expects 204). A 404 means the middleware isn't installed: `up` says so and the graph shows the edge as
  unprotected. A sleeping Render service may not answer in time; that is reported as "not verified", not as success.
  A Worker that was just created answers with Cloudflare's 404 page for a few seconds, so `up` asks again (up to six
  times, 5 s apart) before calling an edge open.
- `freeweave mesh status` runs the same probe for every edge, live, and exits 1 if an edge is open or refused.
- `freeweave graph` marks internal backends `🔒 internal`, puts 🔒 on verified edges, 🔓 on `report`, ⚠ on open or
  refused ones and ◌ on edges never probed, and counts verified private links in the header. The marks come from the
  last probe saved in `.freeweave/state.json`.
- `freeweave doctor` mentions a stack that is still in `report`.

## Rotating a key

Deploys take minutes on Render, so a key can't change in one step without 401s in between. Rotation is zero-downtime
and supports both one-shot automation (`--apply`) and manual two-phase control:

```sh
# Automatic zero-downtime rotation (all 3 steps: dual-key deploy → live probe → revoke old key)
freeweave mesh rotate web>api --apply
freeweave mesh rotate --all --apply --yes

# Or manual two-phase workflow:
freeweave mesh rotate web>api          # sets next = epoch + 1 in .freeweave/state.json
freeweave up                           # deploys receiver [new, old], then caller [new]
freeweave mesh rotate web>api --finish # promotes next → current
freeweave up                           # redeploys receiver with [new] only (revokes old key)

# Abort an in-progress rotation:
freeweave mesh rotate web>api --rollback [--apply]
```

With `--apply`, if the live `/__freeweave/mesh` probe fails after Phase 1, rotation stops before revoking the old key so
live traffic is never interrupted. `--env <name>` targets a specific environment's state and master key.

## What it doesn't change

- **Databases.** Callers' outgoing IPs change, so IP allow lists don't fit. The password plus TLS stays the boundary.
- **Latency and egress.** The network is still the internet. The graph's dashed lines and the planner's colocation
  score still matter.
- **Quotas.** A rejected request has still reached the service. Rate limiting at the Cloudflare proxy is the place
  for that, and it becomes possible because all outside traffic now has to come through it.

## Alternatives considered

| Option | Why not |
| --- | --- |
| mTLS | Providers end TLS at their own edge; the app never sees a client certificate on Render or Workers' free plans |
| WireGuard / Tailscale | Needs a daemon in every runtime; impossible on Workers, heavy on free containers, and another account |
| Cloudflare Tunnel or Access in front of the origin | The origin's `*.onrender.com` URL stays public, so it can be skipped |
| Bearer tokens (JWT) | Not bound to a method, path or host: a leaked token works on every route until it expires |
| One key per receiver | The receiver can't tell callers apart, and one caller can't be revoked alone |
| A random key per edge, stored | Every edge's key would have to be copied to CI and to each machine |

## Open questions

- Whether Render's private network reaches free services (it would make Render → Render private too).
- Whether service-binding calls between Workers count against the 100,000 requests a day.
- Body signing (`bh=`) in v2: which helpers can read the raw body without breaking streaming.

## Phases

| Phase | What |
| --- | --- |
| 1 (done) | `mesh`, `ingress`, `publicPaths` and pre-deploy checks; master key and HKDF derived keys; injection; Cloudflare proxy Worker signing; `@freeweave/mesh` for Node/Workers; test vectors |
| 2 (done) | Probe after `up` and `freeweave mesh status`; locks in `graph`; automatic Worker mesh wrapper (`bundle: true`, `meshWrap`); Worker → Worker service bindings; zero-dependency Python helper (`freeweave-mesh`) |
| 3 (done) | Zero-downtime `freeweave mesh rotate` (two-phase & `--apply` / `--finish` / `--rollback`); zero-dependency Java / Spring Boot filter & signer (`FreeWeaveMesh`); shared conformance suite in `packages/mesh/spec/mesh-v1.json` |

See also [Secrets](./secrets.md): the master key lives there, and mesh keys show up in `freeweave secrets list`.

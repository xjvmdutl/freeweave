# stack.yaml

`stack.yaml` describes what your app is made of. It says nothing about providers: placement is the planner's job.

```yaml
project: my-app
usage: personal          # personal | commercial
regionHint: ap-northeast

components:
  web:
    layer: frontend
    dist: ./apps/web/dist
    spa: true
    env:
      VITE_API_URL: ${api.url}
  api:
    layer: backend
    runtime: node-edge
    main: ./apps/api/src/index.ts
    env:
      DATABASE_URL: ${db.url}
  db:
    layer: database
    engine: postgres
    expectedSizeMB: 200
  files:
    layer: storage
    expectedSizeGB: 1

policy:
  warnAt: 0.8
  autoRelocate: none
```

## Top level

| Field | Meaning |
| --- | --- |
| `project` | Name used for every resource: `<project>-<component>` |
| `usage` | `commercial` excludes free plans that are non-commercial or whose terms are unreviewed |
| `regionHint` | Where most users are, e.g. `ap-northeast`, `us-east`, `eu-central` |
| `mesh.mode` | `report` (default) or `enforce`: what an internal backend does with an unsigned call. See [Private wiring](./mesh.md) |
| `policy.warnAt` | Share of a limit at which `status` and `watch` warn (default `0.8`) |
| `policy.autoRelocate` | `none` (default) or `stateless` |
| `policy.weights` | Planner weights: `headroom`, `latency`, `colocation`, `reliability` |

## Components

Every component has a `layer`, optional `env`, an optional `pin` (force a provider) and optional `expectedUsage`
(quota key → amount, e.g. `workerRequests: 20000`).

| Layer | Fields |
| --- | --- |
| `frontend` | `dist` (static build folder), `spa` (serve `index.html` for unknown paths), `proxy` (see below), `domain` (a custom domain, see below), `framework` (informational) |
| `backend` | `runtime` (`node-edge`, `node`, `python` or `docker`), `main` (entry: TS or JS, or a `.py` file for `python`), `bundle` (default `true`: esbuild), `hyperdrive` (default `true`), `consumes` (queue components it receives messages from, see below), `durableObjects` (Cloudflare Durable Object classes the Worker exports, see below), `ingress` (`public` by default, or `internal`: only wired components may call it) and `publicPaths` (with `internal`, paths open to anyone, see [Private wiring](./mesh.md)), `schedules` (HTTP calls on a cron, see below), `domain` (a custom domain, see below), `expectedStartSeconds` (how long the app takes to start, for `plan`'s cold-start and wake-up estimates; default 10); for `docker`: `image` (a prebuilt container image such as `nginx:latest` or `ghcr.io/org/app:1.0`, deployed directly on Cloud Run or Render), or `repo` (https Git URL the provider builds from), `branch`, `path` (directory in the repo), `dockerfile` (default `./Dockerfile`); on Cloud Run, `path` is a local directory next to stack.yaml and no `repo` is needed; for `node` or `python` on Render: `repo`, `branch`, `path`, and optionally `build` and `start` (otherwise taken from package.json's scripts and lockfile, or from requirements.txt / pyproject.toml and the framework, in `path`) |
| `database` | `engine` (`postgres`, `mysql`, `sqlite`, `mongodb` or `redis`), `expectedSizeMB` |
| `storage` | `expectedSizeGB` |
| `queue` | `expectedMessagesPerDay` (each message is about three queue operations: write, read, delete) |
| `observability` | `expectedLogsGBPerMonth`, `expectedTracesGBPerMonth`, `expectedActiveSeries` (see below) |
| `email` | `domain` (optional sender domain, SPF/DKIM records printed on `up`), `from` (optional default From address), `expectedEmailsPerDay`, `expectedEmailsPerMonth` (see below) |

## Wiring with `${component.output}`

An `env` value can reference another component's output, e.g. `${db.url}` or `${api.url}`. Components deploy in
dependency order, and references are resolved just before each deploy. Which outputs exist is listed on each
[adapter page](/adapters/). Secret outputs (connection strings, passwords) come from the keychain and are passed as
secrets; a frontend that would receive one is refused, because a frontend's env is public
(`/__freeweave/env.json` next to its files).

## Background jobs with a `queue`

A `queue` component is a message queue for work that shouldn't hold up a request: emails, webhooks, resizing images.
Cloudflare Queues (Workers Free plan) and Upstash QStash (below) offer it.

```yaml
api:
  layer: backend
  runtime: node-edge
  main: ./api/src/index.ts
  env:
    JOBS_QUEUE: ${jobs.name}   # referencing the queue also binds it: env.JOBS.send({ to, subject })
worker:
  layer: backend
  runtime: node-edge
  main: ./worker/src/index.ts  # exports default { async queue(batch, env) { … } }
  consumes: [jobs]
jobs:
  layer: queue
  expectedMessagesPerDay: 1000
```

- A Worker that references the queue in `env` gets a binding named after it (`jobs` → `env.JOBS`) to `send()` and
  `sendBatch()`.
- A backend listed with `consumes` is attached as the queue's consumer: its `queue()` handler receives the messages
  in batches. It is placed on the queue's provider, and `relocate` won't move it elsewhere. A Worker can consume
  several queues.
- A queue is stateful like a database: `up` creates it once and reuses it, and `relocate` won't move it, since
  messages not yet delivered would be lost.
- A backend on another cloud can reference `${jobs.name}` or `${jobs.id}`, but it has no binding; it would have to
  call Cloudflare's REST API itself.

The free plan keeps a message 24 hours and allows 10,000 operations a day across all queues; the
[Cloudflare page](/adapters/cloudflare) has the details.

### Queues that call a URL: Upstash QStash

On Upstash a queue is a [QStash](https://upstash.com/docs/qstash) queue. QStash doesn't run a consumer: each message
names an HTTPS URL, and QStash POSTs it there, retrying on failure. So any backend, on any cloud, can receive messages,
but nothing uses `consumes` (a queue that a backend `consumes` never lands on Upstash).

```yaml
api:
  layer: backend
  runtime: node
  env:
    QSTASH_URL: ${jobs.url}
    QSTASH_TOKEN: ${jobs.token}
    QSTASH_CURRENT_SIGNING_KEY: ${jobs.currentSigningKey}   # verify that a delivery came from QStash
    QSTASH_NEXT_SIGNING_KEY: ${jobs.nextSigningKey}
jobs:
  layer: queue
  pin: upstash
  expectedMessagesPerDay: 100
```

Send with `@upstash/qstash`: `client.queue({ queueName: "<jobs.name>" }).enqueueJSON({ url, body })`, or POST to
`${jobs.enqueueUrl}<destination URL>` with `Authorization: Bearer <token>`. The free plan allows 1,000 deliveries a
day (each retry counts), 10 queues, and 1 MB a message. Open QStash once in the Upstash console before `up`; `token`
is the account's QStash token, not one limited to the queue.

## Realtime and per-room state with `durableObjects`

A Worker on Cloudflare can export [Durable Object](https://developers.cloudflare.com/durable-objects/) classes: one
object per chat room, game or document, each with its own SQLite storage, that every request and WebSocket for that
room goes to. List the classes on the backend:

```yaml
chat:
  layer: backend
  runtime: node-edge
  main: ./chat-relay/src/index.ts   # export default { fetch } and export class ChatRoom extends DurableObject
  durableObjects:
    - binding: CHAT_ROOM            # env.CHAT_ROOM.idFromName(tripId) → the room's object
      className: ChatRoom
  expectedUsage:
    doRequests: 20000               # per day: calls, WebSocket connects, and incoming messages ÷ 20
```

- Each class is bound as `env.<binding>`. The module must export the class by that name next to its default export.
- The first deploy creates the classes, SQLite-backed (the only kind the Workers Free plan allows). Later deploys
  only add classes that are new. A class removed from `durableObjects` is not deleted, nor its data; keep exporting
  it until you no longer need the data. `down` deletes the Worker together with its classes and everything stored in them.
- Only Cloudflare hosts them, so the backend is placed there, and `relocate` and `watch` won't move it.
- On the free plan: 100,000 requests a day (an incoming WebSocket message is 1/20 of one, outgoing ones are free),
  13,000 GB-s of duration a day, 5 million rows read and 100,000 written a day, 5 GB stored. Use the
  [WebSocket Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
  (`ctx.acceptWebSocket`): an idle room with open sockets isn't billed for duration, while `ws.accept()` is billed the
  whole time a socket is open. FreeWeave doesn't read Durable Object usage from Cloudflare yet; set `expectedUsage`
  (`doRequests`, `doDurationGBs`, `doRowsRead`, `doRowsWritten`, `doStorageGB`) so `plan` counts it.

## Scheduled jobs with `schedules`

A backend that scales to zero stops its in-process timers (Spring's `@Scheduled`, node-cron): nothing runs while no
request comes in. Move each job behind an HTTP endpoint and let the provider call it on a cron:

```yaml
api:
  layer: backend
  runtime: docker
  path: ./backend
  schedules:
    - cron: "*/5 * * * *"              # five-field Unix cron
      path: /internal/scheduled/tick
      timeZone: Asia/Seoul             # default Etc/UTC
      method: POST                     # default POST; or GET
      headers:
        X-Scheduler-Token: ${env.SCHEDULER_SECRET}
      expectedSeconds: 2               # how long one call runs, for plan's estimate (default 1)
  expectedStartSeconds: 66             # how long the app takes to start (default 10)
```

- The endpoint is public like the rest of the backend: check a shared secret header, as above. Header values may use
  `${env.NAME}` (passed as a secret, never printed), not other components' outputs.
- Only providers with a scheduler take a backend with `schedules`; today that is
  [Google Cloud Run](/adapters/cloudrun) (Cloud Scheduler: 3 free jobs per billing account, so at most 3 calls, and
  `plan` counts them as `scheduledJobs`).
- A call can arrive twice or not at all if the service is redeploying: make the job idempotent.
- Every call wakes the backend and is billed like a request. `plan` estimates what the schedules cost a month in
  free-tier units (on Cloud Run, vCPU-seconds and GiB-seconds) from how often each cron runs, `expectedSeconds` and,
  for calls that find it stopped, `expectedStartSeconds`; see [plan](./commands.md#plan).

## Logs, metrics and traces with `observability`

An `observability` component is an OTLP endpoint the other components send their telemetry to. Today only Grafana
Cloud offers it (the Free plan: 10,000 active metric series, 50 GB of logs and 50 GB of traces a month, 14 days kept).

```yaml
api:
  layer: backend
  runtime: node
  main: ./api/src/index.ts
  env:
    OTEL_EXPORTER_OTLP_ENDPOINT: ${obs.otlpUrl}
    OTEL_EXPORTER_OTLP_HEADERS: ${obs.otlpHeaders}   # secret: Authorization=Basic …
    OTEL_SERVICE_NAME: api
obs:
  layer: observability
  expectedLogsGBPerMonth: 2
  expectedTracesGBPerMonth: 1
  expectedActiveSeries: 2000
```

- Any OpenTelemetry SDK reads those two variables; logs, metrics and traces all go to the one endpoint.
- `otlpHeaders` is a secret output, so only backends can take it; a frontend's env is public.
- The stack is stateful: `up` makes it (or its token) once and reuses it, and `relocate` won't move it, since its data
  stays behind.
- The three `expected…` fields are checked against the monthly allowances before anything is placed.

The [Grafana Cloud page](/adapters/grafana) has the token scopes and what `status` reads.

## Transactional email with `email`

An `email` component provisions an HTTPS email API (Resend or Brevo), avoiding the outbound SMTP port blocks common on free container hosts such as Render.

```yaml
mail:
  layer: email
  domain: mail.example.com      # optional sender domain (SPF/DKIM/DMARC DNS records printed on up)
  expectedEmailsPerDay: 50
api:
  layer: backend
  runtime: node
  env:
    MAIL_API_KEY: ${mail.apiKey}   # secret: stored in OS keychain only
    MAIL_FROM: ${mail.from}
```

- [Resend](/adapters/resend) offers 3,000 emails/month, 100/day and 3 verified domains (no card) and mints a domain-scoped `sending_access` API key.
- [Brevo](/adapters/brevo) offers 300 emails/day with no monthly cap (no card) over HTTPS REST (`https://api.brevo.com/v3/smtp/email`) or SMTP relay.
- When `domain:` is set, `up` attaches the domain and prints the SPF, DKIM and MX/DMARC DNS records to add at your DNS host.
- `apiKey` is a secret output, so it stays in the OS keychain and can only be wired to backends (never public frontend env).

## One origin with `proxy`

When the frontend and the backend live on different clouds, the browser sees two sites. Cookies the backend sets
are then third-party, and Safari (and Chrome with third-party cookies off) drops them: a login appears to work, but
the next request isn't signed in. `proxy` makes the frontend forward a path to the backend, so the browser only
ever talks to the frontend's origin:

```yaml
web:
  layer: frontend
  dist: ./frontend/dist
  proxy:
    /api: ${api.url}   # /api/me → ${api.url}/api/me
```

The path is forwarded unchanged with the method, headers, body and cookies; the response, `Set-Cookie` included,
comes back as is. Call the API with relative URLs (`fetch("/api/me")`), and the backend needs no CORS for the
frontend. Cloudflare runs it in the frontend's Worker, Vercel as rewrites in a generated `vercel.json`, Netlify as rewrites in a generated `_redirects`.

The backend then shouldn't reference `${web.url}` (that would be a cycle); give the frontend a `domain` and reference
`${web.domainUrl}`, or write its URL as a literal, if it still needs one, for links in emails, say.

## Custom domains

`domain` puts a frontend or a backend on a hostname you own:

```yaml
web:
  layer: frontend
  dist: ./web/dist
  domain: app.example.com
  env:
    API_BASE_URL: ${api.domainUrl}
    SHARE_BASE_URL: ${web.domainUrl}
api:
  layer: backend
  runtime: node-edge
  main: ./api/src/index.ts
  domain: api.example.com
  env:
    CORS_ORIGINS: ${web.domainUrl},http://localhost:5173
```

- After deploying the component, `up` attaches the domain at its provider. When `cloudflare` is registered and holds an
  active zone for the hostname (with `Zone:Read` + `Zone:DNS:Edit`), FreeWeave automatically upserts the required
  `CNAME`/`A`/`AAAA`/`TXT`/`MX` records (DNS-only, `proxied: false`, and strictly scoped to the declared hostname and
  its verification names; pass `--no-dns` to print manually instead). During `freeweave relocate`, FreeWeave previews
  the planned DNS changes, stages verification `TXT` records first without touching live traffic, swaps routing once
  healthy, restores the previous record on `--rollback`, and cleans up verification `TXT` records on `--finish`.
  Otherwise `up` prints the DNS records to add at your DNS host, and checks every 15 seconds until the certificate is
  issued, for up to `--domain-wait` minutes (default 10).
  If it isn't ready by then, add the records and run `up` again later: it checks the domain again and redeploys
  nothing that hasn't changed.
- The component gets a `domainUrl` output, `https://<domain>`. `url` stays the provider's own address (e.g.
  `*.workers.dev`), which keeps working, so wire whichever you want the other components to use.
- A frontend's `${web.domainUrl}` is known from stack.yaml, so it doesn't wait for the frontend to deploy. That is how
  the frontend's origin is listed once: the frontend references the backend (`${api.domainUrl}`) and the backend lists
  the frontend for CORS (`${web.domainUrl}`) without a dependency cycle. `${web.url}` would make one. A backend's
  `domainUrl` is a normal output: what references it deploys after it.
- Only providers that can attach a domain take a component with `domain`: Cloudflare (frontends and backends; the
  domain's zone must be on the same Cloudflare account, and Cloudflare adds the DNS record itself), Vercel (frontends)
  and Render (backends). The planner rejects the others with "no custom domains". A component with a domain is never
  moved by `autoRelocate`, since its DNS records point at its provider. After a manual `relocate`, `up` attaches the
  domain on the new provider and prints the new records.
- Removing `domain` from stack.yaml doesn't detach it at the provider; do that in its dashboard. `down` deletes the
  resource and, on Cloudflare, detaches its domains first.

## Your own secrets with `${env.NAME}`

Values only you have, such as an API key or a JWT secret, don't belong in stack.yaml. Write `${env.NAME}` instead:
`up` reads `NAME` from the environment it runs in, then the OS keychain (`freeweave secrets set NAME`), then a `.env`
next to stack.yaml, passes it as a secret, and prints where each value came from (never the value). Keep `.env` out of
git; `up` warns when a value written straight into stack.yaml looks like a secret. See [Secrets](./secrets.md). A frontend that would receive one is refused, like any other secret.

```yaml
api:
  layer: backend
  env:
    JWT_SECRET: ${env.JWT_SECRET}
```

`env` is therefore not a valid component name.

## Separate environments with `environments` and `--env`

Pass `--env <name>` (e.g. `dev`, `staging`, `prod`) to `plan`, `up`, `down`, `status`, `graph`, `relocate`, `mesh`,
`secrets`, `dashboard`, `run`, `health`, `logs`, `backup`, or `capacity` to maintain multiple isolated deployments from
one checkout:

```yaml
project: shop
usage: commercial
components:
  web:
    layer: frontend
    dist: ./web/dist
    domain: app.example.com
  api:
    layer: backend
    runtime: node
    branch: main
    env:
      LOG_LEVEL: info
      STRIPE_KEY: ${env.STRIPE_KEY}

environments:
  staging:
    usage: personal
    components:
      web:
        domain: staging.example.com
      api:
        branch: staging
        env:
          LOG_LEVEL: debug
```

- **State & resource isolation**: non-default environments save their state to `.freeweave/state.<env>.json` and prefix
  deployed resource names as `<project>-<env>-<component>`. Omitting `--env` (or passing `--env default`) keeps using
  `.freeweave/state.json` and `<project>-<component>`.
- **Shared account compliance**: registered provider accounts (`accounts`) and spend guards stay in `.freeweave/state.json`
  and are shared across all environments — one account per provider, enforced everywhere.
- **Scoped secrets with shared fallback**: `freeweave secrets set NAME --env staging` stores under `<project>/staging/NAME`
  in the OS keychain, falling back to `<project>/NAME` (and `.env.staging` → `.env`) for values shared across environments.
  `freeweave secrets export --env staging` produces an isolated bundle for staging CI workflows.
- **Safer `down`**: deleting data in a named environment requires typing `<project>/<env>` (e.g. `shop/prod`). Set an
  overridden field to `null` (such as `domain: null`) to unset an inherited optional field in a specific environment.

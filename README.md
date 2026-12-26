<img src="docs/public/logo.svg" width="72" alt="FreeWeave logo">

# FreeWeave

**Your cloud stack. $0/month.**

FreeWeave is an open-source CLI that combines free tiers across clouds into one stack, with each provider's terms
enforced in code.
It runs a real app across free cloud providers: one config, several clouds, private connections between them, and
free-tier usage you can see before it runs out.

[![npm](https://img.shields.io/npm/v/freeweave.svg)](https://www.npmjs.com/package/freeweave)
[![CI](https://github.com/xjvmdutl/freeweave/actions/workflows/ci.yml/badge.svg)](https://github.com/xjvmdutl/freeweave/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

English · [한국어](README.ko.md) · **[Interactive Stack Planner (No Account Needed)](https://xjvmdutl.github.io/freeweave/planner)** · **[Docs](https://xjvmdutl.github.io/freeweave/)**

<p align="center">
  <a href="https://xjvmdutl.github.io/freeweave/planner"><img src="docs/planner.png" width="860" alt="The browser planner with billable providers excluded: a frontend on Cloudflare, a Docker backend on Render, Postgres on Neon, Redis on Upstash and observability on Grafana Cloud, for $0/month"></a>
  <br>
  <sub>Pick what your app needs and see which free tiers it fits, no card required ·
  <b><a href="https://xjvmdutl.github.io/freeweave/planner">▶ Try it in your browser (no install, no account)</a></b></sub>
</p>

## Try it in 30 seconds

**In your browser (zero install, zero account):** design a stack, compare free-tier limits and cold starts, and export `stack.yaml` in the **[Free-Tier Stack Planner](https://xjvmdutl.github.io/freeweave/planner)**.

**In your terminal (no account, key, or card):** run a full sample app (frontend + backend + Postgres) with its plan, usage warnings, and local dashboard on made-up data. Nothing is created:

```bash
npx freeweave demo
```

**Already running on free tiers?** Discover existing resources read-only and bring them into `stack.yaml` without recreating anything:

```bash
npx freeweave adopt --write
```

Or start fresh on your own app, still without an account:

```bash
mkdir my-app && cd my-app
npx freeweave init --accept-tos   # stack.yaml: one database
npx freeweave plan                # where, and why
```

Deploy it for real with one free account (a Neon API key, no card):

```bash
npx freeweave keys add neon       # key → OS keychain
npx freeweave up                  # creates the database
```

In an existing repo, `init` drafts the stack from your code instead (frameworks, Dockerfiles, SSR Next.js, Prisma, Drizzle, wrangler, `.env.example`).

## Only what you need

A stack is whatever components you list under the `project:` and `usage:` lines `init` writes. Start with one and
add more as the app grows; `up` creates only what's new.

```yaml
components:                 # just a database
  db: { layer: database, engine: postgres }
```

```yaml
components:                 # a static site
  web: { layer: frontend, dist: ./dist, spa: true }
```

```yaml
components:                 # three clouds
  web:
    layer: frontend
    dist: ./web/dist
    proxy:
      /api: ${api.url}      # same origin for the browser
  api:
    layer: backend
    runtime: node
    repo: https://github.com/you/shop
    path: ./api
    ingress: internal       # only web may call it; others get 401
    env:
      DATABASE_URL: ${db.url}
  db:
    layer: database
    engine: postgres
```

FreeWeave picks a provider for each one, creates it, and fills in the connection strings, URLs and CORS between them.
A real React + Spring Boot + Postgres app on three clouds: [see below](#a-real-app-on-three-clouds).

## Why FreeWeave

Free tiers are generous one provider at a time: a frontend on Cloudflare, Postgres on Neon, a container on Render,
dashboards on Grafana. Using them together usually means five dashboards, secrets pasted between them, a backend
anyone can call, and learning about a limit when the site goes down.

- **Multi-cloud, one config — with environments & adopt.** Each component goes where it fits: live free-tier headroom,
  region, runtime, and free-plan terms (`usage: commercial` skips non-commercial plans). Isolate `dev`, `staging`, and
  `prod` via `--env`, adopt existing free resources with `freeweave adopt`, and move components between providers with
  `relocate` (including automatic Cloudflare DNS cutover & rollback).
- **Private connections across clouds (`@freeweave/mesh`).** A backend with `ingress: internal` only answers components
  wired to it: bundled Cloudflare Workers wrap verification & signing automatically, zero-dependency helpers ship for
  Node, Python (FastAPI/Flask/Django) and Java (Spring Boot), and `freeweave mesh rotate` rotates keys with zero downtime.
- **Free-tier visibility & operations.** `status`, `watch --health`, `capacity`, `logs`, `health`, `run`, encrypted
  Postgres `backup`, and `ci init` keep your $0 stack observable and safe before limits or idle pauses hit.
- **Within the rules.** One account per provider, terms reviewed for every adapter, spend guards on billable providers,
  and nothing that stretches a single free tier. These checks can't be turned off ([below](#compliance-by-design)).

FreeWeave is not a VPN or an overlay network like Tailscale. It is for developers building an app out of managed
free-tier services: it chooses them, deploys to them, connects them and keeps an eye on their limits.

### Fifteen providers, seven layers

| Layer | Deploys to |
| --- | --- |
| Frontend | Cloudflare Workers, Vercel, Netlify |
| Backend | Cloudflare Workers, Render (Docker, Node.js, Python), Google Cloud Run (Docker) |
| Database | Neon, Supabase (Postgres) · TiDB Cloud (MySQL) · Turso, Cloudflare D1 (SQLite) · MongoDB Atlas · Upstash (Redis) |
| Storage | Cloudflare R2, Backblaze B2 |
| Queue | Cloudflare Queues, Upstash QStash |
| Email | Resend, Brevo |
| Observability | Grafana Cloud |

Live usage from Cloudflare, Supabase, Neon, MongoDB Atlas, TiDB Cloud, Turso, Upstash, Grafana Cloud, Resend and Brevo; Render's and
Cloud Run's are estimated; Vercel, Netlify and Backblaze B2 publish no usage API. Code that hasn't changed is not redeployed.
More providers: [community adapters](#community-adapters).

## Compliance by design

FreeWeave combines *different* providers' free plans. It never multiplies one provider's free tier.
These rules are enforced in code and cannot be turned off:

| Rule | How |
| --- | --- |
| One account per provider | A second account for the same provider is refused at `keys add` |
| No in-provider workarounds | Relocation always targets a *different* provider |
| Commercial filter | `usage: commercial` excludes plans that are non-commercial or whose terms are unreviewed |
| No automated sign-up | FreeWeave never creates accounts; you bring your own key |
| No ping-pong | A component can't return to a provider it left within 30 days |
| Intent clauses | Providers whose terms forbid "avoiding limits" are never moved automatically |
| Stale reviews | `freeweave doctor` flags terms not reviewed in 90 days and unverified limits |
| Changed pages | A monthly workflow re-reads every limits/terms page an adapter cites and opens a `terms-change` issue when one changes |

Unreviewed adapters use conservative defaults: non-commercial, intent clause on.
**You remain responsible for following each provider's terms.**

## Install

```bash
npm i -g freeweave          # or run any command with npx freeweave
```

Node 20 or later. Releases are published from GitHub Actions with npm provenance.

From source, with the examples:

```bash
pnpm install && pnpm build
alias freeweave="node $(pwd)/packages/cli/dist/index.js"

cd examples/basic
freeweave init --accept-tos
freeweave keys add cloudflare            # prompts for the token, verifies it, saves it to the OS keychain
freeweave keys add supabase              # personal access token
freeweave keys add neon                  # personal API key
freeweave keys add cloudrun --setup      # which token, which roles: prints a gcloud script, runs nothing
freeweave status                         # live usage per provider
freeweave plan --live -v                 # placement, and whether each key has the permissions up needs
```

**In your own repo**, `freeweave init` drafts `stack.yaml` from what it finds: Vite/Next/Astro/SvelteKit/Nuxt
frontends, Workers (wrangler, Hono), Node (Express, Fastify, Nest) or Python (FastAPI, Flask, Django) backends, Postgres, MySQL or SQLite from Prisma, Drizzle
or the driver, R2/S3 storage, and env names from `.env.example`. Each guess carries a comment saying why, and what it
can't deploy as-is (a Next.js app without static export) is listed at the top. `freeweave detect` prints the
draft without writing anything; the MCP server offers it as `freeweave_detect`, so an agent can refine it from the code.

**Which token to create**

| Provider | Token | What FreeWeave reads |
| --- | --- | --- |
| Cloudflare | Custom token, read-only: *Account Settings: Read*, *Account Analytics: Read*, *D1: Read*, *Hyperdrive: Read*, *Queues: Read* | Workers requests, Hyperdrive queries and queue operations today, Hyperdrive configs, queues, D1 storage and rows read/written today, R2 storage and Class A/B operations this month |
| Supabase | Personal access token | Active projects, DB size per project, Storage size (read-only SQL) |
| Neon | Personal API key (org keys can't identify the account) | Storage per project and in total |
| MongoDB Atlas | Organization service account as `CLIENT_ID:CLIENT_SECRET` (Organization Read Only to read, Organization Project Creator to deploy) | Free clusters in the organization, and which are paused |
| TiDB Cloud | Organization API key as `PUBLIC_KEY:PRIVATE_KEY` (Organization Owner, or Project Owner of the default project, to deploy) | Starter instances in the organization, and any with a spending limit |
| Turso | Platform API token (personal account) | Databases, storage, rows read and written this month |
| Upstash | `EMAIL:API_KEY`: account email and a Developer API key (Console → Account → Developer API; Read Only is enough to read, Read/Write to deploy) | Databases, storage, commands and bandwidth this month, QStash queues |
| Grafana Cloud | `ORG_SLUG:glc_…`: a Cloud Access Policy token for the organization (*orgs:read*, *stacks:read*, *org-billing-info:read* to read; plus *stacks:write*, *stacks:delete*, *accesspolicies:read/write/delete* to deploy) | Stacks, active metric series, logs and traces ingested this month, and anything billed |
| Backblaze B2 | `KEY_ID:APPLICATION_KEY`: an application key for all buckets (*listBuckets*, *writeBuckets*, *deleteBuckets*, *listKeys*, *writeKeys*, *deleteKeys*), or the master key | Account only — B2 publishes no usage API |
| Render | API key (Account Settings → API Keys) | Free instance hours this month, estimated from the free web services (no usage API) |
| Google Cloud Run | `freeweave keys add cloudrun --setup` prints one gcloud script (APIs, service accounts, exactly the roles needed), then a service-account JSON key: `freeweave keys add cloudrun --token-stdin < key.json`. Keyless where the organization blocks keys: impersonation, or Workload Identity Federation in CI ([its page](https://xjvmdutl.github.io/freeweave/adapters/cloudrun)) | The billing account (the free tier is counted on it), and this month's vCPU-seconds, GiB-seconds, requests and egress from Cloud Monitoring, build minutes, image storage and Cloud Scheduler jobs, for the key's project |
| Vercel | Account token | Account only — Vercel publishes no usage API |
| Netlify | Personal access token | Account only — Netlify publishes no credit usage API |
| Resend | API key (full access to deploy sending keys & domains, or read-only for status) | Sending domains and free-tier limits (3,000/month, 100/day) |
| Brevo | API key (SMTP & API → API Keys) | Account email quota (300/day) and verified senders |

A missing permission only skips that part of `status`.

**Tokens** are stored in the OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service)
under the service `freeweave`, never in a file. In CI, set `FREEWEAVE_<PROVIDER>_TOKEN` instead
(e.g. `FREEWEAVE_CLOUDFLARE_TOKEN`); environment variables win over the keychain.

```text
component  layer     provider    score  headroom  latency  coloc  reliab  auto-move
db         database  supabase    0.55   0.60      1.00     0.00   0.60    no
files      storage   cloudflare  0.63   0.80      1.00     0.00   0.60    no
api        backend   cloudflare  0.83   1.00      1.00     0.50   0.60    no
web        frontend  cloudflare  0.96   1.00      1.00     1.00   0.60    no
```

## Deploy with `up`

```bash
cd examples/cloudflare-edge        # static site + Worker + D1 + R2, all on Cloudflare's free plan
freeweave init --accept-tos
freeweave keys add cloudflare
freeweave up                       # shows the plan and each action, asks before creating anything
```

R2 asks for a payment method even on its free tier. Without one, deploy the same demo minus the bucket:
`freeweave up -f stack.no-r2.yaml` (Workers, static assets and D1 need no card).

`up` deploys in dependency order and wires outputs into the next component's env:

- **Plans on real usage.** `up` reads live usage first (`--offline` to skip), so a provider that is already full —
  e.g. Supabase with both free projects in use — is not chosen for a new database.
- **Stateful resources are never recreated.** A database or bucket that already exists is reused on every later run;
  only code (Worker backends) is redeployed.
- **No silent moves.** If the plan now prefers another provider for something already deployed, `up` stops and
  says so — moving data is a separate, approved step.
- **Secrets stay in the keychain.** Database passwords and connection strings go to the OS keychain; `state.json`
  only holds ids and public URLs. If the keychain is unavailable, `up` refuses before creating anything.
- **Stops at the first failure.** Everything deployed before it is recorded, so the next run continues.

| Provider | Deploys | Outputs (`${component.output}`) |
| --- | --- | --- |
| Cloudflare | frontend → Workers static assets (`dist:`), backend → Worker from `main:` (TS/JS source, bundled with esbuild; `bundle: false` uploads a built file as it is), database → D1 (SQLite), storage → R2, queue → Cloudflare Queues | Frontend/Worker: `url`, `script`, `hyperdrive_<DB>` · D1: `id`, `name`, `binding` · R2: `bucket`, `endpoint`, `binding` · Queue: `id`, `name`, `binding` |
| Neon | database → new project | `projectId`, `region`, secret `url` |
| Render | backend (`runtime: docker`, `node` or `python`) → free web service built by Render from `repo:` (`path:` is the directory in the repo; `dockerfile:` defaults to `./Dockerfile`; for `node`, `build:`/`start:` default to package.json's scripts and lockfile; for `python`, to requirements.txt/pyproject.toml (pip, uv or Poetry) and uvicorn/gunicorn for FastAPI, Flask or Django; connect GitHub in Render first). Waits until the deploy is live. One always-on service fills the 750 free hours, and the terms say not for production, so `usage: commercial` stacks never land here | `url`, `serviceId` |
| Google Cloud Run | backend (`runtime: docker`) → a Cloud Run service built by Cloud Build from the local `path:` (`.dockerignore` applies), in us-west1, us-central1 or us-east1 only (free egress and storage are North American). At most one instance, none when idle, CPU only during requests, 1 vCPU / 1 GiB; old images are deleted to stay under 0.5 GiB, and `schedules:` become Cloud Scheduler jobs (3 free per billing account). Anything over a free limit is refused before it is created | `url`, `service`, `region`, `image` |
| TiDB Cloud | database (`engine: mysql`) → a Starter cluster (MySQL-compatible) with no spending limit in the AWS region nearest `regionHint`, root password generated. Five free per organization; past its monthly quota an instance refuses new connections instead of billing. TLS is required | `clusterId`, `host`, `port`, `user`, `database`, `region`, secret `url` (mysql2), `prismaUrl` (Prisma), `password` |
| Turso | database (SQLite) → new database in the account's group (the free plan allows one; a new account gets `default` near `regionHint`). Terms are non-commercial, so `usage: commercial` stacks never land here | `name`, `hostname`, `url` (`libsql://…`), `region`, secret `authToken` |
| MongoDB Atlas | database (`engine: mongodb`) → a project named after the component with one Free (M0) cluster in the AWS region nearest `regionHint` that offers M0, a `freeweave` user and an access list open to `0.0.0.0/0` (serverless backends have no fixed IP). One Free cluster per organization: the Cloud Terms forbid use meant to exceed usage limits, so FreeWeave never adds projects to get more | `projectId`, `cluster`, `host`, `database`, `region`, secret `url` (`mongodb+srv://…`), `password` |
| Upstash | database (`engine: redis`) → Redis database on the free plan near `regionHint` (one per account; one that comes back on another plan is deleted). A free database with no requests for a week may be deleted, so use it as a cache or queue. queue → a QStash queue on the account's free QStash (open it once in the console first; 10 queues, 1,000 deliveries a day). QStash POSTs each message to a URL, so no backend `consumes` it | Redis: `name`, `url` (REST), `host`, `port`, `region`, secret `token`, `readOnlyToken`, `redisUrl` (`rediss://…`) · Queue: `name`, `url`, `enqueueUrl`, `region`, secret `token`, `currentSigningKey`, `nextSigningKey` |
| Grafana Cloud | observability → the organization's one Free stack (created near `regionHint` if there is none), an access policy limited to that stack with only *metrics/logs/traces:write*, and its token. `down` deletes the token and policy, and the stack only if `up` created it. Never adds billing or changes the plan | `otlpUrl`, `stack`, `grafanaUrl`, `instanceId`, `region`, secret `token`, `otlpHeaders` (for `OTEL_EXPORTER_OTLP_HEADERS`) |
| Backblaze B2 | storage → a private bucket (named `<project>-<component>-<random>`, since names are global) in the account's data region, and an application key that can only use that bucket. `down` deletes both, and refuses while the bucket still has files | `bucket`, `endpoint` (S3), `region`, `accessKeyId`, secret `secretAccessKey` |
| Supabase | database → new project (waits until healthy) | `ref`, `host`, `apiUrl`, `region`, secret `url` (shared pooler, works over IPv4), `directUrl` (IPv6-only on the free plan), `password` |
| Vercel | frontend → production deployment of the static build (`dist:`; `spa: true` adds rewrites to `index.html`). Hobby is non-commercial, so `usage: commercial` stacks never land here | `url` (`<project>.vercel.app`), `project` |
| Netlify | frontend → file-digest deploy of the static build (`dist:`; `spa` and `proxy` become `_redirects`). Free is 300 credits a month, 15 per production deploy, and running out pauses every project on the team. Teams created since 28 July 2026 start projects private (visitors get 401): `up` warns and links to the setting that makes the site public | `url` (`<site>.netlify.app`), `site` |
| Resend | email → sending-only API key (stored in OS keychain only) and optional sender `domain:` verification DNS records | `domain`, `from`, `apiUrl`, secret `apiKey` |
| Brevo | email → transactional email wiring over HTTP API (300 emails/day free) with optional sender domain | `from`, `apiUrl`, `smtpHost`, `smtpPort`, secret `apiKey` |

**Frontends** are static builds (`dist:` points at the build folder; `spa: true` serves `index.html` for client-side
routes). A static build can't read env at runtime, so `up` publishes the frontend's `env` as `/__freeweave/env.json`
next to its files — fetch it at startup to find your API. That file is public, so a frontend whose env would carry a
secret (a database URL, a password) is refused; pass those through a backend.

A Worker gets every `env` entry as a binding (secret-derived values as `secret_text`), plus native bindings for
Cloudflare-hosted dependencies named after the component: `db` → `env.DB` (D1), `files` → `env.FILES` (R2).
A Neon or Supabase database goes through [Hyperdrive](https://developers.cloudflare.com/hyperdrive/), Cloudflare's
connection pool: `pg` → `env.PG.connectionString`. The free plan allows 10 Hyperdrive configs per account and 100,000
queries a day. This needs *Hyperdrive: Edit* on the deploy token; without it the Worker keeps the plain connection
string from `env`. `hyperdrive: false` on the backend turns it off.

A `queue` component becomes a Cloudflare Queue (free plan: 10,000 operations a day, messages kept 24 hours). A Worker
that references it gets a binding to send (`jobs` → `env.JOBS.send(…)`), and a backend with `consumes: [jobs]` is
attached as its consumer (`queue()` handler). The deploy token needs *Queues: Edit*. See
[stack.yaml](docs/guide/stack-yaml.md#background-jobs-with-a-queue).

An `observability` component becomes a Grafana Cloud Free stack (10,000 active series, 50 GB of logs and of traces
a month). Point the OpenTelemetry SDK at it with `OTEL_EXPORTER_OTLP_ENDPOINT: ${obs.otlpUrl}` and
`OTEL_EXPORTER_OTLP_HEADERS: ${obs.otlpHeaders}`. See [stack.yaml](docs/guide/stack-yaml.md#logs-metrics-and-traces-with-observability).
A `storage` component can also become a Backblaze B2 bucket (10 GB free, no payment method needed), for any S3 client:
`AWS_ACCESS_KEY_ID: ${files.accessKeyId}`, `AWS_SECRET_ACCESS_KEY: ${files.secretAccessKey}`, `S3_ENDPOINT: ${files.endpoint}`.
B2 has no usage API, so `status` can't show its usage.

### Your own secrets

```bash
freeweave secrets set STRIPE_KEY   # hidden prompt, or --stdin; kept in the OS keychain
freeweave secrets list             # names, where each comes from and who uses it; never values
freeweave secrets export | gh secret set FREEWEAVE_SECRETS   # encrypted bundle for CI or another machine
```

Use one in `stack.yaml` as `STRIPE_KEY: ${env.STRIPE_KEY}`. `up` looks in the shell, then the keychain, then a `.env` next to
`stack.yaml`, passes it on as a secret, and warns about a secret written straight into `stack.yaml`. `secrets export` /
`import` carry everything (tokens, secrets, database passwords, state) to another machine, and `FREEWEAVE_SECRETS` deploys
from GitHub Actions. [More](https://xjvmdutl.github.io/freeweave/guide/secrets).

## A real app on three clouds

Tarot Bloom is a React + Spring Boot app with a Postgres database, deployed with one `stack.yaml` on free accounts
with no payment method:

![FreeWeave graph of a real app: the frontend on Cloudflare, the API on Render and Postgres on Neon, wired by DATABASE_URL and ALLOWED_ORIGINS, with each provider's free-tier usage as rings](docs/stack-graph.png)

```yaml
project: taro
usage: personal
regionHint: ap-northeast
components:
  web:
    layer: frontend          # Vite build → Cloudflare Workers static assets
    dist: ./frontend/dist
    spa: true
    proxy:
      /api: ${api.url}       # one origin, so the login cookie is first-party (Safari)
  api:
    layer: backend           # Spring Boot Dockerfile → Render, built from the Git repo
    runtime: docker
    repo: https://github.com/you/app
    path: ./backend
    env:
      DATABASE_URL: ${db.url}          # secret, from the keychain
      JWT_SECRET: ${env.JWT_SECRET}    # yours, from .env
      JAVA_TOOL_OPTIONS: -XX:MaxRAMPercentage=70 -XX:+UseSerialGC
  db:
    layer: database          # → Neon Postgres
    engine: postgres
```

What it took, and what FreeWeave gained from it:

- **Render adapter** for the Docker backend (Render only builds repositories its GitHub credential can read).
- **`${env.NAME}`** so the JWT secret stays out of Git (in a `.env` here; `freeweave secrets set` keeps it in the keychain).
- **`proxy`**: the site on workers.dev and the API on onrender.com were two sites, and Safari dropped the login cookie.
- **Skipping unchanged code** on `up`: rebuilding the frontend no longer redeploys everything else.
- Limits to know: Render's free instance sleeps after 15 minutes (about a minute to wake) and blocks SMTP ports, so
  email needs an HTTP mail API.

## Private wiring across clouds: `ingress: internal`

A backend on a free tier gets a public URL, so anyone who finds it can call it. Mark it `ingress: internal` and only the
components wired to it in stack.yaml can: each caller signs its requests with a key derived for that one link, and
the backend refuses the rest with 401. `up` then checks every link live, and the graph puts a lock on each one.

```yaml
api:
  layer: backend
  ingress: internal          # only web (proxy) and caller (env) may call it
```

On Cloudflare, `up` verifies both links into the internal api. A direct `curl` gets 401, and the same call through the web
proxy goes through:

<p align="center">
  <img src="docs/mesh-demo.gif" width="860" alt="freeweave up on Cloudflare: both links into the internal api verified; a direct curl gets 401, the same call through the web proxy arrives signed as web; the graph shows 2/2 private links verified">
</p>

Full-quality video (34 s):

https://github.com/user-attachments/assets/169ac167-b9a0-4908-ad11-9a2e41db8fc8

`freeweave mesh status` checks the links again any time. Backends on Node, Express, Hono or Workers check calls with
[`@freeweave/mesh`](https://www.npmjs.com/package/@freeweave/mesh) (`npm i @freeweave/mesh`).

Details, limits and the signing format: [Private wiring (mesh)](https://xjvmdutl.github.io/freeweave/guide/mesh).

## Clean up with `down`

```bash
freeweave down                     # everything up created, dependents first
freeweave down api                 # one component
freeweave down --keep-data         # code only; databases and buckets stay
freeweave down --yes --delete-data # non-interactive, including data
```

Deleting a database or bucket asks you to type the project name. `down` warns when a component that stays still
uses one being deleted, removes each deleted resource from `state.json` and its secrets from the keychain, and stops at
the first failure. R2 buckets must be empty before Cloudflare lets them go.

State (`.freeweave/state.json`) belongs to the directory and records one project: `up`, `down` and `relocate` refuse
a stack whose `project` differs from the one deployed there, so one stack's `down` can't delete another's resources.
`down` also names deployed components that are no longer in the stack file before deleting them.

## Stay under the limits: `watch`

```bash
export FREEWEAVE_WEBHOOK_URL=https://discord.com/api/webhooks/...   # or a Slack incoming webhook
freeweave watch                    # every 60 min (--interval, at least 5)
freeweave watch --once             # one reading, for cron
```

Each reading goes to `.freeweave/usage.jsonl` (35 days kept). `watch` alerts when a quota crosses `policy.warnAt`,
hits its limit, or is **on track to run out before it resets** (a linear trend over the current period). Alerts print
to the terminal and go to the webhook; the same alert is not re-sent for 6 hours. Adapter notes (e.g. a D1 database near
its 500 MB cap) are passed on too. When a limit is over or about to run out, the alert names a move you could plan,
e.g. `freeweave relocate web --to vercel` — `watch` never moves anything itself.

With an `observability` component deployed, each reading also goes to Grafana as `freeweave_quota_used`,
`freeweave_quota_limit` and `freeweave_quota_ratio`, to graph and alert on (`--no-metrics` turns it off).

No machine running all the time? Run it from GitHub Actions — the cache keeps the usage log between runs so forecasts work:

```yaml
on:
  schedule: [{ cron: "17 * * * *" }]
jobs:
  watch:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/cache@v4
        with: { path: .freeweave, key: "freeweave-${{ github.run_id }}", restore-keys: freeweave- }
      - run: npx freeweave watch --once --providers cloudflare,neon
        env:
          FREEWEAVE_CLOUDFLARE_TOKEN: ${{ secrets.FREEWEAVE_CLOUDFLARE_TOKEN }}
          FREEWEAVE_NEON_TOKEN: ${{ secrets.FREEWEAVE_NEON_TOKEN }}
          FREEWEAVE_WEBHOOK_URL: ${{ secrets.FREEWEAVE_WEBHOOK_URL }}
```

## Move a component: `relocate`

```bash
freeweave relocate db --to neon      # dry run: steps, approvals and every blocker; changes nothing
```

```
Relocate db (database): Supabase → Neon

Steps
  1. create db on Neon (supabase stays untouched)
  2. make Supabase read-only, copy with pg_dump → pg_restore, compare row counts per table
  3. redeploy api with the new outputs
  4. --finish: delete it on Supabase and start the 30-day no-return window

Approval: you will type "db" (data is copied; the original is kept until --finish)
```

Every move is approved by you. It is refused when the target has no key, is non-commercial for a `usage: commercial`
stack, is out of free-tier quota (live usage unless `--offline`), cannot host the layer or engine, or is a provider
the component left less than 30 days ago.

```bash
freeweave relocate web --to vercel --apply   # create on Vercel → check the url → redeploy what reads it
freeweave relocate web --finish              # happy: delete the original; the 30-day no-return window starts
freeweave relocate web --rollback            # not happy: back to the original, the copy is deleted
freeweave relocate web --resume              # a step failed: continue from where it stopped
```

The original is never touched before `--finish`, and every step is saved in `.freeweave/state.json`, so a failure
can always be resumed or rolled back. `up` and `down` wait until the move is finished or rolled back.
**Postgres databases** move too. You type the component's name to approve, then FreeWeave makes the source
read-only (`ALTER DATABASE … SET default_transaction_read_only`), copies it with `pg_dump` → `pg_restore`, compares row
counts table by table, and only then points the backend at the new database. Out of Supabase only the `public`
schema moves (auth/storage have no equivalent elsewhere). `--rollback` makes the source writable again. Needs the
PostgreSQL client tools (`brew install libpq`, `apt install postgresql-client`) at the source's major version or newer.
If the source can't be made read-only (not the database owner), stop your app's writes and run `--resume --no-freeze`.
Storage and SQLite data don't move yet.

## See your stack: `graph`

```bash
freeweave graph --live --open           # HTML dashboard in .freeweave/graph.html
freeweave graph --format mermaid        # paste into a README or issue; GitHub renders it
```

Drawn like a cluster dashboard: one rounded cluster per provider, each component a round node in aligned rows
(entry → services → data) with a status ring (running, planned, pending), free-tier usage as quota rings, and the
wiring as edges labelled with the env keys. Links that cross providers are dashed: they add latency and may cost egress.
Each cluster shows the quotas for what the stack runs there (or already uses); the rest fold under "N more". Estimates
read `~N%` with an `est.` tag. With `--live`, quotas at 80% or more, or on track to run out before they reset (from
the readings `freeweave watch` records), turn orange or red and are listed in a banner at the top.
The page is a single self-contained file: no server, no external scripts, no secrets.

![FreeWeave graph: a Cloudflare cluster with web, api and files as round nodes, a Supabase cluster with db, quota rings, and a dashed cross-cloud link](docs/graph.png)

## Edit and deploy from a page: `dashboard`

```bash
freeweave dashboard                     # http://127.0.0.1:8081/?token=… (new token every run)
```

A local page on the same picture: add a database, queue, storage, backend or frontend; drag one block onto another to
wire them (`DATABASE_URL: ${db.url}`, a frontend's `/api` proxy, a queue's consumer); edit settings and env; see where
`plan` puts each block and why, and live free-tier usage; deploy with `up` and watch its log. The page reads and writes
`stack.yaml` (every edit through the same schema, comments kept), so the CLI and the page never disagree. It listens on
127.0.0.1 only, needs the printed token on every request, and never sends a secret back: values you type go to the
keychain. Details: [Dashboard](https://xjvmdutl.github.io/freeweave/guide/dashboard).

## Community adapters

```bash
npm install -D freeweave-adapter-example # any package named freeweave-adapter-* or @scope/freeweave-adapter-*
freeweave adapters                        # the "source" column shows where each adapter came from
```

FreeWeave loads `freeweave-adapter-*` packages that your project's `package.json` lists, and nothing else from
`node_modules`: an adapter runs with your tokens, so it has to be one you installed on purpose. The package's default
export is a `ProviderAdapter` (see [CONTRIBUTING](CONTRIBUTING.md)). An adapter whose terms have no review date
(`meta.tos.reviewedAt`) is treated as non-commercial with manual moves only, whatever it declares, and a package that
fails to load or reuses a built-in id is skipped with a note.

## Use it from Claude Code: `mcp`

```bash
claude mcp add freeweave -- npx -y freeweave mcp
```

`freeweave mcp` serves `freeweave_detect`, `freeweave_keys_setup`, `freeweave_status`, `freeweave_plan`, `freeweave_up`, `freeweave_logs`, `freeweave_health`, `freeweave_graph`, `freeweave_relocate`, `freeweave_down`, and `freeweave_doctor` over stdio, in the
directory it starts in. Tokens come from the keychain as usual; the tools never see them. `freeweave_up` only previews
until it is called again with `confirm: true`, so the agent has to show you what it will create first.

## How placement works

1. **Hard filters** — layer/runtime/engine support, key registered, commercial rule, quota fits, ping-pong rule.
2. **Score** — `0.4·headroom + 0.25·latency + 0.25·colocation + 0.1·reliability` (weights are configurable).
3. **Order** — stateful layers (database, storage) first because they are hardest to move; usage committed
   by earlier placements in the same plan counts against the quota.

The planner is a pure function: same input, same plan.

## Packages

| Package | What |
| --- | --- |
| [`freeweave`](https://www.npmjs.com/package/freeweave) | The CLI, with all fifteen adapters bundled in |
| [`@freeweave/core`](https://www.npmjs.com/package/@freeweave/core) | Stack schema, terms guards, planner, wiring, quota forecast, browser planner bundle, and `ProviderAdapter` types |
| [`@freeweave/mesh`](https://www.npmjs.com/package/@freeweave/mesh) | Signs and checks calls to `ingress: internal` backends (Node 20+, Workers, plus zero-dependency Python & Java/Spring Boot helpers in `packages/mesh/`) |

What each adapter reads and deploys: [Adapters](https://xjvmdutl.github.io/freeweave/adapters/).

## Roadmap

Shipped in `v0.10.0` (see full [changelog](CHANGELOG.md)):

- Fifteen providers across seven layers (including transactional `email` via Resend & Brevo)
- Separate environments (`--env dev | staging | prod`) with `stack.yaml` overrides
- Automatic Cloudflare DNS management and zero-downtime custom-domain `relocate` cutover & rollback
- `freeweave adopt` for existing free-tier resources, `freeweave backup` (encrypted Postgres), `freeweave ci init`, `freeweave run`, `freeweave logs`, `freeweave health`, `freeweave capacity`, and `watch --health`
- Interactive browser-only [Free-Tier Stack Planner](https://xjvmdutl.github.io/freeweave/planner)
- Private wiring (`@freeweave/mesh` 0.2.0): automatic Cloudflare Worker wrapping, zero-downtime `freeweave mesh rotate`, and zero-dependency Python & Java/Spring Boot helpers

Have a provider or feature you'd like next? Open an issue or send an adapter PR!

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md) for reporting vulnerabilities. The most valuable contributions right now: implementing an adapter,
and verifying a provider's free-tier limits and terms (set `limitsVerified` / `tos.reviewedAt`).

## License

MIT

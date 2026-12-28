# Changelog

## 0.10.1

- **Help for a single command** (#184): `freeweave <command> --help` / `-h` and `freeweave help <command>` print that
  command's usage instead of failing. Flags after `--` (`freeweave run -- cmd --help`) still go to the child command.
- **Missing resource-count caps** (#185): the planner and quota tracking now know Neon's 100 projects and Cloudflare
  D1's 10 databases per free account, so a stack that needs more is rejected at plan time.
- **Honest `--live` when a usage lookup fails** (#186): `plan --live` and `capacity --live` show `?` with a warning
  instead of treating the provider as fully unused, and placement prefers providers whose usage could be checked.
- `Dockerfile` and `glama.json` so MCP directories can build and inspect the MCP server (#188).

## 0.10.0

- **Separate environments (`--env dev | staging | prod`)** (#164): define `environments:` overrides in `stack.yaml` and isolate state (`.freeweave/state.<env>.json`), keychain outputs/secrets/master keys, and deployed resource names (`<project>-<env>-<component>`) per environment while sharing one-account-per-provider registrations and spend guards across the directory.
- **Automatic Cloudflare DNS management & zero-downtime `relocate`** (#163): `freeweave up` automatically upserts `CNAME`/`A`/`AAAA`/`TXT`/`MX` records (DNS-only for external ACME verification) when Cloudflare manages the zone (`--no-dns` opts out). `freeweave relocate` previews planned DNS changes, stages verification `TXT` records before cutover, swaps routing once healthy, restores previous records on `--rollback`, and cleans up temporary `TXT` records on `--finish`.
- **Private wiring (`@freeweave/mesh` 0.2.0) Phases 2 & 3** (#167):
  - Zero-downtime key rotation via `freeweave mesh rotate <edge | --all>` (two-phase manual staging or `--apply` end-to-end dual-key deploy → live probe → old key revocation, plus `--finish` and `--rollback`).
  - Automatic Cloudflare Worker mesh wrapper when `bundle: true` (verifies incoming `X-FreeWeave-Mesh` before user code runs, signs outgoing peer fetches and routes via service bindings across `fetch`, `queue`, and `scheduled`, preserving Durable Object exports; opt out with `meshWrap: false`).
  - Zero-dependency Python (`packages/mesh/python/` for FastAPI/ASGI, Flask/WSGI, Django + `mesh_fetch`/`sign_headers`) and Java / Spring Boot (`packages/mesh/java/` Jakarta Servlet `FreeWeaveMeshFilter` + `HttpClient` signer) helpers, all verified against shared conformance vectors in `packages/mesh/spec/mesh-v1.json`.
- **Transactional `email` layer (Resend & Brevo)** (#168): new `layer: email` with official adapters for Resend (3,000/month, 100/day) and Brevo (300/day), optional sender `domain:` verification records, sending keys kept strictly in the OS keychain, and `detect` heuristics.
- **Adopt existing free-tier resources (`freeweave adopt`)** (#159): read-only discovery across Cloudflare, Neon, Supabase, Render, Cloud Run, Vercel, and Netlify to bring existing resources into `stack.yaml` (pinned) and `state.json` (`adopted: true`) without recreating them; `up` skips redeploying adopted code and `down` leaves them untouched unless `--include-adopted` is passed.
- **Interactive browser-only Free-Tier Stack Planner** (#166): static docs tool powered by `@freeweave/core/browser` to design a stack, preview placement and free-tier headroom, and export `stack.yaml` with no account or server.
- **Encrypted Postgres backups & CI generator** (#161): `freeweave backup` / `backup restore` (AES-256-GCM encrypted `pg_dump` archives using keychain-stored connection strings) and `freeweave ci init` to scaffold GitHub Actions workflows for deploy, quota watch, and backups.
- **Runtime diagnostics & expanded MCP tools** (#158): `freeweave logs <component>` (scrubbed recent logs), `freeweave health` (existence, HTTPS reachability, and mesh checks), and expanded read-only/operational MCP tools.
- **Uptime probes & inactivity-pause warnings in `watch`** (#162): `freeweave watch --health` probes deployed endpoints and warns before free-tier databases or containers hit idle pause thresholds.
- **Bottleneck & graduation analyzer (`freeweave capacity`)** (#165): ranks free-tier bottlenecks, headroom, and paid graduation paths across the stack.
- **Local command runner (`freeweave run`)** (#157): run migrations or dev servers with resolved stack outputs and keychain secrets injected into the subprocess environment without writing `.env` files.
- **Improved `detect`** (#160): recognizes Dockerfile backends and SSR Next.js (standalone / OpenNext) layouts.

## 0.9.2

- `freeweave demo`: try FreeWeave with no account, key or card. A sample app (frontend + backend + Postgres) on
  made-up Netlify, Render and Neon accounts: the plan, free-tier warnings and usage are printed, then the dashboard
  opens on fake data with a DEMO badge. Nothing is created and no request reaches a provider; `--no-dashboard`
  prints only.

## 0.9.1

- Missing `stack.yaml` hint (#142): `plan`, `up`, `down`, `graph`, `mesh`, `relocate`, and `secrets` now print
  ``stack.yaml not found. Run `freeweave init` first, or point at one with -f.`` (matching `dashboard`) instead of a
  raw Node.js `ENOENT` error.
- MCP `freeweave_keys_setup` tool (#142): exposes `freeweave keys add <provider> --setup` as a read-only MCP tool so
  agents can guide users through creating provider credentials and running `freeweave keys add <provider>` in their own
  terminal without tokens entering the conversation.
- Fixed dead `freeweave.dev` documentation links in `keys add --setup`, the Cloud Run keyless setup script, and the
  README to point at `https://xjvmdutl.github.io/freeweave/` (#142).
- Release workflow (#141): a failed npm publish no longer blocks the other packages or the GitHub Release, and the job
  verifies every published version against the npm registry at the end.

## 0.9.0

- Dashboard, the rest of #128 (part 3). Every block can now be operated from the dashboard:
  - **Prebuilt image**: a backend can set `image:` (e.g. `ghcr.io/org/app:1.0`, needs `runtime: docker`). Cloud Run
    deploys it as is, with no Cloud Build or Artifact Registry; Render creates an image-backed web service. The image
    must listen on `PORT` (8080 on Cloud Run), so plain `nginx` (port 80) won't do: use e.g.
    `nginxinc/nginx-unprivileged`.
  - **Scheduled calls**: the Add tab has a cron preset and a backend's panel lists, adds and removes its `schedules`.
    A header that looks like a secret is stored as `${env.NAME}`; those names show up in the secrets list and the
    Checks to-do, and a literal secret in a schedule header is warned about like any other.
  - **Health**: a Health tab and a card per block: does the resource still exist at its provider, the expected cold
    start, the last mesh and action errors, a link to the provider's console. An HTTP probe of the block's recorded
    `https://` URL runs only when you ask (no redirects followed, time-limited).
  - **Header chips** for spend guards and the month-end projection; the Usage tab's limit warnings get a **Fix**
    button (move the service, or redeploy Cloud Run to clean old images).
  - **Redeploy, relocate, delete** per block, with the live log. Relocate shows the dry-run plan per candidate
    provider, then apply / resume / finish / rollback; moving a database's data needs its name typed. Delete runs
    `down` for that block (data blocks need the project name typed) and can also remove orphans no longer in
    `stack.yaml`.
- `up --only <component>` deploys just that component, keeping what's already deployed for its dependencies (with
  `--force`, redeploys it). It exits 1 when the component is skipped because a dependency isn't deployed yet.
- Saving a secret or editing the stack refreshes the Checks tab at once instead of after the 3-minute cache.

## 0.8.0

- Dashboard: a **Checks** tab (#128, part 2). It reads, from the providers, each placed provider's spend guard, the
  credential's missing permissions with the role to grant, and what the free plan does to each component, and turns
  them into a to-do list (register a provider, set up a guard, grant a permission, set an `${env.NAME}` with no value);
  the count shows on the tab and refreshes after a deploy. Blocks can set `domain`, and a backend
  `expectedStartSeconds`. No response carries a secret: every line goes through the same scrubber as the deploy log.
- Spend guards (#123). A provider that can bill the account (`meta.spend.canCharge`: Cloud Run, B2) gets nothing from
  `up` until its guard is in place, checked even `--offline`; `--allow-unguarded <provider>` deploys there anyway, and
  the MCP `freeweave_up` tool can't. Cloud Run's guard is a budget on the billing account that publishes to Pub/Sub,
  with a kill switch subscribed that unlinks billing: `freeweave guard setup cloudrun` enables the Budget and Pub/Sub
  APIs and creates the `freeweave-billing` topic and a budget of 1 (in the account's currency, e-mails at 1%, 50% and
  100%); without Cloudflare the kill switch is yours to deploy (Google's guide), and the check finds it as a subscriber on the topic. The
  check also warns when a FreeWeave service was changed away from min 0 / max 1 / CPU only during requests. B2's
  Caps & Alerts has no API, so `guard` prints the steps to set every cap to $0 and `freeweave guard confirm b2` records
  that you did (date and account id in `state.json`; ignored for another account or once a provider says the guard
  is missing). `freeweave guard` shows each provider's guard, `plan --live` and `doctor` too. Adapters take part with
  the optional `spendGuard()` and `setupSpendGuard()`. The docs say plainly that billing data lags by hours, so a
  kill switch limits a bill but can't promise exactly 0.
  With Cloudflare registered, `guard setup cloudrun` also installs the kill switch: the service account
  `freeweave-guard` (Project Billing Manager only), a key for it, the Worker `freeweave-gcp-guard` (checks Google's
  push signature, unlinks billing when the cost reaches the budget) and its push subscription; `guard` asks the
  Worker's `/health`. TiDB Cloud declares a guard too: no cluster with a spending limit or a paid plan.
- `plan` says what the free plan does to each component at run time (#127): cold starts after idle (Cloud Run after
  about 15 minutes, the app's start included; Render spins down after 15 minutes and takes about a minute to wake;
  Neon suspends after 5 minutes), CPU only during requests on Cloud Run (startup runners, background threads and
  in-process schedulers crawl, so readiness can stay down while liveness is up), MongoDB Atlas pausing after 30 days
  without connections, and what a backend's `schedules` cost a month in free-tier units: every cron run counted over a
  year, times the call's run time and the instance size, plus the app's start for calls that find it stopped
  (`*/5` at 1 s on Cloud Run: about 8,760 vCPU-s, 4.9% of the free 180,000). The assumptions behind each number are
  printed with it; `expectedSeconds` on a schedule and `expectedStartSeconds` on a backend replace the defaults (1 s
  and 10 s). Adapters declare this in `meta.freeTier`; the planner stays pure and the placement doesn't change.
- `watch` prints a `compute` line each tick for compute time with a free tier: Cloud Run's vCPU-seconds and
  GiB-seconds from Cloud Monitoring against 180,000 / 360,000, with the pace to the end of the month, marked estimated
  (Monitoring counts the key's project only; the free tier is per billing account).
- One-step provider setup (#124). `freeweave keys add <provider> --setup` prints how to make the token with the right
  permissions; it runs nothing. For Google Cloud Run it is one gcloud script for Cloud Shell that enables the APIs,
  creates `freeweave-deployer` and `freeweave-runtime`, grants nine project roles derived from the adapter's own API
  calls (Service Usage Consumer included, which a first `up` used to fail without) plus Service Account User on those
  two accounts only, and makes a key. Where the organization blocks keys (`iam.disableServiceAccountKeyCreation`), or
  with `--keyless`, it lets you impersonate the deployer instead and never lifts the policy. Cloudflare, Backblaze B2
  and TiDB Cloud get the console page, the exact permissions or role, and what to paste; other adapters point to their
  page.
- Permission preflight. `plan --live` and `up` (unless `--offline`) ask each provider, read-only, whether the key may
  do what the stack needs, and list every missing permission with the exact role to grant and the commands that grant
  it. `up` stops before creating anything when a deploy permission is missing; a permission only `status` uses is a
  warning. Cloud Run checks with `testIamPermissions` on the project and its two service accounts, and which APIs are
  on. Adapters can take part with the optional `setup()` and `preflight()`; the check runs in the CLI, so the planner
  stays offline.
- Cloud Run keyless credentials: besides a service-account key, `keys add cloudrun` takes the file
  `gcloud auth application-default login --impersonate-service-account` writes, or in CI a Workload Identity
  Federation config (e.g. from `google-github-actions/auth`, OIDC token from a file or URL). Either is exchanged for a
  one-hour token of the deployer through IAM Credentials. `up` now enables only the APIs that are off, so the deployer
  needs no Service Usage Admin once the setup script has run, and a 403 names the role that grants the denied
  permission.
- Cloudflare: a backend can host Durable Objects. List the classes the Worker exports under `durableObjects`
  (`- { binding: CHAT_ROOM, className: ChatRoom }`); each is bound as `env.CHAT_ROOM`. The first deploy creates them
  SQLite-backed, the only kind the Workers Free plan allows, with a migration sent along with the upload; later deploys
  migrate only classes that are new, from the script's current migration tag. `up` never deletes a class or its data;
  `down` deletes the Worker with its classes. A backend with `durableObjects` is placed only on adapters that say they
  can host them (`durableObjects: true` in `AdapterMeta`, Cloudflare today), and `relocate` and `watch` won't move it.
  The Workers Free limits (100,000 requests, 13,000 GB-s, 5M rows read and 100,000 written a day, 5 GB stored; an
  incoming WebSocket message counts as 1/20 of a request) are new quotas `doRequests`, `doDurationGBs`, `doRowsRead`,
  `doRowsWritten` and `doStorageGB`. Their usage isn't read from Cloudflare yet, so set `expectedUsage`.
- Google Cloud Run adapter (`cloudrun`): `runtime: docker` backends built by Cloud Build from the local `path` (a
  gzipped tar of the build context, `.dockerignore` applied) and run on Cloud Run with request-based billing, at most
  one instance and none when idle, 1 vCPU / 1 GiB, public. Only us-west1, us-central1 and us-east1, where Cloud Run's
  free tier is priced, egress is free (1 GiB a month, North America only) and Cloud Storage is free. Old images are
  deleted after each deploy to stay under Artifact Registry's free 0.5 GiB, and an image over 450 MB is refused. The
  token is a service-account JSON key, exchanged for an access token with a signed JWT (no Google SDK); `verify`
  returns the billing account, since the free tier is counted per billing account. `status` reads this month's
  vCPU-seconds, GiB-seconds, requests and egress from Cloud Monitoring, build minutes, image storage and Cloud
  Scheduler jobs. Terms reviewed: commercial use allowed, a clause against avoiding fees or limits (§3.3(d)(iii)).
- Backends take `schedules`: HTTP calls on a cron (`cron`, `path`, `method`, `timeZone`, `headers` with
  `${env.NAME}`), for jobs that ran in-process and stop when the backend scales to zero. On Cloud Run they become
  Cloud Scheduler jobs (3 free per billing account; more is refused before anything is built). The planner only
  places a backend with `schedules` on a provider that declares a `scheduledJobs` quota, and counts them against it.
- `freeweave secrets export / import` move a project's secrets between machines, and `FREEWEAVE_SECRETS` deploys from
  CI with no laptop (#126). The bundle holds provider tokens (`--no-tokens` leaves them out), user secrets, deploy
  outputs, the master key and `state.json`, encrypted with a passphrase (scrypt + AES-256-GCM). `export` never prints it
  to a terminal. Without a keychain, `up` redeploys code but refuses to create a database, bucket or queue, and
  `relocate` refuses. `secrets list` also shows deploy outputs, the master key, and which values would sign users out
  if made anew. The guide has a GitHub Actions workflow.
- `freeweave dashboard [--port 8081] [-f stack.yaml]`: a local page to change the stack, not only look at it (#128,
  first part). It draws the stack like `graph` and lets you add a database, storage, queue, observability, backend or
  frontend block; wire one block to another by dragging (an env reference such as `${db.url}`, a frontend's proxy
  path, or a backend's `consumes`); edit a block's settings and env and the stack's `usage` and `regionHint`; remove a
  block from `stack.yaml` (deployed resources stay, and the page shows the `down` command); see the same placement as
  `plan` with each component's reasons; see live usage per provider against the free tier, refreshed every 3 minutes,
  with quotas over `policy.warnAt` in red; and run `up --yes` after confirming in the page, its log streamed in.
  `stack.yaml` stays the source of truth: every edit goes through the core schema and the wiring check before it is
  written, and the file is edited as a YAML document, so its comments stay (`editStackYaml` in `@freeweave/core`).
  Secret values typed into the page go to the keychain by the same path as `secrets set` and are never sent back.
  Security: it listens on 127.0.0.1 only; every request needs a random per-run token, compared in constant time; a
  `Host` other than `127.0.0.1`/`localhost` on its port is refused (DNS rebinding), writes need the page's own
  `Origin`, cross-site requests are refused, the API takes JSON only with no CORS, and the page has a strict CSP with no
  external scripts. Not in this part: spend status, free-tier warnings, health per block and the setup to-do list
  (they build on #123, #124 and #127), per-block redeploy, relocate and delete of deployed resources (use `up --force`,
  `relocate` and `down`), and Docker image or cron blocks, which `stack.yaml` doesn't have yet.
- Custom domains (#125). `domain: api.example.com` on a frontend or backend in `stack.yaml`: after deploying it, `up`
  attaches the domain at the provider, prints the exact DNS records to add, and checks until the certificate is issued,
  for up to `--domain-wait` minutes (default 10); a domain still pending is checked again by the next `up`, which
  redeploys nothing unchanged. The component gets a `domainUrl` output (`https://<domain>`); `url` stays the provider's
  address. A frontend's `${web.domainUrl}` is known from `stack.yaml`, so a backend can list it for CORS while the
  frontend references the backend, without a dependency cycle: the frontend's origin is written once. Cloudflare
  (Workers Custom Domains, frontends and backends, zone on the same account), Vercel (project domains, frontends) and
  Render (backends) can attach domains; the planner keeps a component with a domain off other providers, and
  `autoRelocate` never moves one. Adapters take part with the optional `domain()` and `meta.customDomains`.
- `up` notices resources deleted at the provider. It used to trust `.freeweave/state.json`, so a database deleted in
  the dashboard was "kept" and the app was wired to it. Now `up` asks first (Cloudflare, Neon and Render): deleted
  code is deployed again; a deleted database, bucket or queue stops `up` before it touches anything, and
  `up --recreate <component>` makes an empty one. Only a clear "not found" from the account it was deployed on counts;
  a permission or network error doesn't. `status` lists every deployed resource and whether it still exists. Adapters
  can take part with the optional `exists()`, and the nightly API contract tests check it against the real APIs.
- `down` no longer stops on a resource that was already deleted at the provider. When a delete fails, it asks the
  provider; a clear "not found" for the account it was deployed on removes just the record, and `down` carries on.
- Mesh fixes. In `mesh.mode: report`, a frontend on Vercel or Netlify that proxies to an internal backend now deploys
  with the warning `up` printed, its calls unsigned; it used to fail halfway through the deploy. The Cloudflare proxy
  Worker signs the client IP in its own header, `X-FreeWeave-Client-IP`, instead of `X-Forwarded-For`, `-Host` and
  `-Proto`, which a load balancer in front of the backend may rewrite, breaking the signature. Frontends that are
  already deployed pick this up on their next deploy (`up --force`). `meshFetch` in `@freeweave/mesh` finds peers whose
  component name has upper-case letters.

## 0.7.2

- Security: `zod` 3 → 4 in the CLI and `@freeweave/core` (GHSA-mrhx-c7xc-m3w5, memory exhaustion on oversized input).
  `stackSchema` in `@freeweave/core` is now a zod 4 schema. `stack.yaml` errors are worded a little differently: a
  missing field reads `required (string)`. The test tools (vitest 4, vite 6) and the Python examples in
  `examples/render-native` move to patched versions too; those don't ship in the packages.
- Netlify: `up` warns when the deployed site answers visitors with 401, and links to the setting that makes it public.
  Projects on teams created since 28 July 2026 start private, so the first deploy looked done but nobody could open it.
  Found in the first live deploy (#53).
- `@freeweave/mesh` 0.1.0 is on npm (`npm i @freeweave/mesh`). `release.yml` publishes it with trusted publishing
  whenever packages/mesh carries a version npm doesn't have yet; it keeps its own version, separate from the tag.

## 0.7.1

- `plan` works before any account is registered: it previews against every provider and says so, so
  `npx freeweave init && npx freeweave plan` shows a placement in an empty folder. The `init` template is now one
  Postgres database, with a frontend and a backend commented out, instead of a three-part app with paths that don't exist.

## 0.7.0

- `watch` pushes free-tier usage to the stack's `observability` component over OTLP (#87): gauges
  `freeweave_quota_used`, `freeweave_quota_limit` and `freeweave_quota_ratio` labelled `provider`, `key` and
  `confidence`, so quotas can be graphed and alerted on in Grafana. On when `up` deployed one; `--no-metrics` turns it
  off; in CI it reads `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_HEADERS`. A hand-written OTLP/JSON payload,
  no SDK. Tested on Grafana Cloud Free: 54 series accepted.
- Netlify adapter (#53): static frontends on Netlify Free with the file-digest deploy API (only changed files are
  uploaded), `/__freeweave/env.json`, and `spa` / `proxy` as a generated `_redirects`. `verify` returns the Netlify
  user. No usage API, so no `quota`. Terms reviewed: commercial use allowed, no clause about avoiding limits, one
  account (AUP 7). The meta notes the catch: 300 credits a month, 15 per production deploy, and running out pauses
  every project on the team.
- Mesh: proof that it works. After deploying, `up` probes `/__freeweave/mesh` on every internal backend, unsigned
  (expects 401, or `report`) and signed as each caller (expects 204), and says which edges are verified, open
  (middleware missing), refused (stale key) or unanswered. A fresh Worker's 404 page is retried for up to 30 s.
  `freeweave mesh status` runs the same check any time and exits 1 when an edge is open or refused. `freeweave graph`
  marks internal backends, puts a lock on each edge into one (🔒 verified, 🔓 report, ⚠ open or refused, ◌ never
  probed) and counts verified private links. Tested on Cloudflare: both edges verified right after `up`.
- Secrets, phase 1. `freeweave secrets set NAME` keeps a value for `${env.NAME}` in the OS keychain
  (`secret:<project>/<NAME>`), by hidden prompt or `--stdin` only: a value given as an argument is refused, so it never
  lands in shell history. `secrets list` shows names, where each value comes from and which components read it, never
  values; `secrets rm` forgets one. `${env.NAME}` is now looked up in the shell, then the keychain, then `.env`, and
  `up` prints the source of each. `up` also warns when an env value written into stack.yaml looks like a secret (Stripe,
  GitHub, Slack, AWS, Google and AI keys, private keys, JWTs, URLs with a password, long random strings, or a literal
  under a name like `*_SECRET`). state.json records only the names.
- Cloudflare: a Worker can now call another Worker of the stack. Fetching a `workers.dev` URL on the same account
  fails with error 1042, so a frontend's `proxy` to a Cloudflare backend returned Cloudflare's 404 page, and a Worker
  calling another by URL failed the same way. A Worker now gets a service binding for each Worker it depends on
  (`api` → `env.API`), the proxy routes through it, and `meshFetch` uses it when the Worker has one. Found in a live
  mesh test on a real account: proxy and caller Workers signed, unsigned and forged calls answered 401, `/health`
  open, dot segments not public, `X-Forwarded-For` from Cloudflare (a spoofed one dropped), `report` mode letting
  unsigned calls through; then deleted with `down`.
- Private wiring (mesh), phase 1 of 3. A backend with `ingress: internal` can only be called by the components wired
  to it in stack.yaml: each edge gets a key derived (HKDF) from a per-project master key in the OS keychain, callers
  sign every request (`X-FreeWeave-Mesh` v1: HMAC-SHA256 over method, host, path and query, and the forwarding
  headers, 60 s window) and the receiver checks it. `mesh.mode: report` (default) logs unsigned calls and lets them
  through, `enforce` answers 401; `publicPaths` stay open for health checks and webhooks. The Cloudflare proxy Worker
  signs on its own and drops signature headers sent by browsers. The new `@freeweave/mesh` package
  has the receiver middleware for Express, Hono and Workers and `meshFetch`, which also reaches peers by component
  name (`http://api/...`); its test vectors are for helpers in other languages. `up` stops before deploying when a
  call can't be signed (a browser calling an internal backend directly, a Vercel proxy, a Python caller) in
  `enforce`, and warns in `report`. Design for the rest, and for one place for secrets: docs/guide/mesh.md and
  docs/guide/secrets.md.
- `graph` dashboard: clusters wrap to the next row instead of scrolling sideways. Each cluster shows the quotas for
  layers it runs (or that are already in use) and folds the rest under "N more". Every bundled quota has a readable
  name, and names wrap instead of being cut off. Estimated numbers (Render instance hours) read `~N%` with an `est.`
  tag. With `--live`, quotas at 80% or more, or on track to run out before they reset (from `.freeweave/usage.jsonl`,
  which `watch` writes), turn orange or red and are gathered in a banner at the top with links to their rings.
- Grafana Cloud: an `observability` component no longer counts against `stacks`. Every Free org already has its
  one stack and `deploy` reuses it, so on a new account the planner rejected Grafana with `stacks 2/1`. Checked
  against a real Free org (#83): `up` reuses the stack and makes a write-only token, a trace sent with
  `${obs.otlpHeaders}` is accepted (401 with wrong credentials), and `down` deletes the policy and keeps the stack.
- `detect` drafts a Redis cache (`cache`, `engine: redis`) next to the main database from a Redis client: ioredis,
  node-redis or redis-py get `REDIS_URL: ${cache.redisUrl}` (or the app's `REDIS_URL`/`CACHE_URL`/`KV_URL` name),
  the Upstash SDK gets `UPSTASH_REDIS_REST_URL` and `_TOKEN`. A Worker with a TCP client gets a note to use
  @upstash/redis.
- State records its project (#90). `up`, `down` and `relocate` refuse a stack whose `project` differs from the one
  deployed in the directory, instead of sharing `.freeweave/state.json`, where the second project's `down` deleted
  the first's resources too. Once `down` deletes everything, the directory is free again. `down` names deployed
  components that are no longer in the stack file before deleting them. States written before this record no
  project and are adopted by the next `up`.
- TiDB Cloud adapter and the `mysql` engine: a `database` with `engine: mysql` becomes a TiDB Cloud Starter cluster
  (MySQL-compatible; five free per organization, each with 5 GiB of row storage and 50 million Request Units a month,
  throttled rather than billed past that). No spending limit is ever set. The key is `PUBLIC_KEY:PRIVATE_KEY` (HTTP
  Digest). Outputs `host`, `port`, `user`, `database`, secrets `url` (mysql2 TLS), `prismaUrl` (`sslaccept=strict`),
  `password`. `status` counts Starter instances.
- `detect` drafts MySQL from a Prisma or Drizzle MySQL config or a driver (mysql2, mysql, PyMySQL, mysqlclient,
  aiomysql) and wires `${db.url}`, or `${db.prismaUrl}` for Prisma, instead of noting that MySQL isn't supported.
- Upstash adapter: `queue` components on QStash. `up` creates a queue on the account's free QStash (in us-east-1 or
  eu-central-1, whichever is nearer `regionHint`) and outputs `url`, `enqueueUrl` and secrets `token`,
  `currentSigningKey`, `nextSigningKey`. QStash delivers each message to an HTTPS URL, so a queue some backend
  `consumes` is never placed there (new `queueDelivery: "url"` in adapter meta). Free plan: 10 queues and 1,000
  deliveries a day, retries included (`queueMessages`, planned from `expectedMessagesPerDay`). `status` counts queues.
- `detect` drafts a QStash queue (`pin: upstash`) for `@upstash/qstash` or `qstash` and wires its env.
- Backblaze B2 adapter: a `storage` component becomes a private B2 bucket (10 GB free, no payment method needed) and an
  application key limited to that bucket, for S3 clients (`bucket`, `endpoint`, `region`, `accessKeyId`, secret
  `secretAccessKey`). The key is `KEY_ID:APPLICATION_KEY`. Bucket names get a random suffix because they are global.
  `down` refuses while the bucket still has files. B2 has no usage API, so `status` shows none.
- Render deploys `runtime: node` backends on its native Node.js runtime, so an Express or other Node API that `detect`
  drafts can be placed without a Dockerfile. Built from `repo:` like Docker services; the new backend fields `build`
  and `start` set the commands, otherwise they come from package.json in `path` (the lockfile picks npm, pnpm or
  yarn; the `build` script runs after install; the `start` script, or `node <main>`, starts it). Redeploys update the
  commands. The app must listen on `process.env.PORT`.
- `@freeweave/core`: `jsonClient` has `patch`.
- Render deploys `runtime: python` backends on its native Python runtime. Without `build`/`start`, the commands come
  from `path`: uv (`uv.lock`), Poetry (`poetry.lock`), pip (`requirements.txt`) or `pip install .`, and uvicorn for
  FastAPI, gunicorn for Flask and Django (project from manage.py), otherwise `python <main>`, all on `0.0.0.0:$PORT`.
- `examples/render-native`: FastAPI (pip, uv), Flask (pip, Poetry), Django and Express apps, each deployed to a Render
  free web service with `freeweave up` to check the derived build and start commands.
- `detect` drafts FastAPI, Flask and Django backends from requirements.txt or pyproject.toml (with `path:` and a
  `repo:` reminder for Render), and Postgres or MongoDB from Python drivers (psycopg, asyncpg, pymongo, motor…).
- `observability` layer and Grafana Cloud adapter: an OTLP endpoint for logs, metrics and traces on Grafana Cloud Free
  (10,000 active series, 50 GB of logs and 50 GB of traces a month, 14-day retention, one stack per organization).
  The key is `ORG_SLUG:glc_…`, a Cloud Access Policy token. `up` reuses the org's stack or creates one near
  `regionHint`, then makes an access policy limited to that stack with only `metrics:write`, `logs:write` and
  `traces:write`; outputs `otlpUrl` and the secret `otlpHeaders` for `OTEL_EXPORTER_OTLP_HEADERS`. `down` deletes the
  token and policy, and the stack only if `up` created it. `status` reads stacks and active series from the stack and
  this month's logs and traces from the billed-usage API, and warns about usage over the included amount or anything
  due. `expectedLogsGBPerMonth`, `expectedTracesGBPerMonth` and `expectedActiveSeries` feed the planner. `detect`
  drafts one from an OpenTelemetry SDK or OTLP exporter dependency.

## 0.6.0

- `queue` layer: a message queue for background jobs, deployed as a Cloudflare Queue on the Workers Free plan (10,000
  queues, 10,000 operations a day, 24-hour retention). A Worker that references a queue in `env` gets a `queue`
  binding to send; a backend with `consumes: [jobs]` is attached as the queue's consumer and placed on the queue's
  provider. `expectedMessagesPerDay` counts three operations a message. `status` reads queue operations today
  (GraphQL Analytics) and the number of queues. Queues are stateful: created once, never relocated. `detect` drafts
  one from `queues` in wrangler config. Tokens need *Queues: Edit* to deploy and *Queues: Read* to read usage.
- MongoDB Atlas adapter: `engine: mongodb` databases on a Free (M0) cluster. Token is an organization service
  account (`CLIENT_ID:CLIENT_SECRET`, OAuth client credentials). `up` creates a project named after the component with
  one M0 cluster in the nearest AWS region that offers it, a database user and an open access list, waits until it is
  ready and stores the `mongodb+srv://` URL in the keychain; `down` deletes the cluster and then the project. One Free
  cluster per organization: Atlas allows one per project, but its Cloud Terms (§7(b)(iii), reviewed 2026-12-07) forbid
  use meant to exceed usage limits. `status` counts Free clusters and warns about paused ones.
- `detect` recognises MongoDB (`mongodb`, `mongoose`, a Prisma `mongodb` datasource) and wires the backend's URL
  variable; with Prisma it uses the name in `url = env("…")`.
- `@freeweave/core`: `jsonClient({ headers })` adds or replaces request headers, such as a versioned `Accept`; error
  messages also read a `detail` field.

## 0.5.2

- Upstash adapter (#52): `engine: redis` databases on Upstash's free plan. Token is `EMAIL:API_KEY` (a Developer API
  key); verify, live usage from the Developer API (databases, storage, commands and bandwidth this month), and deploy
  of one Redis database per account near `regionHint`, asking for the free plan and deleting one that comes back on
  another. Outputs the REST `url`; the REST tokens and a `rediss://` URL are secrets. Terms reviewed (2026-12-07):
  commercial use allowed, one free account per person, and a free database with no requests for a week may be
  deleted, so use it as a cache or queue.
- `@freeweave/core`: `jsonClient({ auth: "basic" })` sends the token (`user:password`) as HTTP Basic, for providers
  whose API takes that instead of a bearer token.
- Render's terms reviewed (2026-12-06): third-party deployment tools are allowed (Terms §1.4); free instances are not
  for production, so commercial stacks still stay off Render. README tells the story of a real app on three clouds.

## 0.5.1

- `proxy` on a frontend (`/api: ${api.url}`) forwards a path to a backend on another cloud, so the browser sees one
  origin: the backend's cookies are first-party (Safari drops cross-site ones) and no CORS is needed. Cloudflare
  runs it in the frontend's Worker, Vercel as rewrites. The graph labels these links `proxy /api`.

## 0.5.0

- `up` skips redeploying code that hasn't changed (same spec, resolved env, wiring and files read); `--force`
  redeploys it anyway. Backends built from a Git repository are always redeployed.
- Render adapter (#54): token verify, estimated free instance hours, and `runtime: docker` backends built by Render
  from a Git repository (`repo`, `branch`, `path`, `dockerfile` in stack.yaml) on the free plan, waiting until the
  deploy is live. No databases: Render's free Postgres is deleted after 30 days. Terms say not for production, so
  commercial stacks stay off it; terms not yet reviewed by a maintainer.
- `${env.NAME}` in stack.yaml passes a value from the environment `up` runs in (or a `.env` next to stack.yaml) as
  a secret, for keys only you have, such as a JWT secret.
- `keys add <provider> --keychain` registers a token another project on this machine already saved, instead of asking
  for it again.

## 0.4.3

- `examples/multi-cloud`: a static site on Vercel, a Worker on Cloudflare and a Neon database reached through
  Hyperdrive, deployed end to end on free accounts (Gate 1 across three providers).
- Cloudflare adapter page: Hyperdrive caches reads for up to a minute; how to read fresh after a write.
- Turso's terms are reviewed (2026-12-06): still non-commercial, no clause on working around limits or on
  multiple accounts, so nothing changes in placement except that Turso no longer counts as unreviewed.

## 0.4.2

- `up` creates the account's workers.dev subdomain when a new Cloudflare account has none (named after the account
  id; rename it in the dashboard any time). It does this before uploading, and if it can't, the Worker or frontend
  fails with what to do instead of deploying without a URL and failing a later component on a missing `url`.
- `examples/cloudflare-edge/stack.no-r2.yaml`: the demo without R2, for accounts with no payment method.
- Turso adapter (#51): token verification (`GET /v1/user`), live usage (databases, storage, rows read and written
  this calendar month) and SQLite database deploys with a `libsql://` URL and a secret `authToken`. The free plan's
  terms are non-commercial and not yet reviewed by a maintainer, so the planner keeps commercial stacks off it.

## 0.4.1

- Releases are published with npm trusted publishing (OIDC from GitHub Actions); no npm token is stored.
- The npm page for `freeweave` lists every command and what each provider can deploy, including Vercel static
  frontends and Cloudflare Hyperdrive.
- README: install with `npm i -g freeweave`, npm badge, links to both published packages.

## 0.4.0

First npm release: `npx freeweave`.

- `@freeweave/core` is published alongside the CLI, at the same version, so community adapters can
  `import type { ProviderAdapter } from "@freeweave/core"`.
- `freeweave up` deploys in dependency order and wires outputs into the next component:
  Cloudflare D1, R2 and Workers (with native D1/R2 bindings), Neon and Supabase Postgres projects.
- Stateful resources are reused, never recreated; a plan that would move something already deployed stops instead.
- Database passwords and connection strings are stored in the OS keychain only; `up` refuses to create anything
  if the keychain is unavailable.
- A Worker that reads a Neon or Supabase database gets a Hyperdrive config bound under the database's name
  (`env.PG.connectionString`); stale configs are removed on redeploy and with the Worker. `hyperdrive: false` opts out.
  `status` tracks Hyperdrive configs (10 per account) and queries today (100,000).
- `freeweave mcp`: status, plan, up and doctor as MCP tools over stdio (`claude mcp add freeweave -- npx -y freeweave mcp`);
  `freeweave_up` previews until called with `confirm: true`.
- Documentation site (English and Korean) at https://xjvmdutl.github.io/freeweave/; adapter pages are generated from
  each `meta.ts`, so the limits and terms shown are the ones the planner enforces.
- `freeweave detect` and `init`: draft `stack.yaml` from the repository (frameworks, wrangler, Prisma, Drizzle,
  `.env.example`), with a comment per guess and notes on what a static deploy can't do; also the `freeweave_detect` MCP tool.
- Community adapters: `freeweave-adapter-*` packages listed in the project's `package.json` are loaded at startup,
  checked for shape, and held to conservative terms until reviewed. `freeweave adapters` shows each one's source.
- Nightly API contract workflow: each adapter runs against its real API when its `CONTRACT_<PROVIDER>_TOKEN` secret
  is set, and opens a `contract-failure` issue when a response no longer fits.
- `examples/cloudflare-edge`: Worker + D1 + R2 on Cloudflare's free plan, no build step.
- `freeweave graph`: the stack as provider clusters with live usage bars and its wiring, as a self-contained HTML
  dashboard (`--open`) or a Mermaid flowchart (`--format mermaid`); cross-cloud links are highlighted.
- Supabase `url` is the shared-pooler address from the Management API, which works over IPv4; the direct address
  (IPv6-only on the free plan) is kept as `directUrl`. A project that boots slowly is recorded instead of orphaned.
- `freeweave down`: deletes what `up` created (D1, R2, Workers, Neon and Supabase projects), dependents first;
  data needs the project name typed, or `--yes --delete-data`; `--keep-data` deletes code only.
- Frontend deploys on Cloudflare Workers static assets: `dist:` (static build folder) and `spa:`; the frontend's public
  env is published as `/__freeweave/env.json`; secret-derived env is refused for frontends.
- `examples/cloudflare-edge` is now a full stack: static web page → Worker API → D1 + R2.
- `freeweave watch`: reads usage on an interval (or `--once` for cron/GitHub Actions), keeps a 35-day usage log,
  alerts at `warnAt`, at the limit, or when the trend runs out before the reset; Discord/Slack webhooks, 6-hour de-dupe.
- Planner counts quotas a new component takes just by existing (`perComponent`): a new Supabase database needs one of
  the two free projects. Rejections name the quota (`activeProjects 3/2`). `up` plans on live usage by default (`--offline`).
- Cloudflare usage now includes D1 rows read/written today (5M / 100k per day) and R2 Class A/B operations this
  month (1M / 10M).
- Terms watch: adapters list the pages their limits and terms come from (`meta.sources`); a monthly workflow
  re-reads them, compares the lines with numbers (limits) or the whole text (terms) with the last snapshot
  (kept on the `terms-snapshot` branch) and opens or updates a `terms-change` issue with the diff.
- `watch` alerts for a limit that is over or about to run out name a move to plan
  (`freeweave relocate api --to vercel`); `up`'s "already on another provider" stop shows the same command.
- `freeweave relocate <component> --to <provider>`: dry-run plan for moving a deployed component — steps,
  approval (typed name for data), components to redeploy, and every blocker at once (no key, commercial, quota from
  live usage, layer/engine, pinned, 30-day ping-pong).
- `relocate --apply` for frontends and backends: create on the target, health-check its url (retried), redeploy
  the components that read it; the original stays until `--finish` (deletes it, starts the 30-day window);
  `--rollback` and `--resume` work from any saved step; `up`/`down` wait while a move is under way.
- `relocate --apply` for Postgres databases: typed-name approval, source made read-only, `pg_dump` → `pg_restore`
  (`--clean`, so a retry replaces a partial copy), row counts compared per table before the switch; only `public`
  out of Supabase; `--rollback` makes the source writable again; `--no-freeze` when you stop writes yourself.
  Passwords reach the tools through `PGPASSWORD`, never the command line. CI runs the copy against two real Postgres 16s.
- Vercel frontend deploys: the static build goes out as a production deployment (only files Vercel lacks are
  uploaded), with the same `/__freeweave/env.json` and `spa:` rewrites as Cloudflare; `down` deletes the project.
- Workers are bundled with esbuild during `up`: `main:` can point at TypeScript or JavaScript source with npm imports;
  `node:*` imports turn on `nodejs_compat`; `bundle: false` uploads a built file as it is.
- `freeweave --version`.

## 0.3.0

- Token verification for Supabase (user id from `/v1/profile`), Neon (`/users/me`) and Vercel (`/v2/user`).
- Live usage for Supabase (active projects, DB and Storage size) and Neon (storage per project and total).

## 0.2.0

- Cloudflare token verification and live usage: Workers requests today, D1 and R2 storage.
- API tokens in the OS keychain; `FREEWEAVE_<PROVIDER>_TOKEN` for CI. `keys add | remove | list`, `status`, `plan --live`.
- Free-tier limits and terms verified against official docs for Cloudflare, Vercel, Supabase and Neon.
- Per-resource quota caps (e.g. 500 MB per D1 database).

## 0.1.0

- Planner: hard filters + weighted score (headroom, latency, colocation, reliability), deterministic.
- Compliance guards: one account per provider, commercial filter, ping-pong rule, intent clauses.
- `stack.yaml` schema, wiring with `${component.output}`, quota exhaustion forecast.
- CLI: `init`, `adapters`, `keys`, `plan`, `doctor`.

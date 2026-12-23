# Commands

| Command | What it does |
| --- | --- |
| `demo [--port 8081] [--no-open] [--no-dashboard]` | Try it with no account or key: a sample app's plan, usage and dashboard on made-up data. Nothing is created and nothing leaves the machine |
| `init [--accept-tos]` | Accept the terms notice; write `stack.yaml` (drafted from the repo when possible) |
| `detect [dir] [--write]` | Print a `stack.yaml` draft for a repository |
| `adopt [--providers a,b] [--select 1=db,…] [--write] [-f file] [--project <name>]` | List what already exists on your registered accounts and bring the chosen resources under FreeWeave without recreating them. Read-only at every provider |
| `adapters` | List adapters, where they come from, and their terms facts |
| `keys add <provider> [--account <id>] [--token-stdin \| --keychain]` | Verify a token and store it in the keychain; `--keychain` registers one another project already saved |
| `keys add <provider> --setup [--project <id>] [--keyless]` | Print how to make the token with the right permissions: the steps, and for Cloud Run one `gcloud` script. Prints only |
| `keys remove <provider>` / `keys list` | Forget a provider / list registered ones |
| `secrets set <NAME> [--stdin]` | Keep a value for `${env.NAME}` in the OS keychain (hidden prompt or stdin, never an argument) |
| `secrets list` / `secrets rm <NAME>` | Names, where each value comes from and which components use it; never values / forget one |
| `secrets export [-o file] [--no-tokens]` / `secrets import [file]` | One passphrase-encrypted bundle of the project's tokens, secrets, outputs, master key and state, for another machine or CI (`FREEWEAVE_SECRETS`) |
| `status [--warn-at 0.8]` | Live free-tier usage per provider, and whether each deployed resource still exists |
| `plan [-f file] [--providers a,b] [--live] [-v]` | Where each component would go, and why, and what the free plan does to it (cold starts, throttled CPU, what scheduled wake-ups cost). With no account registered it previews against every provider. `--live` also checks each key's permissions |
| `up [-f file] [--offline] [--force] [--recreate <component>] [--domain-wait <min>] [--allow-unguarded <provider>] [--yes]` | Create and wire everything; asks first |
| `guard [provider …]` | Is the [spend guard](./spend-guards.md) of each provider that can bill you in place? Exit 1 if one isn't |
| `guard setup <provider> [--yes]` | Create what the provider's API allows of its guard (Cloud Run: budget + Pub/Sub topic, and the kill switch when Cloudflare is registered), print the rest |
| `guard confirm <provider>` | Record that you set up a guard FreeWeave can't check (B2 Caps & Alerts) |
| `down [component …] [--keep-data] [--include-adopted] [--yes [--delete-data]]` | Delete what `up` created; adopted resources only with `--include-adopted` |
| `run [-f file] [-c <component> \| --all-outputs] -- <command> [args…]` | Run a local command (e.g. DB migrations, dev server) with the stack's resolved outputs and keychain secrets in its env |
| `mesh status [-f file] [--env <name>]` | Probe every link into an internal backend, live; exit 1 if one is open or refused |
| `mesh rotate <edge \| --all> [--apply] [--finish \| --rollback] [--env <name>]` | Zero-downtime mesh key rotation (two-phase staging by default, or `--apply` to deploy dual-key, probe, and revoke old key automatically) |
| `graph [--live] [--open] [--format html\|mermaid] [-o file]` | The stack as provider clusters with its wiring |
| `dashboard [--port 8081] [-f file]` | A local page (127.0.0.1 only) to add, wire and edit components in `stack.yaml`, see placement and usage, and run `up` |
| `watch [--once] [--interval <min>] [--webhook <url>] [--no-metrics]` | Track usage, forecast limits, alert; show compute time (Cloud Run vCPU-s / GiB-s) against the free tier; push the usage to the stack's observability component |
| `relocate <component> --to <provider> [--apply]` | Plan or start a move to another provider |
| `relocate <component> --resume \| --rollback \| --finish` | Continue, undo or complete a move |
| `doctor` | Stale terms reviews, unverified limits and missing spend guards |
| `mcp` | Serve the tools to Claude Code and other MCP clients |

## keys add --setup

Prints what to create at the provider and with which scopes, then the `keys add` command; it runs nothing and needs
no `init`. Cloudflare, Backblaze B2 and TiDB Cloud get the console page, the permissions or role, and what to paste.
Google Cloud Run gets one bash script (the steps are its comments, so `> setup.sh` saves it) that enables the APIs,
creates `freeweave-deployer` and `freeweave-runtime`, grants the roles the adapter's calls need and nothing more, and
makes a key, or, where the organization blocks keys or with `--keyless`, sets up impersonation
([Google Cloud Run without a key](./getting-started#google-cloud-run-without-a-key)). `--project` fills in the project;
without it the script uses `gcloud config get-value project`, or `PROJECT=<id>`. Other adapters point to their page.

## Permission preflight

`plan --live` and `up` (unless `--offline`) ask each provider, read-only, whether the registered key may do what the
stack needs, before anything is created. Each missing permission is listed with the exact role to grant, and the
commands that grant them all; FreeWeave never runs them. `up` stops when a deploy permission is missing and goes on
when only usage reading is (`status` would miss part of it), or when the check itself can't run. Cloud Run checks with
`testIamPermissions` on the project and on its two service accounts, plus which APIs are enabled; Cloud Scheduler's
write permissions are asked only when a backend has `schedules`. The check lives in the CLI, so the planner stays
offline and deterministic.

## detect

Reads `package.json` files (up to two levels down), wrangler config, `next.config`, Prisma and Drizzle config and
`.env.example`, then drafts components: static frontends (Vite, Next.js static export, Astro, SvelteKit, Nuxt, CRA),
edge or Node backends with their entry file, Postgres or SQLite, R2/S3 storage. Env names come from your
`.env.example`, so the draft uses the names your code already reads. What a static deploy can't handle (a Next.js app
without `output: "export"`) is listed as a `NOTE` at the top.

## adopt

For a stack that already runs on free plans. `adopt` asks each registered provider, read-only, what exists on the
account (Cloudflare Workers, D1, R2 and queues; Neon and Supabase projects; Render web services; Cloud Run services;
Vercel projects; Netlify sites) and prints a numbered list. Nothing is created, changed or deleted at a provider.

```sh
freeweave adopt                                  # list only
freeweave adopt --select 1=db,3=api              # dry run: what stack.yaml and state would get
freeweave adopt --select 1=db,3=api --write      # write them
freeweave adopt --write                          # in a terminal: asks which, and their names
```

A pick is a number from the list or `provider:resourceId`, with `=component` to name it (otherwise the name comes
from the resource, without the `<project>-` prefix). With `--write`, each one becomes a component in `stack.yaml`,
pinned to its provider (comments in the file are kept; a missing `stack.yaml` is created, its project from
`--project` or the directory name), and a record in `.freeweave/state.json` marked `adopted`. Then `status`, `watch`,
`graph`, `dashboard` and the spend guards cover it.

What a provider can't return after creation, a database's connection string, is asked for in a hidden prompt and
kept in the OS keychain, as `up` keeps its own; without a terminal, run `adopt` again in one later. `adopt` checks
the same rules as `up`: one account per provider, this directory's state belonging to this project, and no
non-commercial free plan when `usage: commercial`. Paid plans and regions outside the free ones are flagged in the list.

`up` never redeploys an adopted backend or frontend (its code is built elsewhere), and `down` leaves adopted resources
alone unless you pass `--include-adopted`, which then asks for the project name as it does for data.

## plan

Below the placement table, `plan` lists what each provider's free plan does to the component at run time, from facts the
adapter declares (`freeTier` in its meta) and your `stack.yaml`. Nothing is called; it is the same answer every time.

```text
Free-tier side effects
  api on cloudrun
    ~ scales to zero: after about 15 min without requests it stops, and the next request waits for a cold start, the app's own start time included (~66 s, expectedStartSeconds).
    ~ CPU is only allocated while a request is served: startup runners (CommandLineRunner, init scripts), background threads and in-process schedulers (@Scheduled, node-cron) crawl or stop between requests, so a readiness check that waits on them can stay down while liveness is up.
    ~ schedules wake it about 8,760 times a month: ≈ 8,760 vCPU-s (4.9% of the 180,000 free) and 8,760 GiB-s (2.4% of the 360,000 free), before any real traffic; calls come within 15 min of each other, so it stays warm.
  db on neon
    ~ scales to zero: after about 5 min without connections it stops, and the next connection waits while it wakes, so keep connect timeouts and retries generous.
  Assumed: a scheduled call runs 1 s (set schedules[].expectedSeconds); Google Cloud Run instance: 1 vCPU, 1 GiB, billed only while starting or serving; cron runs counted over a year in UTC, averaged to a month of 30.4 days.
```

Today that covers Cloud Run (stops after about 15 minutes idle, CPU only during requests), Render (spins down after
15 minutes, about a minute to wake), Neon (suspends after 5 minutes) and MongoDB Atlas (paused after 30 days without
connections). The wake-up cost counts every run of each `schedules` cron over a year and multiplies it by the call's
run time and the instance's size; a call that comes more than the idle time after the last one also pays the app's
start. Give your own numbers with `expectedSeconds` on a schedule and `expectedStartSeconds` on the backend
([stack.yaml](./stack-yaml.md)); every number that rests on a default is listed under "Assumed". These warnings don't
change the placement.

## up

Plans with live usage (unless `--offline`), shows what it will create or redeploy, checks every token, each key's
permissions (see [preflight](#permission-preflight)) and the keychain, then asks. It stops at the first failure; everything deployed before it is recorded, so the next run
continues. A component the plan would move elsewhere is never recreated: use `relocate`.

Code that hasn't changed since the last `up` is not redeployed: the same spec, the same resolved env, the same
components it is wired to and the same files it read. `--force` redeploys it anyway. A backend built from a Git
repository (`repo`) is always redeployed, because its source can change without anything here changing.

Before planning, `up` asks the provider whether each resource it deployed is still there (Cloudflare, Neon and Render
so far; not with `--offline`). Code that was deleted at the provider is deployed again. A deleted database, bucket or
queue stops `up` before it touches anything, because a new one would be empty: restore it at the provider if you can,
or accept the loss with `--recreate <component>`. Only a clear "not found", for the account the resource was deployed
on, counts as deleted; a missing permission or a network error doesn't. `--recreate` refuses anything that still
exists or that couldn't be checked.

After deploying, `up` attaches each component's [`domain`](./stack-yaml.md#custom-domains). If `cloudflare` is
registered and manages the domain's active zone (with `Zone:Read` and `Zone:DNS:Edit`), `up` automatically upserts
the required `CNAME` / `A` / `AAAA` / `TXT` / `MX` records in DNS-only mode (`proxied: false`) so external hosts can
complete ACME verification; pass `--no-dns` to skip automatic DNS updates and print manual records instead. It then
checks every 15 seconds until the certificate is issued, for up to `--domain-wait` minutes (default 10; `0` checks
once). A domain still pending isn't an error: run `up` again later to check it, which redeploys nothing unchanged. A
domain the provider refuses makes `up` exit with 1.

A provider that can bill you (Cloud Run, B2) gets nothing until its [spend guard](./spend-guards.md) is in place or
you confirmed it with `guard confirm`; `up` checks this even with `--offline`. `--allow-unguarded <provider>` deploys
there anyway.

## down

Dependents go first. Deleting a database, bucket, queue, observability stack or email provider needs the project name
typed (or `<project>/<env>` when `--env <name>` is set), or `--yes --delete-data`.
`--keep-data` deletes code only. R2 buckets must be empty. Resources brought in with `adopt` are kept unless you pass
`--include-adopted`, and then need the project name typed too: they are your originals.

A resource that was already deleted at the provider no longer stops `down`: when the delete fails, `down` asks the
provider, and if it answers "not found" for the account the resource was deployed on, only the record is removed
(Cloudflare, Neon and Render so far). Any other failure still stops it.

## dashboard

Serves a page on `127.0.0.1` (port 8081 unless `--port`) and prints its address, with a random token that changes
every run. Pass `--env <name>` to manage a named environment (shown as a badge in the header). The page reads and writes `stack.yaml`, every edit checked by the same schema as `plan` and `up`, with the
file's comments kept; shows the plan and live usage; and runs `up --yes` after you confirm in the page, with its log
streamed in. Secret values typed into it go to the keychain only. See [Dashboard](./dashboard.md).

## watch

Each reading goes to `.freeweave/usage.jsonl` (35 days kept). Alerts fire when a quota crosses `policy.warnAt`, hits
its limit, or is on track to run out before it resets. The same alert is not re-sent for 6 hours. `watch` suggests a
`relocate` but never moves anything.

Each tick also prints a `compute` line for providers whose compute time has a free tier, with the month so far and its
pace to the end of the month:

```text
  compute · Google Cloud Run: 54,000 / 180,000 vCPU-s (30%, on pace for 167,400 this month) · 54,000 / 360,000 GiB-s (15%, on pace for 167,400 this month) · estimated
```

Cloud Run's numbers come from Cloud Monitoring (billable instance time × 1 vCPU and 1 GiB). They are marked
`estimated` because Monitoring counts the key's project only, while the free tier is shared by every project on the
billing account.

When the stack has an `observability` component that `up` deployed, each reading is also pushed to it over OTLP as
gauges, so the quotas show up in Grafana next to your app's own metrics and can be alerted on there:
`freeweave_quota_used`, `freeweave_quota_limit` and `freeweave_quota_ratio`, labelled `provider`, `key` and
`confidence`. That is three series per quota (about 50 for a stack on five providers, against 10,000 on Grafana Cloud
Free). `--no-metrics` turns it off. In CI, where there is no keychain, set `OTEL_EXPORTER_OTLP_ENDPOINT` and
`OTEL_EXPORTER_OTLP_HEADERS` (the values `up` gave the observability component).

Run it from GitHub Actions with the cache keeping the log between runs:

```yaml
on:
  schedule: [{ cron: "17 * * * *" }]
jobs:
  watch:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/cache@v4
        with: { path: .freeweave, key: "freeweave-${{ github.run_id }}", restore-keys: freeweave- }
      - run: npx freeweave watch --once
        env:
          FREEWEAVE_CLOUDFLARE_TOKEN: ${{ secrets.FREEWEAVE_CLOUDFLARE_TOKEN }}
          FREEWEAVE_WEBHOOK_URL: ${{ secrets.FREEWEAVE_WEBHOOK_URL }}
```

## relocate

A dry run lists the steps, the approval and every blocker. `--apply` creates the copy on the target, checks it, and
redeploys what reads it; the original is untouched until `--finish`, which deletes it and starts the 30-day no-return
window. `--rollback` goes back; `--resume` continues after a failure. `up` and `down` wait while a move is open.

Postgres data moves with the move: the source is made read-only, copied with `pg_dump` → `pg_restore`, and row counts
are compared table by table before the backend switches. It needs the PostgreSQL client tools at the source's major
version or newer. If the source can't be made read-only, stop writes yourself and use `--resume --no-freeze`.

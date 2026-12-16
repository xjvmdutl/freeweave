# Getting started

FreeWeave is a CLI. It needs Node.js 20 or newer.

```bash
npx freeweave --help
```

## 1. Describe your app

In your repository:

```bash
npx freeweave init
```

`init` shows the terms notice, then writes `stack.yaml`. If it recognises your app it drafts the file from the code
(see [`detect`](./commands#detect)), with a comment on every guess. Otherwise you get a template. Read
[stack.yaml](./stack-yaml) to adjust it.

## 2. Register one key per provider

```bash
freeweave keys add cloudflare
freeweave keys add neon
```

Each key is verified against the provider, then stored in the OS keychain (macOS Keychain, Windows Credential Manager,
Linux Secret Service). FreeWeave refuses a second account on the same provider. Which token to create, and which
permissions it needs, is on each [adapter page](/adapters/). You can also register and remove provider keys from
`freeweave dashboard` (the **Secrets** tab, or via **Connect…** on the **Checks** tab). In CI, set
`FREEWEAVE_<PROVIDER>_TOKEN` instead.

Not sure which token, or which scopes? Ask first:

```bash
freeweave keys add cloudflare --setup   # the console page and the exact permissions to tick
freeweave keys add cloudrun --setup --project my-project > setup.sh   # one gcloud script
```

`--setup` only prints. For Cloudflare, Backblaze B2 and TiDB Cloud it lists the page, the scopes or role, and what to
paste. For Google Cloud Run it prints one script to review and run in Cloud Shell (or anywhere `gcloud` is signed in as
a project Owner). The script:

1. enables the APIs FreeWeave calls (free);
2. creates `freeweave-deployer`, the account FreeWeave uses, and `freeweave-runtime`, a service account with no roles
   that the service runs as;
3. grants the deployer nine project roles, derived from the adapter's own API calls: Browser, Service Usage Consumer,
   Cloud Run Admin, Cloud Build Editor, Logs Writer, Artifact Registry Administrator, Storage Admin, Cloud Scheduler
   Admin and Monitoring Viewer. Service Account User goes on the two accounts only, not on the project, where it would
   let the key act as every service account, the default Compute one included. There is no Service Usage Admin or
   Service Account Admin: the script enables the APIs and creates the runtime account itself;
4. makes a JSON key and tells you the `keys add` command. If the organization blocks keys
   (`iam.disableServiceAccountKeyCreation`), it makes none and sets up [impersonation](#google-cloud-run-without-a-key)
   instead. It never lifts the policy. `--keyless` does that on purpose.

## 3. See the plan

```bash
freeweave status          # live usage per provider
freeweave plan --live -v  # where each component would go, and why
```

`plan --live` also asks each provider what your key may do (Google Cloud's testIamPermissions, read-only) and lists
every missing permission with the exact role to grant and the command that grants it:

```text
Permissions
✗ cloudrun: 2 permissions missing
    serviceusage.services.use   grant roles/serviceusage.serviceUsageConsumer  — call the project's APIs as the deployer
    monitoring.timeSeries.list  grant roles/monitoring.viewer  — read CPU, memory, requests and egress this month (usage only)
  To fix (review, then run them yourself):
    gcloud projects add-iam-policy-binding my-project --member serviceAccount:freeweave-deployer@my-project.iam.gserviceaccount.com --role roles/serviceusage.serviceUsageConsumer --condition None
    …
```

`up` runs the same check before it creates anything, and stops when a permission a deploy needs is missing. A
permission that only `status` uses is a warning. Cloud Run has the check today; other adapters can add it.

## 4. Deploy

```bash
freeweave up
```

`up` shows the plan and the list of resources it will create or redeploy, and asks before it touches anything.
Run it again after a change: stateful resources are reused, code is redeployed.

On a provider that can bill you (Cloud Run, B2), `up` first wants a [spend guard](./spend-guards.md): a budget with a
billing kill switch, or caps at $0. `freeweave guard` shows what is missing.

## 5. Stay under the limits

```bash
freeweave watch --webhook https://discord.com/api/webhooks/...
freeweave graph --live --open
```

## Fastest start: GitHub login only (no credit card)

If you don't want to set up billing accounts or enter a credit card on your first deploy, start with providers that
sign in with **Continue with GitHub** and have no-card free plans:

| Layer | Providers (GitHub login, no card) |
| --- | --- |
| Frontend | Netlify (commercial OK), Vercel (`usage: personal`) |
| Backend | Render (Node.js, Python, or Docker) |
| Database | Neon (Postgres), Supabase (Postgres), Turso (SQLite), Upstash (Redis) |

A typical full-stack app (static frontend + backend + Postgres) only needs three GitHub-linked accounts and zero
credit cards:

```yaml
project: my-app
usage: personal          # use "commercial" to skip non-commercial plans such as Vercel Hobby

components:
  web:
    layer: frontend
    dist: ./web/dist
    spa: true
    proxy:
      /api: ${api.url}
  api:
    layer: backend
    runtime: node        # node | python | docker
    repo: https://github.com/you/my-app
    path: ./api
    env:
      DATABASE_URL: ${db.url}
  db:
    layer: database
    engine: postgres
```

Run `npx freeweave init --accept-tos`, then either open `npx freeweave dashboard` and click **Connect…** on the
**Checks** tab to paste each token, or run `npx freeweave keys add <provider>` in your terminal. Providers that can
bill you (Google Cloud Run, Backblaze B2) can wait until you actually need them.

## Try the example

The repository has a Cloudflare-only example (static page, Worker, D1, R2) with no build step:

```bash
git clone https://github.com/xjvmdutl/freeweave && cd freeweave/examples/cloudflare-edge
npx freeweave init --accept-tos
npx freeweave keys add cloudflare
npx freeweave up
```

## Google Cloud Run without a key

Many organizations block service-account keys (`constraints/iam.disableServiceAccountKeyCreation`). FreeWeave
doesn't need one: it can act as the deployer through impersonation, so nothing long-lived leaves Google and the policy
stays on.

**On your machine.** Let your own account mint the deployer's tokens (the setup script does this when it can't make a
key, or with `--keyless`), then hand FreeWeave the file `gcloud` writes:

```bash
gcloud iam service-accounts add-iam-policy-binding freeweave-deployer@my-project.iam.gserviceaccount.com \
  --member user:you@example.com --role roles/iam.serviceAccountTokenCreator
gcloud auth application-default login --impersonate-service-account freeweave-deployer@my-project.iam.gserviceaccount.com
freeweave keys add cloudrun --token-stdin < ~/.config/gcloud/application_default_credentials.json
```

That file holds your gcloud login's refresh token, not a key; FreeWeave keeps it in the keychain like any token and
exchanges it for a one-hour token of the deployer. Run `gcloud auth application-default login` again if your
organization makes logins expire.

**In CI (Workload Identity Federation).** GitHub Actions proves who it is with its own OIDC token; Google trusts it for
one repository. Once:

```bash
gcloud iam workload-identity-pools create github --project my-project --location global
gcloud iam workload-identity-pools providers create-oidc github --project my-project --location global \
  --workload-identity-pool github --issuer-uri https://token.actions.githubusercontent.com \
  --attribute-mapping google.subject=assertion.sub,attribute.repository=assertion.repository \
  --attribute-condition "assertion.repository == 'you/app'"
gcloud iam service-accounts add-iam-policy-binding freeweave-deployer@my-project.iam.gserviceaccount.com \
  --project my-project --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/you/app"
```

Then, in the workflow, `google-github-actions/auth` writes a credential config (no secret in it) and FreeWeave reads it
as the Cloud Run token:

```yaml
permissions: { contents: read, id-token: write }
steps:
  - uses: actions/checkout@v4
  - uses: google-github-actions/auth@v2
    with:
      workload_identity_provider: projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github/providers/github
      service_account: freeweave-deployer@my-project.iam.gserviceaccount.com
  - run: FREEWEAVE_CLOUDRUN_TOKEN="$(cat "$GOOGLE_APPLICATION_CREDENTIALS")" npx freeweave up --yes
    env:
      FREEWEAVE_SECRETS: ${{ secrets.FREEWEAVE_SECRETS }}
      FREEWEAVE_SECRETS_PASSPHRASE: ${{ secrets.FREEWEAVE_SECRETS_PASSPHRASE }}
```

Export the bundle with `freeweave secrets export --no-tokens` so it carries no Cloud Run key ([Secrets](./secrets)).
FreeWeave reads the OIDC token from a file or a URL; configs that get it from AWS or a program aren't supported.

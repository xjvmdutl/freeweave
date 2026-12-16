# Dashboard

```bash
freeweave dashboard              # http://127.0.0.1:8081/?token=…
freeweave dashboard --port 9000 -f infra/stack.yaml
```

`freeweave graph` writes a picture. `freeweave dashboard` serves a page on your own machine where you can change the
stack: add blocks, wire them, edit their settings, see where each one would go and why, and deploy. It uses the
tokens already in your keychain (`freeweave keys add`), like the CLI does, so it doesn't run from `FREEWEAVE_SECRETS`.

**`stack.yaml` stays the source of truth.** The page reads it and writes it, so what you do in the page and what you
do in the CLI or an editor are always the same thing. Every edit goes through the same schema check as `plan` and
`up` (unknown fields, wrong values, references to components that don't exist, cycles) before anything is written,
and the file is edited in place: your comments and layout stay. If the file changes on disk while the page is open,
the page reloads it instead of overwriting it.

## What the page does

- **Canvas**: the components grouped by provider, as in `graph`, with the wiring between them. Planned components
  show where `plan` would put them.
- **Add a block**: a database, storage, a queue, an observability endpoint, a frontend (its build folder), a backend
  (an entry file, a Git repo, or a **prebuilt Docker image** such as `nginx:latest`), or a **scheduled call (cron)**
  attached to a backend.
- **Wire**: drag a block's **+** onto another block. You pick one of the target's outputs and the env variable that
  carries it, and `KEY: ${target.output}` is added to the block's `env`. A frontend can instead proxy a path to a
  backend (`proxy: { /api: ${api.url} }`), and a backend can consume a queue (`consumes: [jobs]`). A frontend can't
  take a secret output: its env is public. Click a wire to remove it.
- **Edit**: a block's settings (the fields stack.yaml has for its layer, `image`, `domain`, `pin` and backend `schedules`),
  its env, and the stack's `usage` and `regionHint`.
- **Provider keys & Secrets**: register or remove cloud provider API tokens directly in the **Secrets** tab (or via
  **Connect…** on the **Checks** tab); tokens are verified against the provider, checked against the one-account rule,
  and saved to the OS keychain without ever being sent back to the page. A value typed into a block's secret field
  likewise goes to the OS keychain, as `freeweave secrets set` does, and the block gets `NAME: ${env.NAME}`. It is
  never shown again; the Secrets tab lists names and where each value comes from. An env value written into stack.yaml
  that looks like a key is hidden in the page too.
- **Health**: per-block resource existence (read-only metadata), expected cold-start time, recent errors (existence,
  mesh probe, failed actions), direct links to each provider's console, and an on-demand **Probe URL** button to
  measure live HTTP status and response latency.
- **Per-block actions**: deploy or force-redeploy a single block (`up --only <name>`), relocate a deployed block to
  another provider (dry-run plan, apply, resume, finish, rollback — stateful database moves require typing the component
  name), or delete a deployed resource on its provider (`down <name>` — deleting data still requires typing the project
  name). Removing a block from `stack.yaml` stays separate so changes remain reviewable in git.
- **Spend status & Usage**: the top bar shows spend-guard status and projected monthly free-tier status at a glance.
  The Usage tab reads live free-tier usage (refreshed every 3 minutes), shows end-of-month projections, flags quotas at
  `policy.warnAt` (80% by default) or above, and offers a one-click **Fix** button (relocate or redeploy) when one fits.
- **Placement**: the same plan as `freeweave plan` (your registered providers, or every provider as a preview when
  none is), with each component's score and why the other providers were not picked.
- **Checks**: what stands between the stack and a deploy that stays free, read from the providers and refreshed with
  usage: each placed provider's [spend guard](./spend-guards.md), the credential's missing permissions with the
  role to grant, what the free plan does to each component (cold starts, CPU only during requests, what scheduled
  wake-ups cost), and a **to-do** list built from them (register a provider, set up a guard, grant a permission, set
  an `${env.NAME}` that has no value). The count of to-dos shows on the tab. **Deploy** runs the same checks.
- **Deploy**: after you confirm in the page, runs `freeweave up --yes` (or a per-block redeploy, relocate, or delete) in
  the dashboard's process and streams its log into the page. One operation at a time; edits wait until it ends. `up`
  does all its usual checks first.

## Security

The dashboard can change your stack and deploy with your keys, so it only answers your own browser:

- It listens on `127.0.0.1` only, never on the network.
- Every request needs the random token in the address it prints (a new one each run), compared in constant time.
  The page sends it in a header; the address is the only place it appears.
- Requests whose `Host` isn't `127.0.0.1:<port>` or `localhost:<port>` are refused, so a web page that points a domain
  at 127.0.0.1 (DNS rebinding) gets nothing. Writes need an `Origin` of the dashboard itself, cross-site requests are
  refused, the API takes JSON only and sends no CORS headers.
- The page is one self-contained file with a strict Content Security Policy: no external scripts, styles or fonts.
- No response carries a token, a keychain value or a secret output (database passwords, connection strings). Secret
  values only travel from the page to the keychain.

Don't share the address while the dashboard runs. Ctrl+C stops it.

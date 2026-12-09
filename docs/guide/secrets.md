# Secrets

::: warning Partly built
Phase 1 works: `secrets set / list / rm`, the keychain lookup for `${env.NAME}`, where each value came from in `up`,
and the literal-secret warning. The rest of this page is the design; the phases at the end say what comes next.
:::

A stack's secrets are spread over four places today: provider tokens (keychain), deploy outputs such as database
passwords (keychain), values you supply for `${env.NAME}` (your shell or a `.env` file), and, with
[mesh](./mesh.md), signing keys. The goal is one place to set, see, carry and rotate all of them, with values only
in the OS keychain and in each provider's own secret store.

## Rules

1. **Values are never written anywhere but the keychain and the provider's secret store.** Not `state.json`, not
   logs, not the plan, not the graph, not `.freeweave/`.
2. **Values go in only by hidden prompt or stdin.** Never as a command-line argument (it would land in shell history).
3. **The MCP tools can list names but can't read or set values.** An assistant driving FreeWeave never handles a secret.
4. **Every value is passed to providers as a secret** (secret env, `secret_text` on Cloudflare), as today.

## Setting a value

```bash
freeweave secrets set STRIPE_KEY          # hidden prompt, or --stdin
freeweave secrets list                    # names, kinds and where each is used; never values
freeweave secrets rm STRIPE_KEY
```

It's referenced as now, `STRIPE_KEY: ${env.STRIPE_KEY}`, and looked up in this order:

1. the environment `up` runs in: CI and one-off overrides;
2. the keychain (`freeweave secrets set`);
3. `.env` next to `stack.yaml`.

The keychain beats `.env` so a stale file can't shadow a value you set on purpose. Because the shell wins, a
variable left over from another project could too, so `up` prints where each value came from, never the value:

```
STRIPE_KEY      keychain
SENTRY_DSN      .env
```

The keychain can't list its entries, so `state.json` records the **names** of the secrets set for the project.

`up` also warns when a value written straight into `stack.yaml` looks like a secret (`sk_live_…`, `ghp_…`, a long
random string): it would end up in Git.

## The master key

Each project has one random 256-bit master key in the keychain (`master:<project>`), created the first time
something needs it. Mesh keys are derived from it, and it signs the secret fingerprints below. It is the one
secret that has to travel when the stack is deployed from somewhere else.

## One list

`freeweave secrets list`:

| Kind | Example | Where the value lives | Who sees it |
| --- | --- | --- | --- |
| user | `STRIPE_KEY` | keychain `secret:<project>/<NAME>` | components whose env references it |
| output | `db.password` | keychain `output:<project>/<component>` | components wired to it |
| mesh | `web>api` (epoch 1) | derived from the master key, not stored | that caller and that receiver |
| master | `master` | keychain `master:<project>` | FreeWeave only, never deployed |
| provider token | `render` | keychain (`freeweave keys`) | FreeWeave only, never deployed |

For each one it shows the components it was deployed to and whether they have the **current** value. To know
that without keeping the value, `state.json` keeps `HMAC-SHA256(master, value)` per component and secret. A plain
hash would do for random keys, but a short password could be guessed from it; an HMAC can't be checked without
the master key.

## CI and a second machine

The keychain stays on one machine, but `up` may run in GitHub Actions or on a colleague's laptop. Today provider
tokens can come from `FREEWEAVE_<PROVIDER>_TOKEN` there, but deploy outputs (a database password) can only be
stored in a keychain, so CI can't create a database.

```bash
freeweave secrets export | gh secret set FREEWEAVE_SECRETS   # piped, never shown
freeweave secrets import < bundle                            # on another machine
```

`export` writes one bundle: the master key, user secrets and outputs for the project. Without a keychain, `up`
reads `FREEWEAVE_SECRETS`. A secret created there, such as a new database's password, would have nowhere safe to
go (printing it would put it in the job log), so without a keychain `up` refuses to create a stateful component.
Create it once locally, export again, and CI redeploys code from then on.

## Rotating

Setting a new value changes the env of every component that uses it, so the next `up` redeploys exactly those
(code that hasn't changed is otherwise skipped). Revoking the old value is up to the service that issued it (the
Stripe dashboard, say). Mesh keys rotate with `freeweave mesh rotate` in two phases, so callers and receivers never
disagree. Database passwords are rotated by the provider; `up` picks the new one up.

## Open questions

- Environments (dev and prod in one project) aren't a FreeWeave concept yet. Until they are, use two projects.
- Sharing with a team beyond copying the bundle (a provider's secret manager as the store) is out of scope for now.

## Phases

| Phase | What |
| --- | --- |
| 1 (done) | Master key; `secrets set / list / rm` for user secrets; keychain lookup for `${env.NAME}`; source shown by `up`; literal-secret warning |
| 2 | `export` / `import` and `FREEWEAVE_SECRETS` for CI; `list` with outputs, mesh keys and whether each component has the current value |

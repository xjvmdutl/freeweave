# Secrets

::: warning Partly built
`secrets set / list / rm / export / import`, the keychain lookup for `${env.NAME}`, `FREEWEAVE_SECRETS` for CI,
where each value came from in `up`, and the literal-secret warning work. The per-component "current value" check
under [One list](#one-list) is still design; the phases at the end say what comes next.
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

The keychain stays on one machine, but `up` may run in GitHub Actions or on another laptop. `secrets export` writes one
encrypted bundle with everything the project's keychain holds: provider tokens, user secrets, deploy outputs (database
passwords), the master key, and `state.json` (which holds no secrets, but says what was deployed).

```bash
freeweave secrets export | gh secret set FREEWEAVE_SECRETS   # piped, never shown
freeweave secrets export -o bundle.txt                       # a file only you can read
freeweave secrets import bundle.txt                          # on the other machine
```

- **Encrypted with a passphrase.** You type it twice (hidden), or set `FREEWEAVE_SECRETS_PASSPHRASE`. At least 12
  characters. scrypt (N = 2^17) derives the key and AES-256-GCM seals the bundle, so a wrong passphrase or a changed
  bundle is refused, never half-read. The bundle is one line, so it fits in a GitHub secret.
- **Never on the terminal.** `export` refuses to print the bundle when stdout is a terminal: pipe it or use `-o`.
  `-o` writes the file readable only by you and won't overwrite one.
- **`--no-tokens`** leaves provider tokens out, for a CI that gets them from `FREEWEAVE_<PROVIDER>_TOKEN` instead.
- **`import`** puts the values into this machine's keychain. A directory with no state takes the bundle's
  `state.json`; one that already deployed keeps its own. A provider token for a different account than the directory
  already uses is skipped (one account per provider). A bundle for another project is refused.

### Deploying from GitHub Actions

With `FREEWEAVE_SECRETS` set, every command reads the bundle instead of the keychain, opened with
`FREEWEAVE_SECRETS_PASSPHRASE`; a checkout with no `.freeweave/state.json` gets the bundle's. Nothing written during
the run outlives it, so:

- `up` redeploys code, but **refuses to create a database, bucket, queue or observability component**: its new
  password would have nowhere safe to go (printing it would put it in the job log). Create it once on your machine,
  then export again.
- `up` refuses when the stack has internal backends and the bundle has no master key.
- `relocate` refuses: the new copy's secrets would be lost.
- If a run changes a secret anyway (a provider returns a new password on redeploy), `up` names it at the end: run
  `up` on your machine and export again.

```yaml
# .github/workflows/deploy.yml
on:
  push: { branches: [main] }
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci && npm run build
      - run: npx freeweave up --yes
        env:
          FREEWEAVE_SECRETS: ${{ secrets.FREEWEAVE_SECRETS }}
          FREEWEAVE_SECRETS_PASSPHRASE: ${{ secrets.FREEWEAVE_SECRETS_PASSPHRASE }}
```

Each run starts from the exported `state.json`, so export again after `up` creates something locally.

### Values that log users out

`secrets list` has an **if regenerated** column. A name like `JWT_SECRET`, `SESSION_KEY` or `COOKIE_SECRET` reads
"signs users out", and `ENCRYPTION_KEY` reads "data encrypted with it can't be read". It is a guess from the name,
but those are the values to carry with `export` rather than make anew on a new machine. `list` also shows deploy
outputs and the master key when this machine holds them.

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
| 2 (done) | `export` / `import` and `FREEWEAVE_SECRETS` for CI; `list` with outputs, the master key and what regenerating a value breaks |
| 3 | `list` shows whether each component has the current value (HMAC fingerprints in `state.json`) |

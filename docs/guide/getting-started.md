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
permissions it needs, is on each [adapter page](/adapters/). In CI, set `FREEWEAVE_<PROVIDER>_TOKEN` instead.

## 3. See the plan

```bash
freeweave status          # live usage per provider
freeweave plan --live -v  # where each component would go, and why
```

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

## Try the example

The repository has a Cloudflare-only example (static page, Worker, D1, R2) with no build step:

```bash
git clone https://github.com/xjvmdutl/freeweave && cd freeweave/examples/cloudflare-edge
npx freeweave init --accept-tos
npx freeweave keys add cloudflare
npx freeweave up
```

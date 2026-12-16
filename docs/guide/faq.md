---
description: Answers to common questions about FreeWeave, the open-source CLI that combines free tiers across clouds into one stack, with each provider's terms enforced in code.
---

# FAQ

FreeWeave is an open-source CLI that combines free tiers across clouds into one stack, with each provider's terms
enforced in code. These are the questions people ask most, each answered in its first sentence.

## What is FreeWeave?

FreeWeave is an open-source (MIT) command-line tool that deploys one app across several cloud providers' free plans
from a single `stack.yaml`. You list your components (frontend, backend, database, storage, queue, observability);
FreeWeave picks a free plan for each from live usage, creates it, passes URLs and connection strings between them, and
warns you before a free-tier limit runs out.

## Is FreeWeave free?

Yes: FreeWeave itself is free and MIT-licensed, and there is no hosted service or paid tier. It runs on your machine
(or in CI) with your own provider accounts. Whether the *providers* can ever bill you depends on the plan: most free
plans refuse, pause or slow down at the limit, but a few need a payment method. For those, FreeWeave requires a
[spend guard](./spend-guards) before it deploys, and it says plainly that billing data lags, so a guard limits a
surprise bill rather than promising exactly $0.

## How do I deploy an app for free without a credit card?

Use providers whose free plans need no card: Netlify or Vercel for the frontend, Render for the backend, and Neon,
Supabase, Turso or Upstash for the database. All of them sign in with GitHub. A static frontend + backend + Postgres
app needs three such accounts; [Getting started](./getting-started#fastest-start-github-login-only-no-credit-card)
shows the `stack.yaml`. The quickest try needs one free Neon API key:

```bash
npx freeweave init --accept-tos
npx freeweave keys add neon
npx freeweave up
```

## Which cloud providers does FreeWeave support?

FreeWeave ships thirteen provider adapters across six layers:

| Layer | Providers |
| --- | --- |
| Frontend | Cloudflare Workers, Vercel, Netlify |
| Backend | Cloudflare Workers, Render (Docker, Node.js, Python), Google Cloud Run (Docker) |
| Database | Neon, Supabase (Postgres) · TiDB Cloud (MySQL) · Turso, Cloudflare D1 (SQLite) · MongoDB Atlas · Upstash (Redis) |
| Storage | Cloudflare R2, Backblaze B2 |
| Queue | Cloudflare Queues, Upstash QStash |
| Observability | Grafana Cloud |

Anyone can add a provider: see [Writing an adapter](./writing-an-adapter).

## Does using several free tiers violate provider terms?

No, as long as you follow each provider's terms, and FreeWeave enforces the rules that matter in code. It combines
*different* providers' free plans and never multiplies one provider's: one account per provider, no automated
sign-up, a commercial filter, no moving back to a provider within 30 days, and no automatic moves where terms forbid
working around limits. None of these can be turned off. Details: [Compliance](./compliance). You remain responsible
for following each provider's terms.

## Can I use FreeWeave for a commercial project?

Yes: set `usage: commercial` in `stack.yaml` and FreeWeave skips every plan whose terms are non-commercial (such as
Vercel Hobby or Turso's free plan) or not yet reviewed. Each adapter page lists its terms facts and the clauses they
come from.

## What happens when I reach a free-tier limit?

`freeweave watch` reads real usage per provider, forecasts when each limit will run out, and alerts you (terminal,
Discord or Slack webhook) before it does. It never moves anything by itself: it names a move you could plan, and
`freeweave relocate` moves the component to a different provider, Postgres data included, with your approval and a
rollback.

## Is it a Heroku alternative?

Partly: like Heroku, you describe an app and FreeWeave deploys it, but there is no FreeWeave platform. It deploys to
managed free plans at other providers (Cloudflare, Render, Neon and so on) and connects them. If you want one PaaS on
a server you run yourself, a self-hosted tool such as Coolify or Dokploy fits better; see
[Comparison](./comparison).

## Where are my API tokens and secrets stored?

In your operating system's keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service), never in a
file. `state.json` holds only resource IDs and public URLs. In CI, set `FREEWEAVE_<PROVIDER>_TOKEN` environment
variables instead. See [Secrets](./secrets).

## Can services on different clouds talk to each other privately?

Yes: mark a backend `ingress: internal` and only the components wired to it in `stack.yaml` can call it. Each caller
signs requests with a key for that one link, and the backend rejects anything else with 401. `freeweave up` checks
every link live. See [Private wiring](./mesh).

## Does it work with AI coding agents?

Yes: `freeweave mcp` is an MCP server, so Claude Code and other MCP clients can draft `stack.yaml` from your code,
plan, check usage and deploy. Setup: `claude mcp add freeweave -- npx -y freeweave mcp`. See
[Claude Code (MCP)](./mcp).

## Is there a web UI?

Yes: `freeweave dashboard` opens a local dashboard on `127.0.0.1` with a token that changes every run. It shows the
stack as a graph, and lets you edit it, register provider keys, check usage and health, and deploy. See
[Dashboard](./dashboard).

## What does it need to run?

Node.js 20 or newer. Install with `npm i -g freeweave`, or run any command with `npx freeweave`.

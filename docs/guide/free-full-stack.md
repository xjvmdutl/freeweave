---
description: How to deploy a full-stack app (frontend, backend, Postgres) for free without a credit card, using Netlify or Vercel, Render and Neon free plans wired together by FreeWeave.
---

# Deploy a full-stack app for free, without a credit card

You can host a static frontend, a backend and a Postgres database for $0 by putting each on a different provider's
free plan: **Netlify or Vercel** for the frontend, **Render** for the backend and **Neon** (or Supabase) for the
database. All three sign in with GitHub and need no card. FreeWeave creates the three, passes the database URL to the
backend and the backend URL to the frontend, and warns you before a free limit runs out.

## What you get for free

| Part | Provider | Free plan, in short |
| --- | --- | --- |
| Frontend | Netlify (commercial OK) or Vercel (personal only) | Static site with a CDN; Netlify 300 credits a month, Vercel 100 GB bandwidth a month |
| Backend | Render (personal only) | Node.js, Python or Docker; 750 instance hours a month; sleeps after about 15 minutes idle and takes about a minute to wake |
| Database | Neon or Supabase (commercial OK) | Postgres; Neon 1,000 MB per project, Supabase 500 MB per project |

Exact numbers for all thirteen providers are in [Cloud free tier limits compared](../free-tier-limits). For a
commercial app, set `usage: commercial` and FreeWeave skips plans whose terms forbid it (Vercel Hobby, Render's free
plan, Turso's free plan).

## Steps

1. **Install nothing:** `npx freeweave` runs it (Node.js 20 or newer).
2. **Describe the app** in `stack.yaml`. In an existing repo, `npx freeweave init --accept-tos` drafts it from your
   code. By hand, it looks like this:

   ```yaml
   project: my-app
   usage: personal

   components:
     web:
       layer: frontend
       dist: ./web/dist
       spa: true
       proxy:
         /api: ${api.url}
     api:
       layer: backend
       runtime: node
       repo: https://github.com/you/my-app
       path: ./api
       env:
         DATABASE_URL: ${db.url}
     db:
       layer: database
       engine: postgres
   ```

3. **Add one API key per provider** (stored in the OS keychain, never in a file):

   ```bash
   npx freeweave keys add netlify
   npx freeweave keys add render
   npx freeweave keys add neon
   ```

4. **Check the plan, then deploy:**

   ```bash
   npx freeweave plan   # which provider each part goes to, and why
   npx freeweave up     # creates, deploys and wires all three
   ```

5. **Keep it free:** `npx freeweave watch` reads real usage and warns (in the terminal, Discord or Slack) before a
   limit runs out; `npx freeweave relocate` moves a component, Postgres data included, if it outgrows a plan.

## Trade-offs to know

- **Cold starts:** Render's free backend sleeps when idle, so the first request after a quiet spell is slow. Neon's
  compute also suspends after about 5 minutes idle and resumes on the next connection.
- **Size caps:** free databases hold hundreds of megabytes to a gigabyte, enough for a side project, not for large data.
- **Terms:** one account per provider; don't open extra accounts to get more free quota. FreeWeave enforces this and
  the commercial filter in code; see [Compliance](./compliance).

If you'd rather run everything on one server you own, a self-hosted PaaS fits better: see
[Comparison](./comparison).

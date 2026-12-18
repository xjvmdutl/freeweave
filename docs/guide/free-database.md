---
description: Which managed databases have a free plan with no credit card — Postgres (Neon, Supabase), MySQL (TiDB Cloud), SQLite (Turso), Redis (Upstash) — with storage limits, idle behaviour and commercial-use terms.
---

# Free database without a credit card

For a side project you can get a managed database for $0 without entering a card: **Neon** or **Supabase** for
Postgres, **TiDB Cloud** for MySQL, **Turso** for SQLite and **Upstash** for Redis. Each free plan holds a few hundred
megabytes to a few gigabytes. Pick by engine first, then by size and whether you may use it commercially.

## Free databases at a glance

| Engine | Provider | Free storage | Good to know | Commercial use |
| --- | --- | --- | --- | --- |
| Postgres | Neon | 1 GB per project (20 GB across projects) | Compute suspends after 5 minutes idle; the next connection wakes it | Allowed |
| Postgres | Supabase | 500 MB per project, 2 free projects | Also 1 GB file storage and auth | Allowed |
| MySQL | TiDB Cloud Starter | 5 GiB per instance, 5 instances | Throttled, not billed, when a monthly quota runs out | Allowed |
| SQLite | Turso | 5 GB total, 100 databases | 500 million rows read, 10 million written a month | Not allowed (personal or internal use) |
| Redis | Upstash | 250 MB, 1 database | 500K commands a month; free data idle for a week may be deleted | Allowed |

All five start without a card. Limits were checked against each provider's
pricing pages in December 2026; dates and sources per provider are in
[Cloud free tier limits compared](../free-tier-limits).

MongoDB Atlas (M0, 512 MB) and Cloudflare D1 (SQLite, 500 MB per database) are also free and supported by FreeWeave.

## Which one should I pick?

- **A regular web app with an ORM (Prisma, Drizzle, SQLAlchemy):** Postgres on Neon. Supabase if you also want its
  auth and file storage.
- **Existing MySQL code:** TiDB Cloud Starter; it speaks the MySQL protocol and has the largest free storage.
- **Many small databases (one per user or tenant):** Turso, up to 100 databases, personal use only.
- **Cache, rate limits or sessions:** Upstash Redis; don't keep the only copy of your data there.
- **Selling something:** stick to plans marked "Allowed" above. Turso's free plan is non-commercial.

## Create one and wire it to your backend

With FreeWeave you name the engine, not the provider. It picks a free plan that fits, creates the database and passes
the connection string to the components that use it:

```yaml
project: my-app
usage: personal          # "commercial" skips Turso's free plan

components:
  api:
    layer: backend
    runtime: node
    repo: https://github.com/you/my-app
    env:
      DATABASE_URL: ${db.url}
  db:
    layer: database
    engine: postgres     # or mysql, sqlite, redis, mongodb
```

```bash
npx freeweave keys add neon   # one API key per provider, kept in the OS keychain
npx freeweave plan            # shows which provider it picked and why
npx freeweave up
npx freeweave watch           # warns before storage or a monthly quota runs out
```

If a database outgrows its plan, `npx freeweave relocate` moves it, Postgres data included. For a whole app
(frontend, backend and database) see [Deploy a full-stack app for free](./free-full-stack).

## Trade-offs

- **Cold starts:** Neon suspends idle compute, so the first query after a quiet spell takes longer.
- **Inactivity:** Upstash may delete a free database with no requests for a week; Atlas pauses a free cluster with no
  connections for 30 days.
- **One account per provider:** opening extra accounts for more free quota breaks most providers' terms. FreeWeave
  refuses to do it; see [Compliance](./compliance).

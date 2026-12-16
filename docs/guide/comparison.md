---
description: How FreeWeave compares with combining free tiers by hand and with self-hosted PaaS tools such as Coolify and Dokploy.
---

# Comparison

FreeWeave deploys one app across several providers' managed free plans and keeps them within their limits and terms.
It is not a platform you run: there is no FreeWeave server. This page compares it with the two things people usually
weigh it against.

## FreeWeave vs combining free tiers by hand

Doing it by hand works, and FreeWeave automates the parts that tend to break. The free plans are the same either
way; what changes is the work between them.

| | By hand | FreeWeave |
| --- | --- | --- |
| Choosing a provider | Read each pricing page | Planner filters by layer, engine, terms and live headroom, then scores; same input, same plan |
| Creating resources | Each provider's dashboard or CLI | `freeweave up`, in dependency order; unchanged code is skipped |
| Connection strings, URLs, CORS | Copy between dashboards | Filled in from `${component.output}` references |
| Secrets | Pasted into each dashboard | OS keychain; only references in `stack.yaml` |
| A backend only your frontend may call | Write your own auth | `ingress: internal`: signed per-link calls, others get 401 |
| Free-tier limits | Find out when the site goes down | `watch` reads real usage, forecasts run-out, alerts before |
| Moving to another provider | Manual migration | `relocate`, with approval and rollback (Postgres data included) |
| Provider terms | Remember them yourself | One account per provider, commercial filter and no-ping-pong enforced in code |

## FreeWeave vs Coolify and Dokploy

Coolify and Dokploy are self-hosted platforms: you install them on a server you provide, and they run your apps and
databases as Docker containers on that server. FreeWeave runs nothing on a server of yours; it deploys each component
to a managed free plan at a provider.

| | FreeWeave | Coolify | Dokploy |
| --- | --- | --- | --- |
| What it is | CLI (plus local dashboard and MCP server) | Self-hostable platform for apps, databases and services | Self-hostable platform for containerized deployments |
| Where your app runs | Managed free plans: Cloudflare, Render, Neon, Supabase, Vercel… | Docker on servers you control (connected over SSH) | Docker on your VPS |
| Server you need | None | One for Coolify: 2 CPU cores, 2 GB RAM, 10 GB disk minimum | 2 GB RAM, 30 GB disk minimum |
| Databases | Managed (Neon, Supabase, TiDB, Turso, D1, Atlas, Upstash) | Containers on your server | Containers on your server |
| Paid option | None | Coolify Cloud from $5/month, plus your own servers | Dokploy Cloud from $19.99/month, server included |
| License | MIT | Apache-2.0 | Apache-2.0, except directories marked proprietary |
| Cost of a small app | $0 on free plans | Free software, but you pay for the server | Free software, but you pay for the server |

**Choose FreeWeave** if you want $0/month and no server to patch, and can live with free-plan limits (cold starts on
Render, database size caps, request quotas).
**Choose Coolify or Dokploy** if you already have a server, need long-running processes or more resources than free
plans give, or want everything in one place under your control.

Coolify and Dokploy facts are from their official sites and docs (coolify.io, dokploy.com), checked in December 2026;
check there for current details.

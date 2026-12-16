# freeweave

**Combine free tiers across clouds into one stack, with each provider's terms enforced in code.**

FreeWeave is an open-source CLI for deploying one app across several providers' free plans.

Register one account per provider, describe your app in `stack.yaml`, and FreeWeave places each part (frontend, backend,
database, storage, queue, observability) on a free plan that fits, deploys it and wires the parts together.
One account per provider, commercial-use filters and "no circumventing limits" rules are enforced in code.

```bash
npx freeweave init --accept-tos     # drafts stack.yaml from your repository
npx freeweave plan                  # where each part would go, and why; no account needed
npx freeweave keys add neon         # verified, stored in the OS keychain
npx freeweave up                    # plan → confirm → deploy and wire
npx freeweave status                # live free-tier usage
```

| Layer | Deploys to |
| --- | --- |
| Frontend | Cloudflare Workers, Vercel, Netlify |
| Backend | Cloudflare Workers, Render (Docker, Node.js, Python) |
| Database | Neon, Supabase (Postgres) · TiDB Cloud (MySQL) · Turso, Cloudflare D1 (SQLite) · MongoDB Atlas · Upstash (Redis) |
| Storage | Cloudflare R2, Backblaze B2 |
| Queue | Cloudflare Queues, Upstash QStash |
| Observability | Grafana Cloud |

Some free plans are non-commercial; `usage: commercial` in `stack.yaml` skips them. What each provider needs and reports:
[Adapters](https://xjvmdutl.github.io/freeweave/adapters/).

Also: `down` (delete what `up` created), `watch` (usage log and alerts before a limit runs out), `relocate` (move a
component to another provider, with rollback), `secrets` (values for `${env.NAME}`, in the OS keychain), `mesh status`
(are the private links closed?), `graph` (HTML or Mermaid view of the stack), `dashboard` (a local page to add, wire,
edit and deploy components, reading and writing `stack.yaml`), `detect`, `doctor`, and `mcp` (use it from
Claude Code: `claude mcp add freeweave -- npx -y freeweave mcp`).

Writing an adapter? Its types are in [`@freeweave/core`](https://www.npmjs.com/package/@freeweave/core).

Docs (English and Korean): https://xjvmdutl.github.io/freeweave/ · Source: https://github.com/xjvmdutl/freeweave

**You remain responsible for following each provider's terms.**

MIT © Junho Kim

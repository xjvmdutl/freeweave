# freeweave

**Weave free-tier cloud services into one stack — without breaking anyone's terms.**

Register one account per provider, describe your app in `stack.yaml`, and FreeWeave places the frontend,
backend, database and storage on the free plan with the most headroom, deploys them and wires them together.
One account per provider, commercial-use filters and "no circumventing limits" rules are enforced in code.

```bash
npx freeweave init --accept-tos     # drafts stack.yaml from your repository
npx freeweave keys add cloudflare   # verified, stored in the OS keychain
npx freeweave status                # live free-tier usage
npx freeweave up                    # plan → confirm → deploy and wire
```

| Provider | Verify token | Live usage | Deploy |
| --- | --- | --- | --- |
| Cloudflare | ✓ | Workers requests, D1 storage and rows, R2 storage and operations, Hyperdrive | static frontend, Worker, D1, R2 (+ Hyperdrive to Postgres) |
| Supabase | ✓ | projects, DB, Storage | Postgres project |
| Neon | ✓ | storage | Postgres project |
| Render | ✓ | instance hours (estimated) | Docker web service from a Git repo (non-commercial) |
| Turso | ✓ | databases, storage, rows read/written | SQLite database (non-commercial) |
| Vercel | ✓ | — (no public usage API) | static frontend |

Also: `down` (delete what `up` created), `watch` (usage log and alerts before a limit runs out),
`relocate` (move a component to another provider, with rollback), `graph` (HTML or Mermaid view of the stack),
`detect`, `doctor`, and `mcp` (use it from Claude Code: `claude mcp add freeweave -- npx -y freeweave mcp`).

Writing an adapter? Its types are in [`@freeweave/core`](https://www.npmjs.com/package/@freeweave/core).

Docs (English and Korean): https://xjvmdutl.github.io/freeweave/ · Source: https://github.com/xjvmdutl/freeweave

**You remain responsible for following each provider's terms.**

MIT © Junho Kim

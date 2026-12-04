# freeweave

**Weave free-tier cloud services into one stack — without breaking anyone's terms.**

Register one account per provider, describe your app in `stack.yaml`, and FreeWeave places the frontend,
backend, database and storage on the free plan with the most headroom, deploys them and wires them together.
One account per provider, commercial-use filters and "no circumventing limits" rules are enforced in code.

```bash
npx freeweave init --accept-tos
npx freeweave keys add cloudflare   # verified, stored in the OS keychain
npx freeweave status                # live free-tier usage
npx freeweave up                    # plan → confirm → deploy D1, R2, Workers, Neon/Supabase Postgres
```

| Provider | Verify token | Live usage | Deploy |
| --- | --- | --- | --- |
| Cloudflare | ✓ | Workers requests, D1, R2 | D1, R2, Worker |
| Supabase | ✓ | projects, DB, Storage | Postgres project |
| Neon | ✓ | storage | Postgres project |
| Vercel | ✓ | — (no public usage API) | planned |

Docs, examples and the compliance rules: https://github.com/xjvmdutl/freeweave

MIT © Junho Kim

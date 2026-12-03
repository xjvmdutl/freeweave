# FreeWeave

**Weave free-tier cloud services into one stack — without breaking anyone's terms.**

Register one account per provider, describe what your app needs in `stack.yaml`, and FreeWeave decides
where the frontend, backend, database and storage should live based on live quota headroom, region,
colocation and how reliably each provider reports usage. It then wires the pieces together
(connection strings, API URLs, CORS) and warns you before a free-tier limit runs out.

> Status: **v0.1 — planning core.** `plan`, `keys`, `adapters`, `doctor` work. `up`, `status`, `watch`,
> `relocate` are on the roadmap. Adapters currently carry metadata only.

## Compliance by design

FreeWeave combines *different* providers' free plans. It never multiplies one provider's free tier.
These rules are enforced in code and cannot be turned off:

| Rule | How |
| --- | --- |
| One account per provider | A second account for the same provider is refused at `keys add` |
| No in-provider workarounds | Relocation always targets a *different* provider |
| Commercial filter | `usage: commercial` excludes plans that are non-commercial or whose terms are unreviewed |
| No automated sign-up | FreeWeave never creates accounts; you bring your own key |
| No ping-pong | A component can't return to a provider it left within 30 days |
| Intent clauses | Providers whose terms forbid "avoiding limits" are never moved automatically |
| Stale reviews | `freeweave doctor` flags terms not reviewed in 90 days and unverified limits |

Unreviewed adapters use conservative defaults: non-commercial, intent clause on.
**You remain responsible for following each provider's terms.**

## Quick start

```bash
pnpm install && pnpm build
alias freeweave="node $(pwd)/packages/cli/dist/index.js"

cd examples/basic
freeweave init --accept-tos
freeweave keys add cloudflare --account <your-account-id>
freeweave keys add supabase   --account <your-account-id>
freeweave plan -v
```

```text
component  layer     provider    score  headroom  latency  coloc  reliab  auto-move
db         database  supabase    0.55   0.60      1.00     0.00   0.60    no
files      storage   cloudflare  0.63   0.80      1.00     0.00   0.60    no
api        backend   cloudflare  0.83   1.00      1.00     0.50   0.60    no
web        frontend  cloudflare  0.96   1.00      1.00     1.00   0.60    no
```

## How placement works

1. **Hard filters** — layer/runtime/engine support, key registered, commercial rule, quota fits, ping-pong rule.
2. **Score** — `0.4·headroom + 0.25·latency + 0.25·colocation + 0.1·reliability` (weights are configurable).
3. **Order** — stateful layers (database, storage) first because they are hardest to move; usage committed
   by earlier placements in the same plan counts against the quota.

The planner is a pure function: same input, same plan. An optional AI agent (v1) explains and drafts;
it never makes the placement decision.

## Packages

| Package | What |
| --- | --- |
| `@freeweave/core` | Stack schema, ToS guards, planner, wiring, quota forecast |
| `freeweave` | CLI |
| `@freeweave/adapter-*` | Vercel, Cloudflare, Supabase, Neon (metadata only for now) |

## Roadmap

- **v0.1** — planner, ToS guards, CLI `plan` ✅ · adapters `verify`/`quota`/`deploy`, `up`, OS keychain
- **Gate 1** — deploy the example stack end-to-end on four providers
- **v1** — `watch` with exhaustion forecast, stateless auto-relocation, AI agent, MCP server, adapter kit
- **Gate 2** — first community adapter merged
- **v2** — approved database/storage migration, community adapters

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The most valuable contributions right now: implementing an adapter,
and verifying a provider's free-tier limits and terms (set `limitsVerified` / `tos.reviewedAt`).

## License

MIT

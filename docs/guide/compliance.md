# Compliance

FreeWeave combines *different* providers' free plans. It never multiplies one provider's free tier. These rules are
enforced in code and can't be turned off:

| Rule | How |
| --- | --- |
| One account per provider | A second account for the same provider is refused at `keys add` |
| No in-provider workarounds | A move always targets a *different* provider |
| Commercial filter | `usage: commercial` excludes plans that are non-commercial or whose terms are unreviewed |
| No automated sign-up | FreeWeave never creates accounts; you bring your own key |
| No ping-pong | A component can't return to a provider it left within 30 days |
| Intent clauses | Providers whose terms forbid working around limits are never moved automatically |
| Stale reviews | `doctor` flags terms not reviewed in 90 days and unverified limits |
| Changed pages | A monthly workflow re-reads every limits and terms page an adapter cites and opens an issue when one changes |
| Community adapters | An adapter without a terms review date is treated as non-commercial with manual moves only |

Each adapter's terms facts (commercial use, intent clause, review date) and the clauses they come from are on its
[adapter page](/adapters/).

**You remain responsible for following each provider's terms.** FreeWeave makes the common mistakes hard; it is not
legal advice.

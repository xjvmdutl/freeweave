# Spend guards

Most free plans can't bill you: past the limit they refuse, pause or slow down. A few need a payment method, and
then anything past the free tier is charged. FreeWeave keeps those under the limits when it plans, but a traffic
spike, a changed setting or a pricing change can still produce a bill. So for a provider that can bill you, `up`
wants a **spend guard** in place first: something at the provider that stops or caps the charges.

| Provider | Can bill because | Guard | FreeWeave |
| --- | --- | --- | --- |
| Google Cloud Run | A billing account is required | A budget on the billing account that publishes to Pub/Sub, and a kill switch subscribed to it that unlinks billing from the project | Creates the budget, the topic and (with Cloudflare registered) the kill switch; checks all three; also checks every service is still at min 0, max 1, CPU only during requests |
| Backblaze B2 | A card may be on file | Caps & Alerts: every daily cap at $0 | Can't check (no API): prints the steps, you confirm |
| TiDB Cloud | A spending limit or a paid plan bills past the free quota | No cluster with a spending limit or a paid plan | Checks every cluster in the organization |

Other adapters can't bill on their free plan and need no guard.

::: warning Billing data lags
Providers report cost to budgets and caps hours after the usage. A kill switch fires on that late data, so it
**limits** a surprise bill; it can't promise exactly 0. Keep the budget small, and treat the guard as a safety net,
not as the plan.
:::

## Check

```bash
freeweave guard            # every registered provider that can bill you
freeweave guard cloudrun   # one provider
```

Each guard is **in place**, **MISSING** (the provider says so), or **can't check** (no permission or no API). For
anything but in place, the steps to fix it follow. `plan --live` and `doctor` show the same; `plan` without `--live`
only names the providers that can bill. The exit code is 1 while a guard isn't in place.

## Set up

```bash
freeweave guard setup cloudrun    # creates what Google's API allows, then checks
```

It asks first (`--yes` skips the question). On Cloud Run this enables the Budget and Pub/Sub APIs on the key's project, creates the topic
`freeweave-billing`, and a budget named **FreeWeave spend guard** on the whole billing account (the free tier is
counted per billing account): an amount of 1 in the account's own currency, e-mails to billing admins at 1%, 50%
and 100%, and notifications to the topic. A budget that already covers the project and notifies a topic is left as
it is. All of it is free. The key needs Billing Account Costs Manager (`roles/billing.costsManager`) on the billing
account and Pub/Sub Admin on the project; when it doesn't have them, `guard` says so and prints the `gcloud` lines.

### The kill switch

The kill switch receives the budget's notifications and unlinks billing from the project once the cost reaches the
budget, the way Google's guide does it
([Disable billing usage with notifications](https://cloud.google.com/billing/docs/how-to/disable-billing-with-notifications)).
It runs outside Google Cloud, so it doesn't use the free tier it protects.

When Cloudflare is registered (`freeweave keys add cloudflare`), `guard setup cloudrun` installs it too:

- the service account **freeweave-guard**, with Project Billing Manager (`roles/billing.projectManager`) on the
  project and nothing else: it can unlink billing, nothing more. Pub/Sub may sign push requests as it.
- a new JSON key for it, given to the Worker as a secret; its older keys are deleted.
- the Worker **freeweave-gcp-guard** on your Cloudflare account (free plan). It accepts only requests Google signed
  for freeweave-guard, and unlinks billing when `costAmount` reaches `budgetAmount`.
- the push subscription `freeweave-billing-killswitch` from the topic to the Worker. Cloud Billing is allowed to
  publish to the topic.

For that the key also needs Project IAM Admin, Service Account Admin, Service Account Key Admin and Service Account
User on the project. A topic that already has someone else's subscriber is left alone. Run `guard setup cloudrun`
again to repair FreeWeave's own (a new key, the Worker deployed again). `guard` asks the Worker's `/health` and warns
when it doesn't answer.

Without Cloudflare, deploy one yourself from Google's guide, subscribed to `projects/<project>/topics/freeweave-billing`,
with Project Billing Manager on the project. Any subscriber counts; FreeWeave can't see what someone else's code
does, so test it once.

Unlinking billing stops every paid service in the project, Cloud Run included, until you link it again. That is the
point.

## Confirm by hand

B2's Caps & Alerts has no API, so FreeWeave can't see it:

1. Sign in at https://secure.backblaze.com and open **Caps & Alerts**.
2. Set the daily caps for storage, download bandwidth, Class B and Class C transactions to $0, and save.
3. Record it: `freeweave guard confirm b2`.

`confirm` writes the date and the account id to `.freeweave/state.json` (no token). It counts only for that account,
and only while the guard can't be checked: when a provider says its guard is missing, the confirmation is ignored.
The same works for Cloud Run when the key can't read budgets but you set the guard up yourself.

## TiDB Cloud

FreeWeave creates Starter clusters with a monthly spending limit of 0. The guard is that no cluster in the
organization has a spending limit or a paid plan; when one does, set its limit to 0 in the console or delete it.

## When up refuses

`up` checks the guard of every provider it is about to deploy to, even with `--offline`. If one isn't in place it
deploys nothing and prints the steps. To deploy anyway, knowing nothing stops the charges, name the provider:

```bash
freeweave up --allow-unguarded b2
```

The MCP `freeweave_up` tool has no such option: only you can make that call, from the CLI.

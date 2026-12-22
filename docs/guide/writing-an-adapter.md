# Writing an adapter

An adapter teaches FreeWeave one provider. It is an object with `meta` (limits and terms facts) and four methods.
The types come from [`@freeweave/core`](https://www.npmjs.com/package/@freeweave/core) (`npm i -D @freeweave/core`):

```ts
import type { ProviderAdapter } from "@freeweave/core";

const adapter: ProviderAdapter = {
  meta: { id: "turso", displayName: "Turso", network: "turso", layers: ["database"], engines: ["sqlite"], /* … */ },
  implemented: { verify: true, quota: true, deploy: [] },
  async verify(cred) { /* return { provider, accountId } — the real account id */ },
  async quota(cred) { /* return a QuotaSnapshot */ },
  async deploy(input, cred) { /* return { resourceId, outputs, secrets } */ },
  async destroy(resource, cred) {},
};
export default adapter;
```

## Two ways to ship it

- **In this repository**, under `packages/adapters/<id>`. Copy `packages/adapters/neon` to start.
- **As your own npm package** named `freeweave-adapter-<id>` (or `@scope/freeweave-adapter-<id>`), an ES module whose
  default export is the adapter. Users add it to their project's `package.json`, and the CLI loads it at startup.
  Only packages listed there are loaded, since an adapter runs with the user's tokens.

## Rules that matter

- `meta.quotas`: set `layers` for quotas one layer uses, `scope: "resource"` for per-resource caps, `period` for
  resets, and `perComponent` for quotas a component takes just by existing.
- `meta.freeTier` (optional): what the free plan does to a running component, from the provider's docs. Set
  `idleStopMinutes` if it scales to zero (with `wakeSeconds` when the provider publishes a wake time, and
  `appStartOnWake` when the app's own start is part of it), `cpuOnlyDuringRequests` if CPU is throttled between
  requests, `pausedAfterIdleDays` if it pauses after long idle, and `instance` (vCPU, GiB, `billed: "requests"` or
  `"uptime"`, and the quota keys its running time counts against) so `plan` can price scheduled wake-ups and
  `watch` shows those quotas. Quote the sentences you relied on in a comment.
- `meta.tos`: read the terms and link the clauses in a comment. Until a maintainer reviews them, keep
  `reviewedAt: null`; the CLI then treats the adapter as non-commercial with manual moves only.
- `verify` must return the provider's real account id: the one-account guard depends on it.
- Put passwords and connection strings in `secrets`, never in `outputs`.
- `exists(resource, cred)` is optional: is a deployed resource still there? Return `false` only when the provider
  says it isn't (a 404) and throw on anything else, because `up` deploys code again when it gets `false`.
- `discover(cred)` is optional, for `freeweave adopt`: list what already exists on the account as
  `{ resources, warnings }`. Each resource has the `resourceId` and `outputs` that `deploy()` would have returned
  (public values only), its `layer`, and `secretOutputs` for secrets the API can't give back (a connection string),
  which `adopt` asks the user for. Strictly read-only: never create anything, not even a default (Cloudflare's
  workers.dev subdomain is read, not created). Put a part the token can't read in `warnings` rather than failing.
- `setup(options)` is optional: how to make the token, for `keys add <id> --setup`. Return `{ steps, script? }`;
  it must not touch the network. Without it the CLI points to the adapter's page.
- `preflight(cred, components)` is optional: a read-only check, before `up` creates anything, that the key may do what
  deploying `components` and reading usage take. Return each gap with the exact role or scope to grant and its
  `impact` (`"deploy"` stops `up`, `"usage"` is a warning), plus `fix` commands for the user to run. Derive both from
  one table of the permissions your calls use, as `packages/adapters/cloudrun/src/permissions.ts` does, so the setup
  never grants more than the code needs.
- `meta.spend` is for a provider that can bill the account (a payment method required or possibly on file, usage
  past the free tier charged): `{ canCharge: true, guard, manualSteps }`. `up` then refuses to deploy there until the
  guard is in place ([Spend guards](./spend-guards.md)). Implement the optional `spendGuard(cred)` (read-only:
  `present`, `missing` or `unknown`, with details and steps) when the provider has an API that shows the guard, and
  `setupSpendGuard(cred, log)` when it has a documented API to create it. Without them the guard counts as unknown and
  the user follows `manualSteps`. Leave `meta.spend` out for a plan that can't charge.
- `domain(resource, hostname, cred)` is optional, for `domain:` in stack.yaml: attach the hostname if it isn't yet and
  return `{ hostname, status: "active" | "pending", records, detail }`, where `records` are the DNS records the user
  must add (empty when the provider manages DNS). It must be idempotent: `up` calls it again to wait for the
  certificate. List the layers it handles in `meta.customDomains`; the planner keeps components with a domain off
  adapters without them.
- Test against a fake `fetch`, and add a `contract.test.ts` that runs against the real API when
  `FREEWEAVE_<PROVIDER>_TOKEN` is set.

Open issues for adapters people want are labelled
[`adapter`](https://github.com/xjvmdutl/freeweave/issues?q=is%3Aopen+label%3Aadapter). Full steps are in
[CONTRIBUTING.md](https://github.com/xjvmdutl/freeweave/blob/main/CONTRIBUTING.md).

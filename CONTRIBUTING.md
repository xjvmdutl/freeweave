# Contributing

```bash
pnpm install
pnpm build
pnpm typecheck   # sources and tests
pnpm test
```

## Adding or improving an adapter

An adapter is one package under `packages/adapters/<id>` that exports a `ProviderAdapter`
(see `packages/core/src/types.ts`).

You can also publish it on your own as `freeweave-adapter-<id>` (or `@scope/freeweave-adapter-<id>`): an ES module
whose default export is the adapter. Users install it into their project and the CLI picks it up from their
`package.json`. The steps below apply the same way; until a maintainer reviews your terms facts, leave
`reviewedAt: null` (the CLI enforces the conservative defaults anyway).

1. Fill in `meta`: layers, runtimes/engines, regions, quotas, and `freeTier` when the free plan scales to zero,
   throttles CPU between requests or pauses after idle (`plan` warns about it; quote the provider's docs in a comment).
2. Quotas consumed by a single layer must set `layers`, e.g. a database size quota → `["database"]`.
   Use the shared keys `storageMB` (database size) and `storageGB` (object storage) so size hints in
   `stack.yaml` count against them.
3. **Terms of service.** Read the provider's terms and acceptable use policy, then set:
   - `tos.commercialAllowed` — may the free plan run commercial workloads?
   - `tos.intentClause` — do the terms forbid use intended to avoid fees or limits?
   - `tos.reviewedAt` — today's date. Link the clauses you relied on in the PR description.
   Until reviewed, keep the conservative defaults (`false`, `true`, `null`).
4. **Limits.** Check the provider's pricing page and set `limitsVerified: true` in the same PR, with links.
   List the pages you read in `sources: { limits: [...], terms: [...] }`: the monthly terms-watch workflow
   re-reads them and opens a `terms-change` issue when the numbers or the terms change.
5. Implement `verify` (must return the real account id — the one-account guard depends on it),
   `quota` (set `confidence: "estimated"` when there is no official usage API), `deploy`, `destroy`.
6. `deploy(input, cred)` returns `{ resourceId, outputs, secrets }`. Put anything sensitive (passwords,
   connection strings) in `secrets` — it goes to the keychain, never to `state.json` or the terminal.
   List the layers you can deploy in `implemented.deploy`; the executor skips the rest.
   Optionally `setup` (how to make the token, for `keys add <id> --setup`; no network) and `preflight` (a read-only
   permission check `plan --live` and `up` run before anything is created, naming the exact role for each gap). Derive
   both from one table of the permissions your calls use, like `packages/adapters/cloudrun/src/permissions.ts`.
7. Test against a fake `fetch` (see any `*.test.ts` in `packages/adapters`) — CI never calls real APIs.
8. Add `src/contract.test.ts` (copy one from another adapter). It runs only when `FREEWEAVE_<PROVIDER>_TOKEN`
   is set: locally with your own throwaway account, and nightly in the API contract workflow
   (secret `CONTRACT_<PROVIDER>_TOKEN`). Creating resources is gated behind `FREEWEAVE_CONTRACT_WRITE=1`.

## Ground rules

- The compliance guards in `packages/core/src/compliance.ts` are not configurable. PRs that add a way to
  use several accounts on one provider, or to evade a provider's limits, will be closed.
- The planner stays pure and deterministic — no network calls, no randomness, no LLM in the decision.
- Never log or persist tokens; state files hold account ids only.

## Releasing (maintainers)

1. Bump `version` in `packages/core/package.json` and `packages/cli/package.json` (they stay equal) and add a
   `## x.y.z` section to `CHANGELOG.md`.
2. Merge to `main`, then tag: `git tag vx.y.z && git push origin vx.y.z`.
3. The Release workflow tests, publishes `@freeweave/core`, `freeweave` and `@freeweave/mesh` to npm (with
   provenance; mesh only when its own version isn't on npm yet) and creates the GitHub Release from the
   changelog section. A package that fails to publish doesn't stop the others or the GitHub Release; the last
   step checks every version is on the registry and fails the job, with a table in the run summary, if one is
   missing. Fix the cause and re-run the failed job: published versions and an existing release are skipped.

Publishing uses npm trusted publishing, so no npm token is stored in the repository. **Every published package**
(`@freeweave/core`, `freeweave`, `@freeweave/mesh`, and any new one) needs a Trusted Publisher on npmjs.com
(package → Settings → Trusted Publisher):

| Field | Value |
| --- | --- |
| Publisher | GitHub Actions |
| Organization or user / Repository | `xjvmdutl` / `freeweave` |
| Workflow filename | `release.yml` (the file name, not the path) |
| Environment name | empty |
| Allowed actions | **Allow `npm publish`** checked (off by default; without it only `npm stage publish` works) |

Without it the publish fails with `ENEEDAUTH`. A new connection shows *Pending validation* until its first
publish. Saving it asks for your npm two-factor authentication.

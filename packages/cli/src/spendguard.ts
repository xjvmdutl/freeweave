import { parseArgs } from "node:util";
import type { Credential, ProviderAdapter, SpendGuardExtras, SpendGuardState, SpendGuardStatus } from "@freeweave/core";
import { table } from "./format.js";
import { resolveToken, type SecretStore } from "./secrets.js";
import { loadState, saveState, type State } from "./state.js";
import { deployKillSwitchOnCloudflare } from "./guard/killswitch.js";

/** One provider's spend guard, as `guard`, `plan --live`, `doctor` and `up` show it. */
export interface GuardCheck {
  provider: string;
  /** meta.spend.guard: what the guard is. */
  guard: string;
  status: SpendGuardState;
  /** When status is unknown: the date the user confirmed it by hand for this account. */
  confirmedAt?: string;
  details: string[];
  warnings: string[];
  steps: string[];
}

/** `up` deploys to the provider only when this is false (or the user names it in --allow-unguarded). */
export const blocks = (c: GuardCheck) => c.status === "missing" || (c.status === "unknown" && !c.confirmedAt);

/** Adapters whose accounts can be billed, among `providers`. */
export function chargeable(adapters: readonly ProviderAdapter[], providers: Iterable<string>): ProviderAdapter[] {
  const wanted = new Set(providers);
  return adapters.filter((a) => a.meta.spend?.canCharge && wanted.has(a.meta.id));
}

async function credentialFor(provider: string, state: State, store: SecretStore, env: NodeJS.ProcessEnv): Promise<Credential | string> {
  const tok = await resolveToken(provider, store, env).catch((e: Error) => e.message);
  if (typeof tok === "string") return tok;
  if (!tok) return `no token (run \`freeweave keys add ${provider}\`)`;
  return { provider, token: tok.token, accountId: state.accounts[provider] };
}

function toCheck(adapter: ProviderAdapter, state: State, r: SpendGuardStatus): GuardCheck {
  const spend = adapter.meta.spend!;
  const id = adapter.meta.id;
  const check: GuardCheck = {
    provider: id,
    guard: spend.guard,
    status: r.status,
    details: [...r.details],
    warnings: [...(r.warnings ?? [])],
    steps: [...(r.steps ?? [])],
  };
  const confirmed = state.spendGuards?.[id];
  const mine = confirmed && confirmed.accountId === state.accounts[id] ? confirmed : undefined;
  if (r.status === "unknown") {
    if (mine) {
      check.confirmedAt = mine.confirmedAt;
      check.steps = [];
    } else if (!check.steps.some((s) => s.includes("guard confirm"))) {
      check.steps.push(`Once it is set: freeweave guard confirm ${id}`);
    }
  } else if (r.status === "missing" && mine) {
    check.details.push(`Your confirmation of ${mine.confirmedAt.slice(0, 10)} no longer holds: ${adapter.meta.displayName} says the guard is missing.`);
  }
  return check;
}

/** Ask each chargeable provider in `providers` whether its spend guard is in place. Read-only; never throws. */
export async function checkSpendGuards(
  state: State,
  adapters: readonly ProviderAdapter[],
  store: SecretStore,
  env: NodeJS.ProcessEnv,
  providers: Iterable<string>,
): Promise<GuardCheck[]> {
  return Promise.all(
    chargeable(adapters, providers).map(async (adapter) => {
      const spend = adapter.meta.spend!;
      if (typeof adapter.spendGuard !== "function") {
        const r: SpendGuardStatus = {
          status: "unknown",
          details: [`${adapter.meta.displayName} has no API that shows the ${spend.guard}, so FreeWeave can't check it.`],
          steps: spend.manualSteps ?? [],
        };
        return toCheck(adapter, state, r);
      }
      const cred = await credentialFor(adapter.meta.id, state, store, env);
      if (typeof cred === "string") {
        return toCheck(adapter, state, { status: "unknown", details: [`Couldn't check: ${cred}.`], steps: spend.manualSteps ?? [] });
      }
      try {
        return toCheck(adapter, state, await adapter.spendGuard(cred));
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        return toCheck(adapter, state, { status: "unknown", details: [`Couldn't check: ${reason}`], steps: spend.manualSteps ?? [] });
      }
    }),
  );
}

const label = (c: GuardCheck) =>
  c.status === "present"
    ? "in place"
    : c.status === "missing"
      ? "MISSING"
      : c.confirmedAt
        ? `confirmed by you ${c.confirmedAt.slice(0, 10)}`
        : "can't check";

/** A table, then each provider's details, warnings and steps. */
export function renderSpendGuards(checks: readonly GuardCheck[]): string {
  if (!checks.length) return "No registered provider can bill you.";
  const out = [table(["provider", "guard", "state"], checks.map((c) => [c.provider, c.guard, label(c)]))];
  for (const c of checks) {
    for (const d of c.details) out.push(`  ${c.provider}: ${d}`);
    for (const w of c.warnings) out.push(`! ${c.provider}: ${w}`);
    if (c.steps.length) {
      out.push(`  ${c.provider}, to put it in place:`);
      c.steps.forEach((s, i) => out.push(`    ${i + 1}. ${s}`));
    }
  }
  return out.join("\n");
}

/** Without asking anyone: which providers in `providers` can bill, and what guards them. For `plan` without --live. */
export function describeSpend(adapters: readonly ProviderAdapter[], providers: Iterable<string>): string[] {
  return chargeable(adapters, providers).map(
    (a) => `- ${a.meta.id} can bill your account: \`up\` needs its ${a.meta.spend!.guard} first. \`freeweave guard ${a.meta.id}\` checks it.`,
  );
}

export const LAG_NOTE = "Billing data reaches budgets and caps hours late, so a guard limits a surprise bill; it can't promise exactly 0.";

export interface GuardDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Ask the user; return true to proceed. Undefined = not interactive. */
  confirm?: (question: string) => Promise<boolean>;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

const GUARD_HELP = `Usage:
  freeweave guard [provider ...]            Is each registered provider's spend guard in place?
  freeweave guard setup <provider> [--yes]  Create what the provider's API allows (Cloud Run: budget + Pub/Sub topic,
                                            and the kill switch on your Cloudflare account when it is registered)
  freeweave guard confirm <provider>        Record that you set up a guard FreeWeave can't check (B2 Caps & Alerts)`;

/** `freeweave guard`: show, set up, or confirm spend guards. */
export async function guardCommand(args: string[], deps: GuardDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { yes: { type: "boolean", short: "y" } } });
  const [sub, ...rest] = positionals;
  const state = loadState(deps.cwd);
  const adapterOf = (id: string | undefined) => deps.adapters.find((a) => a.meta.id === id);

  if (sub === "setup" || sub === "confirm") {
    const id = rest[0];
    const adapter = adapterOf(id);
    if (!id || rest.length > 1) {
      error(GUARD_HELP);
      return 1;
    }
    if (!adapter) {
      error(`Unknown provider "${id}".`);
      return 1;
    }
    if (!adapter.meta.spend?.canCharge) {
      log(`${adapter.meta.displayName} can't bill your account on its free plan, so it has no spend guard.`);
      return 0;
    }
    if (sub === "setup" && typeof adapter.setupSpendGuard !== "function") {
      log(`${adapter.meta.displayName} has no API to create the ${adapter.meta.spend.guard}. Set it up by hand:`);
      (adapter.meta.spend.manualSteps ?? []).forEach((s, i) => log(`  ${i + 1}. ${s}`));
      log(`Then record it: freeweave guard confirm ${id}`);
      return 1;
    }
    if (!state.accounts[id]) {
      error(`${id} isn't registered. Run \`freeweave keys add ${id}\` first.`);
      return 1;
    }

    if (sub === "confirm") {
      const [check] = await checkSpendGuards(state, deps.adapters, deps.store, env, [id]);
      if (check!.status === "present") {
        log(`${id}: the ${check!.guard} is in place; nothing to confirm.`);
        return 0;
      }
      if (check!.status === "missing") {
        error(renderSpendGuards([check!]));
        error(`\n${adapter.meta.displayName} says the guard is missing, so it can't be confirmed by hand.`);
        return 1;
      }
      state.spendGuards = { ...state.spendGuards, [id]: { accountId: state.accounts[id]!, confirmedAt: new Date().toISOString() } };
      saveState(deps.cwd, state);
      log(`Recorded: the ${check!.guard} is set up on ${id} account ${state.accounts[id]}. \`up\` will deploy there.`);
      return 0;
    }

    if (!values.yes) {
      const kill =
        id === "cloudrun" && state.accounts.cloudflare
          ? " With Cloudflare registered it also creates the service account freeweave-guard (may only unlink billing), a key for it, the Worker freeweave-gcp-guard and its push subscription."
          : "";
      const q = `\nThis creates the ${adapter.meta.spend.guard} parts that ${adapter.meta.displayName}'s API allows on account ${state.accounts[id]} (free).${kill} Continue? [y/N] `;
      if (!deps.confirm) {
        error("Not interactive: re-run with --yes.");
        return 1;
      }
      if (!(await deps.confirm(q))) {
        log("Cancelled.");
        return 1;
      }
    }
    const cred = await credentialFor(id, state, deps.store, env);
    if (typeof cred === "string") {
      error(`${id}: ${cred}`);
      return 1;
    }
    // A kill switch has to run outside the provider it guards: on the registered Cloudflare account, if any.
    const extras: SpendGuardExtras = {};
    const cloudflare = adapterOf("cloudflare");
    if (id !== "cloudflare" && cloudflare && state.accounts.cloudflare) {
      const cf = await credentialFor("cloudflare", state, deps.store, env);
      if (typeof cf !== "string") {
        extras.deployKillSwitch = async (vars, secretKeys) => (await deployKillSwitchOnCloudflare(cloudflare, cf, vars, secretKeys, (m) => log(`  ${m}`))).url;
      }
    }
    let result: SpendGuardStatus;
    try {
      // Defined: a provider without it got its manual steps above.
      result = await adapter.setupSpendGuard!(cred, (m) => log(`  ${m}`), extras);
    } catch (e) {
      error(`${id}: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
    const check = toCheck(adapter, state, result);
    log(`\n${renderSpendGuards([check])}\n\n${LAG_NOTE}`);
    return blocks(check) ? 1 : 0;
  }

  if (sub === "help") {
    log(GUARD_HELP);
    return 0;
  }
  for (const id of positionals) {
    if (!adapterOf(id)) {
      error(`Unknown provider "${id}".`);
      return 1;
    }
  }
  const providers = positionals.length ? positionals : Object.keys(state.accounts);
  const checks = await checkSpendGuards(state, deps.adapters, deps.store, env, providers);
  log(renderSpendGuards(checks));
  if (checks.length) log(`\n${LAG_NOTE}`);
  return checks.some(blocks) ? 1 : 0;
}

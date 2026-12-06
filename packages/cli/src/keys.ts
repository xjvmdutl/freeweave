import { parseArgs } from "node:util";
import { ComplianceError, registerAccount, type ProviderAdapter } from "@freeweave/core";
import { table } from "./format.js";
import { promptHidden, readStdin } from "./prompt.js";
import { envVarFor, resolveToken, type SecretStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";

export interface KeysDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Override token input (tests). */
  readToken?: () => Promise<string>;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

const USAGE = `Usage:
  freeweave keys add <provider> [--account <id>] [--token-stdin | --keychain]
  freeweave keys remove <provider>
  freeweave keys list`;

export async function keysCommand(args: string[], deps: KeysDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { account: { type: "string" }, "token-stdin": { type: "boolean" }, keychain: { type: "boolean" } },
  });
  const [sub, provider] = positionals;
  const state = loadState(deps.cwd);

  if (sub === "list") {
    const rows: string[][] = [];
    for (const a of deps.adapters) {
      const account = state.accounts[a.meta.id];
      const tok = await resolveToken(a.meta.id, deps.store, env).catch(() => null);
      if (!account && !tok) continue;
      rows.push([a.meta.id, account ?? "-", tok ? tok.source : "missing"]);
    }
    log(rows.length ? table(["provider", "account", "token"], rows) : "No keys registered.");
    return 0;
  }

  const adapter = deps.adapters.find((a) => a.meta.id === provider);
  if ((sub !== "add" && sub !== "remove") || !provider) {
    error(USAGE);
    return 1;
  }
  if (!adapter) {
    error(`Unknown provider "${provider}". Known: ${deps.adapters.map((a) => a.meta.id).join(", ")}`);
    return 1;
  }

  if (sub === "remove") {
    const deleted = await deps.store.delete(provider).catch(() => false);
    const had = provider in state.accounts;
    delete state.accounts[provider];
    saveState(deps.cwd, state);
    log(had || deleted ? `Removed ${provider}.` : `No ${provider} key was registered.`);
    return 0;
  }

  // --- add ---
  if (!state.tosAcceptedAt) {
    error("Run `freeweave init` and accept the ToS notice first.");
    return 1;
  }

  const fromEnv = env[envVarFor(provider)];
  let token: string;
  if (values.keychain) {
    // Another project on this machine already saved it: register it here without pasting it again.
    const saved = await deps.store.get(provider).catch(() => null);
    if (!saved) {
      error(`No ${adapter.meta.displayName} token in the keychain yet. Run \`freeweave keys add ${provider}\` without --keychain.`);
      return 1;
    }
    token = saved;
  } else if (fromEnv) {
    token = fromEnv;
    log(`Using ${envVarFor(provider)} from the environment (it will not be copied to the keychain).`);
  } else if (values["token-stdin"]) {
    token = await (deps.readToken ?? readStdin)();
  } else {
    token = await (deps.readToken ?? (() => promptHidden(`${adapter.meta.displayName} API token: `)))();
  }
  if (!token) {
    error("No token given.");
    return 1;
  }

  let accountId: string;
  let label: string | undefined;
  if (adapter.implemented.verify) {
    try {
      const identity = await adapter.verify({ provider, token, accountId: values.account });
      accountId = identity.accountId;
      label = identity.label;
    } catch (e) {
      error(`Could not verify the token: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  } else {
    if (!values.account) {
      error(`${adapter.meta.displayName} cannot verify tokens yet; pass your account id with --account.`);
      return 1;
    }
    accountId = values.account;
    log(`Note: ${adapter.meta.displayName} token not verified (adapter not implemented yet).`);
  }

  try {
    state.accounts = registerAccount(state.accounts, { provider, accountId, label });
  } catch (e) {
    if (e instanceof ComplianceError) {
      error(`Refused: ${e.message}`);
      return 1;
    }
    throw e;
  }

  if (!fromEnv) {
    try {
      await deps.store.set(provider, token);
    } catch (e) {
      error(e instanceof Error ? e.message : String(e));
      return 1;
    }
  }
  saveState(deps.cwd, state);
  log(`Registered ${provider} account ${accountId}${label ? ` (${label})` : ""}${fromEnv ? "" : "; token saved to the OS keychain"}.`);
  return 0;
}

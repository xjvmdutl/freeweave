import { parseArgs } from "node:util";
import { normalizeEnv, planDestroy, type ProviderAdapter } from "@freeweave/core";
import { checkResources } from "./existence.js";
import { loadStackOrError } from "./files.js";
import { table } from "./format.js";
import { resolveToken, type SecretStore } from "./secrets.js";
import { loadState, projectMismatch, saveState } from "./state.js";
import { secretKey } from "./up.js";

export interface DownDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Ask a free-text question (interactive only). Undefined = not interactive. */
  ask?: (question: string) => Promise<string>;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

const USAGE = `Usage: freeweave down [component ...] [-f stack.yaml] [--env <name>] [--keep-data] [--include-adopted] [--yes [--delete-data]]`;

/**
 * Delete what `up` created. Dependents go before what they depend on.
 * Databases and buckets need the project name typed (or --delete-data with --yes).
 */
export async function downCommand(args: string[], deps: DownDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      file: { type: "string", short: "f", default: "stack.yaml" },
      env: { type: "string" },
      yes: { type: "boolean", short: "y" },
      "delete-data": { type: "boolean" },
      "keep-data": { type: "boolean" },
      "include-adopted": { type: "boolean" },
    },
  });

  let envName: string | undefined;
  try {
    envName = normalizeEnv(values.env);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  const stack = loadStackOrError(deps.cwd, values.file!, error, envName);
  if (!stack) return 1;
  const state = loadState(deps.cwd, envName);
  const mismatch = projectMismatch(state, stack.project, envName);
  if (mismatch) {
    error(mismatch);
    return 1;
  }
  const moving = Object.keys(state.relocations);
  if (moving.length) {
    error(`A relocation is under way (${moving.join(", ")}): it holds a second copy. Run \`freeweave relocate ${moving[0]} --finish\` or \`--rollback\` first.`);
    return 1;
  }
  const { targets, skipped } = planDestroy(stack, state.resources, {
    only: positionals.length ? positionals : undefined,
    keepData: values["keep-data"],
    includeAdopted: values["include-adopted"],
  });
  for (const s of skipped) log(`- ${s.component}: ${s.reason}`);
  if (targets.length === 0) {
    log("Nothing to delete.");
    return 0;
  }

  log(
    table(
      ["component", "provider", "resource", "deletes"],
      targets.map((t) => [t.component, t.record.provider, t.record.resourceId, `${t.stateful ? "DATA" : "code"}${t.adopted ? " (ADOPTED)" : ""}`]),
    ),
  );
  for (const t of targets) {
    if (t.dependents.length) log(`! ${t.dependents.join(", ")} still use ${t.component} and will break.`);
  }
  const gone = targets.filter((t) => !(t.component in stack.components)).map((t) => t.component);
  if (gone.length) log(`! Not in ${values.file} any more, deleted too: ${gone.join(", ")}. If they belong to another stack, stop here.`);

  // Tokens for every provider first, so nothing is half-deleted for want of a key.
  const creds = new Map<string, { provider: string; token: string; accountId?: string }>();
  for (const provider of new Set(targets.map((t) => t.record.provider))) {
    const adapter = deps.adapters.find((a) => a.meta.id === provider);
    if (!adapter) {
      error(`No adapter for ${provider}.`);
      return 1;
    }
    const tok = await resolveToken(provider, deps.store, env).catch(() => null);
    if (!tok) {
      error(`No token for ${provider}. Run \`freeweave keys add ${provider}\`.`);
      return 1;
    }
    creds.set(provider, { provider, token: tok.token, accountId: state.accounts[provider] });
  }

  const adopted = targets.filter((t) => t.adopted).map((t) => t.component);
  if (adopted.length) log(`! Adopted, not created by FreeWeave: ${adopted.join(", ")}. Deleting them deletes your original resources at the provider.`);

  // An adopted resource is the user's own original: confirm it as strongly as data.
  const deletesData = targets.some((t) => t.stateful || t.adopted);
  if (values.yes) {
    if (deletesData && !values["delete-data"]) {
      error("This deletes databases, buckets, queues, observability stacks, email providers or adopted resources. With --yes, also pass --delete-data (or use --keep-data).");
      return 1;
    }
  } else if (!deps.ask) {
    error("Not interactive: re-run with --yes (and --delete-data to delete databases, buckets, queues, observability stacks or email providers).");
    return 1;
  } else if (deletesData) {
    const confirmTarget = envName ? `${stack.project}/${envName}` : stack.project;
    const promptText = envName
      ? `\nThis permanently deletes data in ${envName}. Type "${confirmTarget}" to confirm: `
      : `\nThis permanently deletes data. Type the project name (${stack.project}) to confirm: `;
    const answer = await deps.ask(promptText);
    if (answer.trim() !== confirmTarget) {
      log("Cancelled.");
      return 1;
    }
  } else if (!/^y(es)?$/i.test((await deps.ask(`\nDelete ${targets.length} resource(s)? [y/N] `)).trim())) {
    log("Cancelled.");
    return 1;
  }

  for (const t of targets) {
    const adapter = deps.adapters.find((a) => a.meta.id === t.record.provider)!;
    let alreadyGone = false;
    try {
      log(`Deleting ${t.component} on ${adapter.meta.displayName}…`);
      await adapter.destroy({ resourceId: t.record.resourceId, layer: t.record.layer }, creds.get(t.record.provider)!);
    } catch (e) {
      // Deleted at the provider already (in its dashboard, say)? Then there is nothing left to delete, only the record.
      // The same check as `up`: a clear "not found" for the account it was deployed on, nothing less.
      const [check] = await checkResources(state, deps.adapters, deps.store, env, (c) => c === t.component);
      if (check?.status !== "missing") {
        error(`✗ ${t.component}: ${e instanceof Error ? e.message : String(e)}`);
        error("Stopped. Everything before it is deleted and removed from state; re-run to continue.");
        return 1;
      }
      alreadyGone = true;
    }
    delete state.resources[t.component];
    if (Object.keys(state.resources).length === 0) state.project = null;
    saveState(deps.cwd, state, envName);
    await deps.store.delete(secretKey(stack.project, t.component, envName)).catch(() => false);
    log(alreadyGone ? `✓ ${t.component} was already gone from ${adapter.meta.displayName}; removed from state` : `✓ ${t.component} deleted`);
  }
  return 0;
}

export { USAGE as DOWN_USAGE };

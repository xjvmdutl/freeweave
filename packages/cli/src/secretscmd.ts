import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseStack } from "@freeweave/core";
import { table } from "./format.js";
import { promptHidden, readStdin } from "./prompt.js";
import type { SecretStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";
import { envReferences, resolveUserEnv, SECRET_NAME, userSecretKey } from "./userenv.js";

export interface SecretsDeps {
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Override value input (tests). */
  readValue?: (name: string, fromStdin: boolean) => Promise<string>;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

const USAGE = `Usage:
  freeweave secrets set <NAME> [--stdin] [-f stack.yaml]
  freeweave secrets list [-f stack.yaml]
  freeweave secrets rm <NAME> [-f stack.yaml]`;

/**
 * Values for `${env.NAME}`, kept in the OS keychain under `secret:<project>/<NAME>`. A value goes in only
 * by hidden prompt or stdin, never as an argument (shell history), and is never printed. state.json keeps
 * the names, because the keychain can't list its entries.
 */
export async function secretsCommand(args: string[], deps: SecretsDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { file: { type: "string", short: "f", default: "stack.yaml" }, stdin: { type: "boolean" } },
  });
  const [sub, name, extra] = positionals;
  if (!sub || !["set", "list", "rm"].includes(sub) || (sub !== "list" && !name)) {
    error(USAGE);
    return 1;
  }
  if (extra !== undefined) {
    error(`Unexpected argument. Values go in by hidden prompt or --stdin, never on the command line.\n${USAGE}`);
    return 1;
  }
  if (name !== undefined && !SECRET_NAME.test(name)) {
    error(`"${name}" isn't a valid name: letters, digits and _, not starting with a digit (it is read as \${env.${name}}).`);
    return 1;
  }
  const file = resolve(deps.cwd, values.file!);
  let stack;
  try {
    stack = parseStack(readFileSync(file, "utf8"));
  } catch (e) {
    error(`Can't read ${values.file}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const state = loadState(deps.cwd);
  const names = new Set(state.secrets ?? []);
  const refs = envReferences(stack);

  if (sub === "list") {
    const { sources } = await resolveUserEnv(stack, dirname(file), env, deps.store);
    const all = [...new Set([...refs.keys(), ...names])].sort();
    if (all.length === 0) {
      log("No secrets: nothing in stack.yaml reads ${env.NAME}, and none were set with `freeweave secrets set`.");
      return 0;
    }
    const rows = all.map((n) => {
      const source = sources.get(n) ?? (names.has(n) ? "keychain" : null);
      return [n, source ?? "missing", refs.get(n)?.join(", ") ?? "(not used by stack.yaml)"];
    });
    log(table(["name", "value from", "used by"], rows));
    if (rows.some((r) => r[1] === "missing")) log("\nSet a missing one with `freeweave secrets set <NAME>`.");
    return 0;
  }

  const key = userSecretKey(stack.project, name!);
  if (sub === "rm") {
    const deleted = await deps.store.delete(key);
    names.delete(name!);
    state.secrets = [...names].sort();
    saveState(deps.cwd, state);
    log(deleted ? `Removed ${name} from the keychain.` : `${name} wasn't in the keychain.`);
    if (refs.has(name!)) log(`stack.yaml still reads \${env.${name}} (${refs.get(name!)!.join(", ")}): the next \`up\` needs it from the shell or .env.`);
    return 0;
  }

  // --- set ---
  const read = deps.readValue ?? ((n: string, fromStdin: boolean) => (fromStdin ? readStdin() : promptHidden(`Value for ${n} (hidden): `)));
  const value = (await read(name!, !!values.stdin)).replace(/\r?\n$/, "");
  if (!value) {
    error("Empty value: nothing saved.");
    return 1;
  }
  await deps.store.set(key, value);
  names.add(name!);
  state.secrets = [...names].sort();
  saveState(deps.cwd, state);
  const users = refs.get(name!);
  log(`Saved ${name} in the keychain (${stack.project}).`);
  log(
    users
      ? `Used by ${users.join(", ")}: the next \`freeweave up\` redeploys ${users.length === 1 ? "it" : "them"} with the new value.`
      : `Nothing reads it yet: add \`${name}: \${env.${name}}\` to a component's env in stack.yaml.`,
  );
  if (env[name!] !== undefined) log(`Note: ${name} is also set in this shell, and the shell wins. Unset it, or \`up\` keeps using that value.`);
  return 0;
}

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ENV_SOURCE, normalizeEnv, referencedOutputs, type Stack } from "@freeweave/core";
import { readStackFile, StackNotFoundError } from "./files.js";
import { table } from "./format.js";
import { promptHidden, readStdin } from "./prompt.js";
import type { SecretStore } from "./secrets.js";
import { BundleError, collectBundle, entryProject, MIN_PASSPHRASE, openBundle, projectEntries, sealBundle } from "./secretbundle.js";
import { loadState, saveState, type State } from "./state.js";
import { envReferences, resolveUserEnv, SECRET_NAME, userSecretKey } from "./userenv.js";

export interface SecretsDeps {
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Override value input (tests). */
  readValue?: (name: string, fromStdin: boolean) => Promise<string>;
  /** Passphrase prompt (tests). `twice` asks again to confirm. */
  readPassphrase?: (twice: boolean) => Promise<string>;
  /** Read a bundle from a file, or stdin when path is null (tests). */
  readBundle?: (path: string | null) => Promise<string>;
  /** Where `export` writes the bundle when there is no -o (tests). */
  writeStdout?: (s: string) => void;
  /** Whether stdout is a terminal: `export` refuses to print the bundle there. */
  stdoutIsTTY?: boolean;
  /** Whether a passphrase can be asked for. */
  interactive?: boolean;
  /** scrypt cost for export (tests use a cheap one). */
  cost?: number;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

const USAGE = `Usage:
  freeweave secrets set <NAME> [--stdin] [-f stack.yaml] [--env <name>]
  freeweave secrets list [-f stack.yaml] [--env <name>]
  freeweave secrets rm <NAME> [-f stack.yaml] [--env <name>]
  freeweave secrets export [-o file] [--no-tokens] [-f stack.yaml] [--env <name>]
  freeweave secrets import [file] [-f stack.yaml] [--env <name>]`;

export const PASSPHRASE_ENV = "FREEWEAVE_SECRETS_PASSPHRASE";

/** What breaks when a value is replaced by a new one. A guess from the name: the code can't know. */
export function regenerationEffect(name: string): string {
  if (/JWT|SESSION|COOKIE|SIGNING|SECRET_KEY_BASE|AUTH_SECRET|REFRESH|HMAC/i.test(name)) return "signs users out";
  if (/ENCRYPT|CIPHER|AES|DATA_KEY|KEK/i.test(name)) return "data encrypted with it can't be read";
  return "-";
}

/** component → components whose env reads one of its outputs. */
function outputUsers(stack: Stack): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [component, spec] of Object.entries(stack.components)) {
    for (const value of Object.values(spec.env)) {
      for (const ref of referencedOutputs(value)) {
        if (ref.component === ENV_SOURCE) continue;
        const users = out.get(ref.component) ?? [];
        if (!users.includes(component)) users.push(component);
        out.set(ref.component, users);
      }
    }
  }
  return out;
}

/**
 * Keep a value for `${env.NAME}` in the keychain and its name in state.json (the keychain can't list its
 * entries). The one path every way of setting a secret goes through: `secrets set` and the dashboard.
 */
export async function storeUserSecret(
  store: SecretStore,
  cwd: string,
  project: string,
  name: string,
  value: string,
  env?: string,
): Promise<void> {
  if (!SECRET_NAME.test(name)) throw new Error(`"${name}" isn't a valid name: letters, digits and _, not starting with a digit`);
  if (!value) throw new Error("Empty value: nothing saved.");
  const cleanEnv = normalizeEnv(env);
  await store.set(userSecretKey(project, name, cleanEnv), value);
  const state = loadState(cwd, cleanEnv);
  state.secrets = [...new Set([...(state.secrets ?? []), name])].sort();
  saveState(cwd, state, cleanEnv);
}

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
    options: {
      file: { type: "string", short: "f", default: "stack.yaml" },
      env: { type: "string" },
      stdin: { type: "boolean" },
      output: { type: "string", short: "o" },
      "no-tokens": { type: "boolean" },
    },
  });
  let envName: string | undefined;
  try {
    envName = normalizeEnv(values.env);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const [sub, name, extra] = positionals;
  if (sub === "export" || sub === "import") return bundleCommand(sub, name, { ...values, env: envName }, deps);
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
  let stack: Stack;
  try {
    stack = readStackFile(deps.cwd, values.file!, envName);
  } catch (e) {
    error(e instanceof StackNotFoundError ? e.message : `Can't read ${values.file}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const state = loadState(deps.cwd, envName);
  const sharedNames = envName ? new Set(loadState(deps.cwd).secrets ?? []) : new Set<string>();
  const names = new Set(state.secrets ?? []);
  const refs = envReferences(stack);

  if (sub === "list") {
    const { sources } = await resolveUserEnv(stack, dirname(file), env, deps.store, envName);
    const all = [...new Set([...refs.keys(), ...names, ...sharedNames])].sort();
    const rows = all.map((n) => {
      const source = sources.get(n) ?? (names.has(n) ? "keychain" : sharedNames.has(n) ? "keychain (shared)" : null);
      return [n, source ?? "missing", refs.get(n)?.join(", ") ?? "(not used by stack.yaml)", regenerationEffect(n)];
    });
    // Deploy outputs and the master key: listed when this machine holds them, so `export` has no surprises.
    const users = outputUsers(stack);
    for (const info of projectEntries(stack.project, state, { tokens: false, env: envName })) {
      if (info.kind === "user") continue;
      if ((await deps.store.get(info.key).catch(() => null)) === null) continue;
      rows.push(
        info.kind === "output"
          ? [`${info.name} (output)`, "keychain", users.get(info.name)?.join(", ") ?? "-", "the provider issues it"]
          : ["(master key)", "keychain", "mesh keys", "internal backends redeploy with new keys"],
      );
    }
    if (rows.length === 0) {
      log(`No secrets: nothing in stack.yaml reads \${env.NAME}, and none were set with \`freeweave secrets set\`.`);
      return 0;
    }
    log(table(["name", "value from", "used by", "if regenerated"], rows));
    if (rows.some((r) => r[1] === "missing")) log(`\nSet a missing one with \`freeweave secrets set <NAME>${envName ? ` --env ${envName}` : ""}\`.`);
    if (rows.some((r) => r[3] === "signs users out" || r[3] === "data encrypted with it can't be read")) {
      log("\n\"if regenerated\" is a guess from the name. Move these with `freeweave secrets export` rather than making new ones.");
    }
    return 0;
  }

  const key = userSecretKey(stack.project, name!, envName);
  if (sub === "rm") {
    const deleted = await deps.store.delete(key);
    names.delete(name!);
    state.secrets = [...names].sort();
    saveState(deps.cwd, state, envName);
    log(deleted ? `Removed ${name} from the keychain${envName ? ` (${envName})` : ""}.` : `${name} wasn't in the keychain${envName ? ` (${envName})` : ""}.`);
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
  await storeUserSecret(deps.store, deps.cwd, stack.project, name!, value, envName);
  const users = refs.get(name!);
  log(`Saved ${name} in the keychain (${stack.project}${envName ? `/${envName}` : ""}).`);
  log(
    users
      ? `Used by ${users.join(", ")}: the next \`freeweave up\` redeploys ${users.length === 1 ? "it" : "them"} with the new value.`
      : `Nothing reads it yet: add \`${name}: \${env.${name}}\` to a component's env in stack.yaml.`,
  );
  if (env[name!] !== undefined) log(`Note: ${name} is also set in this shell, and the shell wins. Unset it, or \`up\` keeps using that value.`);
  return 0;
}

type BundleOptions = { file?: string; env?: string; output?: string; "no-tokens"?: boolean };

/** `secrets export` and `secrets import`. Messages go to stderr: stdout may carry the bundle. */
async function bundleCommand(sub: "export" | "import", path: string | undefined, values: BundleOptions, deps: SecretsDeps): Promise<number> {
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const envName = normalizeEnv(values.env);
  const stackArg = values.file ?? "stack.yaml";
  let stack: Stack;
  try {
    stack = readStackFile(deps.cwd, stackArg, envName);
  } catch (e) {
    error(e instanceof StackNotFoundError ? e.message : `Can't read ${stackArg}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const state = loadState(deps.cwd, envName);
  const interactive = deps.interactive ?? !!process.stdin.isTTY;
  const ask = deps.readPassphrase ?? defaultPassphrase;

  try {
    if (sub === "export") {
      if (path !== undefined) {
        error(`Unexpected argument "${path}". Write to a file with -o.\n${USAGE}`);
        return 1;
      }
      if (state.project && state.project !== stack.project) {
        error(`This directory's state belongs to project ${state.project}, not ${stack.project}.`);
        return 1;
      }
      const toTerminal = !values.output && (deps.stdoutIsTTY ?? !!process.stdout.isTTY);
      if (toTerminal) {
        error("Refusing to print the bundle to the terminal. Pipe it (`| gh secret set FREEWEAVE_SECRETS`) or use -o <file>.");
        return 1;
      }
      const passphrase = env[PASSPHRASE_ENV] || (interactive ? await ask(true) : "");
      if (!passphrase) {
        error(`No passphrase: set ${PASSPHRASE_ENV}, or run in a terminal to be asked.`);
        return 1;
      }
      const sharedSecrets = envName ? loadState(deps.cwd).secrets : undefined;
      const { bundle, included } = await collectBundle(stack.project, state, deps.store, {
        tokens: !values["no-tokens"],
        env: envName,
        sharedSecrets,
      });
      const sealed = await sealBundle(bundle, passphrase, deps.cost);
      if (values.output) writeFileSync(resolve(deps.cwd, values.output), sealed + "\n", { mode: 0o600, flag: "wx" });
      else (deps.writeStdout ?? ((s: string) => process.stdout.write(s)))(sealed + "\n");
      const count = (kind: string) => included.filter((i) => i.kind === kind).length;
      error(
        `Exported ${stack.project}${envName ? ` (${envName})` : ""}: ${count("provider token")} provider token(s), ${count("user")} secret(s), ` +
          `${count("output")} deploy output(s)${count("master") ? ", the master key" : ""} and ${envName ? `state.${envName}.json` : "state.json"}, encrypted with the passphrase.`,
      );
      const missing = (state.secrets ?? []).filter((n) => !included.some((i) => i.kind === "user" && i.name === n));
      if (missing.length) error(`Not in the keychain, so not exported: ${missing.join(", ")}.`);
      if (values.output) error(`Wrote ${values.output} (readable only by you). Keep it out of Git.`);
      return 0;
    }

    // --- import ---
    const fromStdin = path === undefined;
    const envPassphrase = env[PASSPHRASE_ENV];
    if (fromStdin && !envPassphrase) {
      error(`Reading the bundle from stdin leaves no way to ask the passphrase: give the file (\`secrets import <file>\`) or set ${PASSPHRASE_ENV}.`);
      return 1;
    }
    const sealed = await (deps.readBundle ?? defaultReadBundle)(fromStdin ? null : resolve(deps.cwd, path!));
    const passphrase = envPassphrase || (interactive ? await ask(false) : "");
    if (!passphrase) {
      error(`No passphrase: set ${PASSPHRASE_ENV}, or run in a terminal to be asked.`);
      return 1;
    }
    const bundle = await openBundle(sealed, passphrase);
    if (bundle.project !== stack.project) {
      error(`The bundle is for project ${bundle.project}, and stack.yaml is ${stack.project}. Nothing imported.`);
      return 1;
    }
    const bundleEnv = normalizeEnv(bundle.env);
    if (envName && bundleEnv !== envName) {
      error(`The bundle is for environment "${bundleEnv ?? "default"}", not "${envName}". Nothing imported.`);
      return 1;
    }
    const targetEnv = envName ?? bundleEnv;
    const targetState = targetEnv === envName ? state : loadState(deps.cwd, targetEnv);
    return await importBundle(bundle, stack, targetState, deps, targetEnv);
  } catch (e) {
    if (e instanceof BundleError) {
      error(e.message);
      return 1;
    }
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      error(`${values.output} already exists. Pick another file name or delete it first.`);
      return 1;
    }
    throw e;
  }
}

async function importBundle(
  bundle: Awaited<ReturnType<typeof openBundle>>,
  stack: Stack,
  local: State,
  deps: SecretsDeps,
  envName?: string,
): Promise<number> {
  const error = deps.error ?? console.error;
  if (deps.store.ephemeral) {
    error("FREEWEAVE_SECRETS is set, so there is no keychain to import into. Unset it and run again.");
    return 1;
  }
  // A directory that already deployed keeps its own state; an empty one takes the bundle's.
  const fresh = Object.keys(local.resources).length === 0 && Object.keys(local.accounts).length === 0;
  const state: State = fresh ? { ...bundle.state, project: stack.project } : local;
  const skipped: string[] = [];
  let written = 0;
  for (const [key, value] of Object.entries(bundle.entries)) {
    const owner = entryProject(key);
    if (owner !== null && owner !== stack.project) continue;
    if (owner === null) {
      // A provider token: refuse one for a different account than this directory already uses.
      const mine = local.accounts[key];
      const theirs = bundle.state.accounts?.[key];
      if (!fresh && mine && theirs && mine !== theirs) {
        skipped.push(`${key} (this directory uses account ${mine}, the bundle ${theirs})`);
        continue;
      }
      if (!fresh && !mine && theirs) state.accounts[key] = theirs;
    }
    await deps.store.set(key, value);
    written++;
  }
  const envPrefix = envName ? `secret:${stack.project}/${envName}/` : `secret:${stack.project}/`;
  const userNames = Object.keys(bundle.entries)
    .filter((k) => k.startsWith(envPrefix) && !k.slice(envPrefix.length).includes("/"))
    .map((k) => k.slice(envPrefix.length));
  state.secrets = [...new Set([...(state.secrets ?? []), ...userNames])].sort();
  if (fresh && !state.tosAcceptedAt) state.tosAcceptedAt = bundle.state.tosAcceptedAt ?? null;
  saveState(deps.cwd, state, envName);
  const stateLabel = envName ? `state.${envName}.json` : "state.json";
  error(`Imported ${written} value(s) for ${stack.project}${envName ? ` (${envName})` : ""} into the keychain (exported ${bundle.createdAt}).`);
  error(fresh ? `This directory had no state, so it now has the exporting machine's ${stateLabel}.` : `Kept this directory's own ${stateLabel}; only the secret names were added.`);
  for (const s of skipped) error(`Skipped the token for ${s}: one account per provider.`);
  return skipped.length ? 1 : 0;
}

async function defaultPassphrase(twice: boolean): Promise<string> {
  // stderr: stdout may be piped into `gh secret set`.
  const first = await promptHidden(twice ? `Passphrase for the bundle (${MIN_PASSPHRASE}+ characters, hidden): ` : "Passphrase (hidden): ", process.stderr);
  if (!twice) return first;
  const again = await promptHidden("Again: ", process.stderr);
  if (again !== first) throw new BundleError("The two passphrases differ. Nothing exported.");
  return first;
}

async function defaultReadBundle(path: string | null): Promise<string> {
  return path === null ? readStdin() : readFileSync(path, "utf8");
}

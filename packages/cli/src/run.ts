import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { domainOutputs, ENV_SOURCE, normalizeEnv, resolveEnv, staticOutputs, type Outputs } from "@freeweave/core";
import { loadStackOrError } from "./files.js";
import type { SecretStore } from "./secrets.js";
import { loadState, projectMismatch } from "./state.js";
import { secretKey } from "./up.js";
import { resolveUserEnv } from "./userenv.js";

export interface RunDeps {
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  error?: (s: string) => void;
  /** Spawn the child command with the resolved environment. Injectable for tests. */
  exec?: (cmd: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) => Promise<number>;
}

/** Turn a component + output name into a shell-friendly env var, e.g. ("files", "secretAccessKey") → "FILES_SECRET_ACCESS_KEY". */
export function toEnvKey(component: string, output: string): string {
  const snake = (s: string) =>
    s
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .replace(/[^A-Za-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .toUpperCase();
  return `${snake(component)}_${snake(output)}`;
}

const defaultExec = (cmd: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, error: (s: string) => void): Promise<number> =>
  new Promise((resolveCode) => {
    const child = spawn(cmd, args, { stdio: "inherit", env, cwd });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") error(`${cmd}: command not found.`);
      else error(`Failed to run ${cmd}: ${err.message}`);
      resolveCode(1);
    });
    child.on("close", (code, signal) => {
      if (code !== null) resolveCode(code);
      else resolveCode(signal ? 128 : 1);
    });
  });

const USAGE = "Usage: freeweave run [-f stack.yaml] [--env <name>] [-c <component> | --all-outputs] -- <command> [args...]";

/**
 * `freeweave run` — run a local command (e.g. `npx prisma migrate deploy`, `npm run dev`) with a
 * component's resolved outputs and keychain secrets injected into its environment, without ever
 * writing a .env file or printing secret values.
 */
export async function runCommand(args: string[], deps: RunDeps): Promise<number> {
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const exec = deps.exec ?? ((c, a, e, d) => defaultExec(c, a, e, d, error));

  const sep = args.indexOf("--");
  const flagArgs = sep === -1 ? args : args.slice(0, sep);
  let values: { file?: string; env?: string; component?: string; "all-outputs"?: boolean };
  let cmdArgs: string[];
  try {
    const parsed = parseArgs({
      args: flagArgs,
      allowPositionals: sep === -1,
      options: {
        file: { type: "string", short: "f", default: "stack.yaml" },
        env: { type: "string" },
        component: { type: "string", short: "c" },
        "all-outputs": { type: "boolean" },
      },
    });
    values = parsed.values;
    cmdArgs = sep === -1 ? parsed.positionals : args.slice(sep + 1);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    error(USAGE);
    return 1;
  }

  let envName: string | undefined;
  try {
    envName = normalizeEnv(values.env);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  if (cmdArgs.length === 0) {
    error(USAGE);
    return 1;
  }
  if (values.component && values["all-outputs"]) {
    error("Use either --component or --all-outputs, not both.");
    return 1;
  }

  const file = resolve(deps.cwd, values.file!);
  const stack = loadStackOrError(deps.cwd, values.file!, error, envName);
  if (!stack) return 1;

  const state = loadState(deps.cwd, envName);
  const mismatch = projectMismatch(state, stack.project, envName);
  if (mismatch) {
    error(mismatch);
    return 1;
  }

  const baseDir = dirname(file);
  const outputs: Record<string, Outputs> = { ...staticOutputs(stack) };
  for (const [name, record] of Object.entries(state.resources)) {
    const spec = stack.components[name];
    const rawSecrets = await deps.store.get(secretKey(stack.project, name, envName));
    const secretOutputs = rawSecrets ? (JSON.parse(rawSecrets) as Outputs) : {};
    outputs[name] = { ...(spec ? domainOutputs(spec) : {}), ...record.outputs, ...secretOutputs };
  }

  const userEnv = await resolveUserEnv(stack, baseDir, env, deps.store, envName);
  const definedUserEnv: Outputs = {};
  for (const [k, v] of Object.entries(userEnv.values)) {
    if (v !== undefined) definedUserEnv[k] = v;
  }
  outputs[ENV_SOURCE] = definedUserEnv;

  let injected: Record<string, string> = {};
  if (values["all-outputs"]) {
    if (Object.keys(state.resources).length === 0) {
      error("Nothing is deployed in this directory yet. Run `freeweave up` first.");
      return 1;
    }
    for (const comp of Object.keys(state.resources)) {
      for (const [k, v] of Object.entries(outputs[comp] ?? {})) {
        injected[toEnvKey(comp, k)] = v;
      }
    }
    for (const name of userEnv.sources.keys()) {
      const v = userEnv.values[name];
      if (v !== undefined) injected[name] = v;
    }
  } else {
    let target = values.component;
    if (target) {
      if (!(target in stack.components)) {
        error(`--component ${target}: no such component in ${values.file}.`);
        return 1;
      }
    } else {
      const backends = Object.entries(stack.components)
        .filter(([, s]) => s.layer === "backend")
        .map(([n]) => n);
      if (backends.length === 1) {
        target = backends[0]!;
      } else if (backends.length > 1) {
        error(`Stack has multiple backends (${backends.join(", ")}); specify one with --component <name>, or use --all-outputs.`);
        return 1;
      } else {
        const withEnv = Object.entries(stack.components)
          .filter(([, s]) => Object.keys(s.env).length > 0)
          .map(([n]) => n);
        if (withEnv.length === 1) {
          target = withEnv[0]!;
        } else {
          error(`No backend component in ${values.file}; pass --component <name> or --all-outputs to inject deployed outputs (e.g. DB_URL).`);
          return 1;
        }
      }
    }

    try {
      injected = resolveEnv(stack.components[target]!.env, outputs);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      error(msg.includes("is not available yet") ? `${msg}. Run \`freeweave up\` first.` : msg);
      return 1;
    }
  }

  return await exec(cmdArgs[0]!, cmdArgs.slice(1), { ...env, ...injected }, deps.cwd);
}

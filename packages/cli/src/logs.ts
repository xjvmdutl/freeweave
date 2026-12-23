import { parseArgs } from "node:util";
import { normalizeEnv, type Credential, type LogEntry, type ProviderAdapter } from "@freeweave/core";
import { loadStackOrError } from "./files.js";
import { resolveToken, type SecretStore } from "./secrets.js";
import { loadState, projectMismatch } from "./state.js";
import { scrubSecrets } from "./userenv.js";

export interface LogsDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

const USAGE = "Usage: freeweave logs <component> [-f stack.yaml] [--since 15m] [--limit 100] [--level all|error]";

/** Parse a relative duration ("15m", "2h", "1d", "30s") or ISO timestamp into a Date. */
export function parseSince(spec: string, now: Date): Date | null {
  const m = /^(\d+)([smhd])$/.exec(spec.trim());
  if (m) {
    const n = Number(m[1]);
    const mult = m[2] === "s" ? 1_000 : m[2] === "m" ? 60_000 : m[2] === "h" ? 3_600_000 : 86_400_000;
    return new Date(now.getTime() - n * mult);
  }
  const ts = Date.parse(spec);
  return Number.isNaN(ts) ? null : new Date(ts);
}

const LEVEL_TAG: Record<LogEntry["level"], string> = {
  debug: "DEBUG",
  info: "INFO ",
  warn: "WARN ",
  error: "ERROR",
};

/**
 * `freeweave logs <component>` — read recent runtime logs for a deployed component.
 * Every line is passed through `scrubSecrets` before printing.
 */
export async function logsCommand(args: string[], deps: LogsDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const now = (deps.now ?? (() => new Date()))();

  let values: { file?: string; env?: string; since?: string; limit?: string; level?: string };
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        file: { type: "string", short: "f", default: "stack.yaml" },
        env: { type: "string" },
        since: { type: "string", default: "15m" },
        limit: { type: "string", default: "100" },
        level: { type: "string", default: "all" },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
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

  const component = positionals[0];
  if (!component) {
    error(USAGE);
    return 1;
  }

  const since = parseSince(values.since!, now);
  if (!since) {
    error(`--since must be a duration (e.g. 15m, 2h, 1d) or ISO timestamp, not "${values.since}".`);
    return 1;
  }
  const limit = Number(values.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    error(`--limit must be an integer between 1 and 500, not "${values.limit}".`);
    return 1;
  }
  if (values.level !== "all" && values.level !== "error") {
    error(`--level must be "all" or "error", not "${values.level}".`);
    return 1;
  }

  const stack = loadStackOrError(deps.cwd, values.file!, error, envName);
  if (!stack) return 1;
  if (!(component in stack.components)) {
    error(`No component named "${component}" in ${values.file}.`);
    return 1;
  }

  const state = loadState(deps.cwd, envName);
  const mismatch = projectMismatch(state, stack.project, envName);
  if (mismatch) {
    error(mismatch);
    return 1;
  }

  const record = state.resources[component];
  if (!record) {
    error(`${component} is not deployed yet. Run \`freeweave up\` first.`);
    return 1;
  }

  const adapter = deps.adapters.find((a) => a.meta.id === record.provider);
  if (!adapter) {
    error(`No adapter loaded for provider "${record.provider}".`);
    return 1;
  }
  if (typeof adapter.logs !== "function") {
    error(`${adapter.meta.displayName} does not support \`freeweave logs\` yet.`);
    return 1;
  }

  const tok = await resolveToken(record.provider, deps.store, env);
  if (!tok) {
    error(`No token for ${record.provider}. Run \`freeweave keys add ${record.provider}\`.`);
    return 1;
  }
  const cred: Credential = { provider: record.provider, token: tok.token, accountId: state.accounts[record.provider] };

  try {
    const entries = await adapter.logs(
      { resourceId: record.resourceId, layer: record.layer, outputs: record.outputs },
      { since, limit, level: values.level },
      cred,
    );
    if (entries.length === 0) {
      log(`No ${values.level === "error" ? "error " : ""}logs for ${component} (${adapter.meta.displayName}) since ${values.since}.`);
      return 0;
    }
    for (const e of entries) {
      log(`${e.at} ${LEVEL_TAG[e.level]} ${scrubSecrets(e.message)}`);
    }
    return 0;
  } catch (e) {
    error(`Failed to read logs for ${component} on ${adapter.meta.displayName}: ${scrubSecrets(e instanceof Error ? e.message : String(e))}`);
    return 1;
  }
}

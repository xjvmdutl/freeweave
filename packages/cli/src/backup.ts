import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb, type ScryptOptions } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { normalizeEnv, type Outputs } from "@freeweave/core";
import { loadStackOrError } from "./files.js";
import { checkTools, connOf, execTool, rowCounts, stripNewSettings, type Exec } from "./pgcopy.js";
import type { SecretStore } from "./secrets.js";
import { loadState, projectMismatch, stateDir } from "./state.js";
import { secretKey } from "./up.js";

const MAGIC = Buffer.from("FWBK01", "ascii");
const DEFAULT_COST = 17;

export const backupKeyName = (project: string) => `backup:${project}`;

function deriveKey(passphrase: string, salt: Buffer, cost: number): Promise<Buffer> {
  const N = 2 ** cost;
  const options: ScryptOptions = { N, r: 8, p: 1, maxmem: 256 * N * 8 };
  return new Promise((res, rej) =>
    scryptCb(passphrase.normalize("NFKC"), salt, 32, options, (err, key) => (err ? rej(err) : res(key))),
  );
}

/** Compress and authenticate-encrypt raw backup bytes (scrypt + AES-256-GCM). */
export async function sealBackup(raw: Buffer, passphrase: string, cost = DEFAULT_COST): Promise<Buffer> {
  if (passphrase.length < 12) throw new Error("Backup passphrase must be at least 12 characters.");
  const compressed = gzipSync(raw);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveKey(passphrase, salt, cost);
  const header = Buffer.concat([MAGIC, Buffer.from([cost])]);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(header);
  const ct = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, salt, iv, ct, tag]);
}

/** Decrypt and decompress a FreeWeave encrypted backup archive. */
export async function openBackup(sealed: Buffer, passphrase: string): Promise<Buffer> {
  const minLen = MAGIC.length + 1 + 16 + 12 + 16;
  if (sealed.length < minLen || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("This file is not a FreeWeave encrypted backup.");
  }
  const cost = sealed[MAGIC.length]!;
  if (cost < 10 || cost > 20) throw new Error("Backup header is damaged.");
  const header = sealed.subarray(0, MAGIC.length + 1);
  let off = MAGIC.length + 1;
  const salt = sealed.subarray(off, off + 16);
  off += 16;
  const iv = sealed.subarray(off, off + 12);
  off += 12;
  const tag = sealed.subarray(sealed.length - 16);
  const ct = sealed.subarray(off, sealed.length - 16);
  const key = await deriveKey(passphrase, salt, cost);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  try {
    const compressed = Buffer.concat([decipher.update(ct), decipher.final()]);
    return gunzipSync(compressed);
  } catch {
    throw new Error("Wrong backup passphrase, or the backup file was modified.");
  }
}

export interface BackupDeps {
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  pg?: Exec;
  /** Prompt for project-name confirmation on restore (interactive only). */
  ask?: (question: string) => Promise<string>;
  log?: (s: string) => void;
  error?: (s: string) => void;
  /** scrypt log2(N) cost override for fast unit tests. */
  cost?: number;
}

const USAGE = `Usage:
  freeweave backup [component] [-f stack.yaml] [--out <file>] [--schema s1,s2]
  freeweave backup restore <component> <file> [-f stack.yaml] [--yes]`;

function timestampTag(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");
}

async function resolveBackupPassphrase(project: string, store: SecretStore, env: NodeJS.ProcessEnv, createIfMissing: boolean): Promise<string> {
  const fromEnv = env.FREEWEAVE_BACKUP_PASSPHRASE;
  if (fromEnv && fromEnv.length >= 12) return fromEnv;
  if (fromEnv) throw new Error("FREEWEAVE_BACKUP_PASSPHRASE must be at least 12 characters.");
  const existing = await store.get(backupKeyName(project));
  if (existing) return existing;
  if (!createIfMissing) {
    throw new Error(`No backup key found in the OS keychain for project "${project}". Set FREEWEAVE_BACKUP_PASSPHRASE or run on the machine that created the backup.`);
  }
  const generated = randomBytes(32).toString("base64url");
  await store.set(backupKeyName(project), generated);
  return generated;
}

async function connectionUrlFor(project: string, component: string, store: SecretStore, envName?: string): Promise<string | null> {
  const raw = await store.get(secretKey(project, component, envName));
  if (!raw) return null;
  const secrets = JSON.parse(raw) as Outputs;
  return secrets.url ?? secrets.directUrl ?? null;
}

/**
 * `freeweave backup` — create or restore an encrypted Postgres backup using `pg_dump` / `pg_restore`
 * with credentials read strictly from the OS keychain (or FREEWEAVE_SECRETS in CI).
 */
export async function backupCommand(args: string[], deps: BackupDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const now = (deps.now ?? (() => new Date()))();
  const pg = deps.pg ?? execTool;
  const cost = deps.cost ?? DEFAULT_COST;

  if (args[0] === "restore") {
    return restoreSubcommand(args.slice(1), { ...deps, env, pg, cost, log, error });
  }

  let values: { file?: string; env?: string; out?: string; schema?: string };
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        file: { type: "string", short: "f", default: "stack.yaml" },
        env: { type: "string" },
        out: { type: "string", short: "o" },
        schema: { type: "string" },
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

  const stack = loadStackOrError(deps.cwd, values.file!, error, envName);
  if (!stack) return 1;
  const state = loadState(deps.cwd, envName);
  const mismatch = projectMismatch(state, stack.project, envName);
  if (mismatch) {
    error(mismatch);
    return 1;
  }

  let component = positionals[0];
  if (!component) {
    const pgDbs = Object.entries(stack.components)
      .filter(([, s]) => s.layer === "database" && s.engine === "postgres")
      .map(([n]) => n);
    if (pgDbs.length === 1) component = pgDbs[0]!;
    else if (pgDbs.length > 1) {
      error(`Stack has multiple Postgres databases (${pgDbs.join(", ")}); specify one: freeweave backup <component>`);
      return 1;
    } else {
      error("No Postgres database component found in stack.yaml.");
      return 1;
    }
  }

  const spec = stack.components[component];
  if (!spec) {
    error(`No component named "${component}" in ${values.file}.`);
    return 1;
  }
  if (spec.layer !== "database" || spec.engine !== "postgres") {
    error(`${component} is a ${spec.layer}${spec.layer === "database" ? ` (${spec.engine})` : ""}; \`freeweave backup\` supports Postgres databases today.`);
    return 1;
  }
  const record = state.resources[component];
  if (!record) {
    error(`${component} is not deployed yet. Run \`freeweave up\` first.`);
    return 1;
  }

  const url = await connectionUrlFor(stack.project, component, deps.store, envName);
  if (!url) {
    error(`No connection string found in the keychain for ${component}.`);
    return 1;
  }

  const schemas = values.schema
    ? values.schema.split(",").map((s) => s.trim()).filter(Boolean)
    : record.provider === "supabase"
      ? ["public"]
      : [];

  let passphrase: string;
  try {
    passphrase = await resolveBackupPassphrase(stack.project, deps.store, env, true);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  const outPath = resolve(
    deps.cwd,
    values.out ?? join(stateDir(deps.cwd), "backups", `${stack.project}${envName ? `-${envName}` : ""}-${component}-${timestampTag(now)}.pgc.enc`),
  );

  const dir = await mkdtemp(join(tmpdir(), "freeweave-backup-"));
  const dumpFile = join(dir, "dump.pgc");
  try {
    await checkTools(pg, url);
    const src = connOf(url);
    const scope = schemas.map((s) => `--schema=${s}`);
    await pg(
      "pg_dump",
      ["--format=custom", "--no-owner", "--no-privileges", "--no-publications", "--no-subscriptions", ...scope, "--file", dumpFile, "-d", src.url],
      src.env,
    );
    const raw = await readFile(dumpFile);
    const sealed = await sealBackup(raw, passphrase, cost);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, sealed, { mode: 0o600 });
    try {
      chmodSync(outPath, 0o600);
    } catch {
      // Windows ignores POSIX mode bits.
    }
    const counts = await rowCounts(pg, url, schemas.length ? schemas : undefined);
    const totalRows = [...counts.values()].reduce((a, b) => a + b, 0);
    const rel = relative(deps.cwd, outPath) || outPath;
    log(`Backed up ${component} (${record.provider}) → ${rel} (${sealed.length.toLocaleString("en-US")} bytes, encrypted; ${counts.size} table(s), ${totalRows} row(s)).`);
    return 0;
  } catch (e) {
    error(`Backup failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function restoreSubcommand(
  args: string[],
  deps: BackupDeps & { env: NodeJS.ProcessEnv; pg: Exec; cost: number; log: (s: string) => void; error: (s: string) => void },
): Promise<number> {
  const { log, error, env, pg } = deps;
  let values: { file?: string; env?: string; yes?: boolean };
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        file: { type: "string", short: "f", default: "stack.yaml" },
        env: { type: "string" },
        yes: { type: "boolean", short: "y" },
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

  const [component, backupFile] = positionals;
  if (!component || !backupFile) {
    error(USAGE);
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

  const record = state.resources[component];
  if (!record) {
    error(`${component} is not deployed yet. Run \`freeweave up\` first.`);
    return 1;
  }
  const absBackup = resolve(deps.cwd, backupFile);
  if (!existsSync(absBackup)) {
    error(`Backup file not found: ${backupFile}`);
    return 1;
  }
  const url = await connectionUrlFor(stack.project, component, deps.store, envName);
  if (!url) {
    error(`No connection string found in the keychain for ${component}.`);
    return 1;
  }

  if (!values.yes) {
    if (!deps.ask) {
      error("Not interactive: re-run with --yes to restore and overwrite existing tables.");
      return 1;
    }
    const confirmTarget = envName ? `${stack.project}/${envName}` : stack.project;
    const typed = (await deps.ask(`This overwrites tables in ${component} (${record.provider}${envName ? `, ${envName}` : ""}). Type "${confirmTarget}" to continue: `)).trim();
    if (typed !== confirmTarget) {
      log("Cancelled.");
      return 1;
    }
  }

  let passphrase: string;
  try {
    passphrase = await resolveBackupPassphrase(stack.project, deps.store, env, false);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  const dir = await mkdtemp(join(tmpdir(), "freeweave-restore-"));
  const dumpFile = join(dir, "dump.pgc");
  const scriptFile = join(dir, "restore.sql");
  try {
    const raw = await openBackup(readFileSync(absBackup), passphrase);
    await writeFile(dumpFile, raw, { mode: 0o600 });
    await checkTools(pg, url);
    const dst = connOf(url);
    await pg("pg_restore", ["--no-owner", "--no-privileges", "--clean", "--if-exists", "--file", scriptFile, dumpFile], {});
    await writeFile(scriptFile, stripNewSettings(await readFile(scriptFile, "utf8")), { mode: 0o600 });
    await pg("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-d", dst.url, "-f", scriptFile], dst.env);
    const counts = await rowCounts(pg, url, record.provider === "supabase" ? ["public"] : undefined);
    const totalRows = [...counts.values()].reduce((a, b) => a + b, 0);
    log(`Restored ${backupFile} → ${component} (${record.provider}; ${counts.size} table(s), ${totalRows} row(s)).`);
    return 0;
  } catch (e) {
    error(`Restore failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

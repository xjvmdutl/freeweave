import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Postgres → Postgres copy with the standard client tools (pg_dump, pg_restore, psql).
 * Passwords go through PGPASSWORD, never on the command line.
 */

export type Exec = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;

export const execTool: Exec = (cmd, args, env) =>
  new Promise((resolvePromise, reject) => {
    execFile(cmd, args, { env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") reject(new Error(`${cmd} not found. Install the PostgreSQL client tools (macOS: brew install libpq && brew link --force libpq; Debian/Ubuntu: apt install postgresql-client).`));
        else reject(new Error(`${cmd} failed: ${(stderr || err.message).trim().split("\n").slice(-3).join(" ")}`));
      } else resolvePromise(stdout);
    });
  });

interface Conn {
  /** Connection string without the password. */
  url: string;
  env: NodeJS.ProcessEnv;
  database: string;
}

/** Split the password out of a postgres:// URL. */
export function connOf(raw: string): Conn {
  const u = new URL(raw);
  const password = decodeURIComponent(u.password);
  u.password = "";
  const database = decodeURIComponent(u.pathname.replace(/^\//, "")) || "postgres";
  return { url: u.toString(), env: password ? { PGPASSWORD: password } : {}, database };
}

const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;
const quoteLiteral = (s: string) => `'${s.replace(/'/g, "''")}'`;

async function psql(exec: Exec, c: Conn, sql: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<string> {
  return exec("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-d", c.url, "-c", sql], { ...c.env, ...extraEnv });
}

const major = (versionOutput: string) => Number(/(\d+)(?:\.\d+)?/.exec(versionOutput)?.[1] ?? 0);

/** pg_dump must be at least the source server's major version. */
export async function checkTools(exec: Exec, sourceUrl: string): Promise<void> {
  const dump = major(await exec("pg_dump", ["--version"], {}));
  await exec("pg_restore", ["--version"], {});
  const server = Math.floor(Number((await psql(exec, connOf(sourceUrl), "SHOW server_version_num")).trim()) / 10000);
  if (dump < server) {
    throw new Error(`pg_dump ${dump} is older than the source server (PostgreSQL ${server}). Install PostgreSQL ${server}+ client tools.`);
  }
}

/** New sessions on the source are read-only (existing ones keep their setting until they reconnect). */
export async function freeze(exec: Exec, sourceUrl: string): Promise<void> {
  const c = connOf(sourceUrl);
  await psql(exec, c, `ALTER DATABASE ${quoteIdent(c.database)} SET default_transaction_read_only = on`);
}

/** Undo freeze(). The session itself must be writable to run ALTER DATABASE. */
export async function unfreeze(exec: Exec, sourceUrl: string): Promise<void> {
  const c = connOf(sourceUrl);
  await psql(exec, c, `ALTER DATABASE ${quoteIdent(c.database)} RESET default_transaction_read_only`, {
    PGOPTIONS: "-c default_transaction_read_only=off",
  });
}

/** schema.table → row count, for every ordinary table in the given schemas (all user schemas when none). */
export async function rowCounts(exec: Exec, url: string, schemas?: readonly string[]): Promise<Map<string, number>> {
  const c = connOf(url);
  const filter = schemas?.length
    ? `n.nspname IN (${schemas.map(quoteLiteral).join(", ")})`
    : "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'";
  const tables = (
    await psql(
      exec,
      c,
      `SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ` +
        `WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND ${filter} ` +
        `AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e') ORDER BY 1`,
    )
  )
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const counts = new Map<string, number>();
  if (!tables.length) return counts;
  const sql = tables
    .map((t) => {
      const [schema, ...rest] = t.split(".");
      return `SELECT ${quoteLiteral(t)}, count(*) FROM ${quoteIdent(schema!)}.${quoteIdent(rest.join("."))}`;
    })
    .join(" UNION ALL ");
  for (const line of (await psql(exec, c, sql)).split("\n").filter(Boolean)) {
    const [table, n] = line.split("|");
    counts.set(table!, Number(n));
  }
  return counts;
}

/** Session settings newer pg_dump versions write that older servers do not know; all are at their defaults. */
const NEW_SETTINGS = ["transaction_timeout"];

export function stripNewSettings(sql: string): string {
  return sql
    .split("\n")
    .filter((line) => !NEW_SETTINGS.some((name) => line.startsWith(`SET ${name} = `)))
    .join("\n");
}

export interface CopyOptions {
  /** Only these schemas (e.g. ["public"] out of Supabase). All user schemas when absent. */
  schemas?: readonly string[];
}

/**
 * Dump the source and restore it into the target (replacing what a previous attempt
 * left), then compare row counts table by table. Throws on any difference.
 */
export async function copyDatabase(exec: Exec, sourceUrl: string, targetUrl: string, opts: CopyOptions = {}): Promise<{ tables: number; rows: number }> {
  const src = connOf(sourceUrl);
  const dst = connOf(targetUrl);
  const dir = await mkdtemp(join(tmpdir(), "freeweave-pg-"));
  const file = join(dir, "dump.pgc");
  try {
    const scope = (opts.schemas ?? []).map((s) => `--schema=${s}`);
    await exec("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", "--no-publications", "--no-subscriptions", ...scope, "--file", file, "-d", src.url], src.env);
    // Restore through a script: newer tools emit settings older servers reject (pg_dump 17+ writes
    // `SET transaction_timeout`, unknown to PostgreSQL 16 and older), so drop those lines first.
    const script = join(dir, "restore.sql");
    await exec("pg_restore", ["--no-owner", "--no-privileges", "--clean", "--if-exists", "--file", script, file], {});
    await writeFile(script, stripNewSettings(await readFile(script, "utf8")));
    await exec("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-d", dst.url, "-f", script], dst.env);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const before = await rowCounts(exec, sourceUrl, opts.schemas);
  const after = await rowCounts(exec, targetUrl, opts.schemas);
  const diffs: string[] = [];
  for (const [table, n] of before) {
    const m = after.get(table);
    if (m !== n) diffs.push(`${table} ${n} → ${m ?? "missing"}`);
  }
  if (diffs.length) throw new Error(`row counts differ after the copy: ${diffs.slice(0, 5).join(", ")}${diffs.length > 5 ? ", …" : ""}`);
  return { tables: before.size, rows: [...before.values()].reduce((a, b) => a + b, 0) };
}

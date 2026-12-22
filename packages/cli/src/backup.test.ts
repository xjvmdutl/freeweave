import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { backupCommand, openBackup, sealBackup } from "./backup.js";
import type { Exec } from "./pgcopy.js";
import { MemoryStore } from "./secrets.js";
import { saveState } from "./state.js";
import { secretKey } from "./up.js";

describe("sealBackup / openBackup", () => {
  it("encrypts, compresses, and round-trips raw bytes, rejecting tampering or wrong passphrase", async () => {
    const raw = Buffer.from("PGDMP-fake-postgres-dump-payload-".repeat(20), "utf8");
    const sealed = await sealBackup(raw, "correct-horse-battery", 10);
    expect(sealed.includes(Buffer.from("PGDMP"))).toBe(false);
    expect((await openBackup(sealed, "correct-horse-battery")).equals(raw)).toBe(true);
    await expect(openBackup(sealed, "wrong-passphrase-123")).rejects.toThrow(/Wrong backup passphrase/);
    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    await expect(openBackup(tampered, "correct-horse-battery")).rejects.toThrow(/Wrong backup passphrase/);
  });
});

describe("freeweave backup & restore", () => {
  let cwd: string;
  let store: MemoryStore;
  let out: string[];
  let err: string[];

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "fw-backup-"));
    store = new MemoryStore();
    out = [];
    err = [];
    writeFileSync(
      join(cwd, "stack.yaml"),
      `project: shop\nusage: personal\ncomponents:\n  db:\n    layer: database\n    engine: postgres\n`,
    );
    saveState(cwd, {
      tosAcceptedAt: "2026-12-01T00:00:00Z",
      project: "shop",
      accounts: { neon: "acc-1" },
      resources: {
        db: { provider: "neon", layer: "database", resourceId: "proj-1", outputs: { host: "pg.neon.tech" }, at: "2026-12-01T00:00:00Z" },
      },
      history: [],
      relocations: {},
    });
    await store.set(secretKey("shop", "db"), JSON.stringify({ url: "postgres://u:pw@pg.neon.tech/shop" }));
  });

  it("creates an encrypted backup via pg_dump and restores it via pg_restore + psql", async () => {
    const calls: string[] = [];
    const fakePg: Exec = async (cmd, args, env) => {
      calls.push(cmd);
      if (cmd === "pg_dump" && args.includes("--version")) return "pg_dump (PostgreSQL) 17.0";
      if (cmd === "pg_restore" && args.includes("--version")) return "pg_restore (PostgreSQL) 17.0";
      if (cmd === "psql" && args.includes("SHOW server_version_num")) return "160000\n";
      if (cmd === "pg_dump") {
        expect(env.PGPASSWORD).toBe("pw");
        const outIdx = args.indexOf("--file");
        writeFileSync(args[outIdx + 1]!, Buffer.from("FAKE_PG_CUSTOM_DUMP"));
        return "";
      }
      if (cmd === "pg_restore") {
        const outIdx = args.indexOf("--file");
        writeFileSync(args[outIdx + 1]!, "SET transaction_timeout = 0;\nCREATE TABLE users (id int);\n");
        return "";
      }
      if (cmd === "psql" && args.includes("-f")) {
        const sql = readFileSync(args[args.indexOf("-f") + 1]!, "utf8");
        expect(sql).not.toContain("transaction_timeout");
        expect(sql).toContain("CREATE TABLE users");
        return "";
      }
      if (cmd === "psql" && args.some((a) => a.includes("pg_class"))) return "public.users\n";
      if (cmd === "psql" && args.some((a) => a.includes("count(*)"))) return "public.users|42\n";
      return "";
    };

    const backupFile = join(cwd, "my.pgc.enc");
    const code = await backupCommand(["--out", backupFile], {
      store,
      cwd,
      env: {},
      pg: fakePg,
      cost: 10,
      log: (s) => out.push(s),
      error: (s) => err.push(s),
    });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(existsSync(backupFile)).toBe(true);
    expect(out[0]).toContain("encrypted; 1 table(s), 42 row(s)");

    // Restore requires confirmation unless --yes.
    const rCode = await backupCommand(["restore", "db", backupFile, "--yes"], {
      store,
      cwd,
      env: {},
      pg: fakePg,
      cost: 10,
      log: (s) => out.push(s),
      error: (s) => err.push(s),
    });
    expect(rCode).toBe(0);
    expect(out.at(-1)).toContain("Restored");
    expect(calls).toContain("pg_dump");
    expect(calls).toContain("pg_restore");
  });
});

import { describe, expect, it } from "vitest";
import { connOf, copyDatabase, execTool, freeze, rowCounts, stripNewSettings, unfreeze } from "./pgcopy.js";

describe("connOf", () => {
  it("keeps the password off the command line", () => {
    expect(connOf("postgresql://app:p%40ss@db.example:5432/shop?sslmode=require")).toEqual({
      url: "postgresql://app@db.example:5432/shop?sslmode=require",
      env: { PGPASSWORD: "p@ss" },
      database: "shop",
    });
  });
});

describe("stripNewSettings", () => {
  it("drops settings older servers reject and keeps everything else", () => {
    const sql = "SET statement_timeout = 0;\nSET transaction_timeout = 0;\nSET lock_timeout = 0;\nCOPY public.t (x) FROM stdin;\n1\n\\.\n";
    expect(stripNewSettings(sql)).toBe("SET statement_timeout = 0;\nSET lock_timeout = 0;\nCOPY public.t (x) FROM stdin;\n1\n\\.\n");
  });
});

// Real Postgres: FREEWEAVE_PG_TEST_SOURCE / _TARGET point at two empty, disposable databases (CI service containers).
const SOURCE = process.env.FREEWEAVE_PG_TEST_SOURCE;
const TARGET = process.env.FREEWEAVE_PG_TEST_TARGET;
const psql = (url: string, sql: string) => {
  const c = connOf(url);
  return execTool("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-d", c.url, "-c", sql], c.env);
};

describe.skipIf(!SOURCE || !TARGET)("copyDatabase against real Postgres", () => {
  it("freezes, copies (twice), compares counts and unfreezes", async () => {
    await psql(SOURCE!, "DROP SCHEMA IF EXISTS app CASCADE; DROP TABLE IF EXISTS public.orders, public.\"Odd Name\";");
    await psql(TARGET!, "DROP SCHEMA IF EXISTS app CASCADE; DROP TABLE IF EXISTS public.orders, public.\"Odd Name\";");
    await psql(
      SOURCE!,
      "CREATE TABLE public.orders (id serial PRIMARY KEY, item text NOT NULL);" +
        "INSERT INTO public.orders (item) SELECT 'item ' || g FROM generate_series(1, 250) g;" +
        'CREATE TABLE public."Odd Name" (x int); INSERT INTO public."Odd Name" VALUES (1), (2);' +
        "CREATE SCHEMA app; CREATE TABLE app.users (id int); INSERT INTO app.users VALUES (1);",
    );

    await freeze(execTool, SOURCE!);
    try {
      await expect(psql(SOURCE!, "INSERT INTO public.orders (item) VALUES ('late')")).rejects.toThrow(/read-only transaction/);

      expect(await copyDatabase(execTool, SOURCE!, TARGET!, { schemas: ["public"] })).toEqual({ tables: 2, rows: 252 });
      // A second attempt replaces what the first left.
      expect(await copyDatabase(execTool, SOURCE!, TARGET!)).toEqual({ tables: 3, rows: 253 });
      expect(Object.fromEntries(await rowCounts(execTool, TARGET!))).toEqual({ "app.users": 1, "public.Odd Name": 2, "public.orders": 250 });
      // Sequences come along: the next id continues after 250.
      expect((await psql(TARGET!, "INSERT INTO public.orders (item) VALUES ('next') RETURNING id")).trim()).toBe("251");
    } finally {
      await unfreeze(execTool, SOURCE!);
    }
    await psql(SOURCE!, "INSERT INTO public.orders (item) VALUES ('writable again')");
  });
});

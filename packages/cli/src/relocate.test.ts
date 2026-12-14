import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type DeployResult, type Layer, type ProviderAdapter } from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import type { Exec } from "./pgcopy.js";
import { relocateCommand, type RelocateDeps } from "./relocate.js";
import { BundleStore } from "./secretbundle.js";
import { MemoryStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";
import { downCommand } from "./down.js";
import { upCommand } from "./up.js";

const meta = (id: string, displayName: string, layers: Layer[], limit = 10): AdapterMeta => ({
  id,
  displayName,
  network: id,
  layers,
  runtimes: ["node-edge"],
  engines: ["postgres"],
  regions: ["global-edge"],
  quotas: [{ key: "activeProjects", unit: "count", period: "none", limit, layers: ["database"], perComponent: 1 }],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: true, reviewedAt: "2026-12-04" },
  usageApi: "official",
});

function world(neonUsed = 0) {
  const calls: string[] = [];
  const make = (m: AdapterMeta, host: string, used: number): ProviderAdapter => ({
    ...createStubAdapter(m),
    implemented: { verify: true, quota: true, deploy: m.layers },
    quota: async (cred) => {
      calls.push(`quota:${cred.provider}`);
      return { provider: m.id, takenAt: "2026-12-04T00:00:00Z", confidence: "official", usages: [{ key: "activeProjects", used, limit: 1 }] };
    },
    deploy: async (input): Promise<DeployResult> => {
      calls.push(`deploy:${m.id}:${input.component}:${JSON.stringify(input.env)}`);
      if (input.spec.layer === "database") {
        return { resourceId: `${m.id}-${input.component}`, outputs: { host: m.id }, secrets: { url: `postgres://u:pw@${m.id}/db` } };
      }
      return { resourceId: `${m.id}-${input.component}`, outputs: { url: `https://${input.component}.${host}` }, secrets: {} };
    },
    destroy: async ({ resourceId }) => {
      calls.push(`destroy:${m.id}:${resourceId}`);
    },
  });
  const list = [
    make(meta("supabase", "Supabase", ["database"], 2), "supabase.co", 1),
    make(meta("neon", "Neon", ["database"], 1), "neon.tech", neonUsed),
    make(meta("cloudflare", "Cloudflare", ["frontend", "backend"]), "workers.dev", 0),
    make(meta("vercel", "Vercel", ["frontend"]), "vercel.app", 0),
  ];
  return { list, calls };
}

const STACK = `project: demo
usage: personal
components:
  web:
    layer: frontend
    dist: ./dist
  api:
    layer: backend
    runtime: node-edge
    env:
      DATABASE_URL: \${db.url}
      WEB_URL: \${web.url}
  db:
    layer: database
    engine: postgres
`;

/** Fake client tools: records what ran; `orders` has `rows[db]` rows on each side. */
function fakePg(rows: Record<string, number> = { supa: 5, neon: 5 }) {
  const ran: string[] = [];
  const exec: Exec = async (cmd, args, env) => {
    const sql = args.at(-1) ?? "";
    const host = /@([a-z]+)\//.exec(args.find((a) => a.startsWith("postgres")) ?? "")?.[1] ?? "";
    if (args.includes("--version")) return `${cmd} (PostgreSQL) 16.4`;
    if (cmd === "psql" && sql.startsWith("SHOW")) return "160004\n";
    if (cmd === "psql" && sql.startsWith("SELECT n.nspname")) return "public.orders\n";
    if (cmd === "psql" && sql.includes("count(*)")) return `public.orders|${rows[host]}\n`;
    ran.push(`${cmd}${cmd === "psql" ? `:${host}:${sql.split(" ").slice(0, 2).join(" ")}` : `:${args.filter((a) => a.startsWith("--schema")).join(",")}`}${env.PGPASSWORD ? ":pw" : ""}`);
    if (args.some((a) => a.includes(":pw@"))) throw new Error("password on the command line");
    if (cmd === "pg_restore") writeFileSync(args[args.indexOf("--file") + 1]!, "SET transaction_timeout = 0;\n");
    return "";
  };
  return { exec, ran };
}

describe("relocate", () => {
  let cwd: string;
  let out: string[];
  let w: ReturnType<typeof world>;
  let answers: string[];
  let store: MemoryStore;
  let status: number;
  const env = { FREEWEAVE_SUPABASE_TOKEN: "t1", FREEWEAVE_NEON_TOKEN: "t2", FREEWEAVE_CLOUDFLARE_TOKEN: "t3", FREEWEAVE_VERCEL_TOKEN: "t4" };

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "fw-reloc-"));
    writeFileSync(join(cwd, "stack.yaml"), STACK);
    mkdirSync(join(cwd, "dist"));
    writeFileSync(join(cwd, "dist", "index.html"), "<h1>hi</h1>");
    out = [];
    answers = [];
    status = 200;
    w = world();
    store = new MemoryStore();
    await store.set("output:demo/db", JSON.stringify({ url: "postgres://u:pw@supa/db" }));
    const rec = (provider: string, layer: Layer, c: string, host: string) => ({
      provider,
      layer,
      resourceId: `${provider}-${c}`,
      outputs: { url: `https://${c}.${host}` },
      at: "2026-12-01T00:00:00Z",
    });
    saveState(cwd, {
      ...loadState(cwd),
      tosAcceptedAt: "2026-12-01T00:00:00Z",
      accounts: { supabase: "a1", neon: "a2", cloudflare: "a3", vercel: "a4" },
      resources: {
        db: { ...rec("supabase", "database", "db", "supabase.co"), outputs: { host: "supa" } },
        web: rec("cloudflare", "frontend", "web", "workers.dev"),
        api: rec("cloudflare", "backend", "api", "workers.dev"),
      },
    });
  });

  const run = (args: string[], extra: Partial<RelocateDeps> = {}) =>
    relocateCommand(args, {
      adapters: w.list,
      store,
      cwd,
      env,
      now: new Date("2026-12-04T00:00:00Z"),
      ask: async () => answers.shift() ?? "n",
      check: async () => status,
      sleep: async () => {},
      log: (s) => out.push(s),
      error: (s) => out.push(s),
      ...extra,
    });

  describe("plan", () => {
    it("prints the plan from the target's live usage and changes nothing", async () => {
      const before = JSON.stringify(loadState(cwd));
      expect(await run(["db", "--to", "neon"])).toBe(0);
      expect(w.calls).toEqual(["quota:neon"]);
      const text = out.join("\n");
      expect(text).toContain("Relocate db (database): Supabase → Neon");
      expect(text).toMatch(/2\. make Supabase read-only, copy with pg_dump → pg_restore/);
      expect(text).toContain("3. redeploy api with the new outputs");
      expect(text).toContain('Approval: you will type "db"');
      expect(text).toContain("Run it with `freeweave relocate db --to neon --apply`");
      expect(JSON.stringify(loadState(cwd))).toBe(before);
    });

    it("exits 2 and lists blockers when the target is full", async () => {
      w = world(1);
      expect(await run(["db", "--to", "neon"])).toBe(2);
      expect(out.join("\n")).toContain("✗ not enough Neon free-tier quota left (activeProjects 2/1) [quota]");
    });

    it("skips usage calls with --offline; bad arguments print usage", async () => {
      expect(await run(["db", "--to", "neon", "--offline"])).toBe(0);
      expect(w.calls).toEqual([]);
      expect(await run(["db"])).toBe(1);
      expect(await run(["db", "--resume", "--finish"])).toBe(1);
      expect(out.at(-1)).toMatch(/^Usage:/);
    });
  });

  describe("apply", () => {
    it("refuses to move from FREEWEAVE_SECRETS, where nothing would keep the new copy's secrets", async () => {
      answers = ["y"];
      expect(await run(["web", "--to", "vercel", "--apply"], { store: new BundleStore({}) })).not.toBe(0);
      expect(out.join("\n")).toContain("Refusing to relocate from FREEWEAVE_SECRETS");
      expect(w.calls.filter((c) => c.startsWith("deploy:"))).toEqual([]);
    });

    it("moves a frontend, rewires the backend, keeps the original until --finish", async () => {
      answers = ["y"];
      expect(await run(["web", "--to", "vercel", "--apply"])).toBe(0);
      expect(w.calls).toEqual([
        "quota:vercel",
        "deploy:vercel:web:{}",
        'deploy:cloudflare:api:{"DATABASE_URL":"postgres://u:pw@supa/db","WEB_URL":"https://web.vercel.app"}',
      ]);
      let state = loadState(cwd);
      expect(state.resources.web).toMatchObject({ provider: "vercel", outputs: { url: "https://web.vercel.app" } });
      expect(state.relocations.web).toMatchObject({ stage: "switched", from: "cloudflare", old: { resourceId: "cloudflare-web" } });
      expect(out.join("\n")).toContain("✓ web switched to Vercel: https://web.vercel.app");

      // `up` waits for the move to be finished or rolled back.
      expect(await upCommand(["--yes", "--offline"], { adapters: w.list, store, cwd, env, log: () => {}, error: (s) => out.push(s) })).toBe(1);
      expect(out.at(-1)).toMatch(/relocation is under way \(web\)/);
      expect(await downCommand(["--yes"], { adapters: w.list, store, cwd, env, log: () => {}, error: (s) => out.push(s) })).toBe(1);
      expect(out.at(-1)).toMatch(/relocation is under way \(web\): it holds a second copy/);

      answers = ["y"];
      expect(await run(["web", "--finish"])).toBe(0);
      expect(w.calls.at(-1)).toBe("destroy:cloudflare:cloudflare-web");
      state = loadState(cwd);
      expect(state.relocations).toEqual({});
      expect(state.history).toEqual([{ component: "web", from: "cloudflare", to: "vercel", at: "2026-12-04T00:00:00.000Z" }]);

      // and the ping-pong guard now applies
      expect(await run(["web", "--to", "cloudflare", "--offline"])).toBe(2);
      expect(out.join("\n")).toContain("cannot return within 30 days [ping-pong]");
    });

    it("stops on a failed health check; --resume retries, --rollback undoes", async () => {
      status = 503;
      expect(await run(["web", "--to", "vercel", "--apply", "--yes"])).toBe(1);
      expect(out.join("\n")).toMatch(/✗ https:\/\/web\.vercel\.app answered 503[\s\S]*Stopped at "created"/);
      expect(loadState(cwd).resources.web!.provider).toBe("cloudflare");

      status = 200;
      expect(await run(["web", "--resume"])).toBe(0);
      expect(w.calls.filter((c) => c.startsWith("deploy:vercel"))).toHaveLength(1); // not created twice
      expect(loadState(cwd).resources.web!.provider).toBe("vercel");

      expect(await run(["web", "--rollback", "--yes"])).toBe(0);
      const state = loadState(cwd);
      expect(state.resources.web!.provider).toBe("cloudflare");
      expect(state.relocations).toEqual({});
      expect(state.history).toEqual([]);
      expect(w.calls.slice(-2)).toEqual([
        'deploy:cloudflare:api:{"DATABASE_URL":"postgres://u:pw@supa/db","WEB_URL":"https://web.workers.dev"}',
        "destroy:vercel:vercel-web",
      ]);
    });

    it("asks first, and refuses missing runs", async () => {
      answers = ["n"];
      expect(await run(["web", "--to", "vercel", "--apply"])).toBe(1);
      expect(loadState(cwd).relocations).toEqual({});
      expect(w.calls).toEqual(["quota:vercel"]);

      expect(await run(["web", "--finish"])).toBe(1);
      expect(out.at(-1)).toBe("No relocation of web is under way.");
    });
  });

  describe("databases", () => {
    it("Supabase → Neon: typed name, read-only source, public schema copied, backend gets the new url", async () => {
      const pg = fakePg();
      answers = ["db"];
      expect(await run(["db", "--to", "neon", "--apply", "--offline"], { pg: pg.exec })).toBe(0);
      expect(pg.ran).toEqual(["psql:supa:ALTER DATABASE:pw", "pg_dump:--schema=public:pw", "pg_restore:", expect.stringMatching(/^psql:neon:.*restore\.sql:pw$/)]);
      expect(w.calls).toEqual([
        "deploy:neon:db:{}",
        'deploy:cloudflare:api:{"DATABASE_URL":"postgres://u:pw@neon/db","WEB_URL":"https://web.workers.dev"}',
      ]);
      expect(loadState(cwd).relocations.db).toMatchObject({ stage: "switched", readOnly: true });
      expect(out.join("\n")).toContain("1 table(s), 5 row(s) copied; counts match");

      // Rollback: writes allowed again on Supabase, backend back on it, Neon copy deleted.
      expect(await run(["db", "--rollback", "--yes"], { pg: pg.exec })).toBe(0);
      expect(pg.ran.at(-1)).toBe("psql:supa:ALTER DATABASE:pw");
      expect(w.calls.slice(-2)).toEqual([
        'deploy:cloudflare:api:{"DATABASE_URL":"postgres://u:pw@supa/db","WEB_URL":"https://web.workers.dev"}',
        "destroy:neon:neon-db",
      ]);
      expect(await store.get("output:demo/db")).toBe(JSON.stringify({ url: "postgres://u:pw@supa/db" }));
    });

    it("a wrong name cancels before anything is created", async () => {
      const pg = fakePg();
      answers = ["yes"];
      expect(await run(["db", "--to", "neon", "--apply", "--offline"], { pg: pg.exec })).toBe(1);
      expect(w.calls).toEqual([]);
      expect(pg.ran).toEqual([]);
    });

    it("different row counts stop before the switch; --resume copies again", async () => {
      const rows = { supa: 5, neon: 4 };
      const pg = fakePg(rows);
      expect(await run(["db", "--to", "neon", "--apply", "--yes", "--offline"], { pg: pg.exec })).toBe(1);
      expect(out.join("\n")).toContain("row counts differ after the copy: public.orders 5 → 4");
      expect(loadState(cwd).resources.db!.provider).toBe("supabase");
      expect(loadState(cwd).relocations.db).toMatchObject({ stage: "created", readOnly: true });

      rows.neon = 5;
      expect(await run(["db", "--resume"], { pg: pg.exec })).toBe(0);
      expect(pg.ran.filter((r) => r.startsWith("psql:supa:ALTER"))).toHaveLength(1); // frozen once
      expect(loadState(cwd).resources.db!.provider).toBe("neon");
    });

    it("missing client tools stop before anything is created", async () => {
      const exec: Exec = async (cmd) => {
        throw new Error(`${cmd} not found. Install the PostgreSQL client tools`);
      };
      expect(await run(["db", "--to", "neon", "--apply", "--yes", "--offline"], { pg: exec })).toBe(1);
      expect(out.at(-1)).toMatch(/pg_dump not found/);
      expect(w.calls).toEqual([]);
    });
  });
});

import { describe, expect, it } from "vitest";
import type { ResourceRecord } from "./executor.js";
import { advanceRelocation, finishRelocation, rollbackRelocation, startRun, type RelocationIO, type RelocationRun, type SecretSlot } from "./relocate-run.js";
import { parseStack } from "./stack.js";
import { createStubAdapter } from "./stub.js";
import type { AdapterMeta, Layer, Outputs, ProviderAdapter, RelocationRecord } from "./types.js";

const meta = (id: string, layers: Layer[]): AdapterMeta => ({
  id,
  displayName: id.toUpperCase(),
  network: id,
  layers,
  runtimes: ["node-edge"],
  engines: ["postgres"],
  regions: ["global-edge"],
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-04" },
  usageApi: "official",
});

const STACK = parseStack(`
project: shop
usage: personal
components:
  web:
    layer: frontend
    dist: ./dist
    env:
      API_URL: \${api.url}
  api:
    layer: backend
    runtime: node-edge
`);

function world(opts: { failDeployOn?: string; status?: number } = {}) {
  const log: string[] = [];
  const destroyed: string[] = [];
  const deployedEnv: Record<string, Record<string, string>> = {};
  const adapter = (id: string, host: string): ProviderAdapter => ({
    ...createStubAdapter(meta(id, ["frontend", "backend"])),
    implemented: { verify: true, quota: false, deploy: ["frontend", "backend"] },
    deploy: async (input) => {
      if (opts.failDeployOn === `${id}:${input.component}`) throw new Error(`${id} said no`);
      deployedEnv[`${id}:${input.component}`] = input.env;
      const secrets: Outputs = input.component === "api" ? { key: `${id}-secret` } : {};
      return { resourceId: `${id}-${input.component}`, outputs: { url: `https://${input.component}.${host}` }, secrets };
    },
    destroy: async ({ resourceId }) => {
      destroyed.push(resourceId);
    },
  });
  const adapters = [adapter("old", "old.dev"), adapter("new", "new.dev")];
  const rec = (provider: string, c: string): ResourceRecord => ({ provider, layer: c === "web" ? "frontend" : "backend", resourceId: `${provider}-${c}`, outputs: { url: `https://${c}.${provider}.dev` }, at: "2026-12-01T00:00:00Z" });
  const records: Record<string, ResourceRecord> = { api: rec("old", "api"), web: rec("old", "web") };
  const secrets = new Map<string, Outputs>([["api:current", { key: "old-secret" }]]);
  const history: RelocationRecord[] = [];
  let saved: RelocationRun | null | undefined;
  const io: RelocationIO = {
    stack: STACK,
    adapters,
    credentialFor: (provider) => ({ provider, token: "t", accountId: "a" }),
    baseDir: "/tmp",
    readFile: async () => new Uint8Array(),
    listFiles: async () => [],
    log: (m) => log.push(m),
    records: () => records,
    setRecord: async (c, r) => {
      records[c] = r;
    },
    saveRun: async (r) => {
      saved = r;
    },
    loadSecrets: async (c, slot: SecretSlot) => secrets.get(`${c}:${slot}`) ?? {},
    saveSecrets: async (c, slot, s) => {
      secrets.set(`${c}:${slot}`, s);
    },
    dropSecrets: async (c, slot) => {
      secrets.delete(`${c}:${slot}`);
    },
    addHistory: async (h) => {
      history.push(h);
    },
    check: async () => opts.status ?? 200,
    sleep: async () => {},
    now: () => new Date("2026-12-04T00:00:00Z"),
  };
  const run = startRun("api", "backend", records.api!, "new", ["web"], new Date("2026-12-04T00:00:00Z"));
  return { io, run, records, secrets, destroyed, deployedEnv, history, log, saved: () => saved };
}

describe("relocation run", () => {
  it("creates on the target, checks it, then rewires dependents — the original stays", async () => {
    const w = world();
    const run = await advanceRelocation(w.run, w.io);
    expect(run.stage).toBe("switched");
    expect(w.records.api).toMatchObject({ provider: "new", outputs: { url: "https://api.new.dev" } });
    expect(w.deployedEnv["old:web"]).toEqual({ API_URL: "https://api.new.dev" });
    expect(w.records.web!.provider).toBe("old");
    expect(w.destroyed).toEqual([]);
    expect(w.saved()).toMatchObject({ stage: "switched", old: { provider: "old" } });
  });

  it("--finish deletes the original and records the move", async () => {
    const w = world();
    const run = await advanceRelocation(w.run, w.io);
    expect(await finishRelocation(run, w.io)).toEqual({ deleted: true });
    expect(w.destroyed).toEqual(["old-api"]);
    expect(w.history).toEqual([{ component: "api", from: "old", to: "new", at: "2026-12-04T00:00:00.000Z" }]);
    expect(w.saved()).toBeNull();
  });

  it("refuses --finish before the switch", async () => {
    const w = world();
    await expect(finishRelocation({ ...w.run, stage: "created" }, w.io)).rejects.toThrow(/not switched yet \(stage: created\)/);
  });

  it("stops at a failed health check with the new resource recorded, then rolls back", async () => {
    const w = world({ status: 404 });
    const frontend = startRun("web", "frontend", w.records.web!, "new", [], new Date());
    const err = await advanceRelocation(frontend, w.io).catch((e: Error) => e);
    expect(String(err)).toMatch(/https:\/\/web\.new\.dev answered 404/);
    expect(w.log.filter((l) => l.startsWith("Checking"))).toHaveLength(5);
    expect(w.saved()).toMatchObject({ stage: "created", new: { resourceId: "new-web" } });
    expect(w.records.web!.provider).toBe("old");

    await rollbackRelocation(w.saved()!, w.io);
    expect(w.destroyed).toEqual(["new-web"]);
    expect(w.saved()).toBeNull();
    expect(w.history).toEqual([]);
  });

  it("rolls back after the switch: dependents point at the original again", async () => {
    const w = world();
    const run = await advanceRelocation(w.run, w.io);
    await rollbackRelocation(run, w.io);
    expect(w.records.api!.provider).toBe("old");
    expect(w.deployedEnv["old:web"]).toEqual({ API_URL: "https://api.old.dev" });
    expect(w.destroyed).toEqual(["new-api"]);
    expect(w.secrets.get("api:current")).toEqual({ key: "old-secret" });
    expect(w.history).toEqual([]);
  });

  it("resumes from the saved stage after a failed redeploy", async () => {
    const w = world({ failDeployOn: "old:web" });
    await expect(advanceRelocation(w.run, w.io)).rejects.toThrow(/old said no/);
    expect(w.saved()!.stage).toBe("verified");

    const ok = world();
    Object.assign(ok.records, w.records);
    for (const [k, v] of w.secrets) ok.secrets.set(k, v);
    const resumed = await advanceRelocation(w.saved()!, ok.io);
    expect(resumed.stage).toBe("switched");
    expect(ok.deployedEnv["new:api"]).toBeUndefined(); // not created twice
    expect(ok.deployedEnv["old:web"]).toEqual({ API_URL: "https://api.new.dev" });
    // The swap ran once: the original's secrets are still kept for a rollback.
    expect(ok.secrets.get("api:previous")).toEqual({ key: "old-secret" });
    expect(ok.secrets.get("api:current")).toEqual({ key: "new-secret" });
  });

  it("databases: freeze the source, copy, then switch; rollback lets writes back in", async () => {
    const w = world();
    const steps: string[] = [];
    let copyFails = true;
    Object.assign(w.io, {
      freezeSource: async () => {
        steps.push("freeze");
      },
      unfreezeSource: async () => {
        steps.push("unfreeze");
      },
      copyData: async () => {
        steps.push("copy");
        if (copyFails) throw new Error("row counts differ: public.orders 10 → 9");
        return { tables: 2, rows: 19 };
      },
    });
    const db = startRun("api", "database", { ...w.records.api!, layer: "database" }, "new", ["web"], new Date());

    await expect(advanceRelocation(db, w.io)).rejects.toThrow(/row counts differ/);
    expect(w.saved()).toMatchObject({ stage: "created", readOnly: true });

    copyFails = false;
    const run = await advanceRelocation(w.saved()!, w.io);
    expect(steps).toEqual(["freeze", "copy", "copy"]); // frozen once
    expect(run).toMatchObject({ stage: "switched", readOnly: true });
    expect(w.log).toContain("2 table(s), 19 row(s) copied; counts match");

    await rollbackRelocation(run, w.io);
    expect(steps.at(-1)).toBe("unfreeze");
    expect(w.destroyed).toEqual(["new-api"]);
    expect(w.saved()).toBeNull();
  });

  it("databases: a source that cannot be frozen stops with a way forward", async () => {
    const w = world();
    Object.assign(w.io, {
      freezeSource: async () => {
        throw new Error("must be owner of database postgres");
      },
      copyData: async () => ({ tables: 0, rows: 0 }),
    });
    const db = startRun("api", "database", { ...w.records.api!, layer: "database" }, "new", [], new Date());
    await expect(advanceRelocation(db, w.io)).rejects.toThrow(/must be owner of database postgres.*--resume --no-freeze/);
    const run = await advanceRelocation({ ...w.saved()!, freeze: false }, w.io);
    expect(run).toMatchObject({ stage: "switched" });
    expect(run.readOnly).toBeUndefined();
  });

  it("does not move storage objects yet", async () => {
    const w = world();
    const files = startRun("files", "storage", { ...w.records.api!, layer: "storage" }, "new", [], new Date());
    await expect(advanceRelocation(files, w.io)).rejects.toThrow(/moving storage objects is not available yet/);
  });
});

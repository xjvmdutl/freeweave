import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type Layer, type ProviderAdapter, type SpendGuardStatus } from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "./secrets.js";
import { checkSpendGuards, describeSpend, guardCommand, renderSpendGuards } from "./spendguard.js";
import { loadState, saveState } from "./state.js";
import { upCommand } from "./up.js";

const meta = (id: string, layers: Layer[], spend?: AdapterMeta["spend"]): AdapterMeta => ({
  id,
  displayName: id.toUpperCase(),
  network: id,
  layers,
  runtimes: ["docker"],
  engines: ["redis"],
  regions: ["global-edge"],
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-04" },
  usageApi: "official",
  ...(spend ? { spend } : {}),
});

/** gcp: can bill, checks its guard through the API. bb: can bill, no API for its guard. kv: can't bill. */
function adapters(guard: SpendGuardStatus | Error) {
  const deployed: string[] = [];
  const seen: { token?: string; accountId?: string } = {};
  const deploy = (layer: Layer) => async (input: { component: string }) => {
    deployed.push(input.component);
    return { resourceId: `${layer}-1`, outputs: {}, secrets: {} };
  };
  const gcp: ProviderAdapter = {
    ...createStubAdapter(meta("gcp", ["backend"], { canCharge: true, guard: "budget + kill switch", manualSteps: ["make a budget"] })),
    implemented: { verify: true, quota: false, deploy: ["backend"] },
    deploy: deploy("backend"),
    spendGuard: async (cred) => {
      seen.token = cred.token;
      seen.accountId = cred.accountId;
      if (guard instanceof Error) throw guard;
      return guard;
    },
    setupSpendGuard: async (_cred, log) => {
      log("budget created");
      return { status: "missing", details: ["no kill switch"], steps: ["deploy the kill switch"] };
    },
  };
  const bb: ProviderAdapter = {
    ...createStubAdapter(meta("bb", ["storage"], { canCharge: true, guard: "caps at $0", manualSteps: ["Open Caps & Alerts.", "Set every cap to $0."] })),
    implemented: { verify: true, quota: false, deploy: ["storage"] },
    deploy: deploy("storage"),
  };
  const kv: ProviderAdapter = {
    ...createStubAdapter(meta("kv", ["database"])),
    implemented: { verify: true, quota: false, deploy: ["database"] },
    deploy: deploy("database"),
  };
  return { list: [gcp, bb, kv], deployed, seen };
}

const STACK = `project: demo
usage: personal
components:
  api:
    layer: backend
    runtime: docker
    path: ./api
  files:
    layer: storage
  cache:
    layer: database
    engine: redis
`;

const present: SpendGuardStatus = { status: "present", details: ["budget → topic → 1 subscriber"] };
const missing: SpendGuardStatus = { status: "missing", details: ["no budget"], steps: ["freeweave guard setup gcp"] };

describe("spend guards", () => {
  let cwd: string;
  let store: MemoryStore;
  let out: string[];
  // Built at run time: no token-like literal in the source.
  const env = { FREEWEAVE_GCP_TOKEN: ["fake", "gcp"].join("-"), FREEWEAVE_BB_TOKEN: "id:key", FREEWEAVE_KV_TOKEN: "t" };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "fw-guard-"));
    writeFileSync(join(cwd, "stack.yaml"), STACK);
    store = new MemoryStore();
    out = [];
    saveState(cwd, { ...loadState(cwd), tosAcceptedAt: "2026-12-04T00:00:00Z", accounts: { gcp: "billing-1", bb: "b2acct", kv: "k1" } });
  });

  const deps = (a: ReturnType<typeof adapters>, confirm?: (q: string) => Promise<boolean>) => ({
    adapters: a.list,
    store,
    cwd,
    env,
    confirm,
    log: (m: string) => out.push(m),
    error: (m: string) => out.push(m),
  });
  const up = (args: string[], a: ReturnType<typeof adapters>) => upCommand(args, deps(a));
  const guard = (args: string[], a: ReturnType<typeof adapters>, confirm?: (q: string) => Promise<boolean>) => guardCommand(args, deps(a, confirm));

  it("checks only providers that can bill, with the registered account, and B2-like guards as unknown with the manual steps", async () => {
    const a = adapters(present);
    const checks = await checkSpendGuards(loadState(cwd), a.list, store, env, ["gcp", "bb", "kv"]);
    expect(checks.map((c) => [c.provider, c.status])).toEqual([
      ["gcp", "present"],
      ["bb", "unknown"],
    ]);
    expect(a.seen).toEqual({ token: env.FREEWEAVE_GCP_TOKEN, accountId: "billing-1" });
    expect(checks[1]!.steps).toEqual(["Open Caps & Alerts.", "Set every cap to $0.", "Once it is set: freeweave guard confirm bb"]);
    const text = renderSpendGuards(checks);
    expect(text).toMatch(/gcp\s+budget \+ kill switch\s+in place/);
    expect(text).toMatch(/bb\s+caps at \$0\s+can't check/);
    expect(text).not.toContain(env.FREEWEAVE_GCP_TOKEN);
  });

  it("treats a failed check as unknown, never as present", async () => {
    const [c] = await checkSpendGuards(loadState(cwd), adapters(new Error("network down")).list, store, env, ["gcp"]);
    expect(c).toMatchObject({ status: "unknown", details: ["Couldn't check: network down"] });
  });

  it("up refuses a provider that can bill until its guard is in place, and deploys nothing", async () => {
    const a = adapters(missing);
    expect(await up(["--yes"], a)).toBe(1);
    expect(a.deployed).toEqual([]);
    const text = out.join("\n");
    expect(text).toContain("freeweave guard setup gcp");
    expect(text).toMatch(/Nothing was deployed: gcp and bb can bill you/);
    expect(text).toContain("freeweave up --allow-unguarded gcp --allow-unguarded bb");
  });

  it("up deploys when the guards are in place or confirmed", async () => {
    const a = adapters(present);
    expect(await guard(["confirm", "bb"], a)).toBe(0);
    expect(loadState(cwd).spendGuards?.bb).toMatchObject({ accountId: "b2acct" });
    expect(await up(["--yes"], a)).toBe(0);
    expect(a.deployed.sort()).toEqual(["api", "cache", "files"]);
    const text = out.join("\n");
    expect(text).toMatch(/bb\s+caps at \$0\s+confirmed by you \d{4}-\d\d-\d\d/);
    expect(text).toContain("can't promise exactly 0");
  });

  it("up deploys an unguarded provider only when it is named in --allow-unguarded", async () => {
    const a = adapters(present);
    expect(await up(["--yes", "--allow-unguarded", "gcp"], a)).toBe(1);
    expect(out.join("\n")).toMatch(/Nothing was deployed: bb can bill you/);
    expect(a.deployed).toEqual([]);

    out = [];
    expect(await up(["--yes", "--allow-unguarded", "bb"], a)).toBe(0);
    expect(out.join("\n")).toContain("Warning: deploying to bb without its caps at $0 (--allow-unguarded)");
    expect(await up(["--yes", "--allow-unguarded", "nope"], a)).toBe(1);
  });

  it("checks guards even --offline", async () => {
    const a = adapters(missing);
    expect(await up(["--yes", "--offline"], a)).toBe(1);
    expect(a.deployed).toEqual([]);
  });

  it("ignores a confirmation made for another account, and one the provider contradicts", async () => {
    const state = loadState(cwd);
    state.spendGuards = { bb: { accountId: "old-account", confirmedAt: "2026-12-01T00:00:00Z" }, gcp: { accountId: "billing-1", confirmedAt: "2026-12-01T00:00:00Z" } };
    saveState(cwd, state);
    const checks = await checkSpendGuards(loadState(cwd), adapters(missing).list, store, env, ["gcp", "bb"]);
    expect(checks.map((c) => [c.provider, c.status, c.confirmedAt])).toEqual([
      ["gcp", "missing", undefined],
      ["bb", "unknown", undefined],
    ]);
    expect(checks[0]!.details.at(-1)).toMatch(/confirmation of 2026-12-01 no longer holds/);
  });

  it("guard confirm refuses a guard the provider says is missing", async () => {
    expect(await guard(["confirm", "gcp"], adapters(missing))).toBe(1);
    expect(out.join("\n")).toMatch(/says the guard is missing, so it can't be confirmed by hand/);
    expect(loadState(cwd).spendGuards).toBeUndefined();
  });

  it("guard lists every registered provider that can bill, and exits 1 while one isn't guarded", async () => {
    expect(await guard([], adapters(present))).toBe(1);
    expect(out.join("\n")).toMatch(/gcp\s+budget \+ kill switch\s+in place/);
    expect(out.join("\n")).not.toMatch(/^kv/m);
    out = [];
    expect(await guard(["gcp"], adapters(present))).toBe(0);
  });

  it("guard setup asks first, runs the adapter's setup, and shows what is left", async () => {
    const a = adapters(missing);
    expect(await guard(["setup", "gcp"], a)).toBe(1);
    expect(out.join("\n")).toMatch(/Not interactive: re-run with --yes/);
    out = [];
    expect(await guard(["setup", "gcp"], a, async () => true)).toBe(1);
    const text = out.join("\n");
    expect(text).toContain("  budget created");
    expect(text).toMatch(/gcp\s+budget \+ kill switch\s+MISSING/);
    expect(text).toContain("1. deploy the kill switch");
  });

  it("guard setup prints the manual steps for a provider with no API for its guard", async () => {
    expect(await guard(["setup", "bb", "--yes"], adapters(present))).toBe(1);
    const text = out.join("\n");
    expect(text).toContain("1. Open Caps & Alerts.");
    expect(text).toContain("freeweave guard confirm bb");
  });

  it("plan without --live only says which providers can bill", () => {
    const a = adapters(present);
    expect(describeSpend(a.list, ["gcp", "kv"])).toEqual(["- gcp can bill your account: `up` needs its budget + kill switch first. `freeweave guard gcp` checks it."]);
  });
});

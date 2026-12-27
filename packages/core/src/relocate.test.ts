import { describe, expect, it } from "vitest";
import type { ResourceRecord } from "./executor.js";
import { edge, hobby, pg } from "./fixtures.test-helpers.js";
import { planRelocation, relocationHint, type HintContext, type RelocationPlanInput } from "./relocate.js";
import { parseStack } from "./stack.js";
import type { AdapterMeta, Layer } from "./types.js";

const supa: AdapterMeta = {
  ...pg,
  id: "supabase",
  displayName: "Supa",
  quotas: [{ key: "activeProjects", unit: "count", period: "none", limit: 2, layers: ["database"], perComponent: 1 }],
};
const all = (deployable: Record<string, Layer[]> = {}) =>
  [edge, hobby, pg, supa].map((meta) => ({
    meta,
    implemented: { verify: true, quota: true, deploy: deployable[meta.id] ?? meta.layers },
  }));

const stack = (usage = "personal", extra = "") =>
  parseStack(`
project: shop
usage: ${usage}
components:
  web:
    layer: frontend
    dist: ./web/dist
    env:
      API_URL: \${api.url}
  api:
    layer: backend
    runtime: node-edge
    env:
      DATABASE_URL: \${db.url}
  db:
    layer: database
    engine: postgres${extra}
  files:
    layer: storage
`);

const rec = (provider: string, layer: Layer): ResourceRecord => ({ provider, layer, resourceId: `${provider}-1`, outputs: {}, at: "2026-12-01T00:00:00Z" });
const deployed = { web: rec("edge", "frontend"), api: rec("edge", "backend"), db: rec("supabase", "database"), files: rec("edge", "storage") };

const input = (over: Partial<RelocationPlanInput> = {}): RelocationPlanInput => ({
  stack: stack(),
  component: "db",
  to: "pg",
  adapters: all(),
  registered: new Set(["edge", "hobby", "pg", "supabase"]),
  resources: deployed,
  snapshots: { pg: { provider: "pg", takenAt: "2026-12-04T00:00:00Z", confidence: "estimated", usages: [] } },
  now: new Date("2026-12-04T00:00:00Z"),
  ...over,
});

const guards = (p: ReturnType<typeof planRelocation>) => p.blockers.map((b) => b.guard);

describe("planRelocation", () => {
  it("plans a Postgres move: copy step, typed approval, the backend rewired", () => {
    const p = planRelocation(input());
    expect(p).toMatchObject({ ok: true, from: "supabase", to: "pg", layer: "database", approval: "type-name", redeploy: ["api"] });
    expect(p.steps.map((s) => s.step)).toEqual(["create", "copy", "switch", "finish"]);
    expect(p.steps[1]!.description).toMatch(/read-only.*pg_dump → pg_restore.*row counts/);
    expect(p.warnings).toContain("only the public schema is copied; Supabase auth/storage schemas have no equivalent elsewhere");
  });

  it("plans a frontend move with a yes/no and a url check, nothing to rewire", () => {
    const p = planRelocation(input({ component: "web", to: "hobby" }));
    expect(p).toMatchObject({ ok: true, approval: "confirm", redeploy: [] });
    expect(p.steps.map((s) => s.step)).toEqual(["create", "verify", "switch", "finish"]);
    expect(p.steps[2]!.description).toBe("record the new outputs (nothing reads them yet)");
  });

  it("reports every blocker at once", () => {
    const p = planRelocation(
      input({
        stack: stack("commercial"),
        component: "web",
        to: "hobby",
        registered: new Set(["edge"]),
        history: [{ component: "web", from: "hobby", to: "edge", at: "2026-11-20T00:00:00Z" }],
      }),
    );
    expect(p.ok).toBe(false);
    expect(guards(p)).toEqual(["no-key", "commercial", "ping-pong"]);
    expect(p.blockers.find((b) => b.guard === "ping-pong")!.reason).toMatch(/left hobby on 2026-11-20; cannot return within 30 days/);
  });

  it("lets a component return after the 30-day window", () => {
    const history = [{ component: "web", from: "hobby", to: "edge", at: "2026-11-01T00:00:00Z" }];
    expect(planRelocation(input({ component: "web", to: "hobby", history })).ok).toBe(true);
  });

  it("blocks quota, engine and capability mismatches", () => {
    const full = {
      supabase: { provider: "supabase", takenAt: "2026-12-04T00:00:00Z", confidence: "official" as const, usages: [{ key: "activeProjects", used: 2, limit: 2 }] },
    };
    const back = planRelocation(input({ resources: { ...deployed, db: rec("pg", "database") }, to: "supabase", snapshots: full }));
    expect(back.blockers).toEqual([{ guard: "quota", reason: "not enough Supa free-tier quota left (activeProjects 3/2)" }]);

    expect(guards(planRelocation(input({ to: "edge" })))).toEqual(["capability"]);
    expect(guards(planRelocation(input({ component: "web", to: "pg" })))).toEqual(["capability"]);
  });

  it("refuses storage and non-Postgres data moves in v1", () => {
    expect(guards(planRelocation(input({ component: "files", to: "hobby" })))).toEqual(["capability", "data"]);
    expect(planRelocation(input({ component: "files", to: "hobby" })).blockers.at(-1)!.reason).toMatch(/v2/);
  });

  it("refuses moves that make no sense", () => {
    expect(guards(planRelocation(input({ component: "nope" })))).toEqual(["unknown-component"]);
    expect(guards(planRelocation(input({ resources: {} })))).toEqual(["not-deployed"]);
    expect(guards(planRelocation(input({ to: "supabase" })))).toContain("same-provider");
    expect(guards(planRelocation(input({ to: "mars" })))).toEqual(["no-adapter"]);
    expect(guards(planRelocation(input({ inProgress: ["db"] })))).toEqual(["in-progress"]);
    expect(guards(planRelocation(input({ stack: stack("personal", "\n    pin: supabase") })))).toEqual(["pinned"]);
    expect(guards(planRelocation(input({ adapters: all({ pg: [] }) })))).toEqual(["unsupported"]);
  });

  it("warns when usage was not checked or a dependent is not deployed yet", () => {
    const { api: _api, ...noApi } = deployed;
    const p = planRelocation(input({ snapshots: {}, resources: noApi }));
    expect(p.ok).toBe(true);
    expect(p.redeploy).toEqual([]);
    expect(p.warnings).toEqual(expect.arrayContaining(["PG Cloud usage not checked (run without --offline)", "api not deployed yet; `up` will wire it later"]));
  });

  it("distinguishes failed live usage from --offline", () => {
    const p = planRelocation(input({ snapshots: {}, failedSnapshots: new Set(["pg"]) }));
    expect(p.ok).toBe(true);
    expect(p.warnings).toContain("PG Cloud live usage could not be checked; remaining quota is unknown");
    expect(p.warnings).not.toContain("PG Cloud usage not checked (run without --offline)");
  });
});

describe("relocationHint", () => {
  const ctx = (over: Partial<HintContext> = {}): HintContext => ({
    stack: stack(),
    adapters: [edge, hobby, pg, supa],
    registered: new Set(["edge", "hobby", "pg", "supabase"]),
    resources: deployed,
    now: new Date("2026-12-04T00:00:00Z"),
    ...over,
  });
  const alert = (provider: string, key: string, kind: "over" | "forecast" | "warn" = "forecast") => ({ id: `${provider}:${key}:${kind}`, kind, provider, key, message: "m" });

  it("names the component using the quota and a provider it could move to", () => {
    expect(relocationHint(alert("supabase", "activeProjects"), ctx())).toBe("`freeweave relocate db --to pg` plans moving db to PG Cloud");
    // A request quota on the edge provider: the frontend/backend are easiest to move.
    expect(relocationHint(alert("edge", "requests", "over"), ctx())).toBe("`freeweave relocate api --to hobby` plans moving api to Hobby Host");
  });

  it("stays quiet for warnings, storage, and when nothing fits", () => {
    expect(relocationHint(alert("supabase", "activeProjects", "warn"), ctx())).toBeNull();
    expect(relocationHint(alert("edge", "storageGB"), ctx())).toBeNull();
    expect(relocationHint(alert("supabase", "activeProjects"), ctx({ registered: new Set(["supabase"]) }))).toBeNull();
    const history = [{ component: "db", from: "pg", to: "supabase", at: "2026-11-30T00:00:00Z" }];
    expect(relocationHint(alert("supabase", "activeProjects"), ctx({ history }))).toBeNull();
  });
});

import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createSupabaseAdapter, SIZE_SQL } from "./adapter.js";

type Reply = { status?: number; json: unknown; headers?: Record<string, string> };

function fake(handler: (url: string, body?: string) => Reply) {
  const calls: { url: string; body?: string }[] = [];
  const fetch: FetchLike = async (url, init) => {
    // The Management API takes JSON strings.
    const body = init.body as string | undefined;
    calls.push({ url, body });
    const r = handler(url, body);
    return {
      ok: (r.status ?? 200) < 400,
      status: r.status ?? 200,
      json: async () => r.json,
      headers: { get: (n: string) => r.headers?.[n] ?? null },
    };
  };
  return { fetch, calls };
}

const cred = { provider: "supabase", token: "sbp_secret" };

describe("supabase verify", () => {
  it("uses the GoTrue user id from /v1/profile as the account", async () => {
    const { fetch } = fake(() => ({ json: { primary_email: "j@x.dev" }, headers: { "X-Gotrue-Id": "user-1" } }));
    expect(await createSupabaseAdapter({ fetch }).verify(cred)).toEqual({ provider: "supabase", accountId: "user-1", label: "j@x.dev" });
  });

  it("reports API errors by message", async () => {
    const { fetch } = fake(() => ({ status: 401, json: { message: "Unauthorized" } }));
    await expect(createSupabaseAdapter({ fetch }).verify(cred)).rejects.toThrow("Supabase API error (401): Unauthorized");
  });
});

describe("supabase quota", () => {
  const projects = [
    { id: "ref-a", ref: "ref-a", name: "app", status: "ACTIVE_HEALTHY" },
    { id: "ref-b", ref: "ref-b", name: "old", status: "INACTIVE" },
    { id: "ref-c", ref: "ref-c", name: "boot", status: "COMING_UP" },
  ];

  it("counts active projects, reads sizes with a read-only query", async () => {
    const { fetch, calls } = fake((url) => {
      if (url.endsWith("/v1/projects")) return { json: projects };
      if (url.includes("/ref-a/database/query")) return { json: [{ db_bytes: "123400000", storage_bytes: 250_000_000 }] };
      throw new Error(`unexpected ${url}`);
    });
    const snap = await createSupabaseAdapter({ fetch }).quota(cred);
    expect(snap.usages).toEqual([
      { key: "activeProjects", used: 2, limit: 2 },
      { key: "storageMB[app]", used: 123.4, limit: 500 },
      { key: "storageGB", used: 0.25, limit: 1 },
    ]);
    const q = calls.find((c) => c.url.includes("database/query"))!;
    expect(JSON.parse(q.body!)).toEqual({ query: SIZE_SQL, read_only: true });
    expect(snap.warnings).toEqual([
      'project "boot" is COMING_UP; sizes skipped',
      "both free projects are in use; a new Supabase database needs a paused or deleted project",
    ]);
  });

  it("keeps going when one project's query fails", async () => {
    const { fetch } = fake((url) => {
      if (url.endsWith("/v1/projects")) return { json: [projects[0]] };
      return { status: 403, json: { message: "forbidden" } };
    });
    const snap = await createSupabaseAdapter({ fetch }).quota(cred);
    expect(snap.usages.map((u) => u.key)).toEqual(["activeProjects", "storageGB"]);
    expect(snap.warnings?.[0]).toMatch(/project "app": Supabase API error \(403\): forbidden/);
  });
});

describe("supabase deploy", () => {
  const input = {
    project: "p",
    component: "db",
    spec: { layer: "database" as const, engine: "postgres", expectedSizeMB: 0, env: {} },
    resourceName: "p-db",
    env: {},
    secretEnvKeys: [],
    dependencies: [],
    regionHint: "ap-northeast",
    baseDir: "/tmp",
    readFile: async () => new Uint8Array(),
    listFiles: async () => [],
    log: () => {},
  };

  const pooler = [{ database_type: "PRIMARY", db_user: "postgres.abcd", db_host: "aws-0-ap-northeast-2.pooler.supabase.com", db_port: 6543, db_name: "postgres" }];

  it("creates a project, waits until healthy, and wires the IPv4 pooler URL", async () => {
    let polls = 0;
    const { fetch, calls } = fake((url) => {
      if (url.endsWith("/v1/organizations")) return { json: [{ id: "acme", name: "Acme" }] };
      if (url.endsWith("/v1/projects")) return { json: { id: "abcd", name: "p-db" } };
      if (url.endsWith("/config/database/pooler")) return { json: pooler };
      polls++;
      return { json: { status: polls < 3 ? "COMING_UP" : "ACTIVE_HEALTHY" } };
    });
    const sleeps: number[] = [];
    const res = await createSupabaseAdapter({ fetch, sleep: async (ms) => void sleeps.push(ms) }).deploy(input, cred);

    const body = JSON.parse(calls.find((c) => c.url.endsWith("/v1/projects"))!.body!);
    expect(body).toMatchObject({ name: "p-db", organization_slug: "acme", region: "ap-northeast-2" });
    expect(body.db_pass).toHaveLength(24);
    expect(sleeps).toEqual([10_000, 10_000]);
    expect(res.resourceId).toBe("abcd");
    expect(res.outputs).toEqual({ ref: "abcd", host: "db.abcd.supabase.co", apiUrl: "https://abcd.supabase.co", region: "ap-northeast-2" });
    const pw = encodeURIComponent(body.db_pass);
    expect(res.secrets).toEqual({
      url: `postgresql://postgres.abcd:${pw}@aws-0-ap-northeast-2.pooler.supabase.com:6543/postgres`,
      directUrl: `postgresql://postgres:${pw}@db.abcd.supabase.co:5432/postgres`,
      password: body.db_pass,
    });
  });

  it("falls back to the direct URL when the pooler config is unavailable", async () => {
    const logs: string[] = [];
    const { fetch } = fake((url) => {
      if (url.endsWith("/v1/organizations")) return { json: [{ id: "acme" }] };
      if (url.endsWith("/v1/projects")) return { json: { id: "abcd", name: "p-db" } };
      if (url.endsWith("/config/database/pooler")) return { status: 404, json: { message: "not found" } };
      return { json: { status: "ACTIVE_HEALTHY" } };
    });
    const res = await createSupabaseAdapter({ fetch, sleep: async () => {} }).deploy({ ...input, log: (m) => logs.push(m) }, cred);
    expect(res.secrets.url).toBe(res.secrets.directUrl);
    expect(logs.at(-1)).toMatch(/direct \(IPv6-only\)/);
  });

  it("records a project that is slow to boot instead of orphaning it", async () => {
    const logs: string[] = [];
    const { fetch } = fake((url) => {
      if (url.endsWith("/v1/organizations")) return { json: [{ id: "acme" }] };
      if (url.endsWith("/v1/projects")) return { json: { id: "abcd", name: "p-db" } };
      return { json: { status: "COMING_UP" } };
    });
    const adapter = createSupabaseAdapter({ fetch, sleep: async () => {}, readyTimeoutMs: 0 });
    const res = await adapter.deploy({ ...input, log: (m) => logs.push(m) }, cred);
    expect(res.resourceId).toBe("abcd");
    expect(logs.join("\n")).toMatch(/still COMING_UP; recorded anyway/);
  });
});

describe("supabase destroy", () => {
  it("deletes the project", async () => {
    const { fetch, calls } = fake(() => ({ json: {} }));
    await createSupabaseAdapter({ fetch }).destroy({ resourceId: "abcd", layer: "database" }, cred);
    expect(calls.map((c) => c.url)).toEqual(["https://api.supabase.com/v1/projects/abcd"]);
  });
});

describe("supabase discover", () => {
  it("lists active projects with public outputs only, and skips inactive ones", async () => {
    const { fetch } = fake(() => ({
      json: [
        { id: "abc", ref: "abc", name: "app", status: "ACTIVE_HEALTHY", region: "us-east-1" },
        { id: "old", ref: "old", name: "paused", status: "INACTIVE", region: "us-east-1" },
      ],
    }));
    const { resources } = await createSupabaseAdapter({ fetch }).discover!(cred);
    expect(resources).toHaveLength(1);
    expect(resources[0]).toMatchObject({
      resourceId: "abc",
      layer: "database",
      outputs: { ref: "abc", host: "db.abc.supabase.co", apiUrl: "https://abc.supabase.co", region: "us-east-1" },
      secretOutputs: [{ key: "url" }],
    });
    expect(JSON.stringify(resources[0]!.outputs)).not.toMatch(/postgres(ql)?:\/\//);
  });
});

import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createSupabaseAdapter, SIZE_SQL } from "./adapter.js";

type Reply = { status?: number; json: unknown; headers?: Record<string, string> };

function fake(handler: (url: string, body?: string) => Reply) {
  const calls: { url: string; body?: string }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, body: init.body });
    const r = handler(url, init.body);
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

import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createNeonAdapter } from "./adapter.js";

function fake(handler: (url: string) => { status?: number; json: unknown }) {
  const urls: string[] = [];
  const fetch: FetchLike = async (url) => {
    urls.push(url);
    const r = handler(url);
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json };
  };
  return { fetch, urls };
}

const cred = { provider: "neon", token: "napi_secret" };

describe("neon verify", () => {
  it("returns the user as the account", async () => {
    const { fetch } = fake(() => ({ json: { id: "u-1", email: "j@x.dev", login: "junho" } }));
    expect(await createNeonAdapter({ fetch }).verify(cred)).toEqual({ provider: "neon", accountId: "u-1", label: "j@x.dev" });
  });

  it("explains that org keys cannot identify the account", async () => {
    const { fetch } = fake(() => ({ status: 401, json: { message: "unauthorized" } }));
    await expect(createNeonAdapter({ fetch }).verify(cred)).rejects.toThrow(/personal API key/);
  });
});

describe("neon quota", () => {
  it("sums storage over personal and org projects, de-duplicated, and flags big projects", async () => {
    const { fetch, urls } = fake((url) => {
      if (url.endsWith("/users/me/organizations")) return { json: { organizations: [{ id: "org-1" }] } };
      if (url.includes("org_id=org-1")) {
        return {
          json: {
            projects: [
              { id: "p2", name: "big", region_id: "aws-ap-southeast-1", synthetic_storage_size: 900e6 },
              { id: "p1", name: "app", region_id: "aws-us-east-2", synthetic_storage_size: 100e6 },
            ],
          },
        };
      }
      return { json: { projects: [{ id: "p1", name: "app", region_id: "aws-us-east-2", synthetic_storage_size: 100e6 }] } };
    });
    const snap = await createNeonAdapter({ fetch, now: () => new Date("2026-12-04T00:00:00Z") }).quota(cred);
    expect(snap.usages).toEqual([{ key: "storageMB", used: 1000, limit: 20_000 }]);
    expect(snap.warnings).toEqual(['project "big" is at 900 MB of the 1000 MB per-project cap']);
    expect(urls.some((u) => u.includes("limit=100"))).toBe(true);
  });

  it("follows the pagination cursor", async () => {
    const page = (n: number, start: number) => Array.from({ length: n }, (_, i) => ({ id: `p${start + i}`, name: "x", region_id: "r", synthetic_storage_size: 1e6 }));
    const { fetch } = fake((url) => {
      if (url.endsWith("/users/me/organizations")) return { json: { organizations: [] } };
      if (url.includes("cursor=c1")) return { json: { projects: page(5, 100) } };
      return { json: { projects: page(100, 0), pagination: { cursor: "c1" } } };
    });
    const snap = await createNeonAdapter({ fetch }).quota(cred);
    expect(snap.usages[0]?.used).toBe(105);
  });
});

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

describe("neon deploy", () => {
  const input = (overrides: Record<string, unknown> = {}) =>
    ({
      project: "p",
      component: "db",
      spec: { layer: "database", engine: "postgres", expectedSizeMB: 0, env: {} },
      resourceName: "p-db",
      env: {},
      secretEnvKeys: [],
      dependencies: [],
      regionHint: "ap-northeast",
      baseDir: "/tmp",
      readFile: async () => new Uint8Array(),
      listFiles: async () => [],
      log: () => {},
      ...overrides,
    }) as Parameters<ReturnType<typeof createNeonAdapter>["deploy"]>[0];

  it("creates a project in the org near the region hint; connection string is a secret", async () => {
    const bodies: unknown[] = [];
    const fetch: FetchLike = async (url, init) => {
      if (init.body) bodies.push(JSON.parse(init.body as string));
      const json = url.endsWith("/users/me/organizations")
        ? { organizations: [{ id: "org-1", name: "Junho" }] }
        : { project: { id: "np-1", region_id: "aws-ap-southeast-1" }, connection_uris: [{ connection_uri: "postgresql://u:pw@ep.neon.tech/neondb" }] };
      return { ok: true, status: 200, json: async () => json };
    };
    const res = await createNeonAdapter({ fetch }).deploy(input(), cred);
    expect(bodies[0]).toEqual({ project: { name: "p-db", region_id: "aws-ap-southeast-1", org_id: "org-1" } });
    expect(res).toEqual({
      resourceId: "np-1",
      outputs: { projectId: "np-1", region: "aws-ap-southeast-1" },
      secrets: { url: "postgresql://u:pw@ep.neon.tech/neondb" },
    });
  });
});

describe("neon destroy", () => {
  it("deletes the project", async () => {
    const calls: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push(`${init.method} ${url}`);
      return { ok: true, status: 200, json: async () => ({}) };
    };
    await createNeonAdapter({ fetch }).destroy({ resourceId: "np-1", layer: "database" }, cred);
    expect(calls).toEqual(["DELETE https://console.neon.tech/api/v2/projects/np-1"]);
  });
});

describe("neon exists", () => {
  it("is true for a project, false only on 404, and throws on anything else", async () => {
    const status = { np: 200 } as Record<string, number>;
    const { fetch, urls } = fake((url) => {
      const s = status[url.split("/").at(-1)!.split("-")[0]!] ?? 404;
      return { status: s, json: s === 200 ? { project: { id: "np-1" } } : { message: "nope" } };
    });
    const neon = createNeonAdapter({ fetch });
    expect(await neon.exists!({ resourceId: "np-1", layer: "database" }, cred)).toBe(true);
    expect(urls[0]).toBe("https://console.neon.tech/api/v2/projects/np-1");
    expect(await neon.exists!({ resourceId: "gone-1", layer: "database" }, cred)).toBe(false);
    status.denied = 403;
    await expect(neon.exists!({ resourceId: "denied-1", layer: "database" }, cred)).rejects.toThrow(/403/);
  });
});

describe("neon discover", () => {
  it("lists projects as Postgres databases and asks for the connection string", async () => {
    const { fetch, urls } = fake((url) => {
      if (url.endsWith("/users/me/organizations")) return { json: { organizations: [] } };
      return { json: { projects: [{ id: "old-fog-1", name: "shop-db", region_id: "aws-us-east-2" }] } };
    });
    const { resources, warnings } = await createNeonAdapter({ fetch }).discover!(cred);
    expect(warnings).toEqual([]);
    expect(resources).toEqual([
      {
        resourceId: "old-fog-1",
        name: "shop-db",
        layer: "database",
        region: "aws-us-east-2",
        outputs: { projectId: "old-fog-1", region: "aws-us-east-2" },
        meta: { engine: "postgres" },
        secretOutputs: [{ key: "url", hint: expect.stringContaining("connection string") }],
      },
    ]);
    expect(urls.every((u) => !/delete|create/i.test(u))).toBe(true);
  });
});

import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createRenderAdapter, renderRegion } from "./adapter.js";

type Route = (method: string, url: string, body: unknown) => { status?: number; json: unknown } | undefined;

function fake(route: Route) {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const fetch: FetchLike = async (url, init) => {
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.replace("https://api.render.com/v1", "")}`);
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    if (body !== undefined) bodies.push(body);
    const r = route(method, url, body) ?? { status: 404, json: { message: `no route for ${method} ${url}` } };
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json };
  };
  return { fetch, calls, bodies };
}

const cred = { provider: "render", token: "rnd_secret" };
const owners = [{ owner: { id: "tea-1", name: "Junho", email: "j@x.dev", type: "user" }, cursor: "c" }];
const noSleep = async () => {};

describe("render verify", () => {
  it("returns the workspace as the account", async () => {
    const { fetch } = fake((_m, url) => (url.includes("/owners") ? { json: owners } : undefined));
    expect(await createRenderAdapter({ fetch }).verify(cred)).toEqual({ provider: "render", accountId: "tea-1", label: "j@x.dev" });
  });

  it("says which key to use when it is refused", async () => {
    const { fetch } = fake(() => ({ status: 401, json: { message: "unauthorized" } }));
    await expect(createRenderAdapter({ fetch }).verify(cred)).rejects.toThrow(/Account Settings → API Keys/);
  });
});

describe("render quota", () => {
  it("estimates instance hours from free services that aren't suspended", async () => {
    const { fetch, calls } = fake((_m, url) =>
      url.includes("/services?")
        ? {
            json: [
              { service: { id: "a", name: "a", createdAt: "2026-11-20T00:00:00Z", suspended: "not_suspended", serviceDetails: { plan: "free" } } },
              { service: { id: "b", name: "b", createdAt: "2026-12-05T00:00:00Z", suspended: "not_suspended", serviceDetails: { plan: "free" } } },
              { service: { id: "c", name: "c", createdAt: "2026-11-01T00:00:00Z", suspended: "suspended", serviceDetails: { plan: "free" } } },
              { service: { id: "d", name: "d", createdAt: "2026-11-01T00:00:00Z", suspended: "not_suspended", serviceDetails: { plan: "starter" } } },
            ],
          }
        : undefined,
    );
    const snap = await createRenderAdapter({ fetch, now: () => new Date("2026-12-06T00:00:00Z") }).quota({ ...cred, accountId: "tea-1" });
    // a: since Dec 1 (120 h); b: since Dec 5 (24 h)
    expect(snap.usages).toEqual([{ key: "instanceHours", used: 144, limit: 750, resetsAt: "2027-01-01T00:00:00.000Z" }]);
    expect(snap.confidence).toBe("estimated");
    expect(calls[0]).toBe("GET /services?ownerId=tea-1&limit=100&type=web_service");
  });
});

describe("render deploy", () => {
  const input = (spec: Record<string, unknown> = {}, logs: string[] = []) =>
    ({
      project: "taro",
      component: "api",
      spec: { layer: "backend", runtime: "docker", repo: "https://github.com/me/app", path: "./backend", bundle: true, hyperdrive: true, consumes: [], env: {}, ...spec },
      resourceName: "taro-api",
      env: { JWT_SECRET: "s", DATABASE_URL: "postgres://u:p@h/db" },
      secretEnvKeys: ["DATABASE_URL"],
      dependencies: [],
      regionHint: "ap-northeast",
      baseDir: "/tmp",
      readFile: async () => new Uint8Array(),
      listFiles: async () => [],
      log: (m: string) => logs.push(m),
    }) as Parameters<ReturnType<typeof createRenderAdapter>["deploy"]>[0];

  const service = { id: "srv-1", name: "taro-api", dashboardUrl: "https://dashboard.render.com/web/srv-1", serviceDetails: { url: "https://taro-api.onrender.com", region: "singapore" } };

  it("creates a free Docker service from the repo and waits until it is live", async () => {
    const statuses = ["build_in_progress", "update_in_progress", "live"];
    const logs: string[] = [];
    const { fetch, calls, bodies } = fake((m, url) => {
      if (url.includes("/services?")) return { json: [] };
      if (m === "POST" && url.endsWith("/services")) return { status: 201, json: { service, deployId: "dep-1" } };
      if (url.includes("/deploys?limit=1")) return { json: [{ deploy: { id: "dep-1", status: statuses.shift() } }] };
      return undefined;
    });
    const res = await createRenderAdapter({ fetch, sleep: noSleep }).deploy(input({}, logs), { ...cred, accountId: "tea-1" });
    expect(calls[0]).toBe("GET /services?ownerId=tea-1&limit=100&name=taro-api");
    expect(bodies[0]).toEqual({
      type: "web_service",
      name: "taro-api",
      ownerId: "tea-1",
      repo: "https://github.com/me/app",
      rootDir: "backend",
      autoDeployTrigger: "off",
      envVars: [
        { key: "JWT_SECRET", value: "s" },
        { key: "DATABASE_URL", value: "postgres://u:p@h/db" },
      ],
      serviceDetails: {
        runtime: "docker",
        plan: "free",
        region: "singapore",
        numInstances: 1,
        envSpecificDetails: { dockerfilePath: "./Dockerfile", dockerContext: "." },
      },
    });
    expect(res).toEqual({ resourceId: "srv-1", outputs: { url: "https://taro-api.onrender.com", serviceId: "srv-1" }, secrets: {} });
    expect(logs.join("\n")).not.toContain("postgres://");
    expect(logs).toContain("deploy live");
  });

  it("replaces the env of an existing service and redeploys it", async () => {
    const { fetch, calls, bodies } = fake((m, url) => {
      if (url.includes("/services?")) return { json: [{ service }] };
      if (m === "PUT" && url.endsWith("/env-vars")) return { json: [] };
      if (m === "POST" && url.endsWith("/deploys")) return { status: 201, json: { id: "dep-2", status: "created" } };
      if (url.includes("/deploys?limit=1")) return { json: [{ deploy: { id: "dep-2", status: "live" } }] };
      return undefined;
    });
    await createRenderAdapter({ fetch, sleep: noSleep }).deploy(input(), { ...cred, accountId: "tea-1" });
    expect(calls).toContain("PUT /services/srv-1/env-vars");
    expect(calls).toContain("POST /services/srv-1/deploys");
    expect(calls.some((c) => c === "POST /services")).toBe(false);
    expect(bodies[0]).toEqual([
      { key: "JWT_SECRET", value: "s" },
      { key: "DATABASE_URL", value: "postgres://u:p@h/db" },
    ]);
  });

  it("points at the build logs when the build fails", async () => {
    const { fetch } = fake((m, url) => {
      if (url.includes("/services?")) return { json: [] };
      if (m === "POST" && url.endsWith("/services")) return { status: 201, json: { service } };
      if (url.includes("/deploys?limit=1")) return { json: [{ deploy: { id: "d", status: "build_failed" } }] };
      return undefined;
    });
    await expect(createRenderAdapter({ fetch, sleep: noSleep }).deploy(input(), { ...cred, accountId: "tea-1" })).rejects.toThrow(
      /build failed.*dashboard\.render\.com\/web\/srv-1/,
    );
  });

  it("gives up after the timeout with a way to follow the deploy", async () => {
    let t = 0;
    const { fetch } = fake((m, url) => {
      if (url.includes("/services?")) return { json: [] };
      if (m === "POST" && url.endsWith("/services")) return { status: 201, json: { service } };
      if (url.includes("/deploys?limit=1")) return { json: [{ deploy: { id: "d", status: "build_in_progress" } }] };
      return undefined;
    });
    const adapter = createRenderAdapter({ fetch, sleep: async () => void (t += 10_000), now: () => new Date(t), deployTimeoutMs: 60_000 });
    await expect(adapter.deploy(input(), { ...cred, accountId: "tea-1" })).rejects.toThrow(/still build in progress after 1 min/);
  });

  it("explains a repository Render can't read", async () => {
    const { fetch } = fake((m, url) => {
      if (url.includes("/services?")) return { json: [] };
      if (m === "POST") return { status: 400, json: { message: "invalid repo: could not access repository" } };
      return undefined;
    });
    await expect(createRenderAdapter({ fetch }).deploy(input(), { ...cred, accountId: "tea-1" })).rejects.toThrow(/Git Deployment Credentials/);
  });

  it("never falls back to a paid plan", async () => {
    const { fetch } = fake((m, url) => {
      if (url.includes("/services?")) return { json: [] };
      if (m === "POST") return { status: 402, json: { message: "You must enter payment information to perform this request." } };
      return undefined;
    });
    await expect(createRenderAdapter({ fetch }).deploy(input(), { ...cred, accountId: "tea-1" })).rejects.toThrow(/nothing was created/);
  });

  it("needs a repo and a docker runtime", async () => {
    const { fetch } = fake(() => undefined);
    const a = createRenderAdapter({ fetch });
    await expect(a.deploy(input({ repo: undefined }), cred)).rejects.toThrow(/repo/);
    await expect(a.deploy(input({ runtime: "node" }), cred)).rejects.toThrow(/runtime: docker/);
  });
});

describe("render destroy", () => {
  it("deletes the service", async () => {
    const { fetch, calls } = fake(() => ({ status: 204, json: undefined }));
    await createRenderAdapter({ fetch }).destroy({ resourceId: "srv-1", layer: "backend" }, cred);
    expect(calls).toEqual(["DELETE /services/srv-1"]);
  });
});

describe("renderRegion", () => {
  it("maps region hints to Render regions", () => {
    expect([undefined, "ap-northeast", "eu-west", "us-east", "us-west"].map((h) => renderRegion(h))).toEqual([
      "oregon",
      "singapore",
      "frankfurt",
      "virginia",
      "oregon",
    ]);
  });
});

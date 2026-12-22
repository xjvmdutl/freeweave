import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createRenderAdapter, nodeCommands, renderRegion } from "./adapter.js";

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
      spec: { layer: "backend", runtime: "docker", repo: "https://github.com/me/app", path: "./backend", bundle: true, hyperdrive: true, consumes: [], durableObjects: [], ingress: "public", publicPaths: [], schedules: [], env: {}, ...spec },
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

  it("needs a repo and a docker, node or python runtime", async () => {
    const { fetch } = fake(() => undefined);
    const a = createRenderAdapter({ fetch });
    await expect(a.deploy(input({ repo: undefined }), cred)).rejects.toThrow(/repo/);
    await expect(a.deploy(input({ runtime: "ruby" }), cred)).rejects.toThrow(/runtime: docker, node or python/);
  });

  const files = (map: Record<string, string>) => async (p: string) => {
    if (!(p in map)) throw new Error(`ENOENT ${p}`);
    return new TextEncoder().encode(map[p]);
  };
  const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: "api", scripts });

  it("creates a free Node service with build and start commands from package.json", async () => {
    const logs: string[] = [];
    const { fetch, bodies } = fake((m, url) => {
      if (url.includes("/services?")) return { json: [] };
      if (m === "POST" && url.endsWith("/services")) return { status: 201, json: { service } };
      if (url.includes("/deploys?limit=1")) return { json: [{ deploy: { id: "d", status: "live" } }] };
      return undefined;
    });
    const i = { ...input({ runtime: "node" }, logs), readFile: files({ "backend/package.json": pkg({ build: "tsc", start: "node dist/index.js" }), "backend/pnpm-lock.yaml": "" }) };
    await createRenderAdapter({ fetch, sleep: noSleep }).deploy(i, { ...cred, accountId: "tea-1" });
    expect((bodies[0] as { serviceDetails: unknown }).serviceDetails).toEqual({
      runtime: "node",
      plan: "free",
      region: "singapore",
      numInstances: 1,
      envSpecificDetails: { buildCommand: "corepack enable && pnpm install --frozen-lockfile && pnpm run build", startCommand: "pnpm start" },
    });
    expect(logs.some((l) => l.includes("process.env.PORT"))).toBe(true);
  });

  it("creates a free Python service with commands from requirements.txt", async () => {
    const logs: string[] = [];
    const { fetch, bodies } = fake((m, url) => {
      if (url.includes("/services?")) return { json: [] };
      if (m === "POST" && url.endsWith("/services")) return { status: 201, json: { service } };
      if (url.includes("/deploys?limit=1")) return { json: [{ deploy: { id: "d", status: "live" } }] };
      return undefined;
    });
    const i = { ...input({ runtime: "python", main: "./backend/main.py" }, logs), readFile: files({ "backend/requirements.txt": "fastapi==0.115\nuvicorn[standard]\n" }) };
    await createRenderAdapter({ fetch, sleep: noSleep }).deploy(i, { ...cred, accountId: "tea-1" });
    expect((bodies[0] as { serviceDetails: unknown }).serviceDetails).toEqual({
      runtime: "python",
      plan: "free",
      region: "singapore",
      numInstances: 1,
      envSpecificDetails: { buildCommand: "pip install -r requirements.txt", startCommand: "uvicorn main:app --host 0.0.0.0 --port $PORT" },
    });
    expect(logs.some((l) => l.includes("0.0.0.0:$PORT"))).toBe(true);
    expect(logs.some((l) => l.includes(".python-version"))).toBe(true);
  });

  it("updates the commands of an existing Node service before redeploying", async () => {
    const { fetch, calls, bodies } = fake((m, url) => {
      if (url.includes("/services?")) return { json: [{ service }] };
      if (m === "PATCH" && url.endsWith("/services/srv-1")) return { json: service };
      if (m === "PUT" && url.endsWith("/env-vars")) return { json: [] };
      if (m === "POST" && url.endsWith("/deploys")) return { status: 201, json: { id: "d", status: "created" } };
      if (url.includes("/deploys?limit=1")) return { json: [{ deploy: { id: "d", status: "live" } }] };
      return undefined;
    });
    const i = input({ runtime: "node", build: "npm ci", start: "node server.js" });
    await createRenderAdapter({ fetch, sleep: noSleep }).deploy(i, { ...cred, accountId: "tea-1" });
    expect(calls.indexOf("PATCH /services/srv-1")).toBeLessThan(calls.indexOf("PUT /services/srv-1/env-vars"));
    expect(bodies[0]).toEqual({ serviceDetails: { envSpecificDetails: { buildCommand: "npm ci", startCommand: "node server.js" } } });
  });

  it("creates and redeploys a free service from a prebuilt Docker image without a repo", async () => {
    const logs: string[] = [];
    const { fetch, bodies } = fake((m, url) => {
      if (url.includes("/services?")) return { json: [] };
      if (m === "POST" && url.endsWith("/services")) return { status: 201, json: { service } };
      if (url.includes("/deploys?limit=1")) return { json: [{ deploy: { id: "d", status: "live" } }] };
      return undefined;
    });
    const res = await createRenderAdapter({ fetch, sleep: noSleep }).deploy(input({ repo: undefined, path: undefined, image: "nginx:latest" }, logs), { ...cred, accountId: "tea-1" });
    expect(res).toEqual({ resourceId: "srv-1", outputs: { url: "https://taro-api.onrender.com", serviceId: "srv-1" }, secrets: {} });
    expect(bodies[0]).toMatchObject({
      type: "web_service",
      name: "taro-api",
      ownerId: "tea-1",
      image: { ownerId: "tea-1", imagePath: "nginx:latest" },
      serviceDetails: { runtime: "image", plan: "free", region: "singapore", numInstances: 1 },
    });
    expect(logs.some((l) => l.includes("pulling nginx:latest"))).toBe(true);

    // Redeploying an existing image service passes imageUrl to /deploys.
    const existing = fake((m, url) => {
      if (url.includes("/services?")) return { json: [{ service }] };
      if (m === "PUT" && url.endsWith("/env-vars")) return { json: [] };
      if (m === "POST" && url.endsWith("/deploys")) return { status: 201, json: { id: "d2", status: "created" } };
      if (url.includes("/deploys?limit=1")) return { json: [{ deploy: { id: "d2", status: "live" } }] };
      return undefined;
    });
    await createRenderAdapter({ fetch: existing.fetch, sleep: noSleep }).deploy(input({ repo: undefined, image: "nginx:1.27" }), { ...cred, accountId: "tea-1" });
    expect(existing.bodies[1]).toEqual({ imageUrl: "nginx:1.27" });
  });
});

describe("nodeCommands", () => {
  const base = (spec: Record<string, unknown>, map: Record<string, string>) =>
    ({
      project: "taro",
      component: "api",
      spec: { layer: "backend", runtime: "node", path: "./backend", bundle: true, hyperdrive: true, consumes: [], durableObjects: [], ingress: "public", publicPaths: [], schedules: [], env: {}, ...spec },
      resourceName: "taro-api",
      env: {},
      secretEnvKeys: [],
      dependencies: [],
      baseDir: "/tmp",
      readFile: async (p: string) => {
        if (!(p in map)) throw new Error(`ENOENT ${p}`);
        return new TextEncoder().encode(map[p]);
      },
      listFiles: async () => [],
      log: () => {},
    }) as Parameters<typeof nodeCommands>[0];
  const pkg = (scripts: Record<string, string> = {}) => JSON.stringify({ scripts });

  it("uses npm ci with a package-lock and the start script", async () => {
    expect(await nodeCommands(base({}, { "backend/package.json": pkg({ start: "node index.js" }), "backend/package-lock.json": "{}" }))).toEqual({
      buildCommand: "npm ci",
      startCommand: "npm start",
    });
  });

  it("uses yarn with a yarn.lock and runs the build script", async () => {
    expect(await nodeCommands(base({}, { "backend/package.json": pkg({ build: "tsc", start: "node dist" }), "backend/yarn.lock": "" }))).toEqual({
      buildCommand: "yarn install --frozen-lockfile && yarn run build",
      startCommand: "yarn start",
    });
  });

  it("falls back to npm install and node <main> relative to path", async () => {
    expect(await nodeCommands(base({ main: "./backend/src/server.js" }, { "backend/package.json": pkg() }))).toEqual({
      buildCommand: "npm install",
      startCommand: "node src/server.js",
    });
  });

  it("reads package.json at the repo root when there is no path", async () => {
    expect(await nodeCommands(base({ path: undefined }, { "package.json": pkg({ start: "node ." }) }))).toEqual({ buildCommand: "npm install", startCommand: "npm start" });
  });

  it("keeps build and start from stack.yaml, even without package.json", async () => {
    expect(await nodeCommands(base({ build: "make", start: "./run" }, {}))).toEqual({ buildCommand: "make", startCommand: "./run" });
    expect(await nodeCommands(base({ build: "npm i && npm run compile" }, { "backend/package.json": pkg({ start: "node out" }) }))).toEqual({
      buildCommand: "npm i && npm run compile",
      startCommand: "npm start",
    });
  });

  it("explains what's missing", async () => {
    await expect(nodeCommands(base({}, {}))).rejects.toThrow(/No backend\/package\.json/);
    await expect(nodeCommands(base({ main: "./backend/src/index.ts" }, { "backend/package.json": pkg() }))).rejects.toThrow(/TypeScript/);
    await expect(nodeCommands(base({}, { "backend/package.json": pkg() }))).rejects.toThrow(/start script/);
  });
});

describe("render destroy", () => {
  it("deletes the service", async () => {
    const { fetch, calls } = fake(() => ({ status: 204, json: undefined }));
    await createRenderAdapter({ fetch }).destroy({ resourceId: "srv-1", layer: "backend" }, cred);
    expect(calls).toEqual(["DELETE /services/srv-1"]);
  });
});

describe("render exists", () => {
  it("is true for a service, even a suspended one; false only on 404; throws on anything else", async () => {
    const { fetch, calls } = fake((_m, url) =>
      url.endsWith("/services/srv-1")
        ? { json: { id: "srv-1", suspended: "suspended" } }
        : url.endsWith("/services/srv-denied")
          ? { status: 401, json: { message: "unauthorized" } }
          : undefined,
    );
    const render = createRenderAdapter({ fetch });
    expect(await render.exists!({ resourceId: "srv-1", layer: "backend" }, cred)).toBe(true);
    expect(await render.exists!({ resourceId: "srv-gone", layer: "backend" }, cred)).toBe(false);
    await expect(render.exists!({ resourceId: "srv-denied", layer: "backend" }, cred)).rejects.toThrow(/401/);
    expect(calls).toEqual(["GET /services/srv-1", "GET /services/srv-gone", "GET /services/srv-denied"]);
  });
});

describe("render custom domains", () => {
  const service = { resourceId: "srv-1", layer: "backend" as const, outputs: { url: "https://p-api.onrender.com" } };
  const ONE = "/services/srv-1/custom-domains/api.example.com";

  it("adds the domain, asks Render to verify it, and asks for a CNAME to the service", async () => {
    const { fetch, calls, bodies } = fake((method, url) => {
      if (method === "POST" && url.endsWith("/services/srv-1/custom-domains")) {
        return { status: 201, json: [{ id: "cdm-1", name: "api.example.com", domainType: "subdomain", verificationStatus: "unverified" }] };
      }
      if (method === "POST" && url.endsWith("/verify")) return { status: 400, json: { message: "DNS record not found" } };
      return undefined;
    });
    const status = await createRenderAdapter({ fetch }).domain!(service, "api.example.com", cred);
    expect(status).toEqual({
      hostname: "api.example.com",
      status: "pending",
      records: [{ type: "CNAME", name: "api.example.com", value: "p-api.onrender.com" }],
      detail: "waiting for DNS to point at p-api.onrender.com",
    });
    expect(calls).toEqual([`GET ${ONE}`, "POST /services/srv-1/custom-domains", `POST ${ONE}/verify`]);
    expect(bodies[0]).toEqual({ name: "api.example.com" });
  });

  it("is active once verified, and gives an apex an A record", async () => {
    let verified = false;
    const { fetch } = fake((method, url) => {
      if (method === "GET" && url.endsWith("/custom-domains/example.com")) {
        return { json: { id: "cdm-2", name: "example.com", domainType: "apex", verificationStatus: verified ? "verified" : "unverified" } };
      }
      if (method === "POST" && url.endsWith("/verify")) return (verified = true), { status: 202, json: undefined };
      return undefined;
    });
    const status = await createRenderAdapter({ fetch }).domain!(service, "example.com", cred);
    expect(status).toMatchObject({ status: "active", records: [{ type: "A", name: "example.com", value: "216.24.57.1" }] });
  });

  it("explains a domain another service holds, without the key", async () => {
    const { fetch } = fake((method) => (method === "POST" ? { status: 409, json: { message: "custom domain already exists" } } : undefined));
    const err = await createRenderAdapter({ fetch }).domain!(service, "api.example.com", cred).catch((e: Error) => e);
    expect(String(err)).toMatch(/already a custom domain on Render; remove it from the other service first/);
    expect(String(err)).not.toMatch(/rnd_secret/);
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

describe("render discover", () => {
  it("lists web services and flags paid or suspended ones", async () => {
    const { fetch, calls } = fake((method, url) => {
      if (url.includes("/owners")) return { json: owners };
      if (method === "GET" && url.includes("/services?")) {
        return {
          json: [
            { service: { id: "srv-1", name: "api", serviceDetails: { url: "https://api.onrender.com", plan: "free", region: "oregon", runtime: "docker" } } },
            { service: { id: "srv-2", name: "big", suspended: "suspended", serviceDetails: { plan: "starter" } } },
          ],
        };
      }
      return undefined;
    });
    const { resources } = await createRenderAdapter({ fetch }).discover!({ ...cred, accountId: "tea-1" });
    expect(resources).toEqual([
      { resourceId: "srv-1", name: "api", layer: "backend", region: "oregon", outputs: { url: "https://api.onrender.com", serviceId: "srv-1" }, meta: { runtime: "docker" }, notes: [] },
      { resourceId: "srv-2", name: "big", layer: "backend", region: undefined, outputs: { serviceId: "srv-2" }, meta: {}, notes: ["plan starter is not the free plan", "suspended"] },
    ]);
    expect(calls.every((c) => c.startsWith("GET "))).toBe(true);
  });
});

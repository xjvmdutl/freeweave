import { stackSchema, type DeployInput, type FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createCloudflareAdapter } from "./adapter.js";
import { r2LocationHint } from "./deploy.js";
import { parsePostgresUrl } from "./hyperdrive.js";

type Call = { method: string; url: string; body?: string | FormData | Uint8Array };

function fake(handler: (c: Call) => { status?: number; result?: unknown; errors?: unknown[] }, handlesHyperdrive = false, handlesQueues = false) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call = { method: init.method, url, body: init.body };
    calls.push(call);
    const r =
      (call.method === "GET" && /\/hyperdrive\/configs\?/.test(url) && !handlesHyperdrive) || (call.method === "GET" && /\/queues\?/.test(url) && !handlesQueues)
        ? { result: [] }
        : handler(call);
    // Durable Object namespaces: an empty list unless the handler answers with one.
    if (call.method === "GET" && /\/durable_objects\/namespaces\?/.test(url) && !Array.isArray(r.result) && !r.status) r.result = [];
    const status = r.status ?? 200;
    return { ok: status < 400, status, json: async () => ({ success: status < 400, errors: r.errors ?? [], result: r.result }) };
  };
  return { fetch, calls };
}

const cred = { provider: "cloudflare", token: "t", accountId: "acc1" };

function input(component: string, spec: unknown, extra: Partial<DeployInput> = {}): DeployInput {
  const stack = stackSchema.parse({ project: "p", usage: "personal", components: { [component]: spec } });
  return {
    project: "p",
    component,
    spec: stack.components[component]!,
    resourceName: `p-${component}`,
    env: {},
    secretEnvKeys: [],
    dependencies: [],
    baseDir: "/tmp",
    readFile: async () => new TextEncoder().encode("export default { fetch() { return new Response('hi') } }"),
    listFiles: async () => [],
    log: () => {},
    ...extra,
  };
}

describe("cloudflare deploy", () => {
  it("creates a D1 database and exposes its binding", async () => {
    const { fetch, calls } = fake(() => ({ result: { uuid: "d1-uuid", name: "p-db" } }));
    const res = await createCloudflareAdapter({ fetch }).deploy(input("db", { layer: "database", engine: "sqlite" }), cred);
    expect(calls[0]).toMatchObject({ method: "POST", url: expect.stringMatching(/\/accounts\/acc1\/d1\/database$/) });
    expect(JSON.parse(calls[0]!.body as string)).toEqual({ name: "p-db" });
    expect(res).toEqual({ resourceId: "d1-uuid", outputs: { id: "d1-uuid", name: "p-db", binding: "DB", url: "d1://d1-uuid" }, secrets: {} });
  });

  it("refuses non-SQLite engines on D1", async () => {
    const { fetch } = fake(() => ({}));
    await expect(createCloudflareAdapter({ fetch }).deploy(input("db", { layer: "database", engine: "postgres" }), cred)).rejects.toThrow(/SQLite/);
  });

  it("creates an R2 bucket near the region hint", async () => {
    const { fetch, calls } = fake(() => ({ result: { name: "p-files" } }));
    const res = await createCloudflareAdapter({ fetch }).deploy(input("files", { layer: "storage" }, { regionHint: "ap-northeast" }), cred);
    expect(JSON.parse(calls[0]!.body as string)).toEqual({ name: "p-files", locationHint: "apac" });
    expect(res.outputs).toEqual({ bucket: "p-files", binding: "FILES", endpoint: "https://acc1.r2.cloudflarestorage.com/p-files" });
  });

  it("uploads a Worker with env, secrets and native bindings, then enables workers.dev", async () => {
    const { fetch, calls } = fake((c) => {
      if (c.url.endsWith("/workers/subdomain")) return { result: { subdomain: "junho" } };
      return { result: {} };
    });
    const res = await createCloudflareAdapter({ fetch }).deploy(
      input(
        "api",
        { layer: "backend", runtime: "node-edge", main: "./dist/index.js" },
        {
          env: { DATABASE_URL: "postgres://u:pw@h/db", MODE: "prod" },
          secretEnvKeys: ["DATABASE_URL"],
          dependencies: [
            { component: "cache", layer: "database", provider: "cloudflare", resourceId: "d1-uuid", outputs: {} },
            { component: "files", layer: "storage", provider: "cloudflare", resourceId: "p-files", outputs: {} },
            { component: "pg", layer: "database", provider: "neon", resourceId: "np-1", outputs: {} },
            { component: "auth-svc", layer: "backend", provider: "cloudflare", resourceId: "p-auth-svc", outputs: {} },
            { component: "legacy", layer: "backend", provider: "render", resourceId: "srv-1", outputs: {} },
          ],
        },
      ),
      cred,
    );

    const upload = calls.find((c) => c.method === "PUT")!;
    expect(upload.url).toMatch(/\/accounts\/acc1\/workers\/scripts\/p-api$/);
    const form = upload.body as FormData;
    const metadata = JSON.parse(await (form.get("metadata") as Blob).text());
    expect(metadata).toEqual({
      main_module: "index.js",
      compatibility_date: expect.any(String),
      bindings: [
        { type: "secret_text", name: "DATABASE_URL", text: "postgres://u:pw@h/db" },
        { type: "plain_text", name: "MODE", text: "prod" },
        { type: "d1", name: "CACHE", database_id: "d1-uuid" },
        { type: "r2_bucket", name: "FILES", bucket_name: "p-files" },
        { type: "service", name: "AUTH_SVC", service: "p-auth-svc" },
      ],
    });
    expect(await (form.get("index.js") as Blob).text()).toContain("export default");

    const enable = calls.find((c) => c.url.endsWith("/scripts/p-api/subdomain"))!;
    expect(JSON.parse(enable.body as string)).toEqual({ enabled: true });
    expect(res).toEqual({ resourceId: "p-api", outputs: { script: "p-api", url: "https://p-api.junho.workers.dev" }, secrets: {} });
  });

  it("needs a built module", async () => {
    const { fetch } = fake(() => ({}));
    await expect(createCloudflareAdapter({ fetch }).deploy(input("api", { layer: "backend", runtime: "node-edge" }), cred)).rejects.toThrow(
      /components\.api\.main/,
    );
  });

  it("creates the account's workers.dev subdomain when it has none, before uploading", async () => {
    const logs: string[] = [];
    const { fetch, calls } = fake((c) => {
      if (c.url.endsWith("/workers/subdomain") && c.method === "GET") return { status: 404, errors: [{ code: 10007, message: "not found" }] };
      if (c.url.endsWith("/workers/subdomain") && c.method === "PUT") return { result: { subdomain: JSON.parse(c.body as string).subdomain } };
      return { result: {} };
    });
    const res = await createCloudflareAdapter({ fetch }).deploy(
      input("api", { layer: "backend", runtime: "node-edge", main: "./dist/index.js" }, { log: (m) => logs.push(m) }),
      cred,
    );
    const create = calls.findIndex((c) => c.method === "PUT" && c.url.endsWith("/workers/subdomain"));
    const upload = calls.findIndex((c) => c.method === "PUT" && c.url.endsWith("/scripts/p-api"));
    expect(JSON.parse(calls[create]!.body as string)).toEqual({ subdomain: "fw-acc1" });
    expect(create).toBeLessThan(upload);
    expect(res.outputs).toEqual({ script: "p-api", url: "https://p-api.fw-acc1.workers.dev" });
    expect(logs.some((m) => /created the account's workers\.dev subdomain: fw-acc1/.test(m))).toBe(true);
  });

  it("tries a longer name when the first subdomain is taken", async () => {
    const { fetch, calls } = fake((c) => {
      if (c.url.endsWith("/workers/subdomain") && c.method === "GET") return { status: 404, errors: [{ code: 10007, message: "not found" }] };
      if (c.url.endsWith("/workers/subdomain") && c.method === "PUT") {
        const { subdomain } = JSON.parse(c.body as string);
        return subdomain === "fw-0123456789abcdef" ? { result: { subdomain } } : { status: 409, errors: [{ code: 10032, message: "taken" }] };
      }
      return { result: {} };
    });
    const res = await createCloudflareAdapter({ fetch }).deploy(
      input("api", { layer: "backend", runtime: "node-edge", main: "./dist/index.js" }),
      { ...cred, accountId: "0123456789ABCDEF0123456789abcdef" },
    );
    expect(calls.filter((c) => c.method === "PUT" && c.url.endsWith("/workers/subdomain")).map((c) => JSON.parse(c.body as string).subdomain)).toEqual([
      "fw-01234567",
      "fw-0123456789abcdef",
    ]);
    expect(res.outputs.url).toBe("https://p-api.fw-0123456789abcdef.workers.dev");
  });

  it("fails before uploading anything when no subdomain can be created", async () => {
    const { fetch, calls } = fake((c) => (c.url.endsWith("/workers/subdomain") ? { status: 403, errors: [{ code: 10000, message: "Authentication error" }] } : { result: {} }));
    await expect(
      createCloudflareAdapter({ fetch }).deploy(input("api", { layer: "backend", runtime: "node-edge", main: "./dist/index.js" }), cred),
    ).rejects.toThrow(/no workers\.dev subdomain yet.*Authentication error.*Workers & Pages/s);
    expect(calls.some((c) => c.url.includes("/scripts/"))).toBe(false);
  });
});

describe("r2LocationHint", () => {
  it("maps region hints", () => {
    expect(r2LocationHint("ap-northeast")).toBe("apac");
    expect(r2LocationHint("eu-west")).toBe("weur");
    expect(r2LocationHint("eu-central")).toBe("eeur");
    expect(r2LocationHint("us-west")).toBe("wnam");
    expect(r2LocationHint("us-east")).toBe("enam");
    expect(r2LocationHint(undefined)).toBeUndefined();
  });
});

describe("cloudflare destroy", () => {
  it("deletes by layer, and explains a non-empty bucket", async () => {
    const { fetch, calls } = fake((c) =>
      c.url.includes("/r2/buckets/") ? { status: 409, errors: [{ code: 10008, message: "The bucket you tried to delete is not empty" }] } : { result: {} },
    );
    const cf = createCloudflareAdapter({ fetch });
    await cf.destroy({ resourceId: "d1-uuid", layer: "database" }, cred);
    await cf.destroy({ resourceId: "p-api", layer: "backend" }, cred);
    expect(calls.map((c) => `${c.method} ${c.url.replace(/^.*\/client\/v4/, "")}`)).toEqual([
      "DELETE /accounts/acc1/d1/database/d1-uuid",
      "GET /accounts/acc1/queues?page=1&per_page=100",
      "GET /accounts/acc1/workers/domains?service=p-api",
      "GET /accounts/acc1/workers/durable_objects/namespaces?page=1&per_page=1000",
      "DELETE /accounts/acc1/workers/scripts/p-api",
      "GET /accounts/acc1/hyperdrive/configs?page=1&per_page=50",
    ]);
    await expect(cf.destroy({ resourceId: "p-files", layer: "storage" }, cred)).rejects.toThrow(/not empty.*run down again/);
  });
});

describe("cloudflare worker bundling", () => {
  const ok = (c: Call) => (c.url.endsWith("/workers/subdomain") ? { result: { subdomain: "junho" } } : { result: {} });

  it("uploads the bundle under a .js name and turns on nodejs_compat for node:* imports", async () => {
    const { fetch, calls } = fake(ok);
    const bundled: string[] = [];
    await createCloudflareAdapter({ fetch }).deploy(
      input("api", { layer: "backend", runtime: "node-edge", main: "./src/index.ts" }, {
        bundle: async (entry) => {
          bundled.push(entry);
          return { code: new TextEncoder().encode("export default {}"), nodeBuiltins: true };
        },
      }),
      cred,
    );
    expect(bundled).toEqual(["./src/index.ts"]);
    const form = calls.find((c) => c.method === "PUT")!.body as FormData;
    const metadata = JSON.parse(await (form.get("metadata") as Blob).text());
    expect(metadata).toMatchObject({ main_module: "index.js", compatibility_flags: ["nodejs_compat"] });
    expect(await (form.get("index.js") as Blob).text()).toBe("export default {}");
  });

  it("uploads the file as it is with bundle: false", async () => {
    const { fetch, calls } = fake(ok);
    let called = false;
    await createCloudflareAdapter({ fetch }).deploy(
      input("api", { layer: "backend", runtime: "node-edge", main: "./dist/index.js", bundle: false }, {
        bundle: async () => {
          called = true;
          return { code: new Uint8Array(), nodeBuiltins: false };
        },
      }),
      cred,
    );
    expect(called).toBe(false);
    const metadata = JSON.parse(await ((calls.find((c) => c.method === "PUT")!.body as FormData).get("metadata") as Blob).text());
    expect(metadata.compatibility_flags).toBeUndefined();
  });
});

describe("cloudflare hyperdrive", () => {
  const pgUrl = "postgresql://postgres.ref:p%40ss@aws-0-ap-northeast-2.pooler.supabase.com:5432/postgres";
  const api = (extra: Partial<DeployInput> = {}, spec: Record<string, unknown> = {}) =>
    input("api", { layer: "backend", runtime: "node-edge", main: "./dist/index.js", ...spec }, {
      env: { DATABASE_URL: pgUrl },
      secretEnvKeys: ["DATABASE_URL"],
      dependencies: [{ component: "pg", layer: "database", provider: "supabase", resourceId: "ref", outputs: {}, secrets: { url: pgUrl } }],
      ...extra,
    });
  const metadataOf = async (calls: Call[]) =>
    JSON.parse(await ((calls.find((c) => c.method === "PUT" && c.url.includes("/workers/scripts/"))!.body as FormData).get("metadata") as Blob).text());

  it("creates a config for an outside Postgres and binds it under the component name", async () => {
    const { fetch, calls } = fake((c) => {
      if (c.url.includes("/hyperdrive/configs?")) return { result: [{ id: "other", name: "p-apix--pg" }] };
      if (c.method === "POST" && c.url.endsWith("/hyperdrive/configs")) return { result: { id: "hd-1", name: "p-api--pg" } };
      if (c.url.endsWith("/workers/subdomain")) return { result: { subdomain: "junho" } };
      return { result: {} };
    }, true);
    const res = await createCloudflareAdapter({ fetch }).deploy(api(), cred);

    const create = calls.find((c) => c.method === "POST" && c.url.endsWith("/hyperdrive/configs"))!;
    expect(JSON.parse(create.body as string)).toEqual({
      name: "p-api--pg",
      origin: { scheme: "postgresql", host: "aws-0-ap-northeast-2.pooler.supabase.com", port: 5432, database: "postgres", user: "postgres.ref", password: "p@ss" },
    });
    expect((await metadataOf(calls)).bindings).toContainEqual({ type: "hyperdrive", name: "PG", id: "hd-1" });
    expect(res.outputs).toMatchObject({ hyperdrive_PG: "hd-1" });
    // another Worker's config with a similar name is left alone
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("replaces the origin of an existing config and removes configs for databases it no longer reads", async () => {
    const { fetch, calls } = fake((c) => {
      if (c.url.includes("/hyperdrive/configs?")) return { result: [{ id: "hd-1", name: "p-api--pg" }, { id: "hd-old", name: "p-api--legacy" }] };
      return { result: {} };
    }, true);
    await createCloudflareAdapter({ fetch }).deploy(api(), cred);
    const paths = calls.map((c) => `${c.method} ${c.url.replace(/^.*\/client\/v4/, "")}`);
    expect(paths).toContain("PUT /accounts/acc1/hyperdrive/configs/hd-1");
    expect(paths.indexOf("DELETE /accounts/acc1/hyperdrive/configs/hd-old")).toBeGreaterThan(paths.findIndex((p) => p.startsWith("PUT /accounts/acc1/workers/scripts/")));
    expect(paths).not.toContain("DELETE /accounts/acc1/hyperdrive/configs/hd-1");
  });

  it("keeps the plain connection string when the token cannot use Hyperdrive", async () => {
    const logs: string[] = [];
    const { fetch, calls } = fake((c) => (c.url.includes("/hyperdrive/") ? { status: 403, errors: [{ code: 10000, message: "Authentication error" }] } : { result: {} }), true);
    await createCloudflareAdapter({ fetch }).deploy(api({ log: (m) => logs.push(m) }), cred);
    const bindings = (await metadataOf(calls)).bindings;
    expect(bindings).toEqual([{ type: "secret_text", name: "DATABASE_URL", text: pgUrl }]);
    expect(logs.join("\n")).toMatch(/Hyperdrive skipped.*Hyperdrive Edit/);
  });

  it("does nothing with hyperdrive: false", async () => {
    const { fetch, calls } = fake(() => ({ result: {} }), true);
    await createCloudflareAdapter({ fetch }).deploy(api({}, { hyperdrive: false }), cred);
    expect(calls.some((c) => c.url.includes("/hyperdrive/"))).toBe(false);
  });

  it("deletes a Worker's configs with it", async () => {
    const { fetch, calls } = fake((c) => (c.url.includes("/hyperdrive/configs?") ? { result: [{ id: "hd-1", name: "p-api--pg" }] } : { result: {} }), true);
    await createCloudflareAdapter({ fetch }).destroy({ resourceId: "p-api", layer: "backend" }, cred);
    expect(calls.map((c) => c.method + " " + c.url.replace(/^.*\/client\/v4/, "")).at(-1)).toBe("DELETE /accounts/acc1/hyperdrive/configs/hd-1");
  });
});

describe("cloudflare queues", () => {
  const strip = (c: Call) => `${c.method} ${c.url.replace(/^.*\/client\/v4/, "")}`;
  const worker = (consumes: string[], deps: DeployInput["dependencies"]) =>
    input("api", { layer: "backend", runtime: "node-edge", main: "./dist/index.js", consumes }, { dependencies: deps });
  const jobs = { component: "jobs", layer: "queue" as const, provider: "cloudflare", resourceId: "q-jobs", outputs: { id: "q-jobs", name: "p-jobs", binding: "JOBS" } };

  it("creates a queue named after the component", async () => {
    const { fetch, calls } = fake(() => ({ result: { queue_id: "q-1", queue_name: "p-jobs" } }));
    const res = await createCloudflareAdapter({ fetch }).deploy(input("jobs", { layer: "queue" }), cred);
    expect(strip(calls[0]!)).toBe("POST /accounts/acc1/queues");
    expect(JSON.parse(calls[0]!.body as string)).toEqual({ queue_name: "p-jobs" });
    expect(res).toEqual({ resourceId: "q-1", outputs: { id: "q-1", name: "p-jobs", binding: "JOBS" }, secrets: {} });
  });

  it("binds a queue the Worker sends to, and attaches the Worker as consumer after the upload", async () => {
    const logs: string[] = [];
    const { fetch, calls } = fake(
      (c) => {
        if (c.url.endsWith("/workers/subdomain")) return { result: { subdomain: "junho" } };
        if (c.method === "GET" && c.url.includes("/queues?")) return { result: [{ queue_id: "q-jobs", queue_name: "p-jobs", consumers: [] }] };
        return { result: {} };
      },
      false,
      true,
    );
    const i = worker(["jobs", "jobs"], [jobs]);
    await createCloudflareAdapter({ fetch }).deploy({ ...i, log: (m) => logs.push(m) }, cred);

    const upload = calls.findIndex((c) => c.method === "PUT" && c.url.endsWith("/scripts/p-api"));
    const metadata = JSON.parse(await ((calls[upload]!.body as FormData).get("metadata") as Blob).text());
    expect(metadata.bindings).toEqual([{ type: "queue", name: "JOBS", queue_name: "p-jobs" }]);
    const attach = calls.findIndex((c) => strip(c) === "POST /accounts/acc1/queues/q-jobs/consumers");
    expect(attach).toBeGreaterThan(upload);
    expect(JSON.parse(calls[attach]!.body as string)).toEqual({ script_name: "p-api", type: "worker" });
    expect(logs).toContain("p-api consumes queue p-jobs");
    // Listed twice, attached once.
    expect(calls.filter((c) => c.method === "POST" && c.url.includes("/consumers"))).toHaveLength(1);
  });

  it("leaves an existing consumer alone and detaches the Worker from queues it stopped consuming", async () => {
    const { fetch, calls } = fake(
      (c) => {
        if (c.url.endsWith("/workers/subdomain")) return { result: { subdomain: "junho" } };
        if (c.method === "GET" && c.url.includes("/queues?"))
          return {
            result: [
              { queue_id: "q-jobs", queue_name: "p-jobs", consumers: [{ consumer_id: "c-1", script_name: "p-api", type: "worker" }] },
              { queue_id: "q-old", queue_name: "p-old", consumers: [{ consumer_id: "c-2", script_name: "p-api", type: "worker" }] },
              { queue_id: "q-other", queue_name: "x", consumers: [{ consumer_id: "c-3", script_name: "someone-else", type: "worker" }] },
            ],
          };
        return { result: {} };
      },
      false,
      true,
    );
    await createCloudflareAdapter({ fetch }).deploy(worker(["jobs"], [jobs]), cred);
    expect(calls.filter((c) => c.url.includes("/consumers")).map(strip)).toEqual(["DELETE /accounts/acc1/queues/q-old/consumers/c-2"]);
  });

  it("a producer-only Worker gets the binding and no consumer", async () => {
    const { fetch, calls } = fake((c) => (c.url.endsWith("/workers/subdomain") ? { result: { subdomain: "junho" } } : { result: {} }));
    await createCloudflareAdapter({ fetch }).deploy(worker([], [jobs]), cred);
    expect(calls.some((c) => c.method === "POST" && c.url.includes("/consumers"))).toBe(false);
  });

  it("explains a queue that already has another consumer", async () => {
    const { fetch } = fake(
      (c) => {
        if (c.url.endsWith("/workers/subdomain")) return { result: { subdomain: "junho" } };
        if (c.method === "GET" && c.url.includes("/queues?"))
          return { result: [{ queue_id: "q-jobs", queue_name: "p-jobs", consumers: [{ consumer_id: "c-9", script_name: "legacy", type: "worker" }] }] };
        if (c.method === "POST" && c.url.includes("/consumers")) return { status: 400, errors: [{ code: 11004, message: "queue already has a consumer" }] };
        return { result: {} };
      },
      false,
      true,
    );
    await expect(createCloudflareAdapter({ fetch }).deploy(worker(["jobs"], [jobs]), cred)).rejects.toThrow(/p-api consume p-jobs.*already has a consumer: legacy/);
  });

  it("refuses to consume a queue that is not on Cloudflare", async () => {
    const { fetch } = fake(() => ({ result: {} }));
    await expect(createCloudflareAdapter({ fetch }).deploy(worker(["jobs"], [{ ...jobs, provider: "elsewhere" }]), cred)).rejects.toThrow(/only consume Cloudflare Queues/);
  });

  it("deletes a queue, and detaches a Worker from its queues before deleting it", async () => {
    const { fetch, calls } = fake(
      (c) =>
        c.method === "GET" && c.url.includes("/queues?")
          ? { result: [{ queue_id: "q-jobs", queue_name: "p-jobs", consumers: [{ consumer_id: "c-1", script_name: "p-api", type: "worker" }] }] }
          : { result: {} },
      false,
      true,
    );
    const cf = createCloudflareAdapter({ fetch });
    await cf.destroy({ resourceId: "p-api", layer: "backend" }, cred);
    await cf.destroy({ resourceId: "q-jobs", layer: "queue" }, cred);
    expect(calls.map(strip).filter((c) => !c.includes("hyperdrive"))).toEqual([
      "GET /accounts/acc1/queues?page=1&per_page=100",
      "DELETE /accounts/acc1/queues/q-jobs/consumers/c-1",
      "GET /accounts/acc1/workers/domains?service=p-api",
      "GET /accounts/acc1/workers/durable_objects/namespaces?page=1&per_page=1000",
      "DELETE /accounts/acc1/workers/scripts/p-api",
      "DELETE /accounts/acc1/queues/q-jobs",
    ]);
  });

  it("deletes a Worker even when the token cannot read queues", async () => {
    const { fetch, calls } = fake((c) => (c.url.includes("/queues?") ? { status: 403, errors: [{ code: 10000, message: "Authentication error" }] } : { result: {} }), false, true);
    await createCloudflareAdapter({ fetch }).destroy({ resourceId: "p-api", layer: "backend" }, cred);
    expect(calls.map(strip)).toContain("DELETE /accounts/acc1/workers/scripts/p-api");
  });
});

describe("parsePostgresUrl", () => {
  it("reads the origin and refuses what Hyperdrive cannot take", () => {
    expect(parsePostgresUrl("postgres://u:pw@[2600::1]/db")).toEqual({ scheme: "postgres", host: "2600::1", port: 5432, database: "db", user: "u", password: "pw" });
    expect(parsePostgresUrl("mysql://u:pw@h/db")).toBeNull();
    expect(parsePostgresUrl("postgres://u@h/db")).toBeNull();
    expect(parsePostgresUrl("not a url")).toBeNull();
  });
});

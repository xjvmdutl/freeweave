import { stackSchema, type DeployInput, type FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createCloudflareAdapter } from "./adapter.js";
import { nextMigrationTag } from "./durable-objects.js";

type Call = { method: string; url: string; body?: unknown };
type Namespace = { id: string; class: string; script: string; use_sqlite?: boolean };

/** A Cloudflare account that remembers the Durable Object classes and migration tag of each script. */
function account(opts: { namespaces?: Namespace[]; tags?: Record<string, string>; upload?: (metadata: Record<string, unknown>) => { status: number; errors: unknown[] } | void } = {}) {
  const namespaces = [...(opts.namespaces ?? [])];
  const tags = { ...(opts.tags ?? {}) };
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ method: init.method, url, body: init.body });
    const path = url.replace(/^.*\/client\/v4/, "");
    const reply = (result: unknown, status = 200, errors: unknown[] = []) => ({
      ok: status < 400,
      status,
      json: async () => ({ success: status < 400, errors, result }),
    });
    if (init.method === "GET" && path.startsWith("/accounts/acc1/workers/durable_objects/namespaces?")) return reply(namespaces);
    if (init.method === "GET" && path === "/accounts/acc1/workers/scripts") {
      return reply(Object.entries(tags).map(([id, migration_tag]) => ({ id, migration_tag })));
    }
    if (init.method === "GET" && /\/(queues|hyperdrive\/configs)\?/.test(path)) return reply([]);
    if (path.endsWith("/workers/subdomain")) return reply({ subdomain: "junho" });
    const script = path.match(/^\/accounts\/acc1\/workers\/scripts\/([^/?]+)$/)?.[1];
    if (init.method === "PUT" && script) {
      const metadata = JSON.parse(await ((init.body as FormData).get("metadata") as Blob).text());
      const refused = opts.upload?.(metadata);
      if (refused) return reply(null, refused.status, refused.errors);
      const m = metadata.migrations;
      if (m) {
        if ((m.old_tag ?? undefined) !== tags[script]) return reply(null, 400, [{ code: 10079, message: "migration tag precondition failed" }]);
        tags[script] = m.new_tag;
        for (const c of m.new_sqlite_classes) namespaces.push({ id: `ns-${c}`, class: c, script, use_sqlite: true });
      }
      return reply({});
    }
    return reply({});
  };
  return { fetch, calls, namespaces, tags };
}

const cred = { provider: "cloudflare", token: "t", accountId: "acc1" };

function input(spec: Record<string, unknown>, extra: Partial<DeployInput> = {}): DeployInput {
  const stack = stackSchema.parse({ project: "p", usage: "commercial", components: { chat: { layer: "backend", runtime: "node-edge", main: "./dist/index.js", ...spec } } });
  return {
    project: "p",
    component: "chat",
    spec: stack.components.chat!,
    resourceName: "p-chat",
    env: {},
    secretEnvKeys: [],
    dependencies: [],
    baseDir: "/tmp",
    readFile: async () => new TextEncoder().encode("export class ChatRoom {}\nexport default { fetch() {} }"),
    listFiles: async () => [],
    log: () => {},
    ...extra,
  };
}

async function uploads(calls: Call[]) {
  const puts = calls.filter((c) => c.method === "PUT" && /\/workers\/scripts\/p-chat$/.test(c.url));
  return Promise.all(puts.map(async (c) => JSON.parse(await ((c.body as FormData).get("metadata") as Blob).text())));
}

const room = [{ binding: "CHAT_ROOM", className: "ChatRoom" }];

describe("cloudflare durable objects", () => {
  it("creates the classes with a new_sqlite_classes migration on the first deploy", async () => {
    const cf = account();
    const logs: string[] = [];
    await createCloudflareAdapter({ fetch: cf.fetch }).deploy(input({ durableObjects: room }, { log: (m) => logs.push(m) }), cred);
    const [metadata] = await uploads(cf.calls);
    expect(metadata.bindings).toContainEqual({ type: "durable_object_namespace", name: "CHAT_ROOM", class_name: "ChatRoom" });
    expect(metadata.migrations).toEqual({ new_tag: "freeweave-1", new_sqlite_classes: ["ChatRoom"] });
    expect(logs.join("\n")).toMatch(/Durable Objects created: ChatRoom \(SQLite, migration freeweave-1\)/);
    expect(cf.tags["p-chat"]).toBe("freeweave-1");
  });

  it("sends no migration on a redeploy, and keeps the binding", async () => {
    const cf = account();
    const adapter = createCloudflareAdapter({ fetch: cf.fetch });
    await adapter.deploy(input({ durableObjects: room }), cred);
    await adapter.deploy(input({ durableObjects: room }), cred);
    const [, second] = await uploads(cf.calls);
    expect(second.migrations).toBeUndefined();
    expect(second.bindings).toContainEqual({ type: "durable_object_namespace", name: "CHAT_ROOM", class_name: "ChatRoom" });
  });

  it("migrates only the class that is new, from the script's current tag", async () => {
    const cf = account({ namespaces: [{ id: "ns-1", class: "ChatRoom", script: "p-chat", use_sqlite: true }], tags: { "p-chat": "freeweave-3" } });
    await createCloudflareAdapter({ fetch: cf.fetch }).deploy(
      input({ durableObjects: [...room, { binding: "PRESENCE", className: "Presence" }] }),
      cred,
    );
    const [metadata] = await uploads(cf.calls);
    expect(metadata.migrations).toEqual({ old_tag: "freeweave-3", new_tag: "freeweave-4", new_sqlite_classes: ["Presence"] });
    expect(metadata.bindings.filter((b: { type: string }) => b.type === "durable_object_namespace")).toHaveLength(2);
  });

  it("continues from a tag wrangler set", async () => {
    const cf = account({ tags: { "p-chat": "v1" } });
    await createCloudflareAdapter({ fetch: cf.fetch }).deploy(input({ durableObjects: room }), cred);
    const [metadata] = await uploads(cf.calls);
    expect(metadata.migrations).toEqual({ old_tag: "v1", new_tag: "freeweave-1", new_sqlite_classes: ["ChatRoom"] });
  });

  it("never deletes a class that left the spec", async () => {
    const cf = account({ namespaces: [{ id: "ns-1", class: "ChatRoom", script: "p-chat", use_sqlite: true }], tags: { "p-chat": "freeweave-1" } });
    const logs: string[] = [];
    await createCloudflareAdapter({ fetch: cf.fetch }).deploy(input({}, { log: (m) => logs.push(m) }), cred);
    await createCloudflareAdapter({ fetch: cf.fetch }).deploy(
      input({ durableObjects: [{ binding: "LOBBY", className: "Lobby" }] }, { log: (m) => logs.push(m) }),
      cred,
    );
    const [first, second] = await uploads(cf.calls);
    expect(first.migrations).toBeUndefined();
    expect(second.migrations).toEqual({ old_tag: "freeweave-1", new_tag: "freeweave-2", new_sqlite_classes: ["Lobby"] });
    expect(JSON.stringify(second.migrations)).not.toMatch(/deleted/);
    expect(logs.join("\n")).toMatch(/ChatRoom is no longer in durableObjects; its data is kept/);
  });

  it("doesn't read Durable Objects for a Worker without any", async () => {
    const cf = account();
    await createCloudflareAdapter({ fetch: cf.fetch }).deploy(input({}), cred);
    expect(cf.calls.some((c) => c.url.includes("durable_objects") || c.url.endsWith("/workers/scripts"))).toBe(false);
  });

  it("explains a refusal for the account's plan", async () => {
    const cf = account({
      upload: () => ({
        status: 400,
        errors: [{ code: 10097, message: "In order to use Durable Objects with a free plan, you must create a namespace using a `new_sqlite_classes` migration." }],
      }),
    });
    await expect(createCloudflareAdapter({ fetch: cf.fetch }).deploy(input({ durableObjects: room }), cred)).rejects.toThrow(
      /refused the Durable Objects of chat.*Workers Free plan only allows SQLite-backed classes/s,
    );
  });

  it("explains a class the module doesn't export", async () => {
    const cf = account({ upload: () => ({ status: 400, errors: [{ code: 10061, message: "Durable Object class ChatRoom is not exported by the script" }] }) });
    await expect(createCloudflareAdapter({ fetch: cf.fetch }).deploy(input({ durableObjects: room }), cred)).rejects.toThrow(
      /exports every class in durableObjects/,
    );
  });

  it("refuses a binding that clashes with an env variable", async () => {
    const cf = account();
    await expect(
      createCloudflareAdapter({ fetch: cf.fetch }).deploy(input({ durableObjects: room }, { env: { CHAT_ROOM: "x" } }), cred),
    ).rejects.toThrow(/CHAT_ROOM clashes/);
    expect(cf.calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("deletes a Worker with classes with force, and one without as before", async () => {
    const cf = account({ namespaces: [{ id: "ns-1", class: "ChatRoom", script: "p-chat" }] });
    const adapter = createCloudflareAdapter({ fetch: cf.fetch });
    await adapter.destroy({ resourceId: "p-chat", layer: "backend" }, cred);
    await adapter.destroy({ resourceId: "p-api", layer: "backend" }, cred);
    const deletes = cf.calls.filter((c) => c.method === "DELETE").map((c) => c.url.replace(/^.*\/client\/v4/, ""));
    expect(deletes).toEqual(["/accounts/acc1/workers/scripts/p-chat?force=true", "/accounts/acc1/workers/scripts/p-api"]);
  });

  it("numbers its migration tags", () => {
    expect(nextMigrationTag(undefined)).toBe("freeweave-1");
    expect(nextMigrationTag("freeweave-9")).toBe("freeweave-10");
    expect(nextMigrationTag("v3")).toBe("freeweave-1");
  });
});

describe("durableObjects in stack.yaml", () => {
  const parse = (durableObjects: unknown) =>
    stackSchema.safeParse({ project: "p", usage: "personal", components: { chat: { layer: "backend", runtime: "node-edge", durableObjects } } });

  it("defaults to none and refuses duplicates or names that aren't JavaScript", () => {
    expect(parse(undefined).success).toBe(true);
    expect(parse([...room, { binding: "CHAT_ROOM", className: "Other" }]).success).toBe(false);
    expect(parse([...room, { binding: "OTHER", className: "ChatRoom" }]).success).toBe(false);
    expect(parse([{ binding: "chat-room", className: "ChatRoom" }]).success).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { createCloudflareAdapter } from "./adapter.js";
import type { FetchLike } from "./api.js";
import { covers } from "./domains.js";

type Call = { method: string; path: string; body?: unknown };
type Reply = { status?: number; result?: unknown; errors?: unknown[] };

function fake(handler: (c: Call) => Reply | undefined) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call = { method: init.method, path: url.replace(/^.*\/client\/v4/, ""), body: init.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);
    const r = handler(call) ?? { status: 404, errors: [{ code: 7003, message: `no route for ${call.method} ${call.path}` }] };
    const status = r.status ?? 200;
    return { ok: status < 400, status, json: async () => ({ success: status < 400, errors: r.errors ?? [], result: r.result }) };
  };
  return { fetch, calls };
}

const cred = { provider: "cloudflare", token: "tok_secret", accountId: "acc1" };
const worker = { resourceId: "p-api", layer: "backend" as const, outputs: { url: "https://p-api.fw.workers.dev" } };
const zone = { id: "z1", name: "example.com", status: "active", name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"] };
const denied = { status: 403, errors: [{ code: 10000, message: "Authentication error" }] };

/** A zone example.com on the account; `domains` are the Worker domains already attached; `packs` the certificate packs. */
const routes =
  (opts: { domains?: unknown[]; packs?: Reply; zone?: unknown } = {}) =>
  (c: Call): Reply | undefined => {
    if (c.method === "GET" && c.path.startsWith("/zones?name=example.com&")) return { result: [opts.zone ?? zone] };
    if (c.method === "GET" && c.path.startsWith("/zones?name=")) return { result: [] };
    if (c.method === "GET" && c.path.startsWith("/accounts/acc1/workers/domains?")) return { result: opts.domains ?? [] };
    if (c.method === "PUT" && c.path === "/accounts/acc1/workers/domains") return { result: { id: "d1", ...(c.body as object) } };
    if (c.method === "GET" && c.path === "/zones/z1/ssl/certificate_packs?status=all") return opts.packs ?? { result: [] };
    return undefined;
  };

describe("cloudflare custom domains", () => {
  it("finds the zone, attaches the Worker and waits for the certificate", async () => {
    const { fetch, calls } = fake(routes({ packs: { result: [{ id: "c1", hosts: ["api.example.com"], status: "pending_validation" }] } }));
    const status = await createCloudflareAdapter({ fetch }).domain!(worker, "api.example.com", cred);
    expect(status).toEqual({ hostname: "api.example.com", status: "pending", records: [], detail: "Cloudflare is issuing the certificate (pending validation)" });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /zones?name=api.example.com&account.id=acc1",
      "GET /zones?name=example.com&account.id=acc1",
      "GET /accounts/acc1/workers/domains?hostname=api.example.com",
      "PUT /accounts/acc1/workers/domains",
      "GET /zones/z1/ssl/certificate_packs?status=all",
    ]);
    expect(calls[3]!.body).toEqual({ hostname: "api.example.com", service: "p-api", zone_id: "z1", environment: "production" });
  });

  it("is active once a certificate covers the hostname, and doesn't attach twice", async () => {
    const { fetch, calls } = fake(
      routes({
        domains: [{ id: "d1", hostname: "api.example.com", service: "p-api" }],
        packs: { result: [{ id: "u", hosts: ["example.com", "*.example.com"], status: "active" }] },
      }),
    );
    const status = await createCloudflareAdapter({ fetch }).domain!(worker, "api.example.com", cred);
    expect(status).toMatchObject({ status: "active", records: [] });
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("asks for the nameservers while the zone isn't active yet", async () => {
    const { fetch, calls } = fake(routes({ zone: { ...zone, status: "pending" } }));
    const status = await createCloudflareAdapter({ fetch }).domain!(worker, "example.com", cred);
    expect(status).toEqual({
      hostname: "example.com",
      status: "pending",
      records: [
        { type: "NS", name: "example.com", value: "ada.ns.cloudflare.com" },
        { type: "NS", name: "example.com", value: "bob.ns.cloudflare.com" },
      ],
      detail: "the example.com zone is pending on Cloudflare: set these nameservers at your registrar",
    });
    expect(calls.some((c) => c.path.includes("/workers/domains"))).toBe(false);
  });

  it("explains a hostname whose zone isn't on the account, and one taken by another Worker", async () => {
    const none = fake((c) => (c.path.startsWith("/zones?") ? { result: [] } : undefined));
    await expect(createCloudflareAdapter({ fetch: none.fetch }).domain!(worker, "app.other.dev", cred)).rejects.toThrow(
      /app\.other\.dev is not in a zone on this Cloudflare account/,
    );
    const taken = fake(routes({ domains: [{ id: "d9", hostname: "api.example.com", service: "someone-else" }] }));
    await expect(createCloudflareAdapter({ fetch: taken.fetch }).domain!(worker, "api.example.com", cred)).rejects.toThrow(
      /already the custom domain of the Worker someone-else/,
    );
    expect(taken.calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("names the permission it lacks, without the token", async () => {
    const { fetch } = fake((c) => (c.path.startsWith("/zones?") ? denied : undefined));
    const err = await createCloudflareAdapter({ fetch }).domain!(worker, "api.example.com", cred).catch((e: Error) => e);
    expect(String(err)).toMatch(/Zone: Read/);
    expect(String(err)).not.toMatch(/tok_secret/);
  });

  it("reports an attached domain as active when the token can't read certificates, and says so", async () => {
    const { fetch } = fake(routes({ packs: denied }));
    const status = await createCloudflareAdapter({ fetch }).domain!(worker, "api.example.com", cred);
    expect(status.status).toBe("active");
    expect(status.detail).toMatch(/SSL and Certificates: Read/);
  });

  it("detaches a Worker's domains before deleting it", async () => {
    const { fetch, calls } = fake((c) =>
      c.method === "GET" && c.path.startsWith("/accounts/acc1/workers/domains?")
        ? { result: [{ id: "d1", hostname: "api.example.com", service: "p-api" }] }
        : { result: [] },
    );
    await createCloudflareAdapter({ fetch }).destroy({ resourceId: "p-api", layer: "backend" }, cred);
    const order = calls.map((c) => `${c.method} ${c.path}`);
    expect(order).toContain("GET /accounts/acc1/workers/domains?service=p-api");
    expect(order.indexOf("DELETE /accounts/acc1/workers/domains/d1")).toBeLessThan(order.indexOf("DELETE /accounts/acc1/workers/scripts/p-api"));
  });
});

describe("covers", () => {
  it("matches exact hosts and one-level wildcards", () => {
    expect(covers(["example.com", "*.example.com"], "api.example.com")).toBe(true);
    expect(covers(["example.com", "*.example.com"], "a.b.example.com")).toBe(false);
    expect(covers(["a.b.example.com"], "a.b.example.com")).toBe(true);
  });
});

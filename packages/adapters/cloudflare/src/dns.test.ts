import { describe, expect, it } from "vitest";
import type { Credential, FetchLike } from "@freeweave/core";
import { API_BASE, CloudflareClient } from "./api.js";
import { createCloudflareDnsManager } from "./dns.js";

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

function fakeClient(
  handler: (call: Call) => { status?: number; body: unknown },
) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const path = url.replace(API_BASE, "");
    const call: Call = {
      method: init.method,
      path,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const res = handler(call);
    const status = res.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => res.body };
  };
  const dns = createCloudflareDnsManager((c) => new CloudflareClient(c.token, fetch));
  return { dns, calls };
}

const cred: Credential = { provider: "cloudflare", token: "cf-tok", accountId: "acc-1" };

describe("Cloudflare DNS zone manager", () => {
  it("finds the active zone matching a subdomain hostname", async () => {
    const { dns } = fakeClient((c) => {
      if (c.path.startsWith("/zones?name=app.example.com")) return { body: { success: true, result: [] } };
      if (c.path.startsWith("/zones?name=example.com")) {
        return { body: { success: true, result: [{ id: "z1", name: "example.com", status: "active" }] } };
      }
      return { status: 404, body: { success: false } };
    });
    expect(await dns.findZone("app.example.com", cred)).toEqual({ id: "z1", name: "example.com", active: true });
  });

  it("creates a DNS-only (unproxied) CNAME, skips unchanged, and updates in place with previous recorded", async () => {
    const store: { id: string; type: string; name: string; content: string; proxied?: boolean }[] = [];
    const { dns, calls } = fakeClient((c) => {
      if (c.method === "GET" && c.path.startsWith("/zones/z1/dns_records")) {
        return { body: { success: true, result: store } };
      }
      if (c.method === "POST" && c.path === "/zones/z1/dns_records") {
        const b = c.body as { type: string; name: string; content: string; proxied?: boolean };
        const rec = { id: `rec-${store.length + 1}`, ...b };
        store.push(rec);
        return { body: { success: true, result: rec } };
      }
      if (c.method === "PUT" && c.path.startsWith("/zones/z1/dns_records/")) {
        const id = c.path.split("/").pop()!;
        const b = c.body as { type: string; name: string; content: string; proxied?: boolean };
        const idx = store.findIndex((r) => r.id === id);
        store[idx] = { id, ...b };
        return { body: { success: true, result: store[idx] } };
      }
      return { status: 404, body: { success: false } };
    });

    const c1 = await dns.upsertRecord("z1", { type: "CNAME", name: "app.example.com", value: "cname.vercel-dns.com" }, { proxied: false }, cred);
    expect(c1).toMatchObject({ action: "create", recordId: "rec-1" });
    expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({ proxied: false, ttl: 1 });

    const c2 = await dns.upsertRecord("z1", { type: "CNAME", name: "app.example.com", value: "cname.vercel-dns.com" }, { proxied: false }, cred);
    expect(c2.action).toBe("unchanged");

    const c3 = await dns.upsertRecord("z1", { type: "CNAME", name: "app.example.com", value: "site.netlify.app" }, { proxied: false }, cred);
    expect(c3.action).toBe("update");
    expect(c3.previous?.[0]).toMatchObject({ id: "rec-1", type: "CNAME", value: "cname.vercel-dns.com", proxied: false });
  });

  it("keeps sibling TXT records intact and swaps conflicting A -> CNAME cleanly", async () => {
    const store: { id: string; type: string; name: string; content: string; proxied?: boolean }[] = [
      { id: "txt-spf", type: "TXT", name: "example.com", content: "v=spf1 include:spf.example ~all" },
      { id: "a-old", type: "A", name: "example.com", content: "216.24.57.1", proxied: false },
    ];
    const deleted: string[] = [];
    const { dns } = fakeClient((c) => {
      if (c.method === "GET" && c.path.startsWith("/zones/z1/dns_records")) {
        return { body: { success: true, result: store } };
      }
      if (c.method === "DELETE" && c.path.startsWith("/zones/z1/dns_records/")) {
        const id = c.path.split("/").pop()!;
        deleted.push(id);
        const idx = store.findIndex((r) => r.id === id);
        if (idx >= 0) store.splice(idx, 1);
        return { body: { success: true, result: { id } } };
      }
      if (c.method === "POST" && c.path === "/zones/z1/dns_records") {
        const b = c.body as { type: string; name: string; content: string; proxied?: boolean };
        const rec = { id: `rec-${store.length + 1}`, ...b };
        store.push(rec);
        return { body: { success: true, result: rec } };
      }
      return { status: 404, body: { success: false } };
    });

    // Adding a TXT verification record never touches existing SPF TXT record.
    const txt = await dns.upsertRecord("z1", { type: "TXT", name: "example.com", value: "vc-domain-verify=abc" }, {}, cred);
    expect(txt.action).toBe("create");
    expect(store.filter((r) => r.type === "TXT")).toHaveLength(2);

    // Replacing A with CNAME deletes only the conflicting A record, leaving TXT records intact.
    const sw = await dns.upsertRecord("z1", { type: "CNAME", name: "example.com", value: "cname.vercel-dns.com" }, { proxied: false }, cred);
    expect(sw.action).toBe("update");
    expect(sw.previous?.map((p) => p.id)).toEqual(["a-old"]);
    expect(deleted).toEqual(["a-old"]);
    expect(store.some((r) => r.id === "txt-spf")).toBe(true);
  });
});

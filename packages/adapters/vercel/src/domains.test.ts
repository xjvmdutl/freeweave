import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createVercelAdapter } from "./adapter.js";

type Call = { method: string; path: string; body?: unknown };
type Reply = { status: number; json: unknown };

function fake(handler: (c: Call) => Reply | undefined) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call = { method: init.method, path: url.replace("https://api.vercel.com", ""), body: init.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);
    const r = handler(call) ?? { status: 404, json: { error: { code: "not_found", message: "Not found" } } };
    return { ok: r.status < 400, status: r.status, json: async () => r.json };
  };
  return { fetch, calls };
}

const cred = { provider: "vercel", token: "vc_secret", accountId: "usr_1" };
const site = { resourceId: "prj_1", layer: "frontend" as const, outputs: { url: "https://p-web.vercel.app" } };
const DOMAIN = "/v9/projects/prj_1/domains/app.example.com";
const CONFIG = "/v6/domains/app.example.com/config";

describe("vercel custom domains", () => {
  it("adds the domain to the project and asks for the CNAME Vercel recommends", async () => {
    const { fetch, calls } = fake((c) => {
      if (c.method === "POST" && c.path === "/v10/projects/prj_1/domains") return { status: 200, json: { name: "app.example.com", apexName: "example.com", verified: true } };
      if (c.path === CONFIG) return { status: 200, json: { misconfigured: true, recommendedCNAME: [{ rank: 2, value: "cname.vercel-dns.com." }, { rank: 1, value: "abc123.vercel-dns-017.com." }] } };
      return undefined;
    });
    const status = await createVercelAdapter({ fetch }).domain!(site, "app.example.com", cred);
    expect(status).toEqual({
      hostname: "app.example.com",
      status: "pending",
      records: [{ type: "CNAME", name: "app.example.com", value: "abc123.vercel-dns-017.com" }],
      detail: "waiting for DNS to point at Vercel",
    });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${DOMAIN}`, "POST /v10/projects/prj_1/domains", `GET ${CONFIG}`]);
    expect(calls[1]!.body).toEqual({ name: "app.example.com" });
  });

  it("lists the TXT record for a domain it must verify, and an A record for an apex", async () => {
    const pending = { name: "example.com", apexName: "example.com", verified: false, verification: [{ type: "TXT", domain: "_vercel.example.com", value: "vc-domain-verify=example.com,abc", reason: "pending_domain_verification" }] };
    const { fetch, calls } = fake((c) => {
      if (c.method === "GET" && c.path === "/v9/projects/prj_1/domains/example.com") return { status: 200, json: pending };
      if (c.method === "POST" && c.path.endsWith("/verify")) return { status: 400, json: { error: { code: "missing_txt_record", message: "Domain is not verified" } } };
      if (c.path === "/v6/domains/example.com/config") return { status: 200, json: { misconfigured: true } };
      return undefined;
    });
    const status = await createVercelAdapter({ fetch }).domain!(site, "example.com", cred);
    expect(status).toEqual({
      hostname: "example.com",
      status: "pending",
      records: [
        { type: "A", name: "example.com", value: "76.76.21.21" },
        { type: "TXT", name: "_vercel.example.com", value: "vc-domain-verify=example.com,abc" },
      ],
      detail: "waiting for the TXT record that proves you own it",
    });
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST", "GET"]);
  });

  it("is active once verified and configured", async () => {
    const { fetch } = fake((c) => {
      if (c.path === DOMAIN) return { status: 200, json: { name: "app.example.com", apexName: "example.com", verified: true } };
      if (c.path === CONFIG) return { status: 200, json: { misconfigured: false } };
      return undefined;
    });
    expect(await createVercelAdapter({ fetch }).domain!(site, "app.example.com", cred)).toMatchObject({ status: "active" });
  });

  it("explains a domain another project holds, without the token", async () => {
    const { fetch } = fake((c) =>
      c.method === "POST" ? { status: 409, json: { error: { code: "domain_already_in_use", message: "Cannot add app.example.com since it's already in use by your account." } } } : undefined,
    );
    const err = await createVercelAdapter({ fetch }).domain!(site, "app.example.com", cred).catch((e: Error) => e);
    expect(String(err)).toMatch(/belongs to another Vercel project; remove it there first/);
    expect(String(err)).not.toMatch(/vc_secret/);
  });
});

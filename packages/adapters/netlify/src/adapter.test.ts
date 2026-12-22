import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createNetlifyAdapter } from "./adapter.js";

const fake = (status: number, json: unknown): FetchLike => async () => ({ ok: status < 400, status, json: async () => json });
const cred = { provider: "netlify", token: "nfp_secret" };

describe("netlify", () => {
  it("verify returns the Netlify user as the account", async () => {
    const adapter = createNetlifyAdapter({ fetch: fake(200, { id: "u1", email: "a@example.com", full_name: "Junho" }) });
    expect(await adapter.verify(cred)).toEqual({ provider: "netlify", accountId: "u1", label: "Junho" });
  });

  it("verify surfaces API errors without the token", async () => {
    const adapter = createNetlifyAdapter({ fetch: fake(401, { code: 401, message: "Access Denied" }) });
    const err = await adapter.verify(cred).catch((e: Error) => e);
    expect(String(err)).toMatch(/Netlify API error \(401\): Access Denied/);
    expect(String(err)).not.toMatch(/nfp_secret/);
  });

  it("does not claim usage tracking, and deletes the site on destroy", async () => {
    const calls: string[] = [];
    const adapter = createNetlifyAdapter({ fetch: async (url, init) => (calls.push(`${init.method} ${url}`), { ok: true, status: 204, json: async () => undefined }) });
    expect(adapter.implemented).toEqual({ verify: true, quota: false, deploy: ["frontend"] });
    await adapter.destroy!({ resourceId: "site-1", layer: "frontend" }, cred);
    expect(calls).toEqual(["DELETE https://api.netlify.com/api/v1/sites/site-1"]);
  });
});

describe("netlify discover", () => {
  it("lists sites as frontends", async () => {
    const adapter = createNetlifyAdapter({ fetch: fake(200, [{ id: "s1", name: "shop", ssl_url: "https://shop.netlify.app" }]) });
    const { resources } = await adapter.discover!(cred);
    expect(resources).toEqual([{ resourceId: "s1", name: "shop", layer: "frontend", outputs: { url: "https://shop.netlify.app", site: "shop" } }]);
  });
});

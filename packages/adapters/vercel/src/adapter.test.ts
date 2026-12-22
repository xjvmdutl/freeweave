import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createVercelAdapter } from "./adapter.js";

const fake = (status: number, json: unknown): FetchLike => async () => ({ ok: status < 400, status, json: async () => json });
const cred = { provider: "vercel", token: "vc_secret" };

describe("vercel", () => {
  it("verify returns the Vercel user as the account", async () => {
    const adapter = createVercelAdapter({ fetch: fake(200, { user: { id: "usr_1", username: "junho" } }) });
    expect(await adapter.verify(cred)).toEqual({ provider: "vercel", accountId: "usr_1", label: "junho" });
  });

  it("verify surfaces API errors without the token", async () => {
    const adapter = createVercelAdapter({ fetch: fake(403, { error: { code: "forbidden", message: "Not authorized" } }) });
    const err = await adapter.verify(cred).catch((e: Error) => e);
    expect(String(err)).toMatch(/Vercel API error \(403\): Not authorized/);
    expect(String(err)).not.toMatch(/vc_secret/);
  });

  it("does not claim usage tracking", () => {
    expect(createVercelAdapter().implemented).toEqual({ verify: true, quota: false, deploy: ["frontend"] });
  });
});

describe("vercel discover", () => {
  it("lists projects across pages with their production URL", async () => {
    const urls: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      urls.push(`${init.method} ${url}`);
      const json = url.includes("until=")
        ? { projects: [{ id: "prj_2", name: "docs" }], pagination: { next: null } }
        : { projects: [{ id: "prj_1", name: "web", framework: "nextjs", targets: { production: { alias: ["web-five.vercel.app", "example.com"] } } }], pagination: { next: 123 } };
      return { ok: true, status: 200, json: async () => json };
    };
    const { resources } = await createVercelAdapter({ fetch }).discover!(cred);
    expect(resources).toEqual([
      { resourceId: "prj_1", name: "web", layer: "frontend", outputs: { url: "https://web-five.vercel.app", project: "web" }, meta: { framework: "nextjs" } },
      { resourceId: "prj_2", name: "docs", layer: "frontend", outputs: { url: "https://docs.vercel.app", project: "docs" }, meta: {} },
    ]);
    expect(urls).toEqual(["GET https://api.vercel.com/v10/projects?limit=100", "GET https://api.vercel.com/v10/projects?limit=100&until=123"]);
  });
});

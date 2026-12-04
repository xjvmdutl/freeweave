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

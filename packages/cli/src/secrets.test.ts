import { describe, expect, it } from "vitest";
import { envVarFor, mask, MemoryStore, resolveToken } from "./secrets.js";

describe("resolveToken", () => {
  it("prefers the environment variable over the keychain", async () => {
    const store = new MemoryStore();
    await store.set("cloudflare", "from-keychain");
    expect(await resolveToken("cloudflare", store, { FREEWEAVE_CLOUDFLARE_TOKEN: "from-env" })).toEqual({
      token: "from-env",
      source: "env",
    });
    expect(await resolveToken("cloudflare", store, {})).toEqual({ token: "from-keychain", source: "keychain" });
    expect(await resolveToken("neon", store, {})).toBeNull();
  });

  it("builds env var names and masks tokens", () => {
    expect(envVarFor("cloudflare")).toBe("FREEWEAVE_CLOUDFLARE_TOKEN");
    expect(envVarFor("my-host")).toBe("FREEWEAVE_MY_HOST_TOKEN");
    expect(mask("abcdefghijkl")).toBe("abcd…");
    expect(mask("short")).toBe("****");
  });
});

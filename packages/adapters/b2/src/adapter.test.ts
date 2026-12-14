import type { ComponentSpec, DeployInput, FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { bucketNameFor, createB2Adapter, keyNameFor, parseB2Key, regionOf, REQUIRED_CAPABILITIES } from "./adapter.js";

type Route = (method: string, url: string, body: unknown) => { status?: number; json: unknown } | undefined;

const API = "https://api004.backblazeb2.com";

function fake(route: Route) {
  const calls: string[] = [];
  const bodies: Record<string, unknown> = {};
  const auths: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const short = url.replace("https://api.backblazeb2.com/b2api/v4", "AUTH").replace(`${API}/b2api/v4`, "");
    calls.push(`${init.method} ${short}`);
    auths.push(init.headers.Authorization!);
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    if (body !== undefined) bodies[short] = body;
    const r = route(init.method, short, body) ?? { status: 404, json: { status: 404, code: "not_found", message: `no route for ${short}` } };
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json };
  };
  return { fetch, calls, bodies, auths };
}

const cred = { provider: "b2", token: "0040abc:K004secret" };
const authorization = (capabilities: string[] = [...REQUIRED_CAPABILITIES, "readFiles"], buckets: unknown = null) => ({
  accountId: "acct1",
  authorizationToken: "4_tok",
  apiInfo: { storageApi: { apiUrl: API, s3ApiUrl: "https://s3.us-west-004.backblazeb2.com", allowed: { capabilities, buckets } } },
});
const storageSpec = { layer: "storage", expectedSizeGB: 1, env: {} } as ComponentSpec;

function deployInput(spec: ComponentSpec = storageSpec, logs: string[] = []): DeployInput {
  return {
    project: "shop",
    component: "files",
    spec,
    resourceName: "shop-files",
    env: {},
    secretEnvKeys: [],
    dependencies: [],
    regionHint: "ap-northeast",
    baseDir: ".",
    readFile: async () => new Uint8Array(),
    listFiles: async () => [],
    log: (m) => logs.push(m),
  };
}

describe("helpers", () => {
  it("parses KEY_ID:APPLICATION_KEY", () => {
    expect(parseB2Key(" 0040abc : K004secret ")).toEqual({ keyId: "0040abc", applicationKey: "K004secret" });
    expect(() => parseB2Key("K004secret")).toThrow(/KEY_ID:APPLICATION_KEY/);
    expect(() => parseB2Key(":x")).toThrow(/KEY_ID/);
  });

  it("builds valid, unique-looking bucket names", () => {
    expect(bucketNameFor("shop-files", "a1b2c3d4")).toBe("shop-files-a1b2c3d4");
    expect(bucketNameFor("B2-Shop_Files", "ff")).toBe("fw-b2-shop-files-ff");
    expect(bucketNameFor("x", "1")).toBe("freeweave-1");
    const long = bucketNameFor("a".repeat(80), "a1b2c3d4");
    expect(long.length).toBe(63);
    expect(long.endsWith("-a1b2c3d4")).toBe(true);
    expect(bucketNameFor("-".repeat(70), "zz")).toBe("freeweave-zz");
  });

  it("keeps key names to 100 letters, digits and hyphens", () => {
    expect(keyNameFor("shop-files-a1")).toBe("freeweave-shop-files-a1");
    expect(keyNameFor("x".repeat(200))).toHaveLength(100);
  });

  it("reads the region from the S3 endpoint", () => {
    expect(regionOf("https://s3.us-west-004.backblazeb2.com")).toBe("us-west-004");
    expect(regionOf("https://example.com")).toBeUndefined();
    expect(regionOf("https://s3.us-west-004.backblazeb2.com.evil.example")).toBeUndefined();
  });
});

describe("B2 adapter", () => {
  it("verifies the key with Basic auth and returns the account", async () => {
    const f = fake((m, u) => (u === "AUTH/b2_authorize_account" ? { json: authorization() } : undefined));
    const id = await createB2Adapter({ fetch: f.fetch }).verify(cred);
    expect(id).toEqual({ provider: "b2", accountId: "acct1", label: "B2 us-west-004" });
    expect(f.auths[0]).toBe(`Basic ${btoa("0040abc:K004secret")}`);
  });

  it("explains a rejected key", async () => {
    const f = fake(() => ({ status: 401, json: { status: 401, code: "unauthorized", message: "bad key" } }));
    await expect(createB2Adapter({ fetch: f.fetch }).verify(cred)).rejects.toThrow(/bad key.*KEY_ID:APPLICATION_KEY/);
  });

  it("refuses keys without the capabilities it needs, or limited to one bucket", async () => {
    const few = fake(() => ({ json: authorization(["listBuckets", "readFiles"]) }));
    await expect(createB2Adapter({ fetch: few.fetch }).verify(cred)).rejects.toThrow(/missing writeBuckets, deleteBuckets, listKeys, writeKeys, deleteKeys/);
    const one = fake(() => ({ json: authorization(undefined, [{ id: "b1", name: "x" }]) }));
    await expect(createB2Adapter({ fetch: one.fetch }).verify(cred)).rejects.toThrow(/restricted to a bucket/);
  });

  it("has no usage API", async () => {
    const a = createB2Adapter();
    expect(a.implemented.quota).toBe(false);
    await expect(a.quota(cred)).rejects.toThrow(/not implemented/);
  });

  it("creates a private bucket and a key scoped to it", async () => {
    const f = fake((m, u) => {
      if (u === "AUTH/b2_authorize_account") return { json: authorization() };
      if (u === "/b2_create_bucket") return { json: { bucketId: "bkt1", bucketName: "shop-files-a1b2c3d4", bucketType: "allPrivate" } };
      if (u === "/b2_create_key") return { json: { applicationKeyId: "004key", applicationKey: "K004bucketsecret", keyName: "x" } };
      return undefined;
    });
    const logs: string[] = [];
    const res = await createB2Adapter({ fetch: f.fetch, suffix: () => "a1b2c3d4" }).deploy(deployInput(storageSpec, logs), cred);
    expect(f.calls).toEqual(["GET AUTH/b2_authorize_account", "POST /b2_create_bucket", "POST /b2_create_key"]);
    expect(f.auths[1]).toBe("4_tok");
    expect(f.bodies["/b2_create_bucket"]).toEqual({ accountId: "acct1", bucketName: "shop-files-a1b2c3d4", bucketType: "allPrivate" });
    expect(f.bodies["/b2_create_key"]).toEqual({
      accountId: "acct1",
      capabilities: ["listBuckets", "listFiles", "readFiles", "writeFiles", "deleteFiles"],
      keyName: "freeweave-shop-files-a1b2c3d4",
      bucketIds: ["bkt1"],
    });
    expect(res).toEqual({
      resourceId: "bkt1/004key",
      outputs: { bucket: "shop-files-a1b2c3d4", endpoint: "https://s3.us-west-004.backblazeb2.com", region: "us-west-004", accessKeyId: "004key" },
      secrets: { secretAccessKey: "K004bucketsecret" },
    });
    expect(logs[0]).toMatch(/shop-files-a1b2c3d4 created \(us-west-004\)/);
  });

  it("deletes the new bucket when the key can't be made", async () => {
    const f = fake((m, u) => {
      if (u === "AUTH/b2_authorize_account") return { json: authorization() };
      if (u === "/b2_create_bucket") return { json: { bucketId: "bkt1", bucketName: "shop-files-zz" } };
      if (u === "/b2_create_key") return { status: 400, json: { status: 400, code: "bad_request", message: "nope" } };
      if (u === "/b2_delete_bucket") return { json: {} };
      return undefined;
    });
    await expect(createB2Adapter({ fetch: f.fetch, suffix: () => "zz" }).deploy(deployInput(), cred)).rejects.toThrow(/nope/);
    expect(f.calls.at(-1)).toBe("POST /b2_delete_bucket");
    expect(f.bodies["/b2_delete_bucket"]).toEqual({ accountId: "acct1", bucketId: "bkt1" });
  });

  it("only deploys storage", async () => {
    const spec = { layer: "database", engine: "postgres", env: {} } as unknown as ComponentSpec;
    await expect(createB2Adapter({ fetch: fake(() => undefined).fetch }).deploy(deployInput(spec), cred)).rejects.toThrow(/only provides storage/);
  });

  it("destroys the bucket, then its key", async () => {
    const f = fake((m, u) => (u === "AUTH/b2_authorize_account" ? { json: authorization() } : { json: {} }));
    await createB2Adapter({ fetch: f.fetch }).destroy({ resourceId: "bkt1/004key", layer: "storage" }, cred);
    expect(f.calls).toEqual(["GET AUTH/b2_authorize_account", "POST /b2_delete_bucket", "POST /b2_delete_key"]);
    expect(f.bodies["/b2_delete_key"]).toEqual({ applicationKeyId: "004key" });
  });

  it("keeps the key and explains when the bucket still has files", async () => {
    const f = fake((m, u) => {
      if (u === "AUTH/b2_authorize_account") return { json: authorization() };
      if (u === "/b2_delete_bucket") return { status: 400, json: { status: 400, code: "cannot_delete_non_empty_bucket", message: "Cannot delete non-empty bucket" } };
      return { json: {} };
    });
    await expect(createB2Adapter({ fetch: f.fetch }).destroy({ resourceId: "bkt1/004key", layer: "storage" }, cred)).rejects.toThrow(
      /still has files.*b2 rm --recursive --versions/,
    );
    expect(f.calls).not.toContain("POST /b2_delete_key");
  });

  it("treats an already deleted bucket or key as gone", async () => {
    const f = fake((m, u) => {
      if (u === "AUTH/b2_authorize_account") return { json: authorization() };
      if (u === "/b2_delete_bucket") return { status: 400, json: { status: 400, code: "bad_request", message: "Bucket bkt1 does not exist" } };
      if (u === "/b2_delete_key") return { status: 400, json: { status: 400, code: "bad_request", message: "applicationKeyId not found" } };
      return undefined;
    });
    await expect(createB2Adapter({ fetch: f.fetch }).destroy({ resourceId: "bkt1/004key", layer: "storage" }, cred)).resolves.toBeUndefined();
  });
});

describe("b2 setup", () => {
  it("asks for an all-bucket read and write key, which has the capabilities verify checks", () => {
    const steps = createB2Adapter().setup!({}).steps.join("\n");
    expect(steps).toContain("Bucket(s): All");
    expect(steps).toContain("Read and Write");
    for (const c of REQUIRED_CAPABILITIES) expect(steps).toContain(c);
  });
});

describe("b2 spend guard", () => {
  it("can bill a card on file; Caps & Alerts has no API, so the guard is left to the user with exact steps", () => {
    const adapter = createB2Adapter();
    expect(adapter.meta.spend).toMatchObject({ canCharge: true, guard: "Caps & Alerts at $0" });
    expect(adapter.meta.spend!.manualSteps!.join("\n")).toMatch(/storage, download bandwidth, Class B transactions and Class C transactions to \$0/);
    expect(adapter.spendGuard).toBeUndefined();
    expect(adapter.setupSpendGuard).toBeUndefined();
  });
});

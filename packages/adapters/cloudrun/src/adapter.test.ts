import { createVerify, generateKeyPairSync } from "node:crypto";
import { computeReadings, type DeployInput, type FetchLike, type ScheduledCall } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { cloudRunRegion, CPU, createCloudRunAdapter, MAX_IMAGE_BYTES, MEMORY, parseServiceName } from "./adapter.js";
import { meta } from "./meta.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = {
  type: "service_account",
  project_id: "trudy-prod",
  private_key_id: "kid1",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "deployer@trudy-prod.iam.gserviceaccount.com",
};
const cred = { provider: "cloudrun", token: JSON.stringify(KEY), accountId: "0123AB-CDEF45-678901" };

type Reply = { status?: number; json?: unknown } | undefined;
type Route = (method: string, url: string, body: unknown) => Reply;

interface Call {
  method: string;
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

/** Answers the token endpoint itself; everything else goes to `route`, which returns undefined for a 404. */
function fake(route: Route) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    let body: unknown = init.body;
    if (typeof init.body === "string" && init.headers["Content-Type"] === "application/json") body = JSON.parse(init.body);
    calls.push({ method: init.method, url, body, headers: init.headers });
    const r: Reply =
      url === "https://oauth2.googleapis.com/token"
        ? { json: { access_token: "ya29.token", expires_in: 3599 } }
        : (route(init.method, url, body) ?? { status: 404, json: { error: { code: 404, message: `no route for ${init.method} ${url}`, status: "NOT_FOUND" } } });
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json ?? {} };
  };
  const api = () => calls.filter((c) => !c.url.startsWith("https://oauth2"));
  const find = (method: string, part: string) => calls.filter((c) => c.method === method && c.url.includes(part));
  return { fetch, calls, api, find };
}

const noSleep = async () => {};
const now = () => new Date("2026-12-12T03:04:05Z");
const adapterWith = (fetch: FetchLike) => createCloudRunAdapter({ fetch, now, sleep: noSleep });

describe("cloudrun auth", () => {
  it("exchanges an RS256 JWT signed with the key for an access token, and caches it", async () => {
    const { fetch, calls } = fake((m, url) => (url.includes("billingInfo") ? { json: { billingAccountName: "billingAccounts/0123AB-CDEF45-678901", billingEnabled: true } } : undefined));
    const adapter = adapterWith(fetch);
    await adapter.verify(cred);
    await adapter.verify(cred);
    const tokenCalls = calls.filter((c) => c.url === "https://oauth2.googleapis.com/token");
    expect(tokenCalls).toHaveLength(1);
    const form = new URLSearchParams(tokenCalls[0]!.body as string);
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [h, c, s] = form.get("assertion")!.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT", kid: "kid1" });
    const claims = JSON.parse(Buffer.from(c!, "base64url").toString());
    expect(claims).toMatchObject({ iss: KEY.client_email, aud: "https://oauth2.googleapis.com/token", scope: "https://www.googleapis.com/auth/cloud-platform" });
    expect(claims.exp - claims.iat).toBe(3600);
    expect(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(s!, "base64url"))).toBe(true);
    expect(calls[1]!.headers.Authorization).toBe("Bearer ya29.token");
  });

  it("explains a token that is not a service-account key", async () => {
    const { fetch } = fake(() => undefined);
    await expect(adapterWith(fetch).verify({ provider: "cloudrun", token: "AIza-not-json" })).rejects.toThrow(/service-account JSON key/);
    await expect(adapterWith(fetch).verify({ provider: "cloudrun", token: '{"type":"service_account"}' })).rejects.toThrow(/not a service-account key/);
    await expect(adapterWith(fetch).verify({ provider: "cloudrun", token: '{"type":"authorized_user"}' })).rejects.toThrow(/impersonate-service-account/);
  });

  it("says the key was refused when Google rejects the JWT", async () => {
    const fetch: FetchLike = async () => ({ ok: false, status: 400, json: async () => ({ error: "invalid_grant", error_description: "Invalid JWT Signature." }) });
    await expect(adapterWith(fetch).verify(cred)).rejects.toThrow(/Invalid JWT Signature.*create a new JSON key/);
  });
});

describe("cloudrun verify", () => {
  it("returns the billing account, which the free tier is counted on", async () => {
    const { fetch, api } = fake((_m, url) =>
      url.endsWith("/v1/projects/trudy-prod/billingInfo") ? { json: { billingAccountName: "billingAccounts/0123AB-CDEF45-678901", billingEnabled: true } } : undefined,
    );
    expect(await adapterWith(fetch).verify(cred)).toEqual({
      provider: "cloudrun",
      accountId: "0123AB-CDEF45-678901",
      label: "trudy-prod (deployer@trudy-prod.iam.gserviceaccount.com)",
    });
    expect(api()[0]!.url).toBe("https://cloudbilling.googleapis.com/v1/projects/trudy-prod/billingInfo");
  });

  it("refuses a project without a billing account", async () => {
    const { fetch } = fake(() => ({ json: { billingAccountName: "", billingEnabled: false } }));
    await expect(adapterWith(fetch).verify(cred)).rejects.toThrow(/no billing account/);
  });

  it("tells how to enable a disabled API", async () => {
    const { fetch } = fake(() => ({
      status: 403,
      json: { error: { code: 403, message: "Cloud Billing API has not been used in project 123 before or it is disabled.", details: [{ reason: "SERVICE_DISABLED" }] } },
    }));
    await expect(adapterWith(fetch).verify(cred)).rejects.toThrow(/gcloud services enable cloudbilling.googleapis.com/);
  });
});

const SERVICE = "projects/trudy-prod/locations/us-west1/services/trudy-api";
const DIGEST = "sha256:" + "a".repeat(64);
const OLD = "sha256:" + "b".repeat(64);

function input(overrides: Partial<DeployInput> = {}, spec: Record<string, unknown> = {}, logs: string[] = []): DeployInput {
  const files: Record<string, string> = {
    "backend/Dockerfile": "FROM eclipse-temurin:21-jre\nCOPY . .\n",
    "backend/gradlew": "#!/bin/sh\n",
    "backend/src/Main.java": "class Main {}",
    "backend/.dockerignore": "build\n",
    "backend/build/libs/app.jar": "jar",
    "backend/.git/HEAD": "ref",
  };
  return {
    project: "trudy",
    component: "api",
    spec: { layer: "backend", runtime: "docker", path: "./backend", bundle: true, hyperdrive: true, consumes: [], durableObjects: [], ingress: "public", publicPaths: [], schedules: [], env: {}, ...spec } as DeployInput["spec"],
    resourceName: "trudy-api",
    env: { SPRING_PROFILES_ACTIVE: "prod", DB_PASSWORD: "s3cret", PORT: "9000" },
    secretEnvKeys: ["DB_PASSWORD"],
    dependencies: [],
    regionHint: "ap-northeast",
    baseDir: "/tmp",
    readFile: async (p) => {
      if (!(p in files)) throw new Error(`ENOENT ${p}`);
      return new TextEncoder().encode(files[p]);
    },
    listFiles: async (dir) =>
      Object.keys(files)
        .filter((f) => f.startsWith(`${dir}/`))
        .map((f) => f.slice(dir.length + 1)),
    log: (m) => logs.push(m),
    ...overrides,
  };
}

const tick: ScheduledCall = { cron: "*/5 * * * *", path: "/internal/scheduled/tick", method: "POST", timeZone: "Asia/Seoul", headers: { "X-Scheduler-Token": "tok" } };

/** batchGet's answer: every API asked for, ENABLED unless listed in `off`. */
function apiStates(url: string, off: string[]) {
  return new URL(url).searchParams.getAll("names").map((name) => ({ name, state: off.some((id) => name.endsWith(`/${id}`)) ? "DISABLED" : "ENABLED" }));
}

interface World {
  serviceExists?: boolean;
  jobs?: string[];
  imageBytes?: number;
  versions?: string[];
  iam?: unknown;
}

/** A project where APIs, the repository, the bucket and the runtime account already exist unless `fresh`. */
function world(w: World = {}, fresh = false) {
  let serviceCreated = w.serviceExists ?? false;
  return fake((method, url) => {
    if (url.includes(":batchEnable")) return { json: { name: "operations/acf.1", done: true } };
    if (url.includes("services:batchGet")) return { json: { services: apiStates(url, fresh ? ["run.googleapis.com"] : []) } };
    if (url.includes("cloudscheduler") && method === "GET") return { json: { jobs: (w.jobs ?? []).map((name) => ({ name })) } };
    if (url.includes("cloudscheduler")) return { json: {} };
    if (url.endsWith("/repositories/freeweave") && method === "GET") return fresh ? undefined : { json: {} };
    if (url.includes("/repositories?repositoryId=freeweave")) return { json: { name: "projects/trudy-prod/locations/us-west1/operations/ar1", done: true } };
    if (url.endsWith("/b/trudy-prod-freeweave-src") && method === "GET") return fresh ? undefined : { json: {} };
    if (url.startsWith("https://storage.googleapis.com/storage/v1/b?project=")) return { json: {} };
    if (url.includes("/serviceAccounts/freeweave-runtime@") && method === "GET") return fresh ? undefined : { json: {} };
    if (url.endsWith("/serviceAccounts") && method === "POST") return { json: {} };
    if (url.startsWith("https://storage.googleapis.com/upload/")) return { json: {} };
    if (url.includes("/o/source%2F") && method === "DELETE") return { json: {} };
    if (url.endsWith("/v1/projects/trudy-prod/builds") && method === "POST") return { json: { name: "operations/build/1", metadata: { build: { id: "b1" } } } };
    if (url.endsWith("/builds/b1"))
      return {
        json: {
          id: "b1",
          status: "SUCCESS",
          logUrl: "https://console.cloud.google.com/cloud-build/builds/b1",
          results: { images: [{ name: "us-west1-docker.pkg.dev/trudy-prod/freeweave/trudy-api:20261212030405", digest: DIGEST }] },
        },
      };
    if (url.includes("/dockerImages/")) return { json: { imageSizeBytes: String(w.imageBytes ?? 220 * 1024 * 1024) } };
    if (url.includes("/packages/trudy-api/versions?")) return { json: { versions: (w.versions ?? [DIGEST, OLD]).map((v) => ({ name: `projects/trudy-prod/locations/us-west1/repositories/freeweave/packages/trudy-api/versions/${v}` })) } };
    if (url.includes("/packages/trudy-api/versions/") && method === "DELETE") return { json: { name: "op", done: false } };
    if (url.endsWith(`${SERVICE}:getIamPolicy`)) return { json: w.iam ?? { etag: "BwX" } };
    if (url.endsWith(`${SERVICE}:setIamPolicy`)) return { json: {} };
    if (url.endsWith(`/v2/${SERVICE}`) && method === "GET") return serviceCreated ? { json: { name: SERVICE, uri: "https://trudy-api-abc-uw.a.run.app" } } : undefined;
    if (url.includes("/services?serviceId=trudy-api") && method === "POST") {
      serviceCreated = true;
      return { json: { name: "projects/trudy-prod/locations/us-west1/operations/op1", done: false } };
    }
    if (url.endsWith(`/v2/${SERVICE}`) && method === "PATCH") return { json: { name: "projects/trudy-prod/locations/us-west1/operations/op2", done: true } };
    if (url.endsWith("/operations/op1")) return { json: { name: "projects/trudy-prod/locations/us-west1/operations/op1", done: true } };
    return undefined;
  });
}

describe("cloudrun deploy", () => {
  it("creates the repository, bucket and runtime account in a fresh project, builds, and creates a free service", async () => {
    const logs: string[] = [];
    const f = world({}, true);
    const result = await adapterWith(f.fetch).deploy(input({ schedules: [tick] }, {}, logs), cred);

    expect(result).toEqual({
      resourceId: SERVICE,
      outputs: {
        url: "https://trudy-api-abc-uw.a.run.app",
        service: "trudy-api",
        region: "us-west1",
        image: `us-west1-docker.pkg.dev/trudy-prod/freeweave/trudy-api@${DIGEST}`,
      },
      secrets: {},
    });

    // Only the API that is off is enabled, so a key without Service Usage Admin works once the APIs are on.
    expect(f.find("POST", ":batchEnable")[0]!.body).toEqual({ serviceIds: ["run.googleapis.com"] });
    const repo = f.find("POST", "repositories?repositoryId=freeweave")[0]!;
    expect(repo.url).toContain("/projects/trudy-prod/locations/us-west1/");
    expect(repo.body).toMatchObject({ format: "DOCKER", cleanupPolicyDryRun: false });
    const bucket = f.find("POST", "storage/v1/b?project=")[0]!.body as Record<string, unknown>;
    expect(bucket).toMatchObject({ name: "trudy-prod-freeweave-src", location: "US-WEST1", softDeletePolicy: { retentionDurationSeconds: "0" } });
    expect(f.find("POST", "/serviceAccounts")[0]!.body).toMatchObject({ accountId: "freeweave-runtime" });

    const build = f.find("POST", "/projects/trudy-prod/builds")[0]!.body as Record<string, any>;
    expect(build.source.storageSource).toEqual({ bucket: "trudy-prod-freeweave-src", object: "source/trudy-api-20261212030405.tar.gz" });
    expect(build.steps[0].args).toEqual(["build", "--tag", "us-west1-docker.pkg.dev/trudy-prod/freeweave/trudy-api:20261212030405", "--file", "Dockerfile", "."]);
    expect(build.options).toEqual({ logging: "CLOUD_LOGGING_ONLY" });
    expect(build.options.machineType).toBeUndefined();
    expect(f.find("DELETE", "/o/source%2Ftrudy-api-20261212030405.tar.gz")).toHaveLength(1);

    const create = f.find("POST", "/services?serviceId=trudy-api")[0]!;
    expect(create.url).toBe("https://run.googleapis.com/v2/projects/trudy-prod/locations/us-west1/services?serviceId=trudy-api");
    const template = (create.body as Record<string, any>).template;
    expect(template.scaling).toEqual({ minInstanceCount: 0, maxInstanceCount: 1 });
    expect(template.serviceAccount).toBe("freeweave-runtime@trudy-prod.iam.gserviceaccount.com");
    expect(template.containers[0].resources).toEqual({ limits: { cpu: "1", memory: "1Gi" }, cpuIdle: true, startupCpuBoost: false });
    expect(template.containers[0].image).toBe(`us-west1-docker.pkg.dev/trudy-prod/freeweave/trudy-api@${DIGEST}`);
    expect(template.containers[0].env).toEqual([
      { name: "SPRING_PROFILES_ACTIVE", value: "prod" },
      { name: "DB_PASSWORD", value: "s3cret" },
    ]);

    expect(f.find("POST", ":setIamPolicy")[0]!.body).toEqual({ policy: { etag: "BwX", bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }] } });

    // Only the old image is deleted.
    const deletes = f.find("DELETE", "/packages/trudy-api/versions/");
    expect(deletes.map((d) => d.url)).toEqual([
      `https://artifactregistry.googleapis.com/v1/projects/trudy-prod/locations/us-west1/repositories/freeweave/packages/trudy-api/versions/${encodeURIComponent(OLD)}?force=true`,
    ]);

    const job = f.find("POST", "cloudscheduler")[0]!;
    expect(job.url).toBe("https://cloudscheduler.googleapis.com/v1/projects/trudy-prod/locations/us-west1/jobs");
    expect(job.body).toMatchObject({
      name: "projects/trudy-prod/locations/us-west1/jobs/trudy-api--1",
      schedule: "*/5 * * * *",
      timeZone: "Asia/Seoul",
      retryConfig: { retryCount: 0 },
      httpTarget: { uri: "https://trudy-api-abc-uw.a.run.app/internal/scheduled/tick", httpMethod: "POST", headers: { "X-Scheduler-Token": "tok" } },
    });
    expect(logs.join("\n")).not.toContain("tok");
    expect(logs.join("\n")).not.toContain("s3cret");
    expect(logs).toContain("PORT is set by Cloud Run (8080) and was left out of env");
  });

  it("updates an existing service, keeps its public binding and syncs its jobs", async () => {
    const prefix = "projects/trudy-prod/locations/us-west1/jobs/trudy-api--";
    const f = world({ serviceExists: true, jobs: [`${prefix}1`, `${prefix}2`], iam: { bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }] } });
    await adapterWith(f.fetch).deploy(input({ schedules: [tick] }), cred);
    expect(f.find("PATCH", `/v2/${SERVICE}`)).toHaveLength(1);
    expect(f.find("POST", "/services?serviceId")).toHaveLength(0);
    expect(f.find("POST", ":setIamPolicy")).toHaveLength(0);
    expect(f.find("PATCH", "cloudscheduler").map((c) => c.url)).toEqual([`https://cloudscheduler.googleapis.com/v1/${prefix}1`]);
    expect(f.find("DELETE", "cloudscheduler").map((c) => c.url)).toEqual([`https://cloudscheduler.googleapis.com/v1/${prefix}2`]);
    expect(f.find("POST", "repositories?repositoryId")).toHaveLength(0);
    expect(f.find("POST", ":batchEnable")).toHaveLength(0);
  });

  it("uploads a gzipped tar of the build context without .git and .dockerignore'd paths", async () => {
    const f = world();
    await adapterWith(f.fetch).deploy(input(), cred);
    const upload = f.find("POST", "storage.googleapis.com/upload/")[0]!;
    expect(upload.headers["Content-Type"]).toBe("application/gzip");
    const { gunzipSync } = await import("node:zlib");
    const tar = gunzipSync(upload.body as Uint8Array);
    const names: string[] = [];
    for (let off = 0; off < tar.length && tar[off] !== 0; ) {
      const name = tar.subarray(off, off + 100).toString().replace(/\0.*$/s, "");
      const size = parseInt(tar.subarray(off + 124, off + 136).toString(), 8);
      names.push(`${name} ${tar.subarray(off + 100, off + 107).toString()}`);
      off += 512 + Math.ceil(size / 512) * 512;
    }
    expect(names).toEqual([".dockerignore 0000644", "Dockerfile 0000644", "gradlew 0000755", "src/Main.java 0000644"]);
  });

  it("refuses more schedules than the three free jobs before building anything", async () => {
    const f = world();
    await expect(adapterWith(f.fetch).deploy(input({ schedules: [tick, tick, tick, tick] }), cred)).rejects.toThrow(/4 schedules.*3 free jobs/);
    expect(f.find("POST", "/builds")).toHaveLength(0);
  });

  it("refuses when other jobs in the project leave too few free ones", async () => {
    const f = world({ jobs: ["projects/trudy-prod/locations/us-west1/jobs/backup", "projects/trudy-prod/locations/us-west1/jobs/report"] });
    await expect(adapterWith(f.fetch).deploy(input({ schedules: [tick, tick] }), cred)).rejects.toThrow(/already has 2 in us-west1/);
    expect(f.find("POST", "/builds")).toHaveLength(0);
  });

  it("deletes an image too big for the free storage and leaves the service alone", async () => {
    const f = world({ serviceExists: true, imageBytes: MAX_IMAGE_BYTES + 1 });
    await expect(adapterWith(f.fetch).deploy(input(), cred)).rejects.toThrow(/0.5 GiB for free.*smaller base image/);
    expect(f.find("DELETE", "/versions/").map((c) => c.url)).toEqual([
      `https://artifactregistry.googleapis.com/v1/projects/trudy-prod/locations/us-west1/repositories/freeweave/packages/trudy-api/versions/${encodeURIComponent(DIGEST)}?force=true`,
    ]);
    expect(f.find("PATCH", "/v2/")).toHaveLength(0);
  });

  it("reports a failed build with its log link and still deletes the uploaded source", async () => {
    const base = world();
    const fetch: FetchLike = async (url, init) =>
      url.endsWith("/builds/b1") ? { ok: true, status: 200, json: async () => ({ id: "b1", status: "FAILURE", logUrl: "https://console.cloud.google.com/cloud-build/builds/b1" }) } : base.fetch(url, init);
    await expect(adapterWith(fetch).deploy(input(), cred)).rejects.toThrow(/Cloud Build failure\. Logs: https:\/\/console.cloud.google.com\/cloud-build\/builds\/b1/);
    expect(base.find("DELETE", "/o/source%2F")).toHaveLength(1);
  });

  it("refuses other runtimes and missing Dockerfiles", async () => {
    const f = world();
    await expect(adapterWith(f.fetch).deploy(input({}, { runtime: "node" }), cred)).rejects.toThrow(/runtime: docker/);
    await expect(adapterWith(f.fetch).deploy(input({}, { dockerfile: "./Dockerfile.prod" }), cred)).rejects.toThrow(/No backend\/Dockerfile.prod/);
  });

  it("deploys a prebuilt Docker image directly without Cloud Build or Artifact Registry", async () => {
    const logs: string[] = [];
    const f = world({}, true);
    const result = await adapterWith(f.fetch).deploy(input({ schedules: [tick] }, { path: undefined, image: "nginx:latest" }, logs), cred);
    expect(result).toEqual({
      resourceId: SERVICE,
      outputs: { url: "https://trudy-api-abc-uw.a.run.app", service: "trudy-api", region: "us-west1", image: "nginx:latest" },
      secrets: {},
    });
    expect(f.find("POST", "/builds")).toHaveLength(0);
    expect(f.find("POST", "repositories?repositoryId")).toHaveLength(0);
    expect(f.find("POST", "storage.googleapis.com/upload/")).toHaveLength(0);
    const create = f.find("POST", "/services?serviceId=trudy-api")[0]!;
    expect((create.body as Record<string, any>).template.containers[0].image).toBe("nginx:latest");
    expect(f.find("POST", "cloudscheduler")).toHaveLength(1);
    expect(logs).toContain("deploying prebuilt image nginx:latest");
  });
});

describe("cloudrun quota", () => {
  it("reads this month's usage from Cloud Monitoring, Cloud Build, Artifact Registry and Cloud Scheduler", async () => {
    const { fetch, find } = fake((_m, url) => {
      if (url.includes("timeSeries")) {
        const type = decodeURIComponent(new URL(url).searchParams.get("filter")!);
        const v = type.includes("billable_instance_time") ? { doubleValue: 3600.4 } : type.includes("request_count") ? { int64Value: "12345" } : { int64Value: String(512 * 1024 ** 2) };
        return { json: { timeSeries: [{ points: [{ value: v }] }] } };
      }
      if (url.includes("/builds?")) return { json: { builds: [{ startTime: "2026-12-10T00:00:00Z", finishTime: "2026-12-10T00:04:30Z" }, { startTime: "2026-12-11T00:00:00Z", finishTime: "2026-12-11T00:03:00Z" }] } };
      if (url.includes("/locations/us-west1/repositories")) return { json: { repositories: [{ sizeBytes: String(230 * 1024 ** 2) }] } };
      if (url.includes("/repositories")) return { json: {} };
      if (url.includes("us-west1/jobs")) return { json: { jobs: [{ name: "a" }] } };
      if (url.includes("cloudscheduler")) return { json: {} };
      return undefined;
    });
    const snap = await adapterWith(fetch).quota(cred);
    expect(snap.confidence).toBe("estimated");
    expect(snap.usages).toEqual([
      { key: "vcpuSeconds", used: 3600, limit: 180000, resetsAt: "2027-01-01T00:00:00.000Z" },
      { key: "gibSeconds", used: 3600, limit: 360000, resetsAt: "2027-01-01T00:00:00.000Z" },
      { key: "requests", used: 12345, limit: 2000000, resetsAt: "2027-01-01T00:00:00.000Z" },
      { key: "egressGB", used: 0.5, limit: 1, resetsAt: "2027-01-01T00:00:00.000Z" },
      { key: "buildMinutes", used: 8, limit: 2500, resetsAt: "2027-01-01T00:00:00.000Z" },
      { key: "artifactStorageMB", used: 230, limit: 512 },
      { key: "scheduledJobs", used: 1, limit: 3 },
    ]);
    expect(snap.warnings?.[0]).toMatch(/project trudy-prod only.*0123AB-CDEF45-678901/);
    const series = new URL(find("GET", "timeSeries")[0]!.url).searchParams;
    expect(series.get("interval.startTime")).toBe("2026-12-01T00:00:00.000Z");
    expect(series.get("aggregation.perSeriesAligner")).toBe("ALIGN_SUM");
  });

  it("gives watch its vCPU-seconds and GiB-seconds against the free tier, as the meta's free-tier behaviour names them", async () => {
    const { fetch } = fake((_m, url) => {
      if (url.includes("timeSeries")) {
        const type = decodeURIComponent(new URL(url).searchParams.get("filter")!);
        return { json: { timeSeries: [{ points: [{ value: type.includes("billable_instance_time") ? { doubleValue: 54_000 } : { int64Value: "0" } }] }] } };
      }
      return { json: {} };
    });
    const snap = await adapterWith(fetch).quota(cred);
    const readings = computeReadings({ cloudrun: snap }, [meta], new Date(snap.takenAt));
    expect(readings.map((r) => [r.key, r.unit, r.used, r.limit, r.confidence])).toEqual([
      ["vcpuSeconds", "vCPU-s", 54_000, 180_000, "estimated"],
      ["gibSeconds", "GiB-s", 54_000, 360_000, "estimated"],
    ]);
  });

  it("describes the service it deploys in its free-tier behaviour", () => {
    expect(meta.freeTier).toEqual([
      expect.objectContaining({ layers: ["backend"], idleStopMinutes: 15, appStartOnWake: true, cpuOnlyDuringRequests: true }),
    ]);
    const instance = meta.freeTier![0]!.instance!;
    expect([instance.vcpu, `${instance.memoryGiB}Gi`, instance.billed]).toEqual([Number(CPU), MEMORY, "requests"]);
    for (const key of Object.values(instance.quotaKeys)) expect(meta.quotas.some((q) => q.key === key)).toBe(true);
  });

  it("warns instead of failing when Monitoring is not readable", async () => {
    const { fetch } = fake((_m, url) => (url.includes("timeSeries") ? { status: 403, json: { error: { message: "Permission denied" } } } : { json: {} }));
    const snap = await adapterWith(fetch).quota(cred);
    expect(snap.usages.map((u) => u.key)).toEqual(["buildMinutes", "artifactStorageMB", "scheduledJobs"]);
    expect(snap.warnings?.join("\n")).toMatch(/Monitoring Viewer/);
  });
});

describe("cloudrun destroy and exists", () => {
  it("deletes the service, its jobs and its images", async () => {
    const prefix = "projects/trudy-prod/locations/us-west1/jobs/";
    const { fetch, find } = fake((method, url) => {
      if (url.includes("cloudscheduler") && method === "GET") return { json: { jobs: [{ name: `${prefix}trudy-api--1` }, { name: `${prefix}other` }] } };
      if (method === "DELETE" && url.endsWith(`/v2/${SERVICE}`)) return { json: { name: "projects/trudy-prod/locations/us-west1/operations/d1", done: true } };
      if (method === "DELETE") return { json: {} };
      return undefined;
    });
    await adapterWith(fetch).destroy({ resourceId: SERVICE, layer: "backend" }, cred);
    expect(find("DELETE", "").map((c) => c.url)).toEqual([
      `https://cloudscheduler.googleapis.com/v1/${prefix}trudy-api--1`,
      `https://run.googleapis.com/v2/${SERVICE}`,
      "https://artifactregistry.googleapis.com/v1/projects/trudy-prod/locations/us-west1/repositories/freeweave/packages/trudy-api",
    ]);
  });

  it("says a service is gone only on a 404", async () => {
    const gone = fake(() => undefined);
    expect(await adapterWith(gone.fetch).exists!({ resourceId: SERVICE, layer: "backend" }, cred)).toBe(false);
    const there = fake(() => ({ json: { name: SERVICE } }));
    expect(await adapterWith(there.fetch).exists!({ resourceId: SERVICE, layer: "backend" }, cred)).toBe(true);
    const denied = fake(() => ({ status: 403, json: { error: { message: "denied" } } }));
    await expect(adapterWith(denied.fetch).exists!({ resourceId: SERVICE, layer: "backend" }, cred)).rejects.toThrow(/403/);
  });
});

describe("cloudrun regions", () => {
  it("only picks North American Tier 1 regions with free storage and egress", () => {
    expect(cloudRunRegion("ap-northeast")).toBe("us-west1");
    expect(cloudRunRegion(undefined)).toBe("us-west1");
    expect(cloudRunRegion("us-east")).toBe("us-east1");
    expect(cloudRunRegion("eu-central")).toBe("us-east1");
    expect(cloudRunRegion("us-central")).toBe("us-central1");
    expect(parseServiceName(SERVICE)).toEqual({ project: "trudy-prod", region: "us-west1", service: "trudy-api" });
  });
});

describe("cloudrun discover", () => {
  it("lists services in every region and flags ones outside the free regions", async () => {
    const { fetch, api } = fake((method, url) => {
      if (method === "GET" && url.includes("/locations/-/services")) {
        return {
          json: {
            services: [
              { name: "projects/trudy-prod/locations/us-central1/services/api", uri: "https://api-xyz.a.run.app", template: { containers: [{ image: "nginx:latest" }] } },
              { name: "projects/trudy-prod/locations/asia-northeast3/services/old", uri: "https://old-xyz.a.run.app" },
            ],
          },
        };
      }
      return undefined;
    });
    const { resources } = await createCloudRunAdapter({ fetch }).discover!(cred);
    expect(resources.map((r) => [r.resourceId, r.layer, r.region, r.outputs.url, r.notes?.length])).toEqual([
      ["projects/trudy-prod/locations/us-central1/services/api", "backend", "us-central1", "https://api-xyz.a.run.app", 0],
      ["projects/trudy-prod/locations/asia-northeast3/services/old", "backend", "asia-northeast3", "https://old-xyz.a.run.app", 1],
    ]);
    expect(resources[0]!.outputs).toEqual({ url: "https://api-xyz.a.run.app", service: "api", region: "us-central1", image: "nginx:latest" });
    expect(api().every((c) => c.method === "GET")).toBe(true);
  });
});

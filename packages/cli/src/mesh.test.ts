import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type DeployInput, type Layer, type ProviderAdapter } from "@freeweave/core";
import { verifyRequest, withMesh } from "@freeweave/mesh";
import { beforeEach, describe, expect, it } from "vitest";
import { masterKeyName, meshCommand } from "./mesh.js";
import { MemoryStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";
import { upCommand } from "./up.js";

const meta = (id: string, layers: Layer[]): AdapterMeta => ({
  id,
  displayName: id,
  network: id,
  layers,
  runtimes: ["node-edge", "node"],
  engines: ["postgres"],
  regions: ["global-edge"],
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-04" },
  usageApi: "official",
});

function adapters() {
  const inputs: DeployInput[] = [];
  const edge: ProviderAdapter = {
    ...createStubAdapter(meta("edge", ["backend"])),
    implemented: { verify: true, quota: false, deploy: ["backend"] },
    deploy: async (input) => {
      inputs.push(input);
      return { resourceId: `w-${input.component}`, outputs: { url: `https://${input.component}.example` }, secrets: {} };
    },
  };
  return { list: [edge], inputs };
}

const STACK = (mode: string, workerRuntime = "node-edge") => `project: shop
usage: personal
mesh: { mode: ${mode} }
components:
  worker:
    layer: backend
    runtime: ${workerRuntime}
    main: ./w.js
    env: { API: "\${api.url}/v1" }
  api:
    layer: backend
    runtime: node-edge
    main: ./a.js
    ingress: internal
    publicPaths: ["/health"]
`;

describe("up with the mesh", () => {
  let cwd: string;
  let store: MemoryStore;
  let out: string[];
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "fw-mesh-"));
    for (const f of ["w.js", "a.js"]) writeFileSync(join(cwd, f), "export default {}");
    mkdirSync(join(cwd, ".freeweave"), { recursive: true });
    saveState(cwd, { ...loadState(cwd), tosAcceptedAt: "2026-12-04T00:00:00Z", accounts: { edge: "a" } });
    store = new MemoryStore();
    out = [];
  });
  const run = (a = adapters()) =>
    upCommand(["--yes", "--offline"], { adapters: a.list, store, cwd, env: { FREEWEAVE_EDGE_TOKEN: "t" }, log: (m) => out.push(m), error: (m) => out.push(m) });

  it("creates a master key once, injects matching keys on both sides, and keeps them out of state", async () => {
    writeFileSync(join(cwd, "stack.yaml"), STACK("enforce"));
    const a = adapters();
    expect(await run(a)).toBe(0);
    expect(out.join("\n")).toContain("Mesh (enforce): worker → api (env)");
    expect(out.join("\n")).toContain("Created the mesh master key for shop");
    const master = await store.get(masterKeyName("shop"));
    expect(master).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const [api, worker] = [a.inputs.find((i) => i.component === "api")!, a.inputs.find((i) => i.component === "worker")!];
    expect(a.inputs.map((i) => i.component)).toEqual(["api", "worker"]); // receiver first
    expect(api.env.FREEWEAVE_MESH_MODE).toBe("enforce");
    expect(api.secretEnvKeys).toContain("FREEWEAVE_MESH_KEYS");
    const peers = JSON.parse(worker.env.FREEWEAVE_MESH!);
    expect(peers.peers.api.url).toBe("https://api.example");
    expect(worker.secretEnvKeys).toContain("FREEWEAVE_MESH");

    // What the worker signs with, the api accepts.
    const { signatureHeader } = await import("@freeweave/mesh");
    const header = await signatureHeader(peers.peers.api.key, { caller: "worker", ts: 100, method: "GET", host: "api.example", target: "/x", headers: [] });
    const cfg = { mode: "enforce" as const, keys: JSON.parse(api.env.FREEWEAVE_MESH_KEYS!), publicPaths: [], now: () => 100_000 };
    expect(await verifyRequest(cfg, { method: "GET", host: "api.example", target: "/x", header: () => header })).toEqual({ kind: "signed", caller: "worker" });

    const state = readFileSync(join(cwd, ".freeweave", "state.json"), "utf8");
    expect(state).not.toContain(peers.peers.api.key);
    expect(state).not.toContain(master!);

    // Same keys next time: nothing changed, nothing redeployed.
    const b = adapters();
    out = [];
    expect(await run(b)).toBe(0);
    expect(b.inputs).toEqual([]);
    expect(out.join("\n")).not.toContain("Created the mesh master key");
  });

  it("stops before deploying anything when a caller can't sign in enforce, and only warns in report", async () => {
    writeFileSync(join(cwd, "stack.yaml"), STACK("enforce", "ruby"));
    const a = adapters();
    expect(await run(a)).toBe(1);
    expect(a.inputs).toEqual([]);
    expect(out.join("\n")).toMatch(/Mesh error: worker calls api, which is internal, but runtime "ruby" has no mesh helper/);
    expect(await store.get(masterKeyName("shop"))).toBeNull();

    writeFileSync(join(cwd, "stack.yaml"), STACK("report", "ruby"));
    out = [];
    expect(await run(a)).toBe(0);
    expect(out.join("\n")).toMatch(/Mesh warning: worker calls api/);
  });

  /** fetch that hands api.example to a real withMesh receiver configured with what `up` injected. */
  function receiver(env: Record<string, string>, app = () => new Response("app")) {
    const handler = withMesh(async () => app());
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (new URL(req.url).host !== "api.example") throw new TypeError("fetch failed");
      return handler(req, env, {});
    }) as typeof fetch;
  }

  it("probes after up: verified in enforce, report in report, and the result is saved for the graph", async () => {
    writeFileSync(join(cwd, "stack.yaml"), STACK("enforce"));
    const a = adapters();
    expect(await run(a)).toBe(0);
    const apiEnv = a.inputs.find((i) => i.component === "api")!.env;

    out = [];
    expect(await meshCommand(["status"], { store, cwd, fetch: receiver(apiEnv), log: (m) => out.push(m), error: (m) => out.push(m) })).toBe(0);
    expect(out.join("\n")).toContain("🔒 worker → api: verified (unsigned 401, signed 204)");
    expect(loadState(cwd).meshProbe?.edges["worker>api"]?.status).toBe("verified");

    out = [];
    const reportEnv = { ...apiEnv, FREEWEAVE_MESH_MODE: "report" };
    expect(await meshCommand(["status"], { store, cwd, fetch: receiver(reportEnv), log: (m) => out.push(m) })).toBe(0);
    expect(out.join("\n")).toMatch(/🔓 worker → api: report .*the stack says enforce/);
  });

  it("fails when the middleware is missing or the keys don't match, and only notes a receiver that doesn't answer", async () => {
    writeFileSync(join(cwd, "stack.yaml"), STACK("enforce"));
    const a = adapters();
    expect(await run(a)).toBe(0);
    const apiEnv = a.inputs.find((i) => i.component === "api")!.env;
    const log = (m: string) => out.push(m);

    out = [];
    const plain = (async () => new Response("Not found", { status: 404 })) as unknown as typeof fetch;
    expect(await meshCommand(["status"], { store, cwd, fetch: plain, log, sleep: async () => {} })).toBe(1);
    expect(out.join("\n")).toMatch(/⚠ worker → api: unprotected .*middleware isn't installed in api/);

    out = [];
    const otherKeys = { ...apiEnv, FREEWEAVE_MESH_KEYS: JSON.stringify({ worker: ["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"] }) };
    expect(await meshCommand(["status"], { store, cwd, fetch: receiver(otherKeys), log })).toBe(1);
    expect(out.join("\n")).toMatch(/✗ worker → api: rejected .*doesn't accept worker's key/);

    out = [];
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await meshCommand(["status"], { store, cwd, fetch: down, log, sleep: async () => {} })).toBe(0);
    expect(out.join("\n")).toMatch(/\? worker → api: unverified \(unsigned probe: fetch failed\)/);
  });

  it("asks again while a new Worker still answers with the provider's 404 page", async () => {
    writeFileSync(join(cwd, "stack.yaml"), STACK("enforce"));
    const a = adapters();
    expect(await run(a)).toBe(0);
    const live = receiver(a.inputs.find((i) => i.component === "api")!.env);
    let calls = 0;
    const spreading = (async (input: RequestInfo | URL, init?: RequestInit) =>
      ++calls <= 2 ? new Response("<!DOCTYPE html>", { status: 404 }) : live(input, init)) as typeof fetch;
    const waits: number[] = [];
    out = [];
    expect(await meshCommand(["status"], { store, cwd, fetch: spreading, sleep: async (ms) => void waits.push(ms), log: (m) => out.push(m) })).toBe(0);
    expect(out.join("\n")).toContain("🔒 worker → api: verified");
    expect(waits).toEqual([5000, 5000]);
  });

  it("needs the master key that up created", async () => {
    writeFileSync(join(cwd, "stack.yaml"), STACK("enforce"));
    out = [];
    expect(await meshCommand(["status"], { store, cwd, log: (m) => out.push(m), error: (m) => out.push(m) })).toBe(1);
    expect(out.join("\n")).toContain("run `freeweave up` first");
  });

  it("rotates keys in two manual phases (stage → up → --finish → up) and supports --rollback", async () => {
    writeFileSync(join(cwd, "stack.yaml"), STACK("enforce"));
    const a = adapters();
    expect(await run(a)).toBe(0);
    const key1 = JSON.parse(a.inputs.find((i) => i.component === "worker")!.env.FREEWEAVE_MESH!).peers.api.key as string;

    // Stage rotation
    out = [];
    expect(await meshCommand(["rotate", "worker>api"], { store, cwd, log: (m) => out.push(m), error: (m) => out.push(m) })).toBe(0);
    expect(loadState(cwd).meshEpochs).toEqual({ "worker>api": { current: 1, next: 2 } });

    // Rollback cancels pending next epoch
    out = [];
    expect(await meshCommand(["rotate", "worker>api", "--rollback"], { store, cwd, log: (m) => out.push(m), error: (m) => out.push(m) })).toBe(0);
    expect(loadState(cwd).meshEpochs).toEqual({ "worker>api": { current: 1 } });

    // Stage again, then run `up` → dual-key receiver [key2, key1] + caller [key2]
    expect(await meshCommand(["rotate", "worker>api"], { store, cwd, log: () => {}, error: () => {} })).toBe(0);
    const b = adapters();
    expect(await run(b)).toBe(0);
    const apiDualKeys = JSON.parse(b.inputs.find((i) => i.component === "api")!.env.FREEWEAVE_MESH_KEYS!).worker as string[];
    const key2 = JSON.parse(b.inputs.find((i) => i.component === "worker")!.env.FREEWEAVE_MESH!).peers.api.key as string;
    expect(key2).not.toBe(key1);
    expect(apiDualKeys).toEqual([key2, key1]);

    // Finish rotation → `up` drops old key from receiver
    expect(await meshCommand(["rotate", "worker>api", "--finish"], { store, cwd, log: () => {}, error: () => {} })).toBe(0);
    expect(loadState(cwd).meshEpochs).toEqual({ "worker>api": { current: 2 } });
    const c = adapters();
    expect(await run(c)).toBe(0);
    expect(c.inputs.map((i) => i.component)).toEqual(["api"]); // only receiver changed!
    expect(JSON.parse(c.inputs[0]!.env.FREEWEAVE_MESH_KEYS!).worker).toEqual([key2]);
  });

  it("performs full zero-downtime rotation with --apply and stops before revoking if probe fails", async () => {
    writeFileSync(join(cwd, "stack.yaml"), STACK("enforce"));
    let liveApiEnv: Record<string, string> = {};
    const deployed: { component: string; env: Record<string, string> }[] = [];
    const edge: ProviderAdapter = {
      ...createStubAdapter(meta("edge", ["backend"])),
      implemented: { verify: true, quota: false, deploy: ["backend"] },
      deploy: async (input) => {
        deployed.push({ component: input.component, env: { ...input.env } });
        if (input.component === "api") liveApiEnv = { ...input.env };
        return { resourceId: `w-${input.component}`, outputs: { url: `https://${input.component}.example` }, secrets: {} };
      },
    };
    const liveFetch = ((input: RequestInfo | URL, init?: RequestInit) => receiver(liveApiEnv)(input, init)) as typeof fetch;

    expect(await upCommand(["--yes", "--offline"], { adapters: [edge], store, cwd, env: { FREEWEAVE_EDGE_TOKEN: "t" }, log: () => {}, error: () => {} })).toBe(0);
    const key1 = JSON.parse(deployed.find((d) => d.component === "worker")!.env.FREEWEAVE_MESH!).peers.api.key as string;
    deployed.length = 0;

    // Automated zero-downtime rotation: dual-key api → new worker → probe → single-key api
    out = [];
    const code = await meshCommand(["rotate", "--all", "--apply", "--yes"], {
      adapters: [edge],
      store,
      cwd,
      env: { FREEWEAVE_EDGE_TOKEN: "t" },
      fetch: liveFetch,
      sleep: async () => {},
      log: (m) => out.push(m),
      error: (m) => out.push(m),
    });
    expect(code).toBe(0);
    expect(deployed.map((d) => d.component)).toEqual(["api", "worker", "api"]);
    const phase1ApiKeys = JSON.parse(deployed[0]!.env.FREEWEAVE_MESH_KEYS!).worker as string[];
    const key2 = JSON.parse(deployed[1]!.env.FREEWEAVE_MESH!).peers.api.key as string;
    const phase3ApiKeys = JSON.parse(deployed[2]!.env.FREEWEAVE_MESH_KEYS!).worker as string[];
    expect(phase1ApiKeys).toEqual([key2, key1]);
    expect(phase3ApiKeys).toEqual([key2]);
    expect(loadState(cwd).meshEpochs).toEqual({ "worker>api": { current: 2 } });

    // Safety gate: if probe rejects, rotation stops BEFORE revoking old key
    out = [];
    const brokenFetch = (async () => new Response("Not found", { status: 404 })) as unknown as typeof fetch;
    const failCode = await meshCommand(["rotate", "worker>api", "--apply", "--yes"], {
      adapters: [edge],
      store,
      cwd,
      env: { FREEWEAVE_EDGE_TOKEN: "t" },
      fetch: brokenFetch,
      retries: 0,
      sleep: async () => {},
      log: (m) => out.push(m),
      error: (m) => out.push(m),
    });
    expect(failCode).toBe(1);
    expect(out.join("\n")).toContain("Stopping before revoking the old key");
    expect(loadState(cwd).meshEpochs).toEqual({ "worker>api": { current: 2, next: 3 } });
  });
});

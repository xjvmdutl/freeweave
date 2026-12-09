import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubAdapter, type AdapterMeta, type DeployInput, type Layer, type ProviderAdapter } from "@freeweave/core";
import { verifyRequest } from "@freeweave/mesh";
import { beforeEach, describe, expect, it } from "vitest";
import { masterKeyName } from "./mesh.js";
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
    writeFileSync(join(cwd, "stack.yaml"), STACK("enforce", "python"));
    const a = adapters();
    expect(await run(a)).toBe(1);
    expect(a.inputs).toEqual([]);
    expect(out.join("\n")).toMatch(/Mesh error: worker calls api, which is internal, but Python has no mesh helper/);
    expect(await store.get(masterKeyName("shop"))).toBeNull();

    writeFileSync(join(cwd, "stack.yaml"), STACK("report", "python"));
    out = [];
    expect(await run(a)).toBe(0);
    expect(out.join("\n")).toMatch(/Mesh warning: worker calls api/);
  });
});

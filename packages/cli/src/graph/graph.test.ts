import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTopology, createStubAdapter, stackSchema, type AdapterMeta, type Layer } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "../secrets.js";
import { loadState, saveState } from "../state.js";
import { graphCommand } from "./command.js";
import { quotaLabel, renderHtml } from "./html.js";
import { renderMermaid } from "./mermaid.js";

const meta = (id: string, layers: Layer[]): AdapterMeta => ({
  id,
  displayName: id.toUpperCase(),
  network: id,
  layers,
  runtimes: ["node-edge"],
  engines: ["postgres"],
  regions: ["global-edge"],
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-04" },
  usageApi: "official",
});
const metas = [meta("edge", ["frontend", "backend"]), meta("pg", ["database"])];

const stack = stackSchema.parse({
  project: "demo",
  usage: "personal",
  components: {
    web: { layer: "frontend", env: { API_URL: "${api.url}" } },
    api: { layer: "backend", runtime: "node-edge", env: { DATABASE_URL: "${db.url}" } },
    db: { layer: "database", engine: "postgres" },
  },
});

const topology = buildTopology({
  stack,
  adapters: metas,
  resources: {
    db: { provider: "pg", layer: "database", resourceId: "pg-1", outputs: { host: "h" }, at: "x" },
    api: { provider: "edge", layer: "backend", resourceId: "w", outputs: { url: "https://api.example/<script>" }, at: "x" },
  },
  placements: [
    {
      component: "web",
      layer: "frontend",
      provider: "edge",
      score: 1,
      breakdown: { headroom: 1, latency: 1, colocation: 1, reliability: 1 },
      alternatives: [],
      rejected: [],
      warnings: [],
      autoRelocatable: false,
    },
  ],
  snapshots: { pg: { provider: "pg", takenAt: "x", confidence: "official", usages: [{ key: "storageMB[demo-db]", used: 450, limit: 500 }] } },
});

describe("renderMermaid", () => {
  it("draws one subgraph per provider and dashes cross-cloud links", () => {
    const m = renderMermaid(topology);
    expect(m).toMatch(/^flowchart LR/);
    expect(m).toContain('subgraph c0["EDGE"]');
    expect(m).toContain('subgraph c1["PG · storageMB[demo-db] 90%"]');
    expect(m).toMatch(/n1 -\.->\|"DATABASE_URL · cross-cloud"\| n2/);
    expect(m).toMatch(/n0 -->\|"API_URL"\| n1/);
    expect(m).toContain("class n0 planned");
    expect(m).toContain("[(");
  });
});

describe("renderHtml", () => {
  const html = renderHtml(topology, new Date("2026-12-04T00:00:00Z"));

  it("is self-contained: no external scripts, styles or fonts", () => {
    expect(html).not.toMatch(/<script[^>]+src=/);
    expect(html).not.toMatch(/<link[^>]+href=/);
    expect(html).not.toMatch(/@import|https:\/\/(cdn|fonts)\./);
  });

  it("escapes values from stack.yaml and state", () => {
    expect(html).not.toContain("api.example/<script>");
    expect(html).toContain("api.example/&lt;script&gt;");
  });

  it("draws components as round nodes in aligned rows", () => {
    expect(html.match(/class="tier"/g)?.length).toBe(3 * 2); // 3 rows in each of the 2 clusters
    expect(html).toContain('class="node layer-backend status-deployed"');
    expect(html).toContain('class="node layer-frontend status-planned"');
  });

  it("shows clusters, usage and the summary", () => {
    expect(html).toContain("<h2>EDGE</h2>");
    expect(html).toContain("demo-db · Database storage (MB)");
    expect(html).toContain('class="arc hot"');
    expect(html).toContain(">90%</div>");
    expect(html).toMatch(/<b>2<\/b> running/);
    expect(html).toMatch(/<b>1<\/b> cross-cloud link</);
  });
});

describe("quotaLabel", () => {
  it("names known quotas and per-resource ones", () => {
    expect(quotaLabel("workerRequests")).toBe("Worker requests today");
    expect(quotaLabel("storageMB[app]")).toBe("app · Database storage (MB)");
    expect(quotaLabel("somethingNew")).toBe("somethingNew");
  });
});

describe("graph command", () => {
  it("writes the HTML into .freeweave/ and opens it on request", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "fw-graph-"));
    writeFileSync(join(cwd, "stack.yaml"), "project: p\nusage: personal\ncomponents:\n  db: { layer: database, engine: postgres }\n");
    saveState(cwd, { ...loadState(cwd), accounts: { pg: "a" } });
    const opened: string[] = [];
    const out: string[] = [];
    const adapters = metas.map((m) => createStubAdapter(m));
    const code = await graphCommand(["--open"], { adapters, store: new MemoryStore(), cwd, log: (s) => out.push(s), openFile: (p) => opened.push(p) });
    expect(code).toBe(0);
    expect(opened[0]).toBe(join(cwd, ".freeweave", "graph.html"));
    expect(readFileSync(opened[0]!, "utf8")).toContain("<h2>PG</h2>");
    expect(out[0]).toMatch(/1 clusters · 0 deployed · 1 planned/);
  });
});

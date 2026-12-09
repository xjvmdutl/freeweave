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

describe("renderHtml quotas", () => {
  const usage = (key: string, used: number, limit: number, relevant = true, estimated = false) => ({ key, used, limit, ratio: used / limit, estimated, relevant });
  const t = {
    ...topology,
    clusters: topology.clusters.map((c) =>
      c.provider === "edge"
        ? {
            ...c,
            usages: [
              usage("workerRequests", 50, 100),
              usage("queueOps", 0, 100, false),
              usage("queues", 0, 10, false),
              usage("instanceHours", 769, 750, true, true),
              usage("hyperdriveQueries", 10, 100, false),
            ],
          }
        : c,
    ),
  };
  const html = renderHtml(t, new Date("2026-12-04T00:00:00Z"), [
    { id: "edge:instanceHours:over", kind: "over", provider: "edge", key: "instanceHours", message: "EDGE · instanceHours is at its free-tier limit." },
    { id: "edge:hyperdriveQueries:forecast", kind: "forecast", provider: "edge", key: "hyperdriveQueries", message: "EDGE · hyperdriveQueries is at 10% and on track to run out around 2026-12-04 18:00 UTC, before the 2026-12-05 00:00 UTC reset." },
  ]);
  const shown = html.slice(0, html.indexOf('<details class="more"'));

  it("shows quotas this stack uses and folds the rest", () => {
    expect(shown).toContain("Worker requests today");
    expect(shown).not.toContain("Queue operations today");
    expect(html).toMatch(/<summary>2 more quotas this stack doesn't use<\/summary>[\s\S]*Queue operations today/);
  });

  it("marks estimates and keeps a risky quota up front even if unused here", () => {
    expect(shown).toContain(">~103%</div>");
    expect(shown).toContain('class="tag est"');
    expect(shown).toContain("Hyperdrive queries today");
    expect(shown).toContain(">runs out early</span>");
    expect(shown).toMatch(/id="q-edge-hyperdriveQueries"[\s\S]*?class="arc warm"/);
  });

  it("gathers alerts in a banner above the board", () => {
    const top = html.slice(0, html.indexOf('id="board"'));
    expect(top).toContain("2 quotas need attention");
    expect(top).toContain('<a href="#q-edge-instanceHours">EDGE · Instance hours / month</a>');
    expect(top).toContain("769 / 750 (~103%, estimated)");
    expect(top).toContain("out around 2026-12-04 18:00 UTC");
    expect(top.indexOf("at the limit")).toBeLessThan(top.indexOf("runs out early"));
  });

  it("has no banner when nothing is at risk", () => {
    expect(renderHtml(topology, new Date())).not.toContain('class="alerts');
  });
});

describe("quotaLabel", () => {
  it("names known quotas and per-resource ones", () => {
    expect(quotaLabel("workerRequests")).toBe("Worker requests today");
    expect(quotaLabel("storageMB[app]")).toBe("app · Database storage (MB)");
    expect(quotaLabel("somethingNew")).toBe("somethingNew");
  });

  it("names every quota a bundled adapter reports", async () => {
    const { builtInAdapters } = await import("../adapters.js");
    for (const a of builtInAdapters) for (const q of a.meta.quotas) expect(quotaLabel(q.key), `${a.meta.id}.${q.key}`).not.toBe(q.key);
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

  it("shows internal backends, locks on their links and how many are verified", () => {
    const meshed = stackSchema.parse({
      project: "demo",
      usage: "personal",
      components: {
        web: { layer: "frontend", proxy: { "/api": "${api.url}" } },
        api: { layer: "backend", runtime: "node-edge", ingress: "internal" },
      },
    });
    const t = buildTopology({ stack: meshed, adapters: metas, resources: {}, meshProbe: { "web>api": { status: "verified" } } });
    const html = renderHtml(t, new Date("2026-12-09T00:00:00Z"));
    expect(html).toContain("🔒 internal");
    expect(html).toContain("<b>1/1</b> private link verified");
    expect(html).toContain('"mesh":"verified"');
    expect(renderMermaid(t)).toContain("🔒 proxy /api · verified");
    // Without an internal backend, none of it shows.
    expect(renderHtml(topology, new Date("2026-12-09T00:00:00Z"))).not.toContain("private link");
  });
});


import type { Layer, Topology, TopologyCluster, TopologyNode } from "@freeweave/core";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const LAYER_LABEL: Record<Layer, string> = { frontend: "Frontend", backend: "Backend", database: "Database", storage: "Storage" };

const fmt = (n: number) => (Number.isInteger(n) ? n.toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 2 }));

const QUOTA_LABEL: Record<string, string> = {
  workerRequests: "Worker requests today",
  storageMB: "Database storage (MB)",
  storageGB: "Object storage (GB)",
  activeProjects: "Active projects",
  bandwidthGB: "Bandwidth (GB / month)",
  egressGB: "Egress (GB / month)",
  functionInvocations: "Function invocations / month",
  activeCpuHours: "Active CPU (h / month)",
};

/** "storageMB[my-db]" → "my-db · Database storage (MB)". */
export function quotaLabel(key: string): string {
  const m = /^(\w+)\[(.+)\]$/.exec(key);
  if (m) return `${m[2]} · ${QUOTA_LABEL[m[1]!] ?? m[1]}`;
  return QUOTA_LABEL[key] ?? key;
}

function usageBar(key: string, used: number, limit: number, ratio: number): string {
  const pct = Math.min(100, Math.round(ratio * 100));
  const level = ratio >= 0.8 ? "hot" : ratio >= 0.6 ? "warm" : "ok";
  return `<div class="usage"><div class="usage-row"><span class="key" title="${esc(key)}">${esc(quotaLabel(key))}</span><span>${fmt(used)} / ${fmt(limit)} · ${pct}%</span></div>
    <div class="bar"><div class="fill ${level}" style="width:${pct}%"></div></div></div>`;
}

function nodeCard(n: TopologyNode): string {
  const url = n.outputs.url && /^https?:\/\//.test(n.outputs.url) ? n.outputs.url : undefined;
  const detail = url
    ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(url.replace(/^https?:\/\//, ""))}</a>`
    : n.resourceId
      ? `<code>${esc(n.resourceId)}</code>`
      : "";
  return `<div class="node layer-${n.layer} status-${n.status}" data-node="${esc(n.component)}">
    <div class="node-top"><span class="layer">${LAYER_LABEL[n.layer]}</span><span class="status">${n.status}</span></div>
    <div class="node-name">${esc(n.component)}</div>
    ${detail ? `<div class="node-detail">${detail}</div>` : ""}
  </div>`;
}

function clusterCard(c: TopologyCluster, t: Topology): string {
  const badges = [
    c.commercialAllowed ? `<span class="badge">commercial OK</span>` : `<span class="badge warn">non-commercial</span>`,
    c.intentClause ? `<span class="badge">manual moves only</span>` : "",
  ].join("");
  const usages = c.usages.length
    ? c.usages.map((u) => usageBar(u.key, u.used, u.limit, u.ratio)).join("")
    : `<div class="muted small">No live usage (run with --live)</div>`;
  return `<section class="cluster">
    <header><h2>${esc(c.displayName)}</h2><div class="badges">${badges}</div></header>
    <div class="usages">${usages}</div>
    <div class="nodes">${c.components.map((n) => nodeCard(t.nodes[n]!)).join("")}</div>
  </section>`;
}

/**
 * A self-contained page (no network, no external scripts): one card per provider,
 * components inside, wiring drawn as arrows, free-tier usage as bars.
 */
export function renderHtml(t: Topology, generatedAt: Date): string {
  const s = t.summary;
  const unplaced = t.unplaced.length
    ? `<section class="cluster unplaced-cluster"><header><h2>No provider fits</h2></header>
        <div class="muted small">See <code>freeweave plan -v</code></div>
        <div class="nodes">${t.unplaced.map((n) => nodeCard(t.nodes[n]!)).join("")}</div></section>`
    : "";
  const edges = JSON.stringify(t.edges).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t.project)} · FreeWeave</title>
<style>
  :root { --bg:#f7f7f5; --card:#fff; --ink:#1d1d1b; --muted:#6b6b66; --line:#d9d8d2; --accent:#3b5bdb;
    --ok:#2f9e44; --warm:#f08c00; --hot:#e03131; --cross:#e8590c;
    --fe:#e7f0ff; --be:#ecf8ef; --db:#fff4e5; --st:#f4ecff; }
  @media (prefers-color-scheme: dark) { :root { --bg:#151514; --card:#1f1f1d; --ink:#ececea; --muted:#9c9b95; --line:#3a3a36;
    --fe:#1d2a44; --be:#1c3325; --db:#3a2a14; --st:#2c2140; --accent:#8ea8ff; } }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--ink); }
  main { padding:28px 32px 40px; }
  h1 { font-size:22px; margin:0 0 4px; }
  .sub { color:var(--muted); margin-bottom:18px; }
  .chips { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:26px; }
  .chip { background:var(--card); border:1px solid var(--line); border-radius:999px; padding:4px 12px; font-size:13px; }
  .chip b { font-variant-numeric: tabular-nums; }
  .chip.cross b { color:var(--cross); }
  .board { position:relative; display:flex; gap:88px; align-items:flex-start; overflow-x:auto; padding:6px 4px 24px; }
  svg.wires { position:absolute; inset:0; pointer-events:none; overflow:visible; z-index:2; }
  .cluster { position:relative; z-index:1; background:var(--card); border:1px solid var(--line); border-radius:14px; padding:16px; min-width:270px; max-width:320px; flex:0 0 auto; }
  .cluster header { margin-bottom:12px; }
  .cluster h2 { font-size:16px; margin:0; }
  .badges { display:flex; gap:4px; flex-wrap:wrap; margin-top:6px; }
  .badge { font-size:11px; border:1px solid var(--line); border-radius:6px; padding:1px 6px; color:var(--muted); }
  .badge.warn { color:var(--warm); border-color:var(--warm); }
  .usages { display:grid; gap:8px; margin-bottom:14px; }
  .usage-row { display:flex; justify-content:space-between; gap:12px; font-size:12px; color:var(--muted); font-variant-numeric: tabular-nums; }
  .usage-row .key { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
  .usage-row span:last-child { flex:0 0 auto; }
  .bar { height:6px; background:var(--line); border-radius:99px; overflow:hidden; }
  .fill { height:100%; border-radius:99px; } .fill.ok { background:var(--ok); } .fill.warm { background:var(--warm); } .fill.hot { background:var(--hot); }
  .nodes { display:grid; gap:12px; }
  .node { border:1.5px solid var(--line); border-radius:10px; padding:10px 12px; background:var(--card); }
  .node.layer-frontend { background:var(--fe); } .node.layer-backend { background:var(--be); }
  .node.layer-database { background:var(--db); } .node.layer-storage { background:var(--st); }
  .node.status-planned { border-style:dashed; }
  .node.status-unplaced { border-color:var(--hot); border-style:dashed; }
  .node-top { display:flex; justify-content:space-between; font-size:11px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); }
  .status-deployed .status { color:var(--ok); font-weight:600; }
  .node-name { font-weight:600; font-size:15px; margin-top:2px; }
  .node-detail { font-size:12px; margin-top:4px; word-break:break-all; }
  .node-detail a { color:var(--accent); text-decoration:none; }
  code { font:12px ui-monospace, SFMono-Regular, Menlo, monospace; color:var(--muted); }
  .muted { color:var(--muted); } .small { font-size:12px; margin-bottom:12px; }
  .unplaced-cluster { border-color:var(--hot); }
  .legend { display:flex; gap:20px; flex-wrap:wrap; color:var(--muted); font-size:12px; margin-top:8px; }
  .legend span::before { content:""; display:inline-block; width:22px; height:0; border-top:2px solid var(--muted); vertical-align:middle; margin-right:6px; }
  .legend .l-cross::before { border-top:2px dashed var(--cross); }
  .legend .l-planned::before { width:14px; height:10px; border:1.5px dashed var(--muted); border-radius:3px; }
  .wire-label { font:11px ui-sans-serif, system-ui, sans-serif; fill:var(--muted); paint-order:stroke; stroke:var(--bg); stroke-width:4px; }
  .wire-label.cross { fill:var(--cross); }
</style>
</head>
<body>
<main>
  <h1>${esc(t.project)}</h1>
  <div class="sub">${t.usage} · ${t.clusters.length} provider cluster${t.clusters.length === 1 ? "" : "s"} · generated ${esc(generatedAt.toISOString().replace("T", " ").slice(0, 16))} UTC by FreeWeave</div>
  <div class="chips">
    <span class="chip"><b>${s.deployed}</b> deployed</span>
    <span class="chip"><b>${s.planned}</b> planned</span>
    <span class="chip"><b>${s.unplaced}</b> unplaced</span>
    <span class="chip cross"><b>${s.crossCloudEdges}</b> cross-cloud link${s.crossCloudEdges === 1 ? "" : "s"}</span>
  </div>
  <div class="board" id="board">
    <svg class="wires" id="wires"></svg>
    ${t.clusters.map((c) => clusterCard(c, t)).join("")}
    ${unplaced}
  </div>
  <div class="legend"><span>wired in the same provider</span><span class="l-cross">cross-cloud (latency, egress)</span><span class="l-planned">planned, not deployed yet</span></div>
</main>
<script>
const EDGES = ${edges};
function draw() {
  const board = document.getElementById("board"), svg = document.getElementById("wires");
  const b = board.getBoundingClientRect();
  svg.setAttribute("width", board.scrollWidth); svg.setAttribute("height", board.scrollHeight);
  const ns = "http://www.w3.org/2000/svg";
  svg.innerHTML = '<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--muted)"/></marker>'
    + '<marker id="arrx" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--cross)"/></marker></defs>';
  const box = (name) => { const el = document.querySelector('[data-node="' + CSS.escape(name) + '"]'); if (!el) return null;
    const r = el.getBoundingClientRect(); return { l: r.left - b.left + board.scrollLeft, r: r.right - b.left + board.scrollLeft, t: r.top - b.top, bt: r.bottom - b.top, cy: r.top - b.top + r.height / 2, el }; };
  const sameCol = {}, labels = [];
  for (const e of EDGES) {
    const a = box(e.from), z = box(e.to); if (!a || !z) continue;
    let d, lx, ly, anchor = "start";
    if (Math.abs(a.l - z.l) < 4) {
      // Same column: loop out to the right side.
      const k = (sameCol[a.l] = (sameCol[a.l] || 0) + 1);
      const x = a.r, out = 22 + 10 * k;
      d = "M" + x + " " + a.cy + " C" + (x + out) + " " + a.cy + " " + (x + out) + " " + z.cy + " " + (x + 2) + " " + z.cy;
      lx = x + out + 4; ly = (a.cy + z.cy) / 2;
    } else {
      const fwd = z.l > a.l, x1 = fwd ? a.r : a.l, x2 = fwd ? z.l : z.r, mid = (x1 + x2) / 2;
      d = "M" + x1 + " " + a.cy + " C" + mid + " " + a.cy + " " + mid + " " + z.cy + " " + x2 + " " + z.cy;
      // Label sits just before the arrowhead, clear of loops near the source column.
      lx = fwd ? x2 - 10 : x2 + 10; ly = z.cy - 10; anchor = fwd ? "end" : "start";
    }
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d); p.setAttribute("fill", "none");
    p.setAttribute("stroke", e.crossCloud ? "var(--cross)" : "var(--muted)"); p.setAttribute("stroke-width", "1.6");
    if (e.crossCloud) p.setAttribute("stroke-dasharray", "6 5");
    p.setAttribute("marker-end", e.crossCloud ? "url(#arrx)" : "url(#arr)");
    svg.appendChild(p);
    const tx = document.createElementNS(ns, "text");
    tx.setAttribute("x", lx); tx.setAttribute("y", ly); tx.setAttribute("text-anchor", anchor);
    tx.setAttribute("class", "wire-label" + (e.crossCloud ? " cross" : "")); tx.textContent = e.keys.join(", ");
    labels.push(tx);
  }
  // Labels after every line, so no line runs over a label.
  for (const tx of labels) svg.appendChild(tx);
}
addEventListener("load", draw); addEventListener("resize", draw);
document.getElementById("board").addEventListener("scroll", draw);
</script>
</body>
</html>
`;
}

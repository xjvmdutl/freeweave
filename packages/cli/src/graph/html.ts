import type { Alert, ClusterUsage, Layer, Topology, TopologyCluster, TopologyNode } from "@freeweave/core";

export const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Graph rows, top to bottom: entry points, services, data. Every cluster draws the same rows so they line up. */
export const TIER: Record<Layer, number> = { frontend: 0, backend: 1, database: 2, storage: 2, queue: 2, observability: 2, email: 2 };

/** Small line icons drawn inside each node (24×24, stroke = currentColor). */
export const LAYER_ICON: Record<Layer, string> = {
  frontend: `<rect x="3" y="4" width="18" height="13" rx="2.5"/><path d="M8 21h8M12 17v4"/>`,
  backend: `<path d="M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14"/>`,
  database: `<ellipse cx="12" cy="5.5" rx="7.5" ry="3"/><path d="M4.5 5.5v13c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-13M4.5 12c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3"/>`,
  storage: `<path d="M3.5 8l8.5-4.5L20.5 8v8L12 20.5 3.5 16z"/><path d="M3.5 8L12 12.5 20.5 8M12 12.5v8"/>`,
  queue: `<rect x="3" y="6" width="4.5" height="12" rx="1"/><rect x="9.75" y="6" width="4.5" height="12" rx="1"/><path d="M16.5 12h4.5M18.5 9.5l2.5 2.5-2.5 2.5"/>`,
  observability: `<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M6.5 15l3.5-4 3 2.5 4.5-6"/>`,
  email: `<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3.5 7l8.5 6 8.5-6"/>`,
};

const QUOTA_LABEL: Record<string, string> = {
  workerRequests: "Worker requests today",
  storageMB: "Database storage (MB)",
  storageGB: "Object storage (GB)",
  activeProjects: "Active projects",
  projects: "Projects",
  bandwidthGB: "Bandwidth (GB / month)",
  credits: "Credits (/ month)",
  egressGB: "Egress (GB / month)",
  functionInvocations: "Function invocations / month",
  activeCpuHours: "Active CPU (h / month)",
  d1Databases: "D1 databases",
  d1RowsRead: "D1 rows read today",
  d1RowsWritten: "D1 rows written today",
  r2ClassA: "R2 Class A ops / month",
  r2ClassB: "R2 Class B ops / month",
  queueOps: "Queue operations today",
  doRequests: "Durable Object requests today",
  doDurationGBs: "Durable Object duration today (GB-s)",
  doRowsRead: "Durable Object rows read today",
  doRowsWritten: "Durable Object rows written today",
  doStorageGB: "Durable Object storage (GB)",
  queues: "Queues",
  queueMessages: "Queue deliveries today",
  stacks: "Grafana stacks",
  activeSeries: "Active metric series",
  logsGB: "Logs GB / month",
  tracesGB: "Traces GB / month",
  emailsPerDay: "Emails today",
  emailsPerMonth: "Emails / month",
  domains: "Verified domains",
  buckets: "Buckets",
  clusters: "Clusters",
  freeClusters: "Free clusters",
  databases: "Databases",
  commands: "Commands / month",
  rowsRead: "Rows read / month",
  rowsWritten: "Rows written / month",
  hyperdriveConfigs: "Hyperdrive configs",
  hyperdriveQueries: "Hyperdrive queries today",
  instanceHours: "Instance hours / month",
  vcpuSeconds: "vCPU-seconds / month",
  gibSeconds: "GiB-seconds / month",
  requests: "Requests / month",
  buildMinutes: "Build minutes / month",
  artifactStorageMB: "Image storage (MiB)",
  scheduledJobs: "Scheduled jobs",
};

type Risk = Alert["kind"];
const riskKey = (provider: string, key: string) => `${provider}:${key}`;
const anchor = (provider: string, key: string) => `q-${provider}-${key}`.replace(/[^\w-]+/g, "-");

/** "storageMB[my-db]" → "my-db · Database storage (MB)". */
export function quotaLabel(key: string): string {
  const m = /^(\w+)\[(.+)\]$/.exec(key);
  if (m) return `${m[2]} · ${QUOTA_LABEL[m[1]!] ?? m[1]}`;
  return QUOTA_LABEL[key] ?? key;
}

const fmt = (n: number) => (Number.isInteger(n) ? n.toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 2 }));

/** Seven-sided cluster mark (a plain heptagon, not any project's logo). */
export function heptagon(size: number): string {
  const r = size / 2 - 1;
  const pts = Array.from({ length: 7 }, (_, i) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / 7;
    return `${(size / 2 + r * Math.cos(a)).toFixed(1)},${(size / 2 + r * Math.sin(a)).toFixed(1)}`;
  }).join(" ");
  return `<svg class="hept" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true"><polygon points="${pts}"/></svg>`;
}

/** Ring colour: red at the limit or past the warning line, orange when the trend runs out early or above 60%. */
function level(u: ClusterUsage, risk: Risk | undefined): "hot" | "warm" | "ok" {
  if (risk === "over" || risk === "warn" || u.ratio >= 0.8) return "hot";
  if (risk === "forecast" || u.ratio >= 0.6) return "warm";
  return "ok";
}

/** Donut gauge, like a resource-quota ring. Estimates read "~N%" and carry an "est." tag. */
function gauge(provider: string, u: ClusterUsage, risk: Risk | undefined): string {
  const pct = Math.round(u.ratio * 100);
  const lv = level(u, risk);
  const r = 22;
  const c = 2 * Math.PI * r;
  const dash = (Math.min(u.ratio, 1) * c || 0).toFixed(2);
  const label = quotaLabel(u.key);
  const tags = [
    u.estimated ? `<span class="tag est" title="Estimated by FreeWeave: the provider has no usage API for this">est.</span>` : "",
    risk === "forecast" ? `<span class="tag soon" title="On track to run out before it resets">runs out early</span>` : "",
  ].join("");
  const title = `${label}: ${fmt(u.used)} / ${fmt(u.limit)}${u.estimated ? " (estimated)" : ""}`;
  return `<div class="gauge${risk ? " risky" : ""}" id="${anchor(provider, u.key)}" title="${esc(title)}">
    <svg viewBox="0 0 56 56" width="56" height="56" aria-hidden="true">
      <circle class="track" cx="28" cy="28" r="${r}"/>
      <circle class="arc ${lv}" cx="28" cy="28" r="${r}" stroke-dasharray="${dash} ${c.toFixed(2)}" transform="rotate(-90 28 28)"/>
    </svg>
    <div class="gauge-pct ${lv}">${u.estimated ? "~" : ""}${pct}%</div>
    <div class="gauge-label">${esc(label)}</div>
    <div class="gauge-num">${fmt(u.used)} / ${fmt(u.limit)}</div>
    ${tags ? `<div class="tags">${tags}</div>` : ""}
  </div>`;
}

/** Quotas for what this stack runs (or already uses) up front, riskiest first; the rest folded away. */
function gauges(c: TopologyCluster, risks: ReadonlyMap<string, Risk>): string {
  if (!c.usages.length) return `<div class="no-usage">no live usage · run with --live</div>`;
  const risk = (u: ClusterUsage) => risks.get(riskKey(c.provider, u.key));
  const shown = c.usages.filter((u) => u.relevant || risk(u)).sort((a, b) => Number(!!risk(b)) - Number(!!risk(a)) || b.ratio - a.ratio);
  const rest = c.usages.filter((u) => !shown.includes(u));
  const ring = (u: ClusterUsage) => gauge(c.provider, u, risk(u));
  const more = rest.length
    ? `<details class="more"><summary>${rest.length} more quota${rest.length === 1 ? "" : "s"} this stack doesn't use</summary><div class="gauges">${rest.map(ring).join("")}</div></details>`
    : "";
  return `${shown.length ? `<div class="gauges">${shown.map(ring).join("")}</div>` : ""}${more}`;
}

const RISK_TEXT: Record<Exclude<Risk, "note">, string> = { over: "at the limit", warn: "near the limit", forecast: "runs out early" };

/** Everything that needs attention, gathered above the board. */
function banner(alerts: readonly Alert[], t: Topology): string {
  if (!alerts.length) return "";
  const name = (p: string) => t.clusters.find((c) => c.provider === p)?.displayName ?? p;
  const order: Risk[] = ["over", "warn", "forecast", "note"];
  const items = [...alerts]
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
    .map((a) => {
      if (a.kind === "note" || !a.key) return `<li class="note"><span class="kind">note</span>${esc(a.message)}</li>`;
      const u = t.clusters.find((c) => c.provider === a.provider)?.usages.find((x) => x.key === a.key);
      const when = /on track to run out around ([^,.]+(?:UTC)?)/.exec(a.message)?.[1];
      const detail = u ? `${fmt(u.used)} / ${fmt(u.limit)} (${u.estimated ? "~" : ""}${Math.round(u.ratio * 100)}%${u.estimated ? ", estimated" : ""})` : "";
      return `<li class="${a.kind}"><span class="kind">${RISK_TEXT[a.kind]}</span><a href="#${anchor(a.provider, a.key)}">${esc(name(a.provider))} · ${esc(quotaLabel(a.key))}</a> <span class="det">${esc(detail)}${when ? ` · out around ${esc(when)}` : ""}</span></li>`;
    });
  const serious = alerts.filter((a) => a.kind !== "note").length;
  return `<section class="alerts${alerts.some((a) => a.kind === "over" || a.kind === "warn") ? " hot" : ""}">
    <h3>${serious ? `${serious} quota${serious === 1 ? " needs" : "s need"} attention` : "Notes from providers"}</h3>
    <ul>${items.join("")}</ul>
  </section>`;
}

function node(n: TopologyNode): string {
  const url = n.outputs.url && /^https?:\/\//.test(n.outputs.url) ? n.outputs.url : undefined;
  const detail = url
    ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(url.replace(/^https?:\/\//, ""))}</a>`
    : n.resourceId
      ? `<code>${esc(n.resourceId)}</code>`
      : "";
  return `<div class="node layer-${n.layer} status-${n.status}">
    <div class="node-circle" data-node="${esc(n.component)}">
      <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${LAYER_ICON[n.layer]}</svg>
      <span class="dot" title="${n.status}"></span>
    </div>
    <div class="node-text">
      <div class="node-name">${esc(n.component)}</div>
      <div class="node-meta"><span class="pill">${n.layer}</span>${n.internal ? `<span class="pill internal" title="ingress: internal — only its wired callers may call it">🔒 internal</span>` : ""}<span class="state">${n.status}</span></div>
      ${detail ? `<div class="node-detail">${detail}</div>` : ""}
    </div>
  </div>`;
}

function tiers(components: string[], t: Topology, used: number[]): string {
  return used
    .map((tier) => {
      const here = components.filter((c) => TIER[t.nodes[c]!.layer] === tier);
      return `<div class="tier">${here.map((c) => node(t.nodes[c]!)).join("")}</div>`;
    })
    .join("");
}

function cluster(c: TopologyCluster, t: Topology, used: number[], risks: ReadonlyMap<string, Risk>): string {
  const running = c.components.filter((n) => t.nodes[n]!.status === "deployed").length;
  const badges = [
    c.commercialAllowed ? `<span class="badge">commercial OK</span>` : `<span class="badge warn">non-commercial</span>`,
    c.intentClause ? `<span class="badge">manual moves only</span>` : "",
  ].join("");
  return `<section class="cluster">
    <header>
      ${heptagon(30)}
      <div><h2>${esc(c.displayName)}</h2><div class="cluster-sub">${c.components.length} node${c.components.length === 1 ? "" : "s"} · ${running} running</div></div>
    </header>
    <div class="badges">${badges}</div>
    <div class="tiers">${tiers(c.components, t, used)}</div>
    ${gauges(c, risks)}
  </section>`;
}

/** Styles shared by `graph`'s page and the dashboard. */
export const GRAPH_CSS = `  :root { --bg:#f3f5f9; --dot:#d9dfe9; --card:#ffffff; --ink:#1b2230; --muted:#6a7385; --line:#d6dbe4; --accent:#3d6ef5;
    --ok:#22a55a; --warm:#f29d0c; --hot:#e5484d; --cross:#f2711c;
    --fe:#e6eeff; --fe-ink:#3d6ef5; --be:#e3f6ea; --be-ink:#1f9152; --db:#fff1df; --db-ink:#d07a00; --st:#f1e8ff; --st-ink:#8250df; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f131a; --dot:#1f2735; --card:#171c26; --ink:#e7ebf2; --muted:#8d97a8; --line:#2a3242;
    --accent:#8ea8ff; --fe:#1a2645; --fe-ink:#8ea8ff; --be:#15301f; --be-ink:#5ad08a; --db:#35260f; --db-ink:#f5b14a; --st:#2a1f42; --st-ink:#b794ff; } }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color:var(--ink);
    background: var(--bg) radial-gradient(var(--dot) 1.2px, transparent 1.2px) 0 0 / 22px 22px; }
  main { padding:30px 34px 44px; }
  h1 { font-size:24px; margin:0 0 4px; letter-spacing:-.01em; }
  .sub { color:var(--muted); margin-bottom:18px; }
  .chips { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:28px; }
  .chip { background:var(--card); border:1px solid var(--line); border-radius:999px; padding:5px 14px 5px 10px; font-size:13px; display:flex; align-items:center; gap:7px; box-shadow:0 1px 2px rgba(20,30,50,.05); }
  .chip i { width:9px; height:9px; border-radius:50%; display:inline-block; }
  .chip b { font-variant-numeric: tabular-nums; }
  .board { position:relative; display:flex; flex-wrap:wrap; gap:56px 96px; align-items:flex-start; padding:8px 6px 28px; }
  svg.wires { position:absolute; inset:0; pointer-events:none; overflow:visible; z-index:2; }
  .cluster { position:relative; z-index:1; background:var(--card); border:1.5px solid var(--line); border-radius:36px; padding:20px 22px 22px;
    min-width:min(320px, 100%); max-width:100%; flex:0 1 auto; box-shadow:0 10px 28px rgba(20,30,50,.07); }
  .cluster.pending { border-style:dashed; border-color:var(--hot); }
  .cluster header { display:flex; gap:12px; align-items:center; }
  .hept polygon { fill:var(--accent); opacity:.92; }
  .pending .hept polygon { fill:var(--hot); }
  .cluster h2 { font-size:17px; margin:0; }
  .cluster-sub { font-size:12px; color:var(--muted); }
  .badges { display:flex; gap:6px; flex-wrap:nowrap; margin:12px 0 0; height:22px; }
  .badge { font-size:11px; border:1px solid var(--line); border-radius:999px; padding:2px 10px; color:var(--muted); background:var(--bg); white-space:nowrap; }
  .badge.warn { color:var(--warm); border-color:var(--warm); }
  .tiers { margin:8px 0 4px; }
  .tier { min-height:150px; display:flex; gap:44px; justify-content:flex-start; align-items:center; padding:16px 8px 16px 28px; }
  .tier + .tier { border-top:1px dashed var(--line); }
  .node { display:flex; align-items:center; gap:14px; }
  .node-text { min-width:0; max-width:170px; }
  .node-circle { position:relative; flex:0 0 auto; width:80px; height:80px; border-radius:50%; display:grid; place-items:center; border:3px solid var(--ok);
    box-shadow:0 0 0 6px color-mix(in srgb, var(--ok) 12%, transparent); }
  .layer-frontend .node-circle { background:var(--fe); color:var(--fe-ink); }
  .layer-backend .node-circle { background:var(--be); color:var(--be-ink); }
  .layer-database .node-circle { background:var(--db); color:var(--db-ink); }
  .layer-storage .node-circle { background:var(--st); color:var(--st-ink); }
  .status-planned .node-circle { border:3px dashed var(--muted); box-shadow:none; }
  .status-unplaced .node-circle { border:3px dashed var(--hot); box-shadow:none; }
  .dot { position:absolute; right:3px; bottom:3px; width:15px; height:15px; border-radius:50%; border:2.5px solid var(--card); background:var(--ok); }
  .status-planned .dot { background:var(--muted); } .status-unplaced .dot { background:var(--hot); }
  .node-name { font-weight:650; font-size:15px; }
  .node-meta { display:flex; gap:6px; align-items:center; margin-top:3px; font-size:11px; color:var(--muted); }
  .pill { border-radius:999px; padding:1px 8px; background:var(--bg); border:1px solid var(--line); }
  .status-deployed .state { color:var(--ok); font-weight:600; }
  .status-unplaced .state { color:var(--hot); font-weight:600; }
  .node-detail { font-size:11.5px; margin-top:4px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .node-detail a { color:var(--accent); text-decoration:none; }
  code { font:11.5px ui-monospace, SFMono-Regular, Menlo, monospace; color:var(--muted); }
  .gauges { display:flex; gap:8px; flex-wrap:wrap; justify-content:center; margin-top:10px; padding:12px 10px; border-radius:26px; background:var(--bg); }
  .gauge { position:relative; width:96px; text-align:center; padding:4px 2px; border-radius:14px; scroll-margin:80px; }
  .gauge.risky { background:color-mix(in srgb, var(--hot) 8%, transparent); }
  .gauge:target { outline:2px solid var(--accent); }
  .gauge svg { display:block; margin:0 auto; }
  .gauge .track { fill:none; stroke:var(--line); stroke-width:6; }
  .gauge .arc { fill:none; stroke-width:6; stroke-linecap:round; }
  .arc.ok { stroke:var(--ok); } .arc.warm { stroke:var(--warm); } .arc.hot { stroke:var(--hot); }
  .gauge-pct { position:absolute; top:19px; left:0; right:0; font-size:12px; font-weight:700; font-variant-numeric: tabular-nums; }
  .gauge-pct.hot { color:var(--hot); } .gauge-pct.warm { color:var(--warm); }
  .gauge-label { font-size:11px; color:var(--muted); line-height:1.25; margin-top:4px; overflow-wrap:anywhere; }
  .gauge-num { font-size:10.5px; color:var(--muted); font-variant-numeric: tabular-nums; opacity:.85; }
  .tags { display:flex; flex-wrap:wrap; gap:3px; justify-content:center; margin-top:3px; }
  .tag { font-size:9.5px; line-height:1; padding:3px 6px; border-radius:999px; border:1px solid var(--line); color:var(--muted); background:var(--card); }
  .tag.soon { color:var(--warm); border-color:var(--warm); }
  .more { margin-top:8px; contain:inline-size; }
  .more summary { cursor:pointer; font-size:12px; color:var(--muted); text-align:center; list-style:none; padding:6px; }
  .more summary::-webkit-details-marker { display:none; }
  .more summary::before { content:"▸ "; } .more[open] summary::before { content:"▾ "; }
  .more .gauges { margin-top:4px; opacity:.85; }
  .alerts { background:var(--card); border:1.5px solid var(--warm); border-radius:20px; padding:12px 18px; margin:-10px 0 26px; max-width:960px; }
  .alerts.hot { border-color:var(--hot); }
  .alerts h3 { margin:0 0 6px; font-size:14px; }
  .alerts ul { margin:0; padding:0; list-style:none; display:grid; gap:5px; }
  .alerts li { font-size:13px; display:flex; gap:8px; align-items:baseline; flex-wrap:wrap; }
  .alerts a { color:var(--ink); font-weight:600; text-decoration:none; } .alerts a:hover { text-decoration:underline; }
  .alerts .det { color:var(--muted); font-variant-numeric: tabular-nums; }
  .alerts .kind { font-size:11px; font-weight:700; border-radius:999px; padding:1px 9px; color:#fff; background:var(--warm); white-space:nowrap; }
  .alerts .over .kind, .alerts .warn .kind { background:var(--hot); }
  .alerts .note .kind { background:var(--muted); }
  .no-usage { font-size:12px; color:var(--muted); margin-top:10px; padding:10px 14px; border-radius:999px; background:var(--bg); text-align:center; }
  .legend { display:flex; gap:22px; flex-wrap:wrap; color:var(--muted); font-size:12px; margin-top:6px; align-items:center; }
  .legend .ln::before { content:""; display:inline-block; width:24px; height:0; border-top:2px solid var(--muted); vertical-align:middle; margin-right:6px; }
  .legend .ln.cross::before { border-top:2px dashed var(--cross); }
  .legend .ring::before { content:""; display:inline-block; width:12px; height:12px; border-radius:50%; border:2.5px solid var(--ok); vertical-align:middle; margin-right:6px; }
  .legend .ring.planned::before { border:2.5px dashed var(--muted); }
  .wire-label { font:600 11px ui-sans-serif, system-ui, sans-serif; fill:var(--muted); paint-order:stroke; stroke:var(--card); stroke-width:6px; stroke-linejoin:round; }
  .wire-label.cross { fill:var(--cross); }
  .wire-label.mesh-verified { fill:var(--ok); } .wire-label.mesh-bad { fill:var(--hot); }
  .pill { white-space:nowrap; }
  .pill.internal { color:var(--ok); border-color:var(--ok); }
  .wire-hit { pointer-events:stroke; cursor:pointer; }
  .wire-label.wire-pick { pointer-events:auto; cursor:pointer; }
`;

/**
 * Draws the wiring as curved edges between `.node-circle[data-node]` elements inside `board`, into `svg`.
 * Browser code, shared by `graph`'s page and the dashboard; `onPick(edge)` makes the wires clickable.
 */
export const WIRES_JS = `const LOCK = { verified: "🔒 ", report: "🔓 ", unprotected: "⚠ ", rejected: "⚠ ", unverified: "◌ ", "not-deployed": "◌ ", unchecked: "◌ " };
function drawWires(board, svg, EDGES, onPick) {
  const b = board.getBoundingClientRect();
  svg.setAttribute("width", board.scrollWidth); svg.setAttribute("height", board.scrollHeight);
  const ns = "http://www.w3.org/2000/svg";
  svg.innerHTML = '<defs><marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--muted)"/></marker>'
    + '<marker id="arrx" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--cross)"/></marker></defs>';
  const circle = (name) => { const el = board.querySelector('.node-circle[data-node="' + CSS.escape(name) + '"]'); if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left - b.left + board.scrollLeft + r.width / 2, y: r.top - b.top + r.height / 2, r: r.width / 2 + 6 }; };
  const labels = [];
  EDGES.forEach((e, i) => {
    const a = circle(e.from), z = circle(e.to); if (!a || !z) return;
    const dx = z.x - a.x, dy = z.y - a.y, len = Math.hypot(dx, dy) || 1, ux = dx / len, uy = dy / len;
    // Same column: straight down. Otherwise arc downward, away from the names right of each circle.
    const straight = Math.abs(dx) < 12;
    // Same row: dip well below the circles, or the wire runs through the names beside them.
    const sameRow = Math.abs(dy) < 20;
    const bend = straight ? 0 : sameRow ? (a.r + 22) * 2 * (ux >= 0 ? 1 : -1) : Math.min(90, 0.22 * len) * (ux >= 0 ? 1 : -1) * (i % 2 && !e.crossCloud ? 0.6 : 1);
    const mx = (a.x + z.x) / 2 - uy * bend, my = (a.y + z.y) / 2 + ux * bend;
    // Leave and enter each rim heading toward the control point, so the arc starts below the text.
    const sx = mx - a.x, sy = my - a.y, sl = Math.hypot(sx, sy) || 1, ex = z.x - mx, ey = z.y - my, el = Math.hypot(ex, ey) || 1;
    const x1 = a.x + (sx / sl) * a.r, y1 = a.y + (sy / sl) * a.r, x2 = z.x - (ex / el) * (z.r + 3), y2 = z.y - (ey / el) * (z.r + 3);
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", "M" + x1 + " " + y1 + " Q" + mx + " " + my + " " + x2 + " " + y2);
    p.setAttribute("fill", "none");
    p.setAttribute("stroke", e.crossCloud ? "var(--cross)" : "var(--muted)");
    p.setAttribute("stroke-width", "2"); p.setAttribute("stroke-linecap", "round");
    if (e.crossCloud) p.setAttribute("stroke-dasharray", "7 6");
    p.setAttribute("marker-end", e.crossCloud ? "url(#arrx)" : "url(#arr)");
    svg.appendChild(p);
    if (onPick) {
      // A wide invisible stroke on top, so a thin wire is easy to click.
      const hit = document.createElementNS(ns, "path");
      hit.setAttribute("d", p.getAttribute("d")); hit.setAttribute("fill", "none"); hit.setAttribute("stroke", "transparent");
      hit.setAttribute("stroke-width", "14"); hit.setAttribute("class", "wire-hit");
      hit.addEventListener("click", () => onPick(e)); hit.appendChild(document.createElementNS(ns, "title")).textContent = e.from + " → " + e.to;
      svg.appendChild(hit);
    }
    const tx = document.createElementNS(ns, "text");
    // Straight edges: label on the left of the line, clear of the names on the right.
    tx.setAttribute("x", straight ? x1 - 10 : (x1 + 2 * mx + x2) / 4); tx.setAttribute("y", (y1 + 2 * my + y2) / 4 + 4);
    tx.setAttribute("text-anchor", straight ? "end" : "middle");
    const meshClass = e.mesh === "verified" ? " mesh-verified" : e.mesh === "unprotected" || e.mesh === "rejected" ? " mesh-bad" : "";
    tx.setAttribute("class", "wire-label" + (e.crossCloud ? " cross" : "") + meshClass);
    tx.textContent = (e.mesh ? LOCK[e.mesh] : "") + e.keys.join(", ");
    if (e.mesh) { const t = document.createElementNS(ns, "title"); t.textContent = "mesh: " + e.mesh; tx.appendChild(t); }
    if (onPick) { tx.classList.add("wire-pick"); tx.addEventListener("click", () => onPick(e)); }
    labels.push(tx);
  });
  // Labels after every edge, so no edge runs over a label.
  for (const tx of labels) svg.appendChild(tx);
}
`;

/**
 * A self-contained page (no network, no external scripts) drawn as a graph:
 * one rounded cluster per provider, components as round nodes in aligned rows
 * (entry → services → data), wiring as curved edges, free-tier usage as rings.
 */
export function renderHtml(t: Topology, generatedAt: Date, alerts: readonly Alert[] = []): string {
  const s = t.summary;
  const risks = new Map(alerts.filter((a) => a.key && a.kind !== "note").map((a) => [riskKey(a.provider, a.key!), a.kind]));
  const used = [...new Set(Object.values(t.nodes).map((n) => TIER[n.layer]))].sort();
  const pending = t.unplaced.length
    ? `<section class="cluster pending">
        <header>${heptagon(30)}<div><h2>Pending</h2><div class="cluster-sub">no provider fits · <code>freeweave plan -v</code></div></div></header>
        <div class="badges"><span class="badge warn">unplaced</span></div>
        <div class="tiers">${tiers(t.unplaced, t, used)}</div></section>`
    : "";
  const edges = JSON.stringify(t.edges).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t.project)} · FreeWeave</title>
<style>
${GRAPH_CSS}</style>
</head>
<body>
<main>
  <h1>${esc(t.project)}</h1>
  <div class="sub">${t.usage} · ${t.clusters.length} provider cluster${t.clusters.length === 1 ? "" : "s"} · generated ${esc(generatedAt.toISOString().replace("T", " ").slice(0, 16))} UTC by FreeWeave</div>
  <div class="chips">
    <span class="chip"><i style="background:var(--ok)"></i><b>${s.deployed}</b> running</span>
    <span class="chip"><i style="background:var(--muted)"></i><b>${s.planned}</b> planned</span>
    <span class="chip"><i style="background:var(--hot)"></i><b>${s.unplaced}</b> pending</span>
    <span class="chip"><i style="background:var(--cross)"></i><b>${s.crossCloudEdges}</b> cross-cloud link${s.crossCloudEdges === 1 ? "" : "s"}</span>
    ${s.meshEdges ? `<span class="chip" title="from the last \`freeweave mesh status\` or \`up\`"><i style="background:var(--ok)"></i><b>${s.meshVerified}/${s.meshEdges}</b> private link${s.meshEdges === 1 ? "" : "s"} verified</span>` : ""}
  </div>
  ${banner(alerts, t)}
  <div class="board" id="board">
    <svg class="wires" id="wires"></svg>
    ${t.clusters.map((c) => cluster(c, t, used, risks)).join("")}
    ${pending}
  </div>
  <div class="legend"><span class="ring">running</span><span class="ring planned">planned</span><span class="ln">wired in the same provider</span><span class="ln cross">cross-cloud (latency, egress)</span>${s.meshEdges ? `<span>🔒 private, verified · 🔓 report mode · ⚠ open or refused · ◌ not checked (<code>freeweave mesh status</code>)</span>` : ""}</div>
</main>
<script>
const EDGES = ${edges};
${WIRES_JS}
function draw() { drawWires(document.getElementById("board"), document.getElementById("wires"), EDGES); }
addEventListener("load", draw); addEventListener("resize", draw);
// Opening "more quotas" or wrapping cards moves the nodes, so redraw on any size change.
document.addEventListener("toggle", draw, true);
if (window.ResizeObserver) new ResizeObserver(draw).observe(document.getElementById("board"));
</script>
</body>
</html>
`;
}

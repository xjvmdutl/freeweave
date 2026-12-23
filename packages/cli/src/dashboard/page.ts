import { GRAPH_CSS, heptagon, LAYER_ICON, TIER, WIRES_JS } from "../graph/html.js";

const embed = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

const CSS = `
  body { background-attachment: fixed; }
  .top { position:sticky; top:0; z-index:20; display:flex; gap:14px; align-items:center; flex-wrap:wrap; padding:12px 24px;
    background:color-mix(in srgb, var(--card) 92%, transparent); border-bottom:1px solid var(--line); backdrop-filter: blur(6px); }
  .top h1 { font-size:19px; margin:0; }
  .top .file { color:var(--muted); font-size:12px; }
  .top .demo { background:#fef3c7; color:#92400e; border:1px solid #f59e0b; border-radius:999px; padding:2px 10px; font-size:12px; font-weight:600; }
  .top .env-badge { background:#e0f2fe; color:#075985; border:1px solid #38bdf8; border-radius:999px; padding:2px 10px; font-size:12px; font-weight:650; }
  .top .env-badge.prod { background:#fee2e2; color:#991b1b; border-color:#f87171; }
  .top label { font-size:12px; color:var(--muted); display:flex; gap:6px; align-items:center; }
  .top .spacer { flex:1; }
  button, select, input, textarea { font:inherit; font-size:13px; color:var(--ink); }
  button { border:1px solid var(--line); background:var(--card); border-radius:999px; padding:5px 14px; cursor:pointer; }
  button:hover { border-color:var(--accent); }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; font-weight:600; }
  button.danger { color:var(--hot); border-color:var(--hot); }
  button.sm { padding:2px 10px; font-size:12px; }
  button:disabled { opacity:.5; cursor:default; }
  select, input, textarea { border:1px solid var(--line); background:var(--bg); border-radius:8px; padding:4px 8px; min-width:0; }
  a.ext { color:var(--accent); text-decoration:none; font-size:12px; }
  a.ext:hover { text-decoration:underline; }
  .layout { display:grid; grid-template-columns:minmax(0,1fr) 420px; min-height:calc(100vh - 60px); }
  @media (max-width: 1000px) { .layout { grid-template-columns:1fr; } }
  .canvas { padding:22px 26px 40px; overflow:auto; }
  .panel { border-left:1px solid var(--line); background:var(--card); padding:0 0 30px; overflow:auto; max-height:calc(100vh - 60px); position:sticky; top:60px; }
  .tabs { display:flex; flex-wrap:wrap; gap:4px; padding:10px 12px; border-bottom:1px solid var(--line); position:sticky; top:0; background:var(--card); z-index:2; }
  .tabs button { border:none; padding:5px 10px; border-radius:8px; }
  .tabs button.on { background:var(--bg); font-weight:650; }
  .tabs .count { background:var(--hot); color:#fff; border-radius:999px; padding:0 6px; font-size:11px; margin-left:4px; }
  .body { padding:12px 18px; }
  .body h3 { margin:6px 0 10px; font-size:16px; display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  .body h4 { margin:18px 0 6px; font-size:13px; color:var(--muted); text-transform:uppercase; letter-spacing:.04em; }
  .row { display:grid; grid-template-columns:130px minmax(0,1fr); gap:6px 10px; align-items:center; margin:6px 0; }
  .row label { font-size:12.5px; color:var(--muted); overflow-wrap:anywhere; }
  .row input[type=text], .row input[type=number], .row input[type=password], .row select { width:100%; }
  .help { font-size:11.5px; color:var(--muted); margin:2px 0 6px; }
  .kv { width:100%; border-collapse:collapse; font-size:12.5px; }
  .kv td, .kv th { border-bottom:1px solid var(--line); padding:5px 4px; text-align:left; vertical-align:middle; }
  .kv th { color:var(--muted); font-weight:600; font-size:11.5px; }
  .kv input { width:100%; }
  .kv .x { border:none; padding:2px 8px; color:var(--hot); }
  .inline { display:flex; gap:6px; align-items:center; margin:6px 0; flex-wrap:wrap; }
  .inline input { flex:1 1 90px; }
  .btns { display:flex; gap:6px; flex-wrap:wrap; margin:8px 0; }
  .note { font-size:12px; color:var(--muted); background:var(--bg); border-radius:10px; padding:8px 10px; margin:8px 0; }
  .note.warn { color:var(--ink); border:1px solid var(--warm); }
  .note.bad { color:var(--ink); border:1px solid var(--hot); }
  .note code, .help code { color:var(--ink); }
  .error { white-space:pre-wrap; background:var(--card); border:1.5px solid var(--hot); border-radius:16px; padding:14px 18px; margin-bottom:20px; font:12.5px ui-monospace, monospace; }
  .chip.clickable { cursor:pointer; }
  .chip.clickable:hover { border-color:var(--accent); }
  .chip.bad { border-color:var(--hot); }
  .chip.warn { border-color:var(--warm); }
  .node { cursor:pointer; border-radius:999px; padding:2px 10px 2px 2px; }
  .node.selected { background:color-mix(in srgb, var(--accent) 14%, transparent); outline:2px solid var(--accent); }
  .layer-queue .node-circle { background:var(--be); color:var(--be-ink); }
  .layer-observability .node-circle { background:var(--st); color:var(--st-ink); }
  .layer-email .node-circle { background:var(--be); color:var(--be-ink); }
  .pill.warn { color:var(--warm); border-color:var(--warm); }
  .pill.bad { color:var(--hot); border-color:var(--hot); }
  .pill.ok { color:var(--ok); border-color:var(--ok); }
  .handle { position:absolute; top:-4px; right:-4px; width:22px; height:22px; border-radius:50%; background:var(--accent); color:#fff;
    font:700 15px/22px ui-sans-serif, system-ui, sans-serif; text-align:center; cursor:crosshair; opacity:.25; touch-action:none; user-select:none; }
  .node:hover .handle, .node.selected .handle { opacity:1; }
  svg.drag { position:absolute; inset:0; pointer-events:none; overflow:visible; z-index:4; }
  .board { min-height:200px; }
  .empty { color:var(--muted); padding:30px; }
  .bar { height:8px; border-radius:999px; background:var(--line); overflow:hidden; margin:3px 0 2px; }
  .bar i { display:block; height:100%; background:var(--ok); }
  .bar i.warn { background:var(--hot); } .bar i.warm { background:var(--warm); }
  .quota { margin:8px 0; font-size:12.5px; }
  .quota .n { color:var(--muted); font-variant-numeric:tabular-nums; float:right; }
  .quota.warn .lbl { color:var(--hot); font-weight:650; }
  .place { border:1px solid var(--line); border-radius:14px; padding:10px 12px; margin:8px 0; }
  .place .head { display:flex; justify-content:space-between; gap:8px; font-weight:650; align-items:center; flex-wrap:wrap; }
  .place .why { font-size:12px; color:var(--muted); margin-top:4px; }
  .place ul { margin:4px 0 0 16px; padding:0; font-size:12px; color:var(--muted); }
  .place.unplaced { border-color:var(--hot); }
  .orphans { margin-top:16px; max-width:960px; }
  pre.log { background:#10141c; color:#dbe3f0; border-radius:12px; padding:10px 12px; font:12px/1.45 ui-monospace, monospace;
    white-space:pre-wrap; overflow-wrap:anywhere; max-height:60vh; overflow:auto; min-height:120px; }
  dialog { border:1px solid var(--line); border-radius:18px; padding:18px 20px; background:var(--card); color:var(--ink); max-width:540px; width:calc(100% - 40px); }
  dialog::backdrop { background:rgba(10,15,25,.45); }
  dialog h3 { margin:0 0 10px; }
  dialog .actions { display:flex; gap:8px; justify-content:flex-end; margin-top:16px; }
  dialog label.choice { display:flex; gap:8px; align-items:flex-start; margin:6px 0; font-size:13px; }
  #toast { position:fixed; left:50%; bottom:22px; transform:translateX(-50%); z-index:50; max-width:min(720px, 92vw); display:none;
    background:var(--card); border:1.5px solid var(--accent); border-radius:14px; padding:10px 16px; box-shadow:0 10px 28px rgba(20,30,50,.2); white-space:pre-wrap; font-size:13px; }
  #toast.bad { border-color:var(--hot); }
`;

/**
 * The dashboard: one self-contained page (no network but this server, no external scripts or fonts).
 * It draws the stack like `freeweave graph` (same styles and wire drawing) and edits it through the API.
 * The token comes from the page's own address and goes back in a header on every call.
 */
export function renderDashboardPage(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<link rel="icon" href="data:,">
<title>FreeWeave dashboard</title>
<style>
${GRAPH_CSS}${CSS}</style>
</head>
<body>
<div class="top">
  <h1 id="project">FreeWeave</h1><span class="env-badge" id="envbadge" hidden></span><span class="demo" id="demo" hidden>DEMO · made-up data, nothing is deployed</span><span class="file" id="file"></span>
  <label>usage <select id="usage"><option>personal</option><option>commercial</option></select></label>
  <label>region hint <select id="region"></select></label>
  <span class="spacer"></span>
  <span class="file" id="busy"></span>
  <button id="reload" title="Read stack.yaml again">Reload</button>
  <button id="deploy" class="primary">Deploy…</button>
</div>
<div class="layout">
  <div class="canvas">
    <div id="error"></div>
    <div class="chips" id="chips"></div>
    <div class="board" id="board"></div>
    <div id="orphans"></div>
    <div class="legend"><span class="ring">running</span><span class="ring planned">planned</span><span class="ln">wired in the same provider</span><span class="ln cross">cross-cloud (latency, egress)</span><span>Drag a block's <b>+</b> onto another block to wire them. Click a wire to remove it.</span></div>
  </div>
  <aside class="panel">
    <div class="tabs" id="tabs"></div>
    <div class="body" id="panel"></div>
  </aside>
</div>
<dialog id="dlg"></dialog>
<div id="toast" role="status"></div>
<script nonce="${nonce}">
"use strict";
const TOKEN = new URLSearchParams(location.search).get("token") || "";
const ICON = ${embed(LAYER_ICON)};
const TIER = ${embed(TIER)};
const HEPT = ${embed(heptagon(30))};
const TABS = [["block", "Block"], ["add", "Add"], ["health", "Health"], ["plan", "Placement"], ["checks", "Checks"], ["usage", "Usage"], ["deploy", "Deploy"], ["secrets", "Secrets"]];
${WIRES_JS}
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const REF = (c, o) => "$" + "{" + c + "." + o + "}";
let V = null, selected = null, tab = "block", planCache = null, usageCache = null, checksCache = null, healthCache = null;
let deployLog = [], deployState = { running: false, action: null, exitCode: null }, taskEvents = 0;

async function api(method, path, body) {
  const headers = { "X-FreeWeave-Token": TOKEN };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(path, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
  let j = {};
  try { j = await r.json(); } catch (e) { /* not JSON */ }
  if (!r.ok) { const err = new Error(j.error || ("HTTP " + r.status)); err.status = r.status; throw err; }
  return j;
}
let toastTimer = 0;
function toast(msg, bad) {
  const t = $("#toast"); t.textContent = msg; t.className = bad ? "bad" : ""; t.style.display = "block";
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.style.display = "none"; }, bad ? 12000 : 7000);
}
async function load() {
  try { V = await api("GET", "/api/stack"); } catch (e) { V = { error: e.message }; }
  planCache = null; render();
}
async function change(changes) {
  try {
    const r = await api("POST", "/api/edit", { version: V.version, changes: changes });
    V = r; planCache = null; render();
    fetchChecks(false);
    fetchHealth(false);
    if (r.note) toast(r.note);
    return true;
  } catch (e) {
    toast(e.message, true);
    if (e.status === 409) await load();
    return false;
  }
}
function switchTab(next) { tab = next; renderTabs(); renderPanel(); }

// ---------- canvas ----------
function render() {
  $("#project").textContent = V.project || "FreeWeave";
  const badge = $("#envbadge");
  if (V.environment) {
    badge.textContent = "env: " + V.environment;
    badge.className = "env-badge" + (/^prod/i.test(V.environment) ? " prod" : "");
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
  $("#demo").hidden = !V.demo;
  $("#file").textContent = V.file ? V.file + (V.preview ? " · preview: no accounts registered, every provider considered" : "") : "";
  document.title = (V.project || "stack") + (V.environment ? " [" + V.environment + "]" : "") + " · FreeWeave dashboard";
  $("#error").innerHTML = V.error ? '<div class="error">' + esc(V.error) + "</div>" : "";
  $("#usage").value = V.usage || "personal";
  const regions = (V.schema && V.schema.regions) || [];
  $("#region").innerHTML = '<option value="">(none)</option>' + regions.map((r) => "<option" + (r === V.regionHint ? " selected" : "") + ">" + esc(r) + "</option>").join("");
  $("#busy").textContent = deployState.running ? (deployState.action || "working") + "…" : "";
  $("#deploy").disabled = !V.topology || deployState.running;
  renderChips(); renderBoard(); renderOrphans(); renderTabs(); renderPanel();
}
function renderChips() {
  if (!V.topology) { $("#chips").innerHTML = ""; return; }
  const s = V.topology.summary;
  const chip = (color, n, what) => '<span class="chip"><i style="background:var(' + color + ')"></i><b>' + n + "</b> " + what + "</span>";
  let html = chip("--ok", s.deployed, "running") + chip("--muted", s.planned, "planned") + chip("--hot", s.unplaced, "pending") + chip("--cross", s.crossCloudEdges, "cross-cloud link" + (s.crossCloudEdges === 1 ? "" : "s"));
  if (checksCache && !checksCache.error) {
    const guards = checksCache.guards || [];
    const unreg = checksCache.unregisteredBilling || [];
    if (!guards.length && !unreg.length) {
      html += '<span class="chip clickable" data-jump="checks"><i style="background:var(--ok)"></i>Spend: <b>$0</b> (free plans)</span>';
    } else {
      for (const g of guards) {
        html += '<span class="chip clickable' + (g.blocks ? " bad" : "") + '" data-jump="checks"><i style="background:var(' + (g.blocks ? "--hot" : "--ok") + ')"></i><b>' + esc(g.provider) + "</b> guard " + (g.blocks ? "off" : "on") + "</span>";
      }
      for (const id of unreg) {
        html += '<span class="chip clickable warn" data-jump="checks"><i style="background:var(--warm)"></i><b>' + esc(id) + "</b> needs guard</span>";
      }
    }
  }
  if (usageCache && usageCache.providers && usageCache.providers.length) {
    const over = usageCache.providers.some((p) => p.usages.some((q) => q.ratio >= 1 || (q.projectedRatio !== null && q.projectedRatio > 1)));
    html += '<span class="chip clickable' + (over ? " bad" : "") + '" data-jump="usage"><i style="background:var(' + (over ? "--hot" : "--ok") + ')"></i>' + (over ? "<b>Projected: over free tier</b>" : "Projected: <b>$0</b>/mo") + "</span>";
  }
  $("#chips").innerHTML = html;
}
$("#chips").addEventListener("click", (ev) => {
  const j = ev.target.closest("[data-jump]");
  if (j) switchTab(j.getAttribute("data-jump"));
});
function nodeHtml(name) {
  const t = V.topology, n = t.nodes[name], c = V.components[name];
  const sel = selected && selected.kind === "node" && selected.name === name;
  const where = n.provider ? (V.schema.providers[n.provider] || n.provider) : "no provider fits";
  const h = healthCache && healthCache.blocks && healthCache.blocks[name];
  const badHealth = h && (h.status === "missing" || (h.errors && h.errors.length > 0));
  const cronCount = c && c.schedules ? c.schedules.length : 0;
  return '<div class="node layer-' + esc(n.layer) + " status-" + esc(n.status) + (sel ? " selected" : "") + '" data-select="' + esc(name) + '">'
    + '<div class="node-circle" data-node="' + esc(name) + '"><svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICON[n.layer] || "") + "</svg>"
    + '<span class="dot" title="' + esc(n.status) + '"></span><span class="handle" data-from="' + esc(name) + '" title="Drag onto another block to wire ' + esc(name) + ' to it">+</span></div>'
    + '<div class="node-text"><div class="node-name">' + esc(name) + (badHealth ? ' <span title="Health issue" style="color:var(--hot)">⚠</span>' : "") + '</div><div class="node-meta"><span class="pill">' + esc(n.layer) + "</span>"
    + (n.internal ? '<span class="pill internal">internal</span>' : "")
    + (cronCount ? '<span class="pill">' + cronCount + " cron" + (cronCount === 1 ? "" : "s") + "</span>" : "")
    + (c && c.relocation ? '<span class="pill warn">moving</span>' : "")
    + '<span class="state">' + esc(n.status) + "</span></div>"
    + '<div class="node-detail">' + esc(where) + "</div></div></div>";
}
function tiersHtml(names, used) {
  return used.map((tier) => '<div class="tier">' + names.filter((c) => TIER[V.topology.nodes[c].layer] === tier).map(nodeHtml).join("") + "</div>").join("");
}
function renderBoard() {
  const board = $("#board"), t = V.topology;
  if (!t) { board.innerHTML = '<div class="empty">Nothing to draw.</div>'; return; }
  const used = Array.from(new Set(Object.values(t.nodes).map((n) => TIER[n.layer]))).sort();
  const clusters = t.clusters.map((c) => '<section class="cluster"><header>' + HEPT + "<div><h2>" + esc(c.displayName) + '</h2><div class="cluster-sub">'
    + c.components.length + " node" + (c.components.length === 1 ? "" : "s") + (V.preview ? " · preview" : "") + '</div></div></header><div class="badges">'
    + (c.commercialAllowed ? '<span class="badge">commercial OK</span>' : '<span class="badge warn">non-commercial</span>')
    + (c.intentClause ? '<span class="badge">manual moves only</span>' : "") + '</div><div class="tiers">' + tiersHtml(c.components, used) + "</div></section>").join("");
  const pending = t.unplaced.length ? '<section class="cluster pending"><header>' + HEPT + '<div><h2>Pending</h2><div class="cluster-sub">no provider fits: see Placement</div></div></header><div class="badges"><span class="badge warn">unplaced</span></div><div class="tiers">' + tiersHtml(t.unplaced, used) + "</div></section>" : "";
  board.innerHTML = '<svg class="wires" id="wires"></svg><svg class="drag" id="drag"></svg>' + clusters + pending;
  redraw();
}
function renderOrphans() {
  const el = $("#orphans");
  const list = (V && V.orphans) || [];
  if (!list.length) { el.innerHTML = ""; return; }
  el.innerHTML = '<div class="note warn orphans"><b>Still deployed on providers (removed from stack.yaml):</b>'
    + list.map((o) => '<div class="inline" style="margin:6px 0 0"><span><b>' + esc(o.component) + "</b> (" + esc(o.layer) + " on " + esc(V.schema.providers[o.provider] || o.provider) + " · <code>" + esc(o.resourceId) + "</code>)</span>"
      + (o.consoleUrl ? '<a class="ext" href="' + esc(o.consoleUrl) + '" target="_blank" rel="noopener noreferrer">Console ↗</a>' : "")
      + '<button class="danger sm" data-orphan-del="' + esc(o.component) + '"' + (deployState.running ? " disabled" : "") + ">Delete on provider…</button></div>").join("")
    + "</div>";
  el.querySelectorAll("[data-orphan-del]").forEach((b) => b.addEventListener("click", () => {
    const o = list.find((x) => x.component === b.getAttribute("data-orphan-del"));
    if (o) openDestroy(o.component, { provider: o.provider, resourceId: o.resourceId, stateful: o.stateful });
  }));
}
function redraw() { const svg = $("#wires"); if (svg && V && V.topology) drawWires($("#board"), svg, V.topology.edges, pickEdge); }
addEventListener("resize", redraw);
if (window.ResizeObserver) new ResizeObserver(redraw).observe($("#board"));

function pickEdge(e) { selected = { kind: "edge", edge: e }; tab = "block"; renderBoard(); renderTabs(); renderPanel(); }
$("#board").addEventListener("click", (ev) => {
  if (ev.target.closest(".handle")) return;
  const n = ev.target.closest("[data-select]");
  if (!n) return;
  selected = { kind: "node", name: n.getAttribute("data-select") }; tab = "block";
  renderBoard(); renderTabs(); renderPanel();
});

// Drag from a block's + onto another block to wire them.
let drag = null;
$("#board").addEventListener("pointerdown", (ev) => {
  const h = ev.target.closest(".handle");
  if (!h) return;
  ev.preventDefault();
  const b = $("#board").getBoundingClientRect(), r = h.getBoundingClientRect();
  drag = { from: h.getAttribute("data-from"), x: r.left - b.left + r.width / 2, y: r.top - b.top + r.height / 2 };
  document.addEventListener("pointermove", dragMove);
  document.addEventListener("pointerup", dragEnd, { once: true });
});
function dragMove(ev) {
  if (!drag) return;
  const b = $("#board").getBoundingClientRect();
  $("#drag").innerHTML = '<line x1="' + drag.x + '" y1="' + drag.y + '" x2="' + (ev.clientX - b.left) + '" y2="' + (ev.clientY - b.top) + '" stroke="var(--accent)" stroke-width="2.5" stroke-dasharray="6 5"/>';
}
function dragEnd(ev) {
  document.removeEventListener("pointermove", dragMove);
  const from = drag && drag.from; drag = null;
  const svg = $("#drag"); if (svg) svg.innerHTML = "";
  const el = document.elementFromPoint(ev.clientX, ev.clientY);
  const target = el && el.closest(".node-circle");
  if (from && target && target.getAttribute("data-node") !== from) openWire(from, target.getAttribute("data-node"));
}

// ---------- dialogs ----------
function dialog(html, onSubmit) {
  const d = $("#dlg");
  d.innerHTML = html;
  d.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => d.close()));
  const ok = d.querySelector("[data-ok]");
  if (ok) ok.addEventListener("click", async () => { ok.disabled = true; const done = await onSubmit(d); ok.disabled = false; if (done !== false) d.close(); });
  d.showModal();
  return d;
}
function suggestKey(to, out, layer) {
  if (layer === "database" && out === "url") return "DATABASE_URL";
  if (layer === "observability" && out === "otlpUrl") return "OTEL_EXPORTER_OTLP_ENDPOINT";
  if (layer === "observability" && out === "otlpHeaders") return "OTEL_EXPORTER_OTLP_HEADERS";
  if (layer === "email" && out === "apiKey") return "MAIL_API_KEY";
  if (layer === "email" && out === "from") return "MAIL_FROM";
  return (to + "_" + out.replace(/([a-z0-9])([A-Z])/g, "$1_$2")).toUpperCase().replace(/[^A-Z0-9_]/g, "_").replace(/^([0-9])/, "_$1");
}
function openWire(from, to) {
  const a = V.components[from], b = V.components[to];
  const kinds = [];
  if (a.layer === "backend" && b.layer === "queue") kinds.push(["consumes", "Consume its messages: <code>consumes: [" + esc(to) + "]</code>"]);
  if (a.layer === "frontend" && b.layer === "backend") kinds.push(["proxy", "Proxy a path to it: one origin, first-party cookies, no CORS"]);
  kinds.push(["env", "Pass one of its outputs as an env variable"]);
  const outs = b.outputs.map((o) => '<option value="' + esc(o.name) + '"' + (o.secret && a.layer === "frontend" ? " disabled" : "") + ">" + esc(o.name) + (o.secret ? " (secret)" : "") + "</option>").join("");
  const d = dialog("<h3>Wire " + esc(from) + " → " + esc(to) + "</h3>"
    + kinds.map((k, i) => '<label class="choice"><input type="radio" name="kind" value="' + k[0] + '"' + (i === 0 ? " checked" : "") + "><span>" + k[1] + "</span></label>").join("")
    + '<div data-for="env"><div class="row"><label>output of ' + esc(to) + '</label><select name="out">' + outs + '</select></div><div class="row"><label>env variable on ' + esc(from) + '</label><input type="text" name="key"></div>'
    + '<div class="help">Writes <code>KEY: ' + esc(REF(to, "output")) + "</code> into " + esc(from) + "'s env. " + (a.layer === "frontend" ? "A frontend's env is public, so secret outputs can't be passed to it." : "Secret outputs come from the keychain at deploy time and are passed as secrets.") + "</div></div>"
    + '<div data-for="proxy"><div class="row"><label>path prefix</label><input type="text" name="prefix" value="/api"></div><div class="help">Forwards that path unchanged to ' + esc(REF(to, "url")) + ".</div></div>"
    + '<div class="actions"><button data-close>Cancel</button><button class="primary" data-ok>Wire</button></div>',
    async (d) => {
      const kind = d.querySelector("input[name=kind]:checked").value;
      if (kind === "consumes") return change([{ op: "consumes", component: from, queue: to, add: true }]);
      if (kind === "proxy") return change([{ op: "proxy", component: from, prefix: d.querySelector("[name=prefix]").value.trim(), value: REF(to, "url") }]);
      const out = d.querySelector("[name=out]").value;
      if (!out) { toast("Pick an output.", true); return false; }
      return change([{ op: "env", component: from, key: d.querySelector("[name=key]").value.trim(), value: REF(to, out) }]);
    });
  const sync = () => {
    const kind = d.querySelector("input[name=kind]:checked").value;
    d.querySelectorAll("[data-for]").forEach((el) => { el.style.display = el.getAttribute("data-for") === kind ? "" : "none"; });
  };
  const outSel = d.querySelector("[name=out]"), key = d.querySelector("[name=key]");
  const firstOk = Array.from(outSel.options).find((o) => !o.disabled);
  if (firstOk) outSel.value = firstOk.value;
  const pref = Array.from(outSel.options).find((o) => !o.disabled && o.value === "url");
  if (pref) outSel.value = "url";
  const suggest = () => { key.value = suggestKey(to, outSel.value, b.layer); };
  outSel.addEventListener("change", suggest); suggest();
  d.querySelectorAll("input[name=kind]").forEach((r) => r.addEventListener("change", sync)); sync();
}
function removeWire(e) {
  const ops = e.keys.map((k) => k === "consumes" ? { op: "consumes", component: e.from, queue: e.to, add: false }
    : k.indexOf("proxy ") === 0 ? { op: "proxy", component: e.from, prefix: k.slice(6), value: null }
    : { op: "env", component: e.from, key: k, value: null });
  return change(ops).then((ok) => { if (ok) selected = null; render(); });
}
function confirmRemove(name) {
  const c = V.components[name];
  dialog("<h3>Remove " + esc(name) + " from stack.yaml?</h3><p>Only the file changes. " + (c.deployed
      ? "It still runs on " + esc(V.schema.providers[c.deployed.provider] || c.deployed.provider) + " (" + esc(c.deployed.resourceId) + "). Use <b>Delete on provider…</b> (or <code>freeweave down " + esc(name) + "</code>) to delete it there."
      : "Nothing was deployed for it.") + '</p><p class="help">Wires into it must be removed first.</p>'
    + '<div class="actions"><button data-close>Cancel</button><button class="danger" data-ok>Remove from stack.yaml</button></div>',
    () => change([{ op: "remove", component: name }]).then((ok) => { if (ok) selected = null; render(); return ok; }));
}
// A fast failure can stream "done" before the POST that started it returns: only mark the task running if no event came first.
async function startTask(path, body, action) {
  const seen = taskEvents;
  await api("POST", path, body);
  tab = "deploy";
  if (taskEvents === seen) deployState = { running: true, action: action, exitCode: null };
  render();
}
async function openDeploy() {
  let p;
  try { p = await api("GET", "/api/plan"); } catch (e) { toast(e.message, true); return; }
  const rows = p.placements.map((x) => "<tr><td>" + esc(x.component) + "</td><td>" + esc(x.providerName) + "</td><td>" + (x.deployedOn ? (x.deployedOn === x.provider ? "update" : "moved: blocked") : "create") + "</td></tr>").join("");
  const unplaced = p.unplaced.length ? '<div class="note bad">Not placed, so skipped: ' + p.unplaced.map((u) => esc(u.component)).join(", ") + "</div>" : "";
  dialog("<h3>Deploy " + esc(V.project) + "?</h3><p>Runs <code>freeweave up --yes</code> on this stack.yaml: it creates and updates resources on your provider accounts, with the tokens in your keychain. Unchanged code is skipped. Spend guards, permissions, usage and existence are checked first.</p>"
    + '<table class="kv"><tr><th>component</th><th>provider</th><th>action</th></tr>' + rows + "</table>" + unplaced
    + '<div class="actions"><button data-close>Cancel</button><button class="primary" data-ok>Deploy</button></div>',
    async () => {
      try { await startTask("/api/deploy", { confirm: "deploy" }, "deploy"); return true; }
      catch (e) { toast(e.message, true); return false; }
    });
}
function openSingleDeploy(name, force) {
  const c = V.components[name];
  const verb = force ? "Redeploy" : "Deploy";
  const prov = c && c.provider ? (V.schema.providers[c.provider] || c.provider) : "its planned provider";
  dialog("<h3>" + verb + " " + esc(name) + "?</h3><p>Runs <code>freeweave up --only " + esc(name) + (force ? " --force" : "") + " --yes</code> on " + esc(prov) + ". Already-deployed dependencies are kept for wiring; spend guards and permissions are checked first.</p>"
    + '<div class="actions"><button data-close>Cancel</button><button class="primary" data-ok>' + verb + "</button></div>",
    async () => {
      try {
        await startTask("/api/deploy", { confirm: "deploy", component: name, force: !!force }, (force ? "redeploy " : "deploy ") + name);
        return true;
      } catch (e) { toast(e.message, true); return false; }
    });
}
async function openRelocate(name, preselectTo) {
  let info;
  try { info = await api("GET", "/api/relocate?component=" + encodeURIComponent(name)); } catch (e) { toast(e.message, true); return; }
  const targets = info.targets || [];
  if (!targets.length) { toast("No other provider adapter supports " + name + "'s layer.", true); return; }
  const initial = (preselectTo && targets.find((t) => t.provider === preselectTo)) || targets.find((t) => t.plan.ok) || targets[0];
  const opts = targets.map((t) => '<option value="' + esc(t.provider) + '"' + (t.provider === initial.provider ? " selected" : "") + ">" + esc(t.displayName) + (t.plan.ok ? "" : " (blocked)") + "</option>").join("");
  const d = dialog("<h3>Relocate " + esc(name) + "</h3>"
    + '<div class="row"><label>currently on</label><div>' + esc(V.schema.providers[info.current] || info.current) + "</div></div>"
    + '<div class="row"><label>move to</label><select name="to">' + opts + "</select></div>"
    + '<div id="rplan"></div>'
    + '<div id="rconfirm"></div>'
    + '<div class="actions"><button data-close>Cancel</button><button class="primary" data-ok>Relocate</button></div>',
    async (dlg) => {
      const to = dlg.querySelector("[name=to]").value;
      const t = targets.find((x) => x.provider === to);
      if (!t || !t.plan.ok) { toast("Fix the blockers first.", true); return false; }
      const typed = dlg.querySelector("[name=confirmName]");
      const confirm = t.plan.approval === "type-name" ? (typed ? typed.value.trim() : "") : "relocate";
      const noFreezeEl = dlg.querySelector("[name=noFreeze]");
      try {
        await startTask("/api/relocate", { component: name, action: "apply", to: to, confirm: confirm, noFreeze: !!(noFreezeEl && noFreezeEl.checked) }, "relocate " + name + " → " + to);
        return true;
      } catch (e) { toast(e.message, true); return false; }
    });
  const sel = d.querySelector("[name=to]"), okBtn = d.querySelector("[data-ok]");
  const sync = () => {
    const t = targets.find((x) => x.provider === sel.value) || targets[0];
    const p = t.plan;
    let html = "";
    if (p.steps && p.steps.length) html += "<h4>Steps</h4><ol style=\\"margin:4px 0 8px 18px;font-size:12.5px\\">" + p.steps.map((s) => "<li>" + esc(s.description) + "</li>").join("") + "</ol>";
    if (p.warnings && p.warnings.length) html += p.warnings.map((w) => '<div class="note warn">' + esc(w) + "</div>").join("");
    if (p.blockers && p.blockers.length) html += p.blockers.map((b) => '<div class="note bad">✗ ' + esc(b.reason) + "</div>").join("");
    d.querySelector("#rplan").innerHTML = html;
    let cHtml = "";
    if (p.ok && p.layer === "database") {
      cHtml += '<label class="choice"><input type="checkbox" name="noFreeze"><span>Do not freeze the source (you stopped writes yourself)</span></label>';
    }
    if (p.ok && p.approval === "type-name") {
      cHtml += '<div class="row"><label>type <b>' + esc(name) + '</b></label><input type="text" name="confirmName" placeholder="' + esc(name) + '" autocomplete="off"></div>';
    }
    d.querySelector("#rconfirm").innerHTML = cHtml;
    okBtn.disabled = !p.ok;
  };
  sel.addEventListener("change", sync);
  sync();
}
function openRelocateStep(name, action, reloc, stateful) {
  const title = action === "finish" ? "Finish relocating " + name + "?" : action === "rollback" ? "Roll back relocation of " + name + "?" : "Resume relocating " + name + "?";
  const desc = action === "finish"
    ? "Deletes the original on " + esc(V.schema.providers[reloc.from] || reloc.from) + " and starts the 30-day no-return window."
    : action === "rollback"
      ? "Deletes the new copy on " + esc(V.schema.providers[reloc.to] || reloc.to) + " and returns to " + esc(V.schema.providers[reloc.from] || reloc.from) + "."
      : "Continues the move from stage <code>" + esc(reloc.stage) + "</code>.";
  const needName = action === "finish" && stateful;
  dialog("<h3>" + esc(title) + "</h3><p>" + desc + "</p>"
    + (needName ? '<div class="row"><label>type <b>' + esc(name) + '</b></label><input type="text" name="confirmName" placeholder="' + esc(name) + '" autocomplete="off"></div>' : "")
    + '<div class="actions"><button data-close>Cancel</button><button class="' + (action === "finish" ? "danger" : "primary") + '" data-ok>' + esc(action) + "</button></div>",
    async (dlg) => {
      const confirm = needName ? dlg.querySelector("[name=confirmName]").value.trim() : action;
      try {
        await startTask("/api/relocate", { component: name, action: action, confirm: confirm }, action + " relocate " + name);
        return true;
      } catch (e) { toast(e.message, true); return false; }
    });
}
function openDestroy(name, info) {
  const prov = V.schema.providers[info.provider] || info.provider;
  const usedBy = V.topology ? V.topology.edges.filter((e) => e.to === name).map((e) => e.from) : [];
  dialog("<h3>Delete " + esc(name) + " on " + esc(prov) + "?</h3>"
    + "<p>Runs <code>freeweave down " + esc(name) + (info.stateful ? " --delete-data" : "") + "</code>. Deletes <code>" + esc(info.resourceId) + "</code> on " + esc(prov) + " and removes it from <code>state.json</code>. <code>stack.yaml</code> is untouched.</p>"
    + (usedBy.length ? '<div class="note warn">' + esc(usedBy.join(", ")) + " still reference " + esc(name) + " and will break.</div>" : "")
    + (info.stateful
      ? '<div class="note bad"><b>This permanently deletes data.</b> Type <code>' + esc(V.environment ? V.project + "/" + V.environment : V.project) + '</code> to confirm.</div><div class="row"><label>confirm</label><input type="text" name="confirmProj" placeholder="' + esc(V.environment ? V.project + "/" + V.environment : V.project) + '" autocomplete="off"></div>'
      : "")
    + '<div class="actions"><button data-close>Cancel</button><button class="danger" data-ok>Delete on provider</button></div>',
    async (dlg) => {
      const confirm = info.stateful ? dlg.querySelector("[name=confirmProj]").value.trim() : "delete";
      try {
        await startTask("/api/destroy", { component: name, confirm: confirm }, "delete " + name);
        return true;
      } catch (e) { toast(e.message, true); return false; }
    });
}

// ---------- panel ----------
function renderTabs() {
  const warn = usageCache && usageCache.providers ? usageCache.providers.reduce((n, p) => n + p.usages.filter((u) => u.warn).length, 0) : 0;
  const hErr = healthCache && healthCache.blocks ? Object.values(healthCache.blocks).filter((b) => b.status === "missing" || (b.errors && b.errors.length)).length : 0;
  $("#tabs").innerHTML = TABS.map((t) => '<button data-tab="' + t[0] + '"' + (t[0] === tab ? ' class="on"' : "") + ">" + t[1]
    + (t[0] === "health" && hErr ? '<span class="count">' + hErr + "</span>" : "")
    + (t[0] === "usage" && warn ? '<span class="count">' + warn + "</span>" : "")
    + (t[0] === "checks" && checksCache && checksCache.todo && checksCache.todo.length ? '<span class="count">' + checksCache.todo.length + "</span>" : "")
    + (t[0] === "deploy" && deployState.running ? " …" : "") + "</button>").join("");
}
$("#tabs").addEventListener("click", (ev) => { const b = ev.target.closest("[data-tab]"); if (!b) return; switchTab(b.getAttribute("data-tab")); });
function renderPanel() {
  const p = $("#panel");
  if (!V.topology && tab !== "deploy") { p.innerHTML = '<div class="note bad">' + esc(V.error || "No stack.") + "</div>"; return; }
  ({ block: panelBlock, add: panelAdd, health: panelHealth, plan: panelPlan, checks: panelChecks, usage: panelUsage, deploy: panelDeploy, secrets: panelSecrets })[tab](p);
}
function fieldInput(f, value, prefix) {
  const name = (prefix || "") + f.name;
  if (f.kind === "boolean") return '<input type="checkbox" name="' + name + '"' + (value ? " checked" : "") + ">";
  if (f.kind === "number") return '<input type="number" step="any" min="0" name="' + name + '" value="' + esc(value == null ? "" : value) + '">';
  if (f.kind === "choice") {
    const choices = (f.choices || []).slice();
    if (value && choices.indexOf(value) < 0) choices.push(value);
    return '<select name="' + name + '"><option value="">' + (f.name === "pin" ? "(planner chooses)" : "(none)") + "</option>" + choices.map((c) => "<option" + (c === value ? " selected" : "") + ">" + esc(c) + "</option>").join("") + "</select>";
  }
  if (f.kind === "list") return '<input type="text" name="' + name + '" placeholder="comma-separated" value="' + esc((value || []).join(", ")) + '">';
  return '<input type="text" name="' + name + '" value="' + esc(value == null ? "" : value) + '">';
}
function readField(f, el) {
  if (f.kind === "boolean") return el.checked;
  if (f.kind === "number") return el.value === "" ? null : Number(el.value);
  if (f.kind === "list") return el.value.split(",").map((s) => s.trim()).filter(Boolean);
  return el.value.trim() === "" ? null : el.value.trim();
}
function healthBadge(status) {
  if (status === "ok") return '<span class="pill ok">ok</span>';
  if (status === "missing") return '<span class="pill bad">missing</span>';
  if (status === "unknown") return '<span class="pill warn">unknown</span>';
  return '<span class="pill">' + esc(status) + "</span>";
}
function panelBlock(p) {
  if (selected && selected.kind === "edge") {
    const e = selected.edge;
    p.innerHTML = "<h3>" + esc(e.from) + " → " + esc(e.to) + "</h3><p>" + esc(e.from) + " reads " + esc(e.to) + " through: <b>" + e.keys.map(esc).join(", ") + "</b>." + (e.crossCloud ? " The two are on different providers: expect extra latency, and egress may count." : "") + "</p>"
      + '<p class="help">Removing the wire deletes those env variables, proxy paths or consumes entries from ' + esc(e.from) + " in stack.yaml.</p>"
      + '<button class="danger" id="rmwire">Remove wire</button>';
    $("#rmwire").addEventListener("click", () => removeWire(e));
    return;
  }
  if (!selected || !V.components[selected.name]) {
    p.innerHTML = '<div class="note">Click a block to edit it, or use <b>Add</b> for a new one (including prebuilt Docker images and cron schedules). Drag a block\\'s <b>+</b> onto another block to wire them.</div>';
    return;
  }
  const name = selected.name, c = V.components[name], defs = V.schema.fields[c.layer];
  const h = healthCache && healthCache.blocks ? healthCache.blocks[name] : null;
  const where = c.deployed
    ? "Deployed on " + esc(V.schema.providers[c.deployed.provider] || c.deployed.provider) + " · <code>" + esc(c.deployed.resourceId) + "</code>"
      + (c.deployed.consoleUrl ? ' · <a class="ext" href="' + esc(c.deployed.consoleUrl) + '" target="_blank" rel="noopener noreferrer">Console ↗</a>' : "")
    : c.provider ? "Planned on " + esc(V.schema.providers[c.provider] || c.provider) + " (not deployed yet)" : "No provider fits: see Placement";
  const outputs = c.deployed ? Object.entries(c.deployed.outputs).map((o) => "<tr><td>" + esc(o[0]) + "</td><td>" + (String(o[1]).toLowerCase().startsWith("https://") ? '<a class="ext" href="' + esc(o[1]) + '" target="_blank" rel="noopener noreferrer">' + esc(o[1]) + " ↗</a>" : esc(o[1])) + "</td></tr>").join("") : "";
  const env = Object.entries(c.env).map((kv) => {
    const k = kv[0], v = kv[1];
    const val = v === null ? '<span class="help">hidden: ' + esc(c.hidden[k]) + ". Move it to the keychain below.</span>" : '<input type="text" data-env="' + esc(k) + '" value="' + esc(v) + '">';
    return "<tr><td>" + esc(k) + "</td><td>" + val + '</td><td><button class="x" data-envrm="' + esc(k) + '" title="Remove">✕</button></td></tr>';
  }).join("");
  const proxy = c.proxy ? Object.entries(c.proxy).map((kv) => "<tr><td>" + esc(kv[0]) + "</td><td>" + esc(kv[1]) + '</td><td><button class="x" data-proxyrm="' + esc(kv[0]) + '">✕</button></td></tr>').join("") : "";
  const consumes = c.consumes ? c.consumes.map((q) => "<tr><td>" + esc(q) + '</td><td><button class="x" data-consrm="' + esc(q) + '">✕</button></td></tr>').join("") : "";
  const schedRows = c.schedules ? c.schedules.map((s, i) => {
    const hdrs = Object.keys(s.headers || {}).length ? "<br><span class=\\"help\\">headers: " + Object.keys(s.headers).map(esc).join(", ") + "</span>" : "";
    return "<tr><td><code>" + esc(s.cron) + "</code></td><td>" + esc(s.method) + " <code>" + esc(s.path) + "</code><br><span class=\\"help\\">" + esc(s.timeZone) + (s.expectedSeconds ? " · " + esc(s.expectedSeconds) + "s" : "") + "</span>" + hdrs + '</td><td><button class="x" data-schedrm="' + i + '" title="Remove schedule">✕</button></td></tr>';
  }).join("") : "";
  const usedBy = V.topology.edges.filter((e) => e.to === name).map((e) => esc(e.from) + " (" + e.keys.map(esc).join(", ") + ")");
  const busy = deployState.running ? " disabled" : "";
  let healthBox = "";
  if (h && c.deployed) {
    const probeLine = h.probe
      ? (h.probe.ok ? "HTTP " + h.probe.status + " · " + h.probe.latencyMs + " ms" : "Probe failed: " + esc(h.probe.error || ("HTTP " + h.probe.status)) + " (" + h.probe.latencyMs + " ms)")
      : "";
    healthBox = '<h4>Health</h4><div class="note' + (h.errors && h.errors.length ? " bad" : "") + '">' + healthBadge(h.status)
      + (h.coldStart ? " · " + esc(h.coldStart.note) : "")
      + (probeLine ? "<br>" + probeLine : "")
      + (h.errors && h.errors.length ? h.errors.map((e) => "<br>✗ " + esc(e)).join("") : "")
      + (h.url ? '<div class="btns" style="margin-bottom:0"><button class="sm" id="bprobe">Probe URL</button></div>' : "")
      + "</div>";
  }
  let actionsBox = "";
  if (c.deployed) {
    if (c.relocation) {
      actionsBox = '<h4>Relocation in progress</h4><div class="note warn"><b>' + esc(c.relocation.from) + " → " + esc(c.relocation.to) + "</b> · stage: <code>" + esc(c.relocation.stage) + '</code><div class="btns">'
        + '<button class="sm" id="relresume"' + busy + ">Resume</button>"
        + '<button class="sm danger" id="relfinish"' + busy + ">Finish (delete original)</button>"
        + '<button class="sm" id="relback"' + busy + ">Rollback</button>"
        + "</div></div>";
    } else {
      actionsBox = '<h4>Actions</h4><div class="btns">'
        + (!c.stateful ? '<button id="bredeploy"' + busy + ">Redeploy…</button>" : "")
        + '<button id="brelocate"' + busy + ">Relocate…</button>"
        + '<button class="danger" id="bdestroy"' + busy + ">Delete on provider…</button>"
        + "</div>";
    }
  } else {
    actionsBox = '<h4>Actions</h4><div class="btns"><button class="primary" id="bdeploy"' + busy + ">Deploy block…</button></div>";
  }
  p.innerHTML = "<h3>" + esc(name) + ' <span class="pill">' + esc(c.layer) + '</span></h3><div class="help">' + where + "</div>"
    + c.warnings.map((w) => '<div class="note warn">' + esc(w) + "</div>").join("")
    + healthBox
    + actionsBox
    + (outputs ? '<h4>Outputs</h4><table class="kv">' + outputs + '</table><div class="help">Public outputs only; secret ones stay in the keychain.</div>' : "")
    + '<h4>Settings</h4><form id="fields">' + defs.map((f) => '<div class="row"><label title="' + esc(f.help) + '">' + esc(f.name) + "</label>" + fieldInput(f, c.fields[f.name]) + "</div>").join("")
    + '<button class="primary" type="submit">Save settings</button></form>'
    + (c.layer === "backend"
      ? '<h4>Schedules (cron)</h4><table class="kv">' + (schedRows || '<tr><td class="help">none</td></tr>') + "</table>"
        + '<div class="inline"><input type="text" id="scron" placeholder="*/5 * * * *"><input type="text" id="spath" placeholder="/internal/tick"></div>'
        + '<div class="inline"><select id="smethod"><option>POST</option><option>GET</option></select><input type="text" id="stz" placeholder="Etc/UTC" value="Etc/UTC"><button id="sadd">Add schedule</button></div>'
        + '<div class="help">Provider-run HTTP cron calls (e.g. Cloud Scheduler on Cloud Run; 3 free jobs).</div>'
      : "")
    + '<h4>Env</h4><table class="kv">' + (env || '<tr><td class="help">none</td></tr>') + "</table>"
    + '<div class="inline"><input type="text" id="envk" placeholder="NAME"><input type="text" id="envv" placeholder="value or ' + esc(REF("db", "url")) + '"><button id="envadd">Add</button></div>'
    + '<div class="inline"><input type="text" id="seck" placeholder="SECRET_NAME"><input type="password" id="secv" placeholder="value" autocomplete="off"><button id="secadd">Save to keychain</button></div>'
    + '<div class="help">A secret goes to the OS keychain (as <code>freeweave secrets set</code> does) and stack.yaml gets <code>NAME: ' + esc(REF("env", "NAME")) + "</code>. It is never shown again.</div>"
    + (c.proxy ? '<h4>Proxy</h4><table class="kv">' + (proxy || '<tr><td class="help">none: drag + onto a backend</td></tr>') + "</table>" : "")
    + (c.consumes ? '<h4>Consumes</h4><table class="kv">' + (consumes || '<tr><td class="help">none: drag + onto a queue</td></tr>') + "</table>" : "")
    + '<h4>Used by</h4><div class="help">' + (usedBy.join(", ") || "nothing") + "</div>"
    + '<h4>Remove</h4><button class="danger" id="rm">Remove from stack.yaml…</button>';
  if ($("#bprobe")) $("#bprobe").addEventListener("click", () => runProbe(name));
  if ($("#bredeploy")) $("#bredeploy").addEventListener("click", () => openSingleDeploy(name, true));
  if ($("#bdeploy")) $("#bdeploy").addEventListener("click", () => openSingleDeploy(name, false));
  if ($("#brelocate")) $("#brelocate").addEventListener("click", () => openRelocate(name));
  if ($("#bdestroy")) $("#bdestroy").addEventListener("click", () => openDestroy(name, { provider: c.deployed.provider, resourceId: c.deployed.resourceId, stateful: c.stateful }));
  if ($("#relresume")) $("#relresume").addEventListener("click", () => openRelocateStep(name, "resume", c.relocation, c.stateful));
  if ($("#relfinish")) $("#relfinish").addEventListener("click", () => openRelocateStep(name, "finish", c.relocation, c.stateful));
  if ($("#relback")) $("#relback").addEventListener("click", () => openRelocateStep(name, "rollback", c.relocation, c.stateful));
  $("#fields").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const ops = [];
    for (const f of defs) {
      const el = ev.target.elements[f.name];
      const nv = readField(f, el), ov = c.fields[f.name];
      if (JSON.stringify(nv) === JSON.stringify(ov === undefined ? (f.kind === "list" ? [] : f.kind === "boolean" ? false : null) : ov)) continue;
      ops.push({ op: "set", component: name, field: f.name, value: nv });
    }
    if (ops.length) change(ops); else toast("Nothing changed.");
  });
  p.querySelectorAll("[data-env]").forEach((el) => el.addEventListener("change", () => change([{ op: "env", component: name, key: el.getAttribute("data-env"), value: el.value }])));
  p.querySelectorAll("[data-envrm]").forEach((el) => el.addEventListener("click", () => change([{ op: "env", component: name, key: el.getAttribute("data-envrm"), value: null }])));
  p.querySelectorAll("[data-proxyrm]").forEach((el) => el.addEventListener("click", () => change([{ op: "proxy", component: name, prefix: el.getAttribute("data-proxyrm"), value: null }])));
  p.querySelectorAll("[data-consrm]").forEach((el) => el.addEventListener("click", () => change([{ op: "consumes", component: name, queue: el.getAttribute("data-consrm"), add: false }])));
  p.querySelectorAll("[data-schedrm]").forEach((el) => el.addEventListener("click", () => change([{ op: "schedule", component: name, action: "remove", index: Number(el.getAttribute("data-schedrm")) }])));
  if ($("#sadd")) $("#sadd").addEventListener("click", () => change([{ op: "schedule", component: name, action: "add", cron: $("#scron").value.trim(), path: $("#spath").value.trim(), method: $("#smethod").value, timeZone: $("#stz").value.trim() || "Etc/UTC" }]));
  $("#envadd").addEventListener("click", () => change([{ op: "env", component: name, key: $("#envk").value.trim(), value: $("#envv").value }]));
  $("#secadd").addEventListener("click", () => saveSecret($("#seck").value.trim(), $("#secv"), name));
  $("#rm").addEventListener("click", () => confirmRemove(name));
}
async function saveSecret(key, input, component) {
  const body = { version: V.version, name: key, value: input.value };
  if (component) { body.component = component; body.key = key; }
  input.value = "";
  try { V = await api("POST", "/api/secret", body); render(); fetchChecks(false); toast("Saved " + key + " in the keychain. It won't be shown again."); }
  catch (e) { toast(e.message, true); if (e.status === 409) await load(); }
}
let addKind = "database";
function panelAdd(p) {
  const kinds = [
    ["frontend", "Frontend (static build folder)"],
    ["backend", "Backend (entry file or Git repo)"],
    ["docker-image", "Docker image (prebuilt, e.g. nginx:latest)"],
    ["database", "Database"],
    ["storage", "Storage"],
    ["queue", "Queue"],
    ["observability", "Observability"],
    ["email", "Email (transactional)"],
    ["cron", "Scheduled call (cron on a backend)"],
  ];
  const kindSel = '<div class="row"><label>type</label><select id="addkind">' + kinds.map((k) => '<option value="' + k[0] + '"' + (k[0] === addKind ? " selected" : "") + ">" + esc(k[1]) + "</option>").join("") + "</select></div>";
  if (addKind === "cron") {
    const backends = Object.entries(V.components).filter((kv) => kv[1].layer === "backend").map((kv) => kv[0]);
    p.innerHTML = "<h3>Add a scheduled call</h3>" + kindSel
      + (backends.length
        ? '<form id="cronform">'
          + '<div class="row"><label>backend</label><select name="component">' + backends.map((b) => "<option>" + esc(b) + "</option>").join("") + "</select></div>"
          + '<div class="row"><label>cron</label><input type="text" name="cron" placeholder="*/5 * * * *" value="*/5 * * * *"></div><div class="help">Five-field Unix cron expression.</div>'
          + '<div class="row"><label>path</label><input type="text" name="path" placeholder="/internal/tick"></div><div class="help">HTTP path on the backend to call.</div>'
          + '<div class="row"><label>method</label><select name="method"><option>POST</option><option>GET</option></select></div>'
          + '<div class="row"><label>timeZone</label><input type="text" name="timeZone" value="Etc/UTC"></div>'
          + '<div class="row"><label>expectedSeconds</label><input type="number" step="any" min="0.1" name="expectedSeconds" placeholder="1"></div>'
          + '<div class="row"><label>header (optional)</label><div class="inline" style="margin:0"><input type="text" name="hkey" placeholder="X-Cron-Secret"><input type="text" name="hval" placeholder="' + esc(REF("env", "CRON_SECRET")) + '"></div></div>'
          + '<button class="primary" type="submit">Add schedule to stack.yaml</button></form>'
        : '<div class="note warn">Add a backend block first, then attach scheduled calls to it.</div>')
      + '<div class="note">Scheduled calls run on providers with a scheduler (such as Cloud Scheduler on Google Cloud Run, 3 free jobs). Header values can use <code>' + esc(REF("env", "NAME")) + "</code>.</div>";
    $("#addkind").addEventListener("change", (ev) => { addKind = ev.target.value; panelAdd(p); });
    if ($("#cronform")) $("#cronform").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const f = ev.target.elements, comp = f.component.value;
      const op = { op: "schedule", component: comp, action: "add", cron: f.cron.value.trim(), path: f.path.value.trim(), method: f.method.value, timeZone: f.timeZone.value.trim() || "Etc/UTC" };
      if (f.expectedSeconds.value !== "") op.expectedSeconds = Number(f.expectedSeconds.value);
      if (f.hkey.value.trim()) op.headers = { [f.hkey.value.trim()]: f.hval.value };
      if (await change([op])) { selected = { kind: "node", name: comp }; tab = "block"; render(); }
    });
    return;
  }
  const isImage = addKind === "docker-image";
  const layer = isImage ? "backend" : addKind;
  const allDefs = V.schema.fields[layer].filter((f) => f.name !== "pin");
  const defs = isImage ? allDefs.filter((f) => ["image", "domain", "expectedStartSeconds", "ingress", "publicPaths"].includes(f.name)) : allDefs;
  p.innerHTML = "<h3>Add a block</h3>"
    + '<div class="row"><label>name</label><input type="text" id="addname" placeholder="' + (isImage ? "nginx, api…" : "db, api, web…") + '"></div>'
    + kindSel
    + '<form id="addform">' + defs.map((f) => {
      const defVal = f.kind === "boolean" ? (f.name === "bundle" || f.name === "hyperdrive") : f.name === "runtime" ? "node-edge" : f.name === "engine" ? "postgres" : null;
      return '<div class="row"><label title="' + esc(f.help) + '">' + esc(f.name) + "</label>" + fieldInput(f, defVal) + '</div><div class="help">' + esc(f.help) + "</div>";
    }).join("")
    + '<button class="primary" type="submit">Add to stack.yaml</button></form>'
    + '<div class="note">' + (isImage
      ? "Writes a <code>backend</code> with <code>runtime: docker</code> and <code>image</code> (deployed directly on Cloud Run or Render without building a Dockerfile). Make sure the image listens on <code>PORT</code> (Cloud Run uses 8080, e.g. <code>nginxinc/nginx-unprivileged:latest</code>)."
      : "An app from a folder is a <b>frontend</b> (build folder in <code>dist</code>) or a <b>backend</b> (<code>main</code>, <code>repo</code> + <code>path</code>, or pick <b>Docker image</b> for a prebuilt container image and <b>Scheduled call</b> for cron jobs).") + "</div>";
  $("#addkind").addEventListener("change", (ev) => { addKind = ev.target.value; panelAdd(p); });
  if (isImage) { const imgInput = p.querySelector("[name=image]"); if (imgInput) imgInput.placeholder = "nginx:latest or ghcr.io/org/app:1.0"; }
  $("#addform").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const name = $("#addname").value.trim(), fields = isImage ? { runtime: "docker" } : {};
    for (const f of defs) {
      const v = readField(f, ev.target.elements[f.name]);
      if (v === null || (Array.isArray(v) && !v.length) || (f.kind === "boolean" && v === (f.name === "bundle" || f.name === "hyperdrive"))) continue;
      fields[f.name] = v;
    }
    if (isImage && !fields.image) { toast("Enter a Docker image (e.g. nginx:latest).", true); return; }
    if (await change([{ op: "add", name: name, layer: layer, fields: fields }])) { selected = { kind: "node", name: name }; tab = "block"; render(); }
  });
}
async function fetchHealth(refresh) {
  try { healthCache = await api("GET", "/api/health" + (refresh ? "?refresh=1" : "")); } catch (e) { healthCache = { error: e.message, blocks: {} }; }
  renderBoard(); renderTabs();
  if (tab === "health" || tab === "block") renderPanel();
}
async function runProbe(component) {
  toast(component ? "Probing " + component + "…" : "Probing deployed URLs…");
  try {
    healthCache = await api("POST", "/api/health/probe", component ? { component: component } : {});
    renderBoard(); renderTabs();
    if (tab === "health" || tab === "block") renderPanel();
  } catch (e) { toast(e.message, true); }
}
function panelHealth(p) {
  if (!healthCache) { p.innerHTML = '<h3>Health</h3><div class="help">Checking deployed resources…</div>'; fetchHealth(false); return; }
  const h = healthCache, list = Object.values(h.blocks || {});
  const hasUrls = list.some((b) => b.url);
  p.innerHTML = '<h3>Health <button class="sm" id="hrefresh">Refresh</button>' + (hasUrls ? ' <button class="sm" id="hprobeall">Probe URLs</button>' : "") + '</h3>'
    + '<div class="help">Resource existence (read-only metadata' + (h.takenAt ? ", checked at " + esc(h.takenAt) : "") + "), cold-start expectations, recent errors and console links. <b>Probe URLs</b> sends an HTTP GET (which wakes sleeping services).</div>"
    + (h.error ? '<div class="note bad">' + esc(h.error) + "</div>" : "")
    + list.map((b) => '<div class="place' + (b.status === "missing" || (b.errors && b.errors.length) ? " unplaced" : "") + '">'
      + '<div class="head"><span>' + esc(b.component) + ' <span class="pill">' + esc(b.layer) + "</span></span>" + healthBadge(b.status) + "</div>"
      + '<div class="why">' + (b.provider ? esc(V.schema.providers[b.provider] || b.provider) : "unplaced")
      + (b.coldStart ? " · " + esc(b.coldStart.note) : "") + "</div>"
      + (b.probe ? '<div class="why">' + (b.probe.ok ? "✓ HTTP " + b.probe.status + " in <b>" + b.probe.latencyMs + " ms</b>" : "✗ " + esc(b.probe.error || ("HTTP " + b.probe.status)) + " (" + b.probe.latencyMs + " ms)") + " · " + esc(b.probe.checkedAt.slice(11, 19)) + "Z</div>" : "")
      + (b.errors && b.errors.length ? "<ul>" + b.errors.map((e) => '<li style="color:var(--hot)">' + esc(e) + "</li>").join("") + "</ul>" : "")
      + '<div class="btns" style="margin-bottom:0">'
      + (b.url ? '<button class="sm" data-probe="' + esc(b.component) + '">Probe</button>' : "")
      + (b.url ? '<a class="ext" href="' + esc(b.url) + '" target="_blank" rel="noopener noreferrer">Open URL ↗</a>' : "")
      + (b.consoleUrl ? '<a class="ext" href="' + esc(b.consoleUrl) + '" target="_blank" rel="noopener noreferrer">Console ↗</a>' : "")
      + "</div></div>").join("");
  $("#hrefresh").addEventListener("click", () => { healthCache = null; panelHealth(p); fetchHealth(true); });
  if ($("#hprobeall")) $("#hprobeall").addEventListener("click", () => runProbe(null));
  p.querySelectorAll("[data-probe]").forEach((el) => el.addEventListener("click", () => runProbe(el.getAttribute("data-probe"))));
}
async function panelPlan(p) {
  p.innerHTML = '<h3>Placement</h3><div class="help">Loading…</div>';
  try { planCache = planCache || await api("GET", "/api/plan"); } catch (e) { p.innerHTML = '<div class="note bad">' + esc(e.message) + "</div>"; return; }
  if (tab !== "plan") return;
  const x = planCache, pct = (n) => Math.round(n * 100) + "%";
  p.innerHTML = '<h3>Placement</h3><div class="help">The same plan as <code>freeweave plan</code>' + (x.preview ? ", previewed against every provider (no accounts registered yet)" : ", among your registered providers") + (x.usingLive ? ", with live usage read at " + esc(x.liveAt) : ", assuming nothing is used yet (open Usage to read live usage)") + ". Deploy order: " + x.order.map(esc).join(" → ") + "</div>"
    + x.placements.map((pl) => '<div class="place"><div class="head"><span>' + esc(pl.component) + ' <span class="pill">' + esc(pl.layer) + "</span></span><span>" + esc(pl.providerName) + "</span></div>"
      + '<div class="why">score ' + pl.score.toFixed(2) + " = headroom " + pct(pl.breakdown.headroom) + " · latency " + pct(pl.breakdown.latency) + " · colocation " + pct(pl.breakdown.colocation) + " · reliability " + pct(pl.breakdown.reliability)
      + (pl.deployedOn && pl.deployedOn !== pl.provider ? ' · <b>deployed on ' + esc(pl.deployedOn) + "</b>: moving it is <code>freeweave relocate</code>" : "") + "</div>"
      + (pl.warnings.length ? "<ul>" + pl.warnings.map((w) => "<li>" + esc(w) + "</li>").join("") + "</ul>" : "")
      + ((pl.alternatives.length || pl.rejected.length) ? '<details><summary class="help">why not the others</summary><ul>' + pl.alternatives.map((a) => "<li>" + esc(a.providerName) + ": eligible, score " + a.score.toFixed(2) + "</li>").join("") + pl.rejected.map((r) => "<li>" + esc(r.providerName) + ": " + esc(r.reason) + "</li>").join("") + "</ul></details>" : "")
      + "</div>").join("")
    + x.unplaced.map((u) => '<div class="place unplaced"><div class="head"><span>' + esc(u.component) + '</span><span>not placed</span></div><ul>' + u.rejected.map((r) => "<li>" + esc(r.providerName) + ": " + esc(r.reason) + "</li>").join("") + "</ul></div>").join("");
}
async function fetchUsage(refresh) {
  try { usageCache = await api("GET", "/api/usage" + (refresh ? "?refresh=1" : "")); } catch (e) { usageCache = { takenAt: null, warnAt: 0.8, providers: [], problems: [e.message] }; }
  planCache = null; renderChips(); renderTabs();
  if (tab === "usage") renderPanel();
}
function panelUsage(p) {
  if (!usageCache) { p.innerHTML = '<h3>Usage</h3><div class="help">Reading live usage…</div>'; fetchUsage(false); return; }
  const u = usageCache;
  p.innerHTML = '<h3>Usage <button class="sm" id="urefresh">Refresh</button></h3><div class="help">Free-tier usage per provider, as <code>freeweave status</code> reads it' + (u.takenAt ? ", at " + esc(u.takenAt) : "") + ". Refreshed every 3 minutes; red at " + Math.round(u.warnAt * 100) + "% of a limit and above.</div>"
    + u.providers.map((pv, pi) => "<h4>" + esc(pv.displayName) + (pv.confidence === "estimated" ? " (estimated)" : "") + "</h4>"
      + pv.usages.slice().sort((a, b) => b.ratio - a.ratio).map((q, qi) => {
        const proj = q.projected !== null && q.projected !== undefined
          ? '<div class="help" style="' + (q.projectedRatio > 1 ? "color:var(--hot);font-weight:600" : "") + '">projected end of month: ' + q.projected.toLocaleString() + " / " + q.limit.toLocaleString() + " (" + Math.round((q.projectedRatio || 0) * 100) + "%)</div>"
          : "";
        const fixBtn = q.fix ? '<button class="sm" data-fix-p="' + pi + '" data-fix-k="' + esc(q.key) + '"' + (deployState.running ? " disabled" : "") + ">" + esc(q.fix.label) + "</button>" : "";
        return '<div class="quota' + (q.warn ? " warn" : "") + '"><span class="lbl">' + esc(q.label) + '</span><span class="n">' + q.used.toLocaleString() + " / " + q.limit.toLocaleString() + " · " + Math.round(q.ratio * 100) + '%</span><div class="bar"><i class="' + (q.warn ? "warn" : q.ratio >= 0.6 ? "warm" : "") + '" style="width:' + Math.min(100, q.ratio * 100) + '%"></i></div>' + proj + fixBtn + "</div>";
      }).join("")
      + pv.warnings.map((w) => '<div class="note warn">' + esc(w) + "</div>").join("")).join("")
    + u.problems.map((w) => '<div class="note">' + esc(w) + "</div>").join("");
  $("#urefresh").addEventListener("click", () => { usageCache = null; panelUsage(p); fetchUsage(true); });
  p.querySelectorAll("[data-fix-k]").forEach((b) => b.addEventListener("click", () => {
    const pv = u.providers[Number(b.getAttribute("data-fix-p"))];
    const q = pv && pv.usages.find((x) => x.key === b.getAttribute("data-fix-k"));
    if (!q || !q.fix) return;
    if (q.fix.kind === "relocate") openRelocate(q.fix.component, q.fix.to);
    else if (q.fix.kind === "redeploy") openSingleDeploy(q.fix.component, true);
  }));
}
async function fetchChecks(refresh) {
  try { checksCache = await api("GET", "/api/checks" + (refresh ? "?refresh=1" : "")); } catch (e) { checksCache = { error: e.message, todo: [], guards: [], permissions: [], freeTier: { warnings: [], assumptions: [] } }; }
  renderChips(); renderTabs();
  if (tab === "checks") renderPanel();
}
function cmd(c) { return c ? " <code>" + esc(c) + "</code>" : ""; }
function panelChecks(p) {
  if (!checksCache) { p.innerHTML = '<h3>Checks</h3><div class="help">Asking the providers…</div>'; fetchChecks(false); return; }
  const c = checksCache;
  const mark = (ok) => (ok ? "✓ " : "✗ ");
  p.innerHTML = '<h3>Checks <button class="sm" id="crefresh">Refresh</button></h3><div class="help">What stands between this stack and a deploy that stays free' + (c.takenAt ? ", checked at " + esc(c.takenAt) : "") + ". <b>Deploy</b> runs the same checks and stops on a missing spend guard or permission.</div>"
    + (c.error ? '<div class="note bad">' + esc(c.error) + "</div>" : "")
    + "<h4>To do</h4>" + (c.todo.length ? c.todo.map((t) => '<div class="note bad">' + esc(t.text) + cmd(t.command) + (t.provider ? ' <button class="sm" data-connect="' + esc(t.provider) + '">Connect…</button>' : "") + "</div>").join("") : '<div class="note">Nothing left to set up.</div>')
    + "<h4>Spend guards</h4>"
    + (c.guards.length || (c.unregisteredBilling || []).length ? "" : '<div class="note">No provider in this plan can bill you.</div>')
    + c.guards.map((g) => '<div class="note' + (g.blocks ? " bad" : "") + '"><b>' + mark(!g.blocks) + esc(g.provider) + "</b>: " + esc(g.guard) + " — " + (g.status === "present" ? "in place" : g.status === "missing" ? "missing" : g.confirmedAt ? "confirmed by you " + esc(g.confirmedAt.slice(0, 10)) : "can't check")
      + g.details.map((d) => "<br>" + esc(d)).join("") + g.warnings.map((w) => '<br><span class="pill">!</span> ' + esc(w)).join("")
      + (g.steps.length ? "<ol>" + g.steps.map((s) => "<li>" + esc(s) + "</li>").join("") + "</ol>" : "") + "</div>").join("")
    + (c.unregisteredBilling || []).map((id) => '<div class="note warn">' + esc(id) + " can bill you: register it, then <code>freeweave guard setup " + esc(id) + "</code></div>").join("")
    + (c.guards.length ? '<div class="help">' + esc(c.lagNote) + "</div>" : "")
    + "<h4>Permissions</h4>"
    + (c.permissions.length ? c.permissions.map((x) => '<div class="note' + (x.blocks ? " bad" : x.gaps.length || x.error ? " warn" : "") + '"><b>' + mark(!x.blocks && !x.error) + esc(x.provider) + "</b>: "
      + (x.error ? "couldn't check: " + esc(x.error) : x.gaps.length ? x.gaps.length + " missing" : "every permission FreeWeave uses")
      + x.gaps.map((g) => "<br><code>" + esc(g.permission) + "</code> → grant " + esc(g.grant) + " (" + esc(g.why) + (g.impact === "usage" ? ", usage only" : "") + ")").join("")
      + (x.fix.length ? "<br>To fix, review then run:" + x.fix.map((f) => "<br><code>" + esc(f) + "</code>").join("") : "")
      + x.notes.map((n) => "<br>note: " + esc(n)).join("") + "</div>").join("") : '<div class="note">No registered provider here has a permission check.</div>')
    + "<h4>Free-tier behaviour</h4>"
    + (c.freeTier.warnings.length ? c.freeTier.warnings.map((w) => '<div class="note warn"><b>' + esc(w.component) + "</b> on " + esc(w.provider) + ": " + esc(w.message) + "</div>").join("")
      + '<div class="help">Assumes ' + c.freeTier.assumptions.map(esc).join("; ") + "</div>" : '<div class="note">Nothing the free plans do to these components needs a warning.</div>');
  $("#crefresh").addEventListener("click", () => { checksCache = null; panelChecks(p); fetchChecks(true); });
  p.querySelectorAll("[data-connect]").forEach((el) => el.addEventListener("click", () => {
    keyProvider = el.getAttribute("data-connect");
    tab = "secrets";
    renderTabs();
    renderPanel();
    const tok = $("#ktok");
    if (tok) tok.focus();
  }));
}
function panelDeploy(p) {
  const s = deployState;
  const label = s.action || "deploy";
  p.innerHTML = '<h3>Deploy</h3><div class="help">' + (s.running ? "Running <b>" + esc(label) + "</b>…" : s.exitCode === null ? "No operation in this session yet. <b>Deploy…</b> runs <code>freeweave up</code>; select a block to redeploy, relocate or delete it." : s.exitCode === 0 ? "Last " + esc(label) + " finished." : "Last " + esc(label) + " stopped with errors (exit " + s.exitCode + "): see the log.") + "</div>"
    + '<pre class="log" id="log"></pre>';
  const log = $("#log"); log.textContent = deployLog.join("\\n"); log.scrollTop = log.scrollHeight;
}
let keyProvider = null;
function panelSecrets(p) {
  const providers = V.providers || [];
  if (!keyProvider || !providers.some((x) => x.id === keyProvider)) {
    const pick = providers.find((x) => x.placed && !x.accountId) || providers.find((x) => !x.accountId) || providers[0];
    keyProvider = pick ? pick.id : null;
  }
  const cur = providers.find((x) => x.id === keyProvider) || null;
  const provRows = providers
    .filter((x) => x.accountId || x.placed || x.fromEnv)
    .map((x) => "<tr><td><b>" + esc(x.displayName) + "</b>" + (x.placed ? ' <span class="pill">in plan</span>' : "") + "</td><td>"
      + (x.accountId ? "✓ " + esc(x.accountId) + (x.fromEnv ? ' <span class="pill">env</span>' : "") : '<b style="color:var(--hot)">not registered</b>')
      + "</td><td>"
      + (x.accountId ? '<button class="sm" data-krm="' + esc(x.id) + '">Remove</button>' : '<button class="sm" data-ksel="' + esc(x.id) + '">Connect</button>')
      + "</td></tr>").join("");
  const guideHtml = cur
    ? '<div class="note">'
      + '<a href="' + esc(cur.docsUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(cur.displayName) + " token &amp; permissions guide ↗</a>"
      + (cur.canCharge ? ' · <span class="pill">spend guard required</span>' : "")
      + (cur.fromEnv ? "<br><code>" + esc(cur.envVar) + "</code> is set in the shell and wins over the keychain." : "")
      + (cur.setupSteps ? "<ol>" + cur.setupSteps.map((s) => "<li>" + esc(s) + "</li>").join("") + "</ol>" : "")
      + (cur.hasScript ? '<div class="help">Script setup: <code>freeweave keys add ' + esc(cur.id) + " --setup</code></div>" : "")
      + "</div>"
    : "";
  const rows = V.secrets.map((s) => "<tr><td>" + esc(s.name) + "</td><td>" + (s.source ? esc(s.source) : '<b style="color:var(--hot)">missing</b>') + "</td><td>" + (s.usedBy.map(esc).join(", ") || "(not used)") + "</td></tr>").join("");
  p.innerHTML = '<h3>Cloud providers</h3><div class="help">Tokens are verified against the provider and stored in the OS keychain (same as <code>freeweave keys add</code>). Values are never shown again.</div>'
    + '<table class="kv"><tr><th>provider</th><th>account</th><th></th></tr>' + (provRows || '<tr><td colspan="3" class="help">No providers registered yet.</td></tr>') + "</table>"
    + (providers.length
      ? '<h4>Connect a provider</h4>'
        + (V.tosAccepted === false ? '<div class="note warn">Run <code>freeweave init</code> and accept the ToS notice before adding keys.</div>' : "")
        + '<div class="row"><label>provider</label><select id="kprov">' + providers.map((x) => '<option value="' + esc(x.id) + '"' + (x.id === keyProvider ? " selected" : "") + ">" + esc(x.displayName) + (x.placed ? " (in plan)" : "") + (x.accountId ? " ✓" : "") + "</option>").join("") + "</select></div>"
        + guideHtml
        + '<div class="inline"><input type="password" id="ktok" placeholder="API token" autocomplete="off">'
        + (cur && !cur.canVerify ? '<input type="text" id="kacct" placeholder="account ID (required)">' : "")
        + '<button class="primary" id="ksave">Verify &amp; save</button></div>'
      : "")
    + '<h3>App secrets</h3><div class="help">Values for <code>' + esc(REF("env", "NAME")) + "</code>: names and where each value comes from (shell, keychain, .env). Values are never shown.</div>"
    + '<table class="kv"><tr><th>name</th><th>value from</th><th>used by</th></tr>' + (rows || '<tr><td colspan="3" class="help">none</td></tr>') + "</table>"
    + '<h4>Set a value</h4><div class="inline"><input type="text" id="sname" placeholder="NAME"><input type="password" id="svalue" placeholder="value" autocomplete="off"><button id="sset">Save to keychain</button></div>'
    + '<div class="help">Same as <code>freeweave secrets set NAME</code>. A value set in the shell still wins over the keychain.</div>';
  p.querySelectorAll("[data-ksel]").forEach((el) => el.addEventListener("click", () => { keyProvider = el.getAttribute("data-ksel"); renderPanel(); const tok = $("#ktok"); if (tok) tok.focus(); }));
  p.querySelectorAll("[data-krm]").forEach((el) => el.addEventListener("click", () => removeProviderKey(el.getAttribute("data-krm"))));
  if ($("#kprov")) $("#kprov").addEventListener("change", (ev) => { keyProvider = ev.target.value; renderPanel(); });
  if ($("#ksave")) $("#ksave").addEventListener("click", () => saveProviderKey(keyProvider, $("#ktok"), $("#kacct")));
  $("#sset").addEventListener("click", () => saveSecret($("#sname").value.trim(), $("#svalue"), null));
}
async function saveProviderKey(provider, tokInput, acctInput) {
  const token = tokInput ? tokInput.value : "";
  const accountId = acctInput ? acctInput.value.trim() : "";
  if (tokInput) tokInput.value = "";
  const btn = $("#ksave");
  if (btn) btn.disabled = true;
  try {
    const body = { provider, token };
    if (accountId) body.accountId = accountId;
    const res = await api("POST", "/api/keys", body);
    V = res;
    render();
    fetchChecks(true);
    fetchUsage(true);
    toast("Connected " + provider + " (" + res.registered.accountId + "). Token saved to the keychain.");
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}
async function removeProviderKey(provider) {
  try {
    V = await api("POST", "/api/keys/remove", { provider });
    render();
    fetchChecks(true);
    fetchUsage(true);
    toast("Removed " + provider + ".");
  } catch (e) {
    toast(e.message, true);
  }
}

// ---------- header, live log, start ----------
$("#reload").addEventListener("click", load);
$("#deploy").addEventListener("click", openDeploy);
$("#usage").addEventListener("change", (ev) => change([{ op: "top", field: "usage", value: ev.target.value }]));
$("#region").addEventListener("change", (ev) => change([{ op: "top", field: "regionHint", value: ev.target.value || null }]));
function appendLog(line) {
  deployLog.push(line);
  const log = $("#log");
  if (log) { const end = log.scrollTop + log.clientHeight >= log.scrollHeight - 30; log.textContent += (log.textContent ? "\\n" : "") + line; if (end) log.scrollTop = log.scrollHeight; }
}
function listen() {
  const es = new EventSource("/api/deploy/events?token=" + encodeURIComponent(TOKEN));
  es.addEventListener("state", (ev) => { taskEvents++; const s = JSON.parse(ev.data); deployState = { running: s.running, action: s.action || null, exitCode: s.exitCode }; deployLog = s.lines; render(); });
  es.addEventListener("reset", (ev) => { taskEvents++; const s = JSON.parse(ev.data); deployLog = []; deployState = { running: true, action: s.action || null, exitCode: null }; if (tab === "deploy") renderPanel(); renderTabs(); });
  es.addEventListener("line", (ev) => appendLog(JSON.parse(ev.data).line));
  es.addEventListener("done", (ev) => {
    taskEvents++;
    const s = JSON.parse(ev.data);
    const code = s.exitCode, label = s.action || "operation";
    deployState = { running: false, action: label, exitCode: code };
    toast(code === 0 ? label + " finished." : label + " stopped with errors: see the Deploy tab.", code !== 0);
    load();
    fetchChecks(true);
    fetchHealth(true);
  });
}
load().then(() => { listen(); fetchUsage(false); fetchChecks(false); fetchHealth(false); });
setInterval(() => { fetchUsage(false); fetchHealth(false); }, 180000);
</script>
</body>
</html>
`;
}

import type { Layer, Topology, TopologyNode } from "@freeweave/core";

const esc = (s: string) => s.replace(/"/g, "#quot;").replace(/</g, "#lt;").replace(/>/g, "#gt;");

/** Mermaid shape per layer: stadium, box, cylinder, parallelogram, flag, hexagon. */
const SHAPE: Record<Layer, [string, string]> = {
  frontend: ["([", "])"],
  backend: ["[", "]"],
  database: ["[(", ")]"],
  storage: ["[/", "/]"],
  queue: [">", "]"],
  observability: ["{{", "}}"],
  email: ["[[", "]]"],
};

function nodeLine(id: string, n: TopologyNode): string {
  const [open, close] = SHAPE[n.layer];
  const detail = n.outputs.url ?? n.resourceId ?? "";
  const label = `<b>${esc(n.component)}</b><br/>${n.layer} · ${n.status}${detail ? `<br/><small>${esc(detail)}</small>` : ""}`;
  return `${id}${open}"${label}"${close}`;
}

/** The topology as a Mermaid flowchart: one subgraph per provider. Renders on GitHub as-is. */
export function renderMermaid(t: Topology): string {
  const ids = new Map(Object.keys(t.nodes).map((name, i) => [name, `n${i}`]));
  const out: string[] = ["flowchart LR"];

  t.clusters.forEach((c, i) => {
    const top = [...c.usages].sort((a, b) => b.ratio - a.ratio)[0];
    const title = `${c.displayName}${top ? ` · ${top.key} ${Math.round(top.ratio * 100)}%` : ""}`;
    out.push(`  subgraph c${i}["${esc(title)}"]`, "    direction TB");
    for (const name of c.components) out.push(`    ${nodeLine(ids.get(name)!, t.nodes[name]!)}`);
    out.push("  end");
  });
  if (t.unplaced.length > 0) {
    out.push(`  subgraph unplaced["No provider fits"]`, "    direction TB");
    for (const name of t.unplaced) out.push(`    ${nodeLine(ids.get(name)!, t.nodes[name]!)}`);
    out.push("  end");
  }

  for (const e of t.edges) {
    const lock = e.mesh ? `${e.mesh === "verified" ? "🔒" : e.mesh === "report" ? "🔓" : e.mesh === "unprotected" || e.mesh === "rejected" ? "⚠" : "◌"} ` : "";
    const label = esc(lock + e.keys.join(", ") + (e.crossCloud ? " · cross-cloud" : "") + (e.mesh ? ` · ${e.mesh}` : ""));
    out.push(`  ${ids.get(e.from)} ${e.crossCloud ? "-.->" : "-->"}|"${label}"| ${ids.get(e.to)}`);
  }

  out.push("  classDef planned stroke-dasharray: 5 5", "  classDef unplaced stroke:#d33,stroke-dasharray: 2 2");
  const planned = Object.values(t.nodes).filter((n) => n.status === "planned").map((n) => ids.get(n.component));
  const unplaced = t.unplaced.map((n) => ids.get(n));
  if (planned.length) out.push(`  class ${planned.join(",")} planned`);
  if (unplaced.length) out.push(`  class ${unplaced.join(",")} unplaced`);
  return out.join("\n") + "\n";
}

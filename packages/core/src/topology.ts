import type { ResourceRecord } from "./executor.js";
import type { Placement } from "./planner.js";
import type { Stack } from "./stack.js";
import type { AdapterMeta, Layer, Outputs, QuotaSnapshot } from "./types.js";
import { referencedOutputs } from "./wiring.js";

export type NodeStatus = "deployed" | "planned" | "unplaced";

export interface TopologyNode {
  component: string;
  layer: Layer;
  provider: string | null;
  status: NodeStatus;
  resourceId?: string;
  /** Public outputs only (URLs, ids). Never secrets. */
  outputs: Outputs;
  /** A backend with `ingress: internal`: only its wired callers may call it. */
  internal?: boolean;
}

/**
 * How a call into an internal backend is protected, from the last live probe:
 * verified (closed, caller accepted), report (open on purpose while turning the mesh on), unprotected
 * (middleware missing), rejected (caller's key refused), unverified (no answer), not-deployed, or
 * unchecked (never probed).
 */
export type MeshEdgeState = "verified" | "report" | "unprotected" | "rejected" | "unverified" | "not-deployed" | "unchecked";

export interface TopologyEdge {
  /** The component that uses the other one. */
  from: string;
  /** The component it reads outputs from. */
  to: string;
  /** env keys that carry the value, e.g. ["DATABASE_URL"]; "consumes" for a backend reading a queue. */
  keys: string[];
  /** Crosses providers: extra latency, possibly egress. */
  crossCloud: boolean;
  /** Set when `to` is an internal backend. */
  mesh?: MeshEdgeState;
}

export interface ClusterUsage {
  key: string;
  used: number;
  limit: number;
  ratio: number;
  /** The provider has no usage API for it; the number is FreeWeave's estimate. */
  estimated: boolean;
  /** It limits a layer this stack has on the provider, or something is already used. */
  relevant: boolean;
}

export interface TopologyCluster {
  provider: string;
  displayName: string;
  /** Components in this cluster, front of the stack first. */
  components: string[];
  usages: ClusterUsage[];
  commercialAllowed: boolean;
  intentClause: boolean;
}

export interface Topology {
  project: string;
  usage: "personal" | "commercial";
  clusters: TopologyCluster[];
  nodes: Record<string, TopologyNode>;
  edges: TopologyEdge[];
  /** Components with no provider (shown apart). */
  unplaced: string[];
  summary: { deployed: number; planned: number; unplaced: number; crossCloudEdges: number; meshEdges: number; meshVerified: number };
}

/** Front of the stack first: frontend → backend → queue → database → storage → observability → email. */
export const LAYER_RANK: Record<Layer, number> = { frontend: 0, backend: 1, queue: 2, database: 3, storage: 4, observability: 5, email: 6 };

export interface TopologyInput {
  stack: Stack;
  adapters: readonly AdapterMeta[];
  /** What `up` deployed. These win over the plan. */
  resources: Readonly<Record<string, ResourceRecord>>;
  /** Where the planner would put components that are not deployed yet. */
  placements?: readonly Placement[];
  snapshots?: Readonly<Record<string, QuotaSnapshot>>;
  /** Last mesh probe: edge id ("web>api") → status. */
  meshProbe?: Readonly<Record<string, { status: string }>>;
}

/**
 * The stack as logical clusters — one per provider — with the wiring between
 * components. Pure: no network, no secrets.
 */
const MESH_STATES = new Set<string>(["verified", "report", "unprotected", "rejected", "unverified", "not-deployed", "unchecked"]);

export function buildTopology(input: TopologyInput): Topology {
  const { stack } = input;
  const placements = new Map((input.placements ?? []).map((p) => [p.component, p]));
  const nodes: Record<string, TopologyNode> = {};

  for (const [name, spec] of Object.entries(stack.components)) {
    const record = input.resources[name];
    const placement = placements.get(name);
    nodes[name] = record
      ? { component: name, layer: spec.layer, provider: record.provider, status: "deployed", resourceId: record.resourceId, outputs: record.outputs }
      : placement
        ? { component: name, layer: spec.layer, provider: placement.provider, status: "planned", outputs: {} }
        : { component: name, layer: spec.layer, provider: null, status: "unplaced", outputs: {} };
    if (spec.layer === "backend" && spec.ingress === "internal") nodes[name]!.internal = true;
  }

  const byRank = (a: string, b: string) => LAYER_RANK[nodes[a]!.layer] - LAYER_RANK[nodes[b]!.layer] || a.localeCompare(b);

  const edges: TopologyEdge[] = [];
  for (const [name, spec] of Object.entries(stack.components)) {
    const keysByDep = new Map<string, string[]>();
    const proxied = spec.layer === "frontend" ? Object.entries(spec.proxy).map(([prefix, raw]) => [`proxy ${prefix}`, raw] as const) : [];
    if (spec.layer === "backend") {
      for (const q of spec.consumes) if (q in nodes) keysByDep.set(q, ["consumes"]);
    }
    for (const [key, raw] of [...Object.entries(spec.env), ...proxied]) {
      for (const ref of referencedOutputs(raw)) {
        if (!(ref.component in nodes)) continue;
        const keys = keysByDep.get(ref.component) ?? [];
        if (!keys.includes(key)) keys.push(key);
        keysByDep.set(ref.component, keys);
      }
    }
    for (const [dep, keys] of keysByDep) {
      const a = nodes[name]!.provider;
      const b = nodes[dep]!.provider;
      const edge: TopologyEdge = { from: name, to: dep, keys, crossCloud: a !== null && b !== null && a !== b };
      if (nodes[dep]!.internal) {
        const probed = input.meshProbe?.[`${name}>${dep}`]?.status;
        edge.mesh = probed && MESH_STATES.has(probed) ? (probed as MeshEdgeState) : "unchecked";
      }
      edges.push(edge);
    }
  }
  edges.sort((x, y) => byRank(x.from, y.from) || byRank(x.to, y.to));

  const providers = new Map<string, string[]>();
  for (const n of Object.values(nodes)) {
    if (n.provider) providers.set(n.provider, [...(providers.get(n.provider) ?? []), n.component]);
  }
  const clusters: TopologyCluster[] = [...providers.entries()].map(([provider, components]) => {
    const meta = input.adapters.find((a) => a.id === provider);
    const snap = input.snapshots?.[provider];
    const layersHere = new Set(components.map((c) => nodes[c]!.layer));
    const relevant = (key: string, used: number) => {
      if (used > 0) return true;
      const base = key.replace(/\[.*\]$/, "");
      const q = meta?.quotas.find((x) => x.key === base);
      return !q || !q.layers || q.layers.some((l) => layersHere.has(l));
    };
    return {
      provider,
      displayName: meta?.displayName ?? provider,
      components: components.sort(byRank),
      usages: (snap?.usages ?? []).map((u) => ({
        key: u.key,
        used: u.used,
        limit: u.limit,
        ratio: u.limit > 0 ? u.used / u.limit : 0,
        estimated: snap?.confidence === "estimated",
        relevant: relevant(u.key, u.used),
      })),
      commercialAllowed: meta?.tos.commercialAllowed ?? false,
      intentClause: meta?.tos.intentClause ?? true,
    };
  });
  // Clusters ordered by their front-most component, so the picture reads left to right.
  clusters.sort((x, y) => byRank(x.components[0]!, y.components[0]!) || x.provider.localeCompare(y.provider));

  const all = Object.values(nodes);
  return {
    project: stack.project,
    usage: stack.usage,
    clusters,
    nodes,
    edges,
    unplaced: all.filter((n) => n.status === "unplaced").map((n) => n.component).sort(byRank),
    summary: {
      deployed: all.filter((n) => n.status === "deployed").length,
      planned: all.filter((n) => n.status === "planned").length,
      unplaced: all.filter((n) => n.status === "unplaced").length,
      crossCloudEdges: edges.filter((e) => e.crossCloud).length,
      meshEdges: edges.filter((e) => e.mesh).length,
      meshVerified: edges.filter((e) => e.mesh === "verified").length,
    },
  };
}

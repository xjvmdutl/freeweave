import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildTopology, evaluateAlerts, normalizeEnv, plan, type Alert, type ProviderAdapter, type QuotaSnapshot } from "@freeweave/core";
import { loadStackOrError } from "../files.js";
import type { SecretStore } from "../secrets.js";
import { deployedMap, loadState, stateDir } from "../state.js";
import { collectSnapshots } from "../status.js";
import { renderHtml } from "./html.js";
import { renderMermaid } from "./mermaid.js";
import { readHistory } from "../watch.js";

/** Same line `freeweave watch` warns at by default. */
const WARN_AT = 0.8;

export interface GraphDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  log?: (s: string) => void;
  error?: (s: string) => void;
  /** Open a file in the default browser (injected in tests). */
  openFile?: (path: string) => void;
}

function openWithSystem(path: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", path] : [path];
  spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
}

/**
 * freeweave graph — the stack as provider clusters with its wiring.
 * Deployed components come from state.json; the rest from the current plan.
 */
export async function graphCommand(args: string[], deps: GraphDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const { values } = parseArgs({
    args,
    options: {
      file: { type: "string", short: "f", default: "stack.yaml" },
      env: { type: "string" },
      format: { type: "string", default: "html" },
      out: { type: "string", short: "o" },
      live: { type: "boolean" },
      open: { type: "boolean" },
    },
  });
  let envName: string | undefined;
  try {
    envName = normalizeEnv(values.env);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  if (values.format !== "html" && values.format !== "mermaid") {
    error(`--format must be html or mermaid (got "${values.format}")`);
    return 1;
  }

  const stack = loadStackOrError(deps.cwd, values.file!, error, envName);
  if (!stack) return 1;
  const state = loadState(deps.cwd, envName);
  const metas = deps.adapters.map((a) => a.meta);
  const registered = new Set(Object.keys(state.accounts));
  const now = (deps.now ?? (() => new Date()))();
  let snapshots: Record<string, QuotaSnapshot> = {};
  let failedSnapshots: Set<string> | undefined;
  let alerts: Alert[] = [];
  if (values.live) {
    const live = await collectSnapshots(state, deps.adapters, deps.store, deps.env);
    snapshots = live.snapshots;
    failedSnapshots = live.failed;
    for (const p of live.problems) error(`- ${p}`);
    // Trends come from what `freeweave watch` has recorded; without it only the warning line applies.
    const displayName = (id: string) => metas.find((m) => m.id === id)?.displayName ?? id;
    alerts = evaluateAlerts(snapshots, readHistory(deps.cwd, now), { warnAt: WARN_AT, now, displayName });
  }
  const placements =
    registered.size > 0
      ? plan({ stack, adapters: metas, registered, snapshots, failedSnapshots, history: state.history, deployed: deployedMap(state) }).placements
      : [];
  const topology = buildTopology({ stack, adapters: metas, resources: state.resources, placements, snapshots, meshProbe: state.meshProbe?.edges });

  if (values.format === "mermaid") {
    const text = renderMermaid(topology);
    if (values.out) {
      writeFileSync(resolve(deps.cwd, values.out), text);
      log(`Wrote ${values.out}`);
    } else {
      log(text.trimEnd());
    }
    return 0;
  }

  const defaultGraph = envName ? `graph.${envName}.html` : "graph.html";
  const out = resolve(deps.cwd, values.out ?? `${relative(deps.cwd, stateDir(deps.cwd))}/${defaultGraph}`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, renderHtml(topology, now, alerts));
  const s = topology.summary;
  log(`${topology.clusters.length} clusters · ${s.deployed} deployed · ${s.planned} planned · ${s.unplaced} unplaced · ${s.crossCloudEdges} cross-cloud links`);
  log(`Wrote ${relative(deps.cwd, out) || out}${values.open ? "" : " — open it in a browser, or re-run with --open"}`);
  if (values.open) (deps.openFile ?? openWithSystem)(out);
  return 0;
}

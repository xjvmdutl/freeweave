import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LAYERS, type ProviderAdapter } from "@freeweave/core";

/** Package names FreeWeave treats as adapters: `freeweave-adapter-x` or `@scope/freeweave-adapter-x`. */
export const ADAPTER_PACKAGE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?freeweave-adapter-[a-z0-9-._~]+$/;

export interface LoadedAdapters {
  adapters: ProviderAdapter[];
  /** adapter id → where it came from: "built-in" or the npm package name. */
  origins: Record<string, string>;
  /** Packages that could not be loaded, and why. Never fatal. */
  problems: string[];
}

/**
 * Community adapters the project installed on purpose: `freeweave-adapter-*` packages
 * listed in the package.json of `cwd` (dependencies or devDependencies). Nothing else in
 * node_modules is looked at, since an adapter runs with the user's tokens.
 */
export function adapterPackages(cwd: string): string[] {
  const file = join(cwd, "package.json");
  if (!existsSync(file)) return [];
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const names = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
  return [...names].filter((n) => ADAPTER_PACKAGE.test(n)).sort();
}

/** What is wrong with a module's default export as an adapter, or [] if nothing. */
export function adapterShapeProblems(a: unknown): string[] {
  const problems: string[] = [];
  const o = a as Partial<ProviderAdapter> | null;
  if (!o || typeof o !== "object") return ["the default export is not an adapter object"];
  for (const fn of ["verify", "quota", "deploy", "destroy"] as const) {
    if (typeof o[fn] !== "function") problems.push(`${fn}() is missing`);
  }
  const m = o.meta;
  if (!m || typeof m !== "object") return [...problems, "meta is missing"];
  if (typeof m.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(m.id)) problems.push("meta.id must be lower-case letters, digits and dashes");
  if (typeof m.displayName !== "string" || !m.displayName) problems.push("meta.displayName is missing");
  if (typeof m.network !== "string" || !m.network) problems.push("meta.network is missing");
  if (!Array.isArray(m.layers) || m.layers.length === 0 || m.layers.some((l) => !LAYERS.includes(l))) {
    problems.push(`meta.layers must be some of ${LAYERS.join(", ")}`);
  }
  if (!Array.isArray(m.regions)) problems.push("meta.regions must be a list");
  if (
    !Array.isArray(m.quotas) ||
    m.quotas.some((q) => typeof q?.key !== "string" || typeof q.limit !== "number" || !Number.isFinite(q.limit) || !["day", "month", "none"].includes(q.period))
  ) {
    problems.push("meta.quotas must be a list of { key, unit, period: day|month|none, limit }");
  }
  if (
    m.freeTier !== undefined &&
    (!Array.isArray(m.freeTier) ||
      m.freeTier.some(
        (b) => !b || typeof b !== "object" || (b.instance !== undefined && (typeof b.instance?.vcpu !== "number" || typeof b.instance.memoryGiB !== "number" || !b.instance.quotaKeys)),
      ))
  ) {
    problems.push("meta.freeTier must be a list of { layers?, idleStopMinutes?, cpuOnlyDuringRequests?, instance?: { vcpu, memoryGiB, billed, quotaKeys } }");
  }
  const tos = m.tos;
  if (!tos || typeof tos.url !== "string" || typeof tos.commercialAllowed !== "boolean" || typeof tos.intentClause !== "boolean") {
    problems.push("meta.tos needs url, commercialAllowed and intentClause");
  }
  const impl = o.implemented;
  if (!impl || typeof impl.verify !== "boolean" || typeof impl.quota !== "boolean" || !Array.isArray(impl.deploy)) {
    problems.push("implemented needs { verify, quota, deploy: [] }");
  }
  return problems;
}

/**
 * An adapter whose terms nobody has reviewed gets the conservative defaults, whatever it
 * declares: non-commercial, intent clause on (manual moves only), limits unverified.
 */
export function withConservativeTerms(a: ProviderAdapter): { adapter: ProviderAdapter; tightened: boolean } {
  const reviewed = typeof a.meta.tos.reviewedAt === "string" && !Number.isNaN(Date.parse(a.meta.tos.reviewedAt));
  if (reviewed) return { adapter: a, tightened: false };
  const tightened = a.meta.tos.commercialAllowed || !a.meta.tos.intentClause || a.meta.limitsVerified;
  const meta = {
    ...a.meta,
    limitsVerified: false,
    tos: { ...a.meta.tos, commercialAllowed: false, intentClause: true, reviewedAt: null },
  };
  // Keep the adapter's own methods (and any `this` they rely on); only meta changes.
  return { adapter: Object.assign(Object.create(Object.getPrototypeOf(a)), a, { meta }), tightened };
}

type Importer = (url: string) => Promise<{ default?: unknown }>;

/** Built-in adapters plus the project's community adapters. A broken package is reported and skipped. */
export async function loadAdapters(
  builtIn: readonly ProviderAdapter[],
  cwd: string,
  importer: Importer = (url) => import(url),
): Promise<LoadedAdapters> {
  const adapters = [...builtIn];
  const origins: Record<string, string> = Object.fromEntries(builtIn.map((a) => [a.meta.id, "built-in"]));
  const problems: string[] = [];
  const names = adapterPackages(cwd);
  if (names.length === 0) return { adapters, origins, problems };

  const require = createRequire(join(cwd, "package.json"));
  for (const name of names) {
    let mod: { default?: unknown };
    try {
      mod = await importer(pathToFileURL(require.resolve(name)).href);
    } catch (e) {
      problems.push(`${name}: could not load (${e instanceof Error ? e.message.split("\n")[0] : String(e)}). Is it installed?`);
      continue;
    }
    const candidate = mod.default;
    const shape = adapterShapeProblems(candidate);
    if (shape.length) {
      problems.push(`${name}: not a FreeWeave adapter — ${shape.join("; ")}`);
      continue;
    }
    const a = candidate as ProviderAdapter;
    if (origins[a.meta.id]) {
      problems.push(`${name}: adapter id "${a.meta.id}" is already used by ${origins[a.meta.id]}; skipped`);
      continue;
    }
    const { adapter, tightened } = withConservativeTerms(a);
    if (tightened) problems.push(`${name}: terms not reviewed (meta.tos.reviewedAt) — treated as non-commercial with manual moves only`);
    adapters.push(adapter);
    origins[adapter.meta.id] = name;
  }
  return { adapters, origins, problems };
}

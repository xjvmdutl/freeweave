import type { Stack } from "./stack.js";
import type { Outputs } from "./types.js";

/** Where every adapter publishes a frontend's public env, next to its static files. */
export const FRONTEND_ENV_PATH = "/__freeweave/env.json";

const REF = /\$\{([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_]+)\}/g;

/**
 * `${env.NAME}` reads NAME from the environment `up` runs in (or a .env next to stack.yaml) and passes
 * it as a secret, for values the user supplies such as API keys. "env" is therefore not a component name.
 */
export const ENV_SOURCE = "env";

/** Every ${component.output} reference inside one value. */
export function referencedOutputs(value: string): { component: string; output: string }[] {
  return [...value.matchAll(REF)].map((m) => ({ component: m[1]!, output: m[2]! }));
}

/** Component names referenced from an env map via ${component.output}. */
export function referencedComponents(env: Record<string, string>): string[] {
  const names = new Set<string>();
  for (const value of Object.values(env)) {
    for (const m of value.matchAll(REF)) if (m[1] !== ENV_SOURCE) names.add(m[1]!);
  }
  return [...names];
}

/** Dependency map: component → components it references. */
export function dependencies(stack: Stack): Record<string, string[]> {
  const deps: Record<string, string[]> = {};
  for (const [name, spec] of Object.entries(stack.components)) {
    if (name === ENV_SOURCE) throw new Error(`"${ENV_SOURCE}" is reserved for \${env.NAME}; rename that component`);
    const refs = referencedComponents(spec.env);
    for (const r of refs) {
      if (!(r in stack.components)) throw new Error(`${name}.env references unknown component "${r}"`);
      if (r === name) throw new Error(`${name}.env references itself`);
    }
    deps[name] = refs;
  }
  return deps;
}

/**
 * Deploy order: every component after the ones it references.
 * Ties break by name so the order is deterministic. Throws on cycles.
 */
export function deployOrder(stack: Stack): string[] {
  const deps = dependencies(stack);
  const order: string[] = [];
  const state = new Map<string, "visiting" | "done">();

  const visit = (name: string, path: string[]): void => {
    const s = state.get(name);
    if (s === "done") return;
    if (s === "visiting") throw new Error(`Dependency cycle: ${[...path, name].join(" → ")}`);
    state.set(name, "visiting");
    for (const d of [...deps[name]!].sort()) visit(d, [...path, name]);
    state.set(name, "done");
    order.push(name);
  };

  for (const name of Object.keys(deps).sort()) visit(name, []);
  return order;
}

/** Replace ${component.output} references with deployed outputs. */
export function resolveEnv(
  env: Record<string, string>,
  outputs: Readonly<Record<string, Outputs>>,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    resolved[key] = value.replace(REF, (_, comp: string, out: string) => {
      const v = outputs[comp]?.[out];
      if (v === undefined && comp === ENV_SOURCE) {
        throw new Error(`${out} is not set: export it or put it in a .env next to stack.yaml (needed by ${key}, passed as a secret)`);
      }
      if (v === undefined) throw new Error(`Output "${comp}.${out}" is not available yet (needed by ${key})`);
      return v;
    });
  }
  return resolved;
}

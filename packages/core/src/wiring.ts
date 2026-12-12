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

const referencedComponentsMap = (env: Record<string, string>) => Object.fromEntries(referencedComponents(env).map((c) => [c, true]));

/** Dependency map: component → components it references (in env, a frontend's proxy, a backend's `consumes`). */
export function dependencies(stack: Stack): Record<string, string[]> {
  const deps: Record<string, string[]> = {};
  for (const [name, spec] of Object.entries(stack.components)) {
    if (name === ENV_SOURCE) throw new Error(`"${ENV_SOURCE}" is reserved for \${env.NAME}; rename that component`);
    const proxy = spec.layer === "frontend" ? spec.proxy : {};
    const consumes = spec.layer === "backend" ? spec.consumes : [];
    for (const q of consumes) {
      const target = stack.components[q];
      if (!target) throw new Error(`${name}.consumes references unknown component "${q}"`);
      if (target.layer !== "queue") throw new Error(`${name}.consumes lists ${q}, which is a ${target.layer}, not a queue`);
    }
    const refs = [...new Set([...referencedComponents(spec.env), ...referencedComponents(proxy), ...consumes])];
    for (const r of refs) {
      if (consumes.includes(r)) continue;
      const where = r in referencedComponentsMap(spec.env) ? "env" : "proxy";
      if (!(r in stack.components)) throw new Error(`${name}.${where} references unknown component "${r}"`);
      if (r === name) throw new Error(`${name}.${where} references itself`);
    }
    for (const value of Object.values(proxy)) {
      if (referencedOutputs(value).some((o) => o.component === ENV_SOURCE)) {
        throw new Error(`${name}.proxy can only reference components, not \${env.NAME}`);
      }
    }
    for (const call of spec.layer === "backend" ? spec.schedules : []) {
      if (Object.values(call.headers).some((v) => referencedOutputs(v).some((o) => o.component !== ENV_SOURCE))) {
        throw new Error(`${name}.schedules headers can only reference \${env.NAME}, not other components`);
      }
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
    if (s === "visiting") {
      const cycle = [...path, name];
      const proxying = cycle.find((c) => {
        const spec = stack.components[c];
        return spec?.layer === "frontend" && Object.keys(spec.proxy).length > 0;
      });
      throw new Error(
        `Dependency cycle: ${cycle.join(" → ")}` +
          (proxying
            ? `. ${proxying} proxies to a backend, so that backend shares its origin: drop its \${${proxying}.url} (CORS no longer needs it) or set the URL as a literal.`
            : ""),
      );
    }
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
        throw new Error(`${out} is not set: \`freeweave secrets set ${out}\`, export it, or put it in a .env next to stack.yaml (needed by ${key}, passed as a secret)`);
      }
      if (v === undefined) throw new Error(`Output "${comp}.${out}" is not available yet (needed by ${key})`);
      return v;
    });
  }
  return resolved;
}

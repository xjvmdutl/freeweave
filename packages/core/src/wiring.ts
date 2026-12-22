import type { ComponentSpec, Stack } from "./stack.js";
import type { Outputs } from "./types.js";

/** Where every adapter publishes a frontend's public env, next to its static files. */
export const FRONTEND_ENV_PATH = "/__freeweave/env.json";

const REF = /\$\{([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_]+)\}/g;

/**
 * `${env.NAME}` reads NAME from the environment `up` runs in (or a .env next to stack.yaml) and passes
 * it as a secret, for values the user supplies such as API keys. "env" is therefore not a component name.
 */
export const ENV_SOURCE = "env";

/** The output every component with a `domain` gets: `https://<domain>`. Its `url` stays the provider's address. */
export const DOMAIN_URL = "domainUrl";

/** The custom domain of a frontend, backend or email sender, if it has one. */
export function domainOf(spec: ComponentSpec): string | undefined {
  return spec.layer === "frontend" || spec.layer === "backend" || spec.layer === "email" ? spec.domain : undefined;
}

/** `{ domainUrl }` for a web component with a domain, otherwise nothing. Known from stack.yaml alone. */
export function domainOutputs(spec: ComponentSpec): Outputs {
  if (spec.layer === "email") return {};
  const domain = domainOf(spec);
  return domain ? { [DOMAIN_URL]: `https://${domain}` } : {};
}

/**
 * ${web.domainUrl} of a frontend with a domain is written in stack.yaml, so it doesn't wait for that frontend to
 * deploy: a backend can list the frontend's origin (CORS) while the frontend references the backend, with no cycle.
 */
export function isStaticRef(stack: Stack, ref: { component: string; output: string }): boolean {
  const spec = stack.components[ref.component];
  return ref.output === DOMAIN_URL && spec?.layer === "frontend" && domainOf(spec) !== undefined;
}

/** The outputs every reference can use before anything deploys (see isStaticRef). */
export function staticOutputs(stack: Stack): Record<string, Outputs> {
  const out: Record<string, Outputs> = {};
  for (const [name, spec] of Object.entries(stack.components)) {
    if (spec.layer === "frontend" && domainOf(spec)) out[name] = domainOutputs(spec);
  }
  return out;
}

/** Every ${component.output} reference inside one value. */
export function referencedOutputs(value: string): { component: string; output: string }[] {
  return [...value.matchAll(REF)].map((m) => ({ component: m[1]!, output: m[2]! }));
}

/** Component names referenced from an env map via ${component.output}, optionally only the references `keep` accepts. */
export function referencedComponents(env: Record<string, string>, keep?: (ref: { component: string; output: string }) => boolean): string[] {
  const names = new Set<string>();
  for (const value of Object.values(env)) {
    for (const m of value.matchAll(REF)) {
      if (m[1] !== ENV_SOURCE && (!keep || keep({ component: m[1]!, output: m[2]! }))) names.add(m[1]!);
    }
  }
  return [...names];
}

/**
 * Dependency map: component → components it references (in env, a frontend's proxy, a backend's `consumes`).
 * A static reference (a frontend's ${web.domainUrl}) is not a dependency.
 */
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
    for (const [where, values] of [["env", spec.env], ["proxy", proxy]] as const) {
      for (const ref of Object.values(values).flatMap(referencedOutputs)) {
        const target = stack.components[ref.component];
        if (ref.output === DOMAIN_URL && target && (!domainOf(target) || target.layer === "email")) {
          throw new Error(
            target.layer === "email"
              ? `${name}.${where} references ${ref.component}.${DOMAIN_URL}, but email domains do not expose an https URL`
              : `${name}.${where} references ${ref.component}.${DOMAIN_URL}, but ${ref.component} has no domain`,
          );
        }
      }
    }
    const live = (values: Record<string, string>) => referencedComponents(values, (ref) => !isStaticRef(stack, ref));
    const viaEnv = new Set(live(spec.env));
    const refs = [...new Set([...viaEnv, ...live(proxy), ...consumes])];
    for (const r of refs) {
      if (consumes.includes(r)) continue;
      const where = viaEnv.has(r) ? "env" : "proxy";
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
      const frontend = cycle.find((c) => stack.components[c]?.layer === "frontend");
      throw new Error(
        `Dependency cycle: ${cycle.join(" → ")}` +
          (proxying
            ? `. ${proxying} proxies to a backend, so that backend shares its origin: drop its \${${proxying}.url} (CORS no longer needs it) or set the URL as a literal.`
            : frontend
              ? `. To list ${frontend}'s address in a backend (CORS), give ${frontend} a domain and reference \${${frontend}.${DOMAIN_URL}}: it is known before ${frontend} deploys.`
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

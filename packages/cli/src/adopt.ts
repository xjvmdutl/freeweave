import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  deployOrder,
  editStackYaml,
  parseStack,
  type Credential,
  type DiscoveredResource,
  type Layer,
  type ProviderAdapter,
  type StackChange,
  toYaml,
} from "@freeweave/core";
import { table } from "./format.js";
import { resolveToken, type SecretStore } from "./secrets.js";
import { loadState, projectMismatch, saveState } from "./state.js";
import { secretKey } from "./up.js";

export interface AdoptDeps {
  adapters: readonly ProviderAdapter[];
  store: SecretStore;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Free-text question (interactive only). Undefined = not interactive. */
  ask?: (question: string) => Promise<string>;
  /** Hidden prompt for a secret output (interactive only). */
  askSecret?: (question: string) => Promise<string>;
  now?: () => Date;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

export const ADOPT_USAGE = `Usage: freeweave adopt [--providers a,b] [--select <pick>,...] [--write] [-f stack.yaml] [--project <name>]
  A pick is a number from the list, or provider:resourceId, optionally =component (e.g. 2=db, neon:old-fog-123=db).
  Without --write it only shows what would change. adopt never creates, changes or deletes anything at a provider.`;

/** One resource found at a provider, numbered for picking. */
export interface Found extends DiscoveredResource {
  n: number;
  provider: string;
  /** The component this resource is already recorded as in .freeweave/state.json. */
  recordedAs?: string;
}

interface Pick {
  found: Found;
  component: string;
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** A component name for a provider's resource name: without the `<project>-` prefix `up` would have added. */
export function componentNameFor(name: string, project: string, layer: Layer): string {
  let n = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  const prefix = `${project.toLowerCase()}-`;
  if (n.startsWith(prefix) && n.length > prefix.length) n = n.slice(prefix.length);
  n = n.replace(/^[^a-z]+/, "").replace(/-+$/, "");
  return n && !(n in Object.prototype) ? n : layer;
}

/** The stack.yaml spec for a new component standing for an adopted resource, pinned to its provider. */
export function specFor(f: Found): Record<string, unknown> {
  const spec: Record<string, unknown> = { layer: f.layer };
  if (f.layer === "database") spec.engine = f.meta?.engine ?? "postgres";
  if (f.layer === "backend" && f.meta?.runtime) spec.runtime = f.meta.runtime;
  if (f.layer === "frontend" && f.meta?.framework) spec.framework = f.meta.framework;
  if (f.layer === "email" && f.meta?.domain) spec.domain = f.meta.domain;
  spec.pin = f.provider;
  return spec;
}

/** Parse `--select`: numbers from the list or provider:resourceId, each optionally `=component`. */
export function parsePicks(select: string, found: readonly Found[]): { picks: { found: Found; component?: string }[]; problems: string[] } {
  const picks: { found: Found; component?: string }[] = [];
  const problems: string[] = [];
  for (const raw of select.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = raw.lastIndexOf("=");
    const ref = eq > 0 ? raw.slice(0, eq) : raw;
    const component = eq > 0 ? raw.slice(eq + 1).trim() : undefined;
    let hit: Found | undefined;
    if (/^\d+$/.test(ref)) hit = found.find((f) => f.n === Number(ref));
    else {
      const colon = ref.indexOf(":");
      const provider = ref.slice(0, colon);
      const id = ref.slice(colon + 1);
      hit = colon > 0 ? found.find((f) => f.provider === provider && (f.resourceId === id || f.name === id)) : undefined;
    }
    if (!hit) problems.push(`--select ${raw}: no such resource in the list`);
    else picks.push({ found: hit, component });
  }
  return { picks, problems };
}

/**
 * `freeweave adopt`: list what already exists on the registered accounts, and bring the chosen resources under
 * FreeWeave without recreating them: components in stack.yaml (pinned to their provider) and records in
 * .freeweave/state.json marked adopted. Read-only at every provider.
 */
export async function adoptCommand(args: string[], deps: AdoptDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        file: { type: "string", short: "f", default: "stack.yaml" },
        providers: { type: "string" },
        select: { type: "string" },
        write: { type: "boolean" },
        project: { type: "string" },
      },
    }));
  } catch (e) {
    error(`${e instanceof Error ? e.message : String(e)}\n${ADOPT_USAGE}`);
    return 1;
  }

  const state = loadState(deps.cwd);
  const wanted = values.providers ? values.providers.split(",").map((s) => s.trim()).filter(Boolean) : Object.keys(state.accounts);
  for (const p of wanted) {
    if (!state.accounts[p]) {
      error(`${p} is not registered. Run \`freeweave keys add ${p}\` first.`);
      return 1;
    }
  }
  if (wanted.length === 0) {
    error("No providers registered. Use `freeweave keys add <provider>`, then run adopt again.");
    return 1;
  }

  // 1. Discover, read-only. One provider failing doesn't hide the others.
  const found: Found[] = [];
  const notes: string[] = [];
  const recorded = new Map(Object.entries(state.resources).map(([c, r]) => [`${r.provider}\u0000${r.resourceId}`, c]));
  for (const provider of wanted) {
    const adapter = deps.adapters.find((a) => a.meta.id === provider);
    if (!adapter?.discover) {
      notes.push(`${adapter?.meta.displayName ?? provider}: can't list existing resources yet`);
      continue;
    }
    const tok = await resolveToken(provider, deps.store, env).catch(() => null);
    if (!tok) {
      notes.push(`${provider}: no token (\`freeweave keys add ${provider}\`)`);
      continue;
    }
    const cred: Credential = { provider, token: tok.token, accountId: state.accounts[provider] };
    try {
      const { resources, warnings } = await adapter.discover(cred);
      for (const w of warnings) notes.push(`${adapter.meta.displayName}: ${w}`);
      for (const r of resources) {
        found.push({ ...r, n: found.length + 1, provider, recordedAs: recorded.get(`${provider}\u0000${r.resourceId}`) });
      }
    } catch (e) {
      notes.push(`${adapter.meta.displayName}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  for (const n of notes) log(`- ${n}`);
  if (found.length === 0) {
    log("Nothing found to adopt.");
    return 0;
  }
  log(
    table(
      ["#", "provider", "layer", "name", "id", "url", "notes"],
      found.map((f) => [
        String(f.n),
        f.provider,
        f.layer,
        f.name,
        f.resourceId,
        f.outputs.url ?? "",
        [...(f.recordedAs ? [`recorded as ${f.recordedAs}`] : []), ...(f.notes ?? [])].join("; "),
      ]),
    ),
  );

  // 2. What to adopt: --select, or asked in a terminal.
  let chosen: { found: Found; component?: string }[];
  if (values.select) {
    const { picks, problems } = parsePicks(values.select, found);
    if (problems.length) {
      for (const p of problems) error(p);
      return 1;
    }
    chosen = picks;
  } else if (deps.ask && values.write) {
    const answer = (await deps.ask("\nAdopt which? Numbers from the list, e.g. 1,3 (blank: none): ")).trim();
    if (!answer) {
      log("Nothing adopted.");
      return 0;
    }
    const { picks, problems } = parsePicks(answer, found);
    if (problems.length) {
      for (const p of problems) error(p.replace("--select ", ""));
      return 1;
    }
    chosen = picks;
  } else {
    log(`\nTo adopt: freeweave adopt --select <#>[=component],... --write   (e.g. --select 1=db,2=api)`);
    return 0;
  }

  // 3. The stack these components join: stack.yaml as it is, or a new one.
  const file = resolve(deps.cwd, values.file!);
  let text: string | undefined;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const exists = text !== undefined;
  let project: string;
  let usage: "personal" | "commercial" = "personal";
  let components: Record<string, { layer: Layer; pin?: string }> = {};
  if (text !== undefined) {
    let stack;
    try {
      stack = parseStack(text);
    } catch (e) {
      error(`${values.file}: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
    project = stack.project;
    usage = stack.usage;
    components = stack.components;
    if (values.project && values.project !== project) {
      error(`--project ${values.project}, but ${values.file} is project ${project}.`);
      return 1;
    }
  } else {
    project = values.project ?? (basename(deps.cwd).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "my-app");
  }
  const mismatch = projectMismatch(state, project);
  if (mismatch) {
    error(mismatch);
    return 1;
  }

  // 4. Name and check every pick before anything is written.
  const picks: Pick[] = [];
  const problems: string[] = [];
  const taken = new Set<string>();
  for (const c of chosen) {
    const f = c.found;
    const adapter = deps.adapters.find((a) => a.meta.id === f.provider)!;
    let component = c.component;
    if (!component && f.recordedAs) component = f.recordedAs;
    if (!component) {
      const base = componentNameFor(f.name, project, f.layer);
      const suggested = base in components && components[base]!.layer !== f.layer ? `${base}-${f.layer}` : base;
      component = suggested;
      for (let i = 2; taken.has(component) || (state.resources[component] && !sameResource(state.resources[component]!, f)); i++) component = `${suggested}-${i}`;
      if (deps.ask && !values.select) {
        const typed = (await deps.ask(`Component name for ${f.provider} ${f.layer} "${f.name}" [${component}]: `)).trim();
        if (typed) component = typed;
      }
    }
    const label = `${f.provider}:${f.resourceId} → ${component}`;
    if (!NAME.test(component) || component in Object.prototype) {
      problems.push(`${label}: "${component}" can't be a component name (a letter, then letters, digits, - or _)`);
      continue;
    }
    if (taken.has(component)) {
      problems.push(`${label}: two resources picked for ${component}`);
      continue;
    }
    taken.add(component);
    if (f.recordedAs && f.recordedAs !== component) {
      problems.push(`${label}: already recorded as ${f.recordedAs}`);
      continue;
    }
    const record = state.resources[component];
    if (record && !sameResource(record, f)) {
      problems.push(`${label}: ${component} is already deployed (${record.provider} ${record.resourceId})`);
      continue;
    }
    const spec = components[component];
    if (spec && spec.layer !== f.layer) {
      problems.push(`${label}: ${component} is a ${spec.layer} in ${values.file}, this is a ${f.layer}`);
      continue;
    }
    if (spec?.pin && spec.pin !== f.provider) {
      problems.push(`${label}: ${component} is pinned to ${spec.pin} in ${values.file}`);
      continue;
    }
    if (!adapter.meta.layers.includes(f.layer)) {
      problems.push(`${label}: FreeWeave doesn't place ${f.layer} components on ${adapter.meta.displayName}`);
      continue;
    }
    if (usage === "commercial" && !adapter.meta.tos.commercialAllowed) {
      problems.push(`${label}: ${adapter.meta.displayName}'s free plan doesn't allow commercial use, and ${values.file} says usage: commercial`);
      continue;
    }
    picks.push({ found: f, component });
  }
  if (problems.length) {
    for (const p of problems) error(`✗ ${p}`);
    error("Nothing written.");
    return 1;
  }

  // 5. The stack.yaml edit: new components pinned to their provider; existing ones get the pin they lack.
  const changes: StackChange[] = [];
  const added: Record<string, Record<string, unknown>> = {};
  for (const { found: f, component } of picks) {
    const spec = components[component];
    if (!spec) {
      added[component] = specFor(f);
      changes.push({ path: ["components", component], value: added[component] });
    } else if (!spec.pin) {
      changes.push({ path: ["components", component, "pin"], value: f.provider });
    }
  }
  let nextText = text;
  if (changes.length) {
    try {
      if (text === undefined) {
        nextText = toYaml({ project, usage: "personal", components: added });
        deployOrder(parseStack(nextText));
      } else {
        nextText = editStackYaml(text, changes).text;
      }
    } catch (e) {
      error(`Can't add them to ${values.file}: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }

  log("");
  log(
    table(
      ["component", "provider", "layer", "resource", "stack.yaml"],
      picks.map(({ found: f, component }) => [
        component,
        f.provider,
        f.layer,
        f.resourceId,
        added[component] ? "added (pinned)" : components[component]?.pin ? "already there" : "pin added",
      ]),
    ),
  );
  if (Object.keys(added).length) log(`\n${exists ? "Adds to" : "Creates"} ${values.file}:\n${indent(toYaml({ components: added }).trimEnd())}`);
  for (const { found: f } of picks) for (const n of f.notes ?? []) log(`! ${f.provider} ${f.name}: ${n}`);

  if (!values.write) {
    log(`\nDry run: nothing written. Re-run with --write to update ${values.file} and .freeweave/state.json.`);
    return 0;
  }

  // 6. Write: stack.yaml, then state, then the secrets the provider can't give back.
  if (nextText !== undefined && nextText !== text) {
    try {
      // A new file is created only if it still doesn't exist (one call: nothing can slip in between).
      writeFileSync(file, nextText, exists ? undefined : { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      error(`${values.file} appeared while adopt ran; nothing written. Run adopt again.`);
      return 1;
    }
  }
  const at = now().toISOString();
  for (const { found: f, component } of picks) {
    state.resources[component] = { provider: f.provider, layer: f.layer, resourceId: f.resourceId, outputs: f.outputs, at, adopted: true };
  }
  state.project = project;
  saveState(deps.cwd, state);
  log(`\n✓ Adopted ${picks.map((p) => p.component).join(", ")}: recorded in .freeweave/state.json${nextText !== text ? ` and ${values.file}` : ""}.`);

  for (const { found: f, component } of picks) {
    const needed = f.secretOutputs ?? [];
    if (needed.length === 0) continue;
    const key = secretKey(project, component);
    const current = JSON.parse((await deps.store.get(key)) ?? "{}") as Record<string, string>;
    const missing = needed.filter((s) => !current[s.key]);
    if (missing.length === 0) continue;
    if (!deps.askSecret || deps.store.ephemeral) {
      log(`! ${component} needs ${missing.map((s) => s.key).join(", ")} (${missing[0]!.hint}) for \${${component}.${missing[0]!.key}}: run adopt again in a terminal to enter it (hidden).`);
      continue;
    }
    for (const s of missing) {
      const value = (await deps.askSecret(`${component}.${s.key}: ${s.hint} (hidden, blank to skip): `)).trim();
      if (value) current[s.key] = value;
    }
    if (Object.keys(current).length) {
      await deps.store.set(key, JSON.stringify(current));
      log(`✓ ${component}: kept in the OS keychain, never in a file`);
    }
  }

  log("\nNext: freeweave status, freeweave watch, freeweave graph. `up` keeps adopted resources as they are (no redeploy);");
  log("`down` leaves them alone unless you pass --include-adopted.");
  return 0;
}

const sameResource = (r: { provider: string; resourceId: string }, f: Found) => r.provider === f.provider && r.resourceId === f.resourceId;
const indent = (s: string) => s.replace(/^/gm, "  ");

import { MESH_ENV, meshInjection, proxyCanSign, type MeshMaterial } from "./mesh.js";
import type { Placement } from "./planner.js";
import { normalizeEnv, type ComponentSpec, type Stack } from "./stack.js";
import type { Credential, DeployedDependency, DeployResult, Layer, Outputs, ProviderAdapter, ScheduledCall } from "./types.js";
import { dependencies, deployOrder, domainOutputs, ENV_SOURCE, referencedOutputs, resolveEnv, staticOutputs } from "./wiring.js";

/** What `up` remembers about a deployed component (no secrets). */
export interface ResourceRecord {
  provider: string;
  layer: Layer;
  resourceId: string;
  outputs: Outputs;
  at: string;
  /**
   * Hash of everything the last deploy was built from: the spec, the resolved env, what it is wired
   * to, and the files it read. `up` skips a redeploy when it hasn't changed.
   */
  fingerprint?: string;
  /** The files, folders and bundles that deploy read, so `up` can hash them again. */
  inputs?: BuildInput[];
  /**
   * Found by `freeweave adopt`, not created by `up`: `up` never redeploys it (its code is built elsewhere) and
   * `down` leaves it alone unless asked with --include-adopted.
   */
  adopted?: boolean;
}

/** One thing a deploy read from disk. */
export interface BuildInput {
  kind: "file" | "dir" | "bundle";
  path: string;
}

export type ActionKind =
  | "create" // new resource
  | "update" // stateless code redeployed on the same provider
  | "reuse" // stateful resource already exists (or kept during --only): never recreated
  | "skip-only" // outside the --only filter and not deployed yet
  | "skip-unplaced"
  | "skip-unsupported" // adapter cannot deploy this layer yet
  | "skip-dependency" // something it references was skipped or failed
  | "blocked-moved"; // already deployed on another provider: that is a relocation, not `up`

export interface Action {
  component: string;
  layer: Layer;
  provider: string | null;
  kind: ActionKind;
  reason?: string;
}

/** Hold data or external state: reused once created, never recreated (queues, telemetry stacks, verified email senders). */
export const STATEFUL: ReadonlySet<Layer> = new Set(["database", "storage", "queue", "observability", "email"]);

/** `<project>-<component>`, or `<project>-<env>-<component>` for a named env; lower-case, [a-z0-9-], max 63 chars. */
export function resourceNameFor(project: string, component: string, env?: string): string {
  const cleanEnv = normalizeEnv(env);
  const raw = cleanEnv ? `${project}-${cleanEnv}-${component}` : `${project}-${component}`;
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 63)
    .replace(/-$/, "");
}

/** Dry run: what `up` would do for each component, in deploy order. Pure. */
export function previewActions(
  stack: Stack,
  placements: readonly Placement[],
  adapters: readonly ProviderAdapter[],
  existing: Readonly<Record<string, ResourceRecord>>,
  options: { only?: readonly string[] } = {},
): Action[] {
  const deps = dependencies(stack);
  const byComponent = new Map(placements.map((p) => [p.component, p]));
  const wanted = options.only?.length ? new Set(options.only) : null;
  const actions = new Map<string, Action>();

  for (const name of deployOrder(stack)) {
    const layer = stack.components[name]!.layer;
    const placement = byComponent.get(name);
    const provider = placement?.provider ?? null;
    const record = existing[name];
    const blockedDep = (deps[name] ?? []).find((d) => actions.get(d)?.kind.startsWith("skip") || actions.get(d)?.kind === "blocked-moved");

    let action: Action;
    if (wanted && !wanted.has(name)) {
      action = record
        ? { component: name, layer, provider: record.provider, kind: "reuse", reason: "kept (--only)" }
        : { component: name, layer, provider, kind: "skip-only", reason: "skipped (--only)" };
    } else if (!placement) {
      action = { component: name, layer, provider, kind: "skip-unplaced", reason: "no provider fits (see `freeweave plan -v`)" };
    } else if (blockedDep) {
      action = { component: name, layer, provider, kind: "skip-dependency", reason: `needs ${blockedDep}` };
    } else if (record && record.provider !== placement.provider) {
      action = {
        component: name,
        layer,
        provider,
        kind: "blocked-moved",
        reason: `already on ${record.provider}; to move it: freeweave relocate ${name} --to ${placement.provider}`,
      };
    } else if (record && STATEFUL.has(layer)) {
      action = { component: name, layer, provider, kind: "reuse", ...(record.adopted ? { reason: "adopted" } : {}) };
    } else if (record?.adopted) {
      action = { component: name, layer, provider, kind: "reuse", reason: "adopted: deployed outside FreeWeave, not redeployed" };
    } else {
      const adapter = adapters.find((a) => a.meta.id === placement.provider);
      if (!adapter || !adapter.implemented.deploy.includes(layer)) {
        action = {
          component: name,
          layer,
          provider,
          kind: "skip-unsupported",
          reason: `${adapter?.meta.displayName ?? placement.provider} cannot deploy ${layer} yet`,
        };
      } else {
        action = { component: name, layer, provider, kind: record ? "update" : "create" };
      }
    }
    actions.set(name, action);
  }
  return [...actions.values()];
}

/** Options passed to `bundle()` when bundling a Worker entrypoint. */
export interface BundleOptions {
  /** Automatically wrap the bundled Worker entrypoint to enforce/sign mesh traffic. */
  mesh?: { receiver: boolean; caller: boolean };
}

export interface ApplyOptions {
  stack: Stack;
  placements: readonly Placement[];
  adapters: readonly ProviderAdapter[];
  /** Credential (token + accountId) for every provider in the plan. */
  credentialFor(provider: string): Credential;
  existing: Readonly<Record<string, ResourceRecord>>;
  /** Secret outputs of an already-deployed component (from the keychain). */
  loadSecrets(component: string): Promise<Outputs>;
  /** Persist one component right after it deploys, so a later failure loses nothing. */
  onDeployed(component: string, record: ResourceRecord, secrets: Outputs): Promise<void>;
  baseDir: string;
  readFile(path: string): Promise<Uint8Array>;
  listFiles(dir: string): Promise<string[]>;
  bundle?(entry: string, opts?: BundleOptions): Promise<{ code: Uint8Array; nodeBuiltins: boolean }>;
  /** Values for `${env.NAME}`: the environment `up` runs in. Every one of them is treated as a secret. */
  userEnv?: Readonly<Record<string, string | undefined>>;
  /** Redeploy stateless components even when nothing they are built from changed. */
  force?: boolean;
  /** Deploy or update only these components; already-deployed dependencies are kept for wiring. */
  only?: readonly string[];
  /** Optional environment name (e.g. staging, prod): prefixes deployed resource names as `<project>-<env>-<component>`. */
  envName?: string;
  /** Keys for private wiring, when the stack has internal backends (see mesh.ts). */
  mesh?: MeshMaterial;
  log(message: string): void;
  now?: () => Date;
}

export interface ApplyResult {
  component: string;
  kind: ActionKind;
  status: "done" | "skipped" | "failed";
  detail?: string;
  outputs?: Outputs;
}

/**
 * Deploy in dependency order. Stateful resources that already exist are reused,
 * never recreated. Stops at the first failure; everything before it is persisted.
 */
export async function apply(opts: ApplyOptions): Promise<{ ok: boolean; results: ApplyResult[] }> {
  const now = opts.now ?? (() => new Date());
  const actions = previewActions(opts.stack, opts.placements, opts.adapters, opts.existing, { only: opts.only });
  const values: Record<string, Outputs> = {}; // outputs + secrets, for wiring
  const secretKeys: Record<string, Set<string>> = {};
  const records: Record<string, ResourceRecord> = { ...opts.existing };
  const results: ApplyResult[] = [];
  let failed = false;

  for (const action of actions) {
    const name = action.component;
    if (failed) {
      results.push({ component: name, kind: action.kind, status: "skipped", detail: "stopped after an earlier failure" });
      continue;
    }
    if (action.kind.startsWith("skip") || action.kind === "blocked-moved") {
      results.push({ component: name, kind: action.kind, status: "skipped", detail: action.reason });
      continue;
    }

    if (action.kind === "reuse") {
      const record = opts.existing[name]!;
      const secrets = await opts.loadSecrets(name);
      values[name] = { ...record.outputs, ...secrets };
      secretKeys[name] = new Set(Object.keys(secrets));
      results.push({ component: name, kind: "reuse", status: "done", outputs: record.outputs });
      continue;
    }

    const spec = opts.stack.components[name]!;
    const provider = action.provider!;
    const adapter = opts.adapters.find((a) => a.meta.id === provider)!;
    try {
      const previous = opts.existing[name];
      if (action.kind === "update" && previous && !opts.force && (await unchanged(opts, name, provider, values, secretKeys, records, previous))) {
        const secrets = await opts.loadSecrets(name);
        values[name] = { ...previous.outputs, ...secrets };
        secretKeys[name] = new Set(Object.keys(secrets));
        results.push({ component: name, kind: "update", status: "done", detail: "unchanged, not redeployed", outputs: previous.outputs });
        continue;
      }
      opts.log(`${action.kind === "create" ? "Creating" : "Updating"} ${name} on ${adapter.meta.displayName}…`);
      const { result, fingerprint, inputs } = await deployWith(opts, name, provider, values, secretKeys, records);

      const record: ResourceRecord = {
        provider,
        layer: spec.layer,
        resourceId: result.resourceId,
        outputs: result.outputs,
        at: now().toISOString(),
        ...(fingerprint ? { fingerprint, inputs } : {}),
      };
      await opts.onDeployed(name, record, result.secrets);
      records[name] = record;
      values[name] = { ...result.outputs, ...result.secrets };
      secretKeys[name] = new Set(Object.keys(result.secrets));
      results.push({ component: name, kind: action.kind, status: "done", outputs: result.outputs });
    } catch (e) {
      failed = true;
      results.push({ component: name, kind: action.kind, status: "failed", detail: e instanceof Error ? e.message : String(e) });
    }
  }

  return { ok: !failed, results };
}

/** What deploying one component needs, shared by `up` and `relocate`. */
export type DeployContext = Pick<
  ApplyOptions,
  "stack" | "adapters" | "credentialFor" | "baseDir" | "readFile" | "listFiles" | "bundle" | "userEnv" | "log" | "mesh" | "envName"
>;

interface Prepared {
  env: Record<string, string>;
  proxy: Record<string, string>;
  secretEnvKeys: string[];
  wired: DeployedDependency[];
  schedules: ScheduledCall[];
  meshProxy?: { caller: string; keys: Record<string, string> };
}

/** The env and wiring a component deploys with, from already-known outputs + secrets. */
function prepare(
  ctx: DeployContext,
  name: string,
  provider: string,
  values: Readonly<Record<string, Outputs>>,
  secretKeys: Readonly<Record<string, ReadonlySet<string>>>,
  records: Readonly<Record<string, ResourceRecord>>,
): Prepared {
  const spec = ctx.stack.components[name]!;
  const userEnv = Object.fromEntries(Object.entries(ctx.userEnv ?? {}).filter((e): e is [string, string] => e[1] !== undefined));
  const known = { ...staticOutputs(ctx.stack), ...values };
  const env = resolveEnv(spec.env, { ...known, [ENV_SOURCE]: userEnv });
  const secretEnvKeys = Object.entries(spec.env)
    .filter(([, raw]) => referencedOutputs(raw).some((r) => r.component === ENV_SOURCE || secretKeys[r.component]?.has(r.output)))
    .map(([k]) => k);
  const wired: DeployedDependency[] = (dependencies(ctx.stack)[name] ?? []).map((d) => {
    const r = records[d];
    if (!r) throw new Error(`${name} needs ${d}, which is not deployed`);
    const secrets = Object.fromEntries([...(secretKeys[d] ?? [])].flatMap((k) => (values[d]?.[k] === undefined ? [] : [[k, values[d]![k]!]])));
    return { component: d, layer: r.layer, provider: r.provider, resourceId: r.resourceId, outputs: r.outputs, secrets };
  });
  const proxy = spec.layer === "frontend" ? resolveEnv(spec.proxy, known) : {};
  const schedules = (spec.layer === "backend" ? spec.schedules : []).map(({ cron, path, method, timeZone, headers }) => ({
    cron,
    path,
    method,
    timeZone,
    headers: resolveEnv(headers, { [ENV_SOURCE]: userEnv }),
  }));
  const mesh = meshInjection(ctx.stack, name, ctx.mesh, values);
  // In report mode a proxy that can't sign sends unsigned calls, as meshIssues warned; given keys, its adapter would refuse.
  const meshProxy = ctx.stack.mesh.mode === "enforce" || proxyCanSign(provider) ? mesh.proxy : undefined;
  return {
    env: { ...env, ...mesh.env },
    proxy,
    secretEnvKeys: [...secretEnvKeys, ...mesh.secretEnvKeys],
    wired,
    schedules,
    ...(meshProxy ? { meshProxy } : {}),
  };
}

function bundleOptionsFor(spec: ComponentSpec, prepared: Prepared): BundleOptions | undefined {
  if (spec.layer !== "backend" || spec.meshWrap === false) return undefined;
  const receiver = MESH_ENV.mode in prepared.env;
  const caller = MESH_ENV.caller in prepared.env;
  return receiver || caller ? { mesh: { receiver, caller } } : undefined;
}

/** Deploy one component on `provider`, recording what it read so the next `up` can tell if it changed. */
async function deployWith(
  ctx: DeployContext,
  name: string,
  provider: string,
  values: Readonly<Record<string, Outputs>>,
  secretKeys: Readonly<Record<string, ReadonlySet<string>>>,
  records: Readonly<Record<string, ResourceRecord>>,
): Promise<{ result: DeployResult; fingerprint?: string; inputs: BuildInput[] }> {
  const spec = ctx.stack.components[name]!;
  const adapter = ctx.adapters.find((a) => a.meta.id === provider);
  if (!adapter) throw new Error(`no adapter for ${provider}`);
  const prepared = prepare(ctx, name, provider, values, secretKeys, records);
  const bundleOpts = bundleOptionsFor(spec, prepared);
  const reads = new Map<string, string>();
  const note = async (input: BuildInput, data: Uint8Array | string) => {
    reads.set(`${input.kind}:${input.path}`, await sha256(data));
  };
  const deployed = await adapter.deploy(
    {
      project: ctx.stack.project,
      component: name,
      spec,
      resourceName: resourceNameFor(ctx.stack.project, name, ctx.envName),
      env: prepared.env,
      proxy: prepared.proxy,
      secretEnvKeys: prepared.secretEnvKeys,
      ...(prepared.meshProxy ? { meshProxy: prepared.meshProxy } : {}),
      dependencies: prepared.wired,
      ...(prepared.schedules.length ? { schedules: prepared.schedules } : {}),
      regionHint: ctx.stack.regionHint,
      baseDir: ctx.baseDir,
      readFile: async (p) => {
        const data = await ctx.readFile(p);
        await note({ kind: "file", path: p }, data);
        return data;
      },
      listFiles: async (dir) => {
        const files = await ctx.listFiles(dir);
        await note({ kind: "dir", path: dir }, JSON.stringify([...files].sort()));
        return files;
      },
      bundle: ctx.bundle
        ? async (entry) => {
            const out = await ctx.bundle!(entry, bundleOpts);
            await note({ kind: "bundle", path: entry }, out.code);
            return out;
          }
        : undefined,
      log: (m) => ctx.log(`  ${name}: ${m}`),
    },
    ctx.credentialFor(provider),
  );
  // A custom domain's URL is known from stack.yaml; `up` attaches the domain after the deploy.
  const result = { ...deployed, outputs: { ...deployed.outputs, ...domainOutputs(spec) } };
  const inputs = [...reads.keys()].sort().map((k) => {
    const i = k.indexOf(":");
    return { kind: k.slice(0, i) as BuildInput["kind"], path: k.slice(i + 1) };
  });
  // A Git repository is built by the provider, so its source can change without anything here changing.
  if (spec.layer !== "backend" || !("repo" in spec) || !spec.repo) {
    return { result, inputs, fingerprint: await fingerprintOf(provider, spec, prepared, reads) };
  }
  return { result, inputs };
}

/** True when nothing `previous` was built from has changed, so redeploying would change nothing. */
async function unchanged(
  ctx: DeployContext,
  name: string,
  provider: string,
  values: Readonly<Record<string, Outputs>>,
  secretKeys: Readonly<Record<string, ReadonlySet<string>>>,
  records: Readonly<Record<string, ResourceRecord>>,
  previous: ResourceRecord,
): Promise<boolean> {
  if (!previous.fingerprint || !previous.inputs || previous.provider !== provider) return false;
  try {
    const prepared = prepare(ctx, name, provider, values, secretKeys, records);
    const bundleOpts = bundleOptionsFor(ctx.stack.components[name]!, prepared);
    const reads = new Map<string, string>();
    for (const input of previous.inputs) {
      const data =
        input.kind === "file"
          ? await ctx.readFile(input.path)
          : input.kind === "dir"
            ? JSON.stringify([...(await ctx.listFiles(input.path))].sort())
            : ctx.bundle
              ? (await ctx.bundle(input.path, bundleOpts)).code
              : null;
      if (data === null) return false;
      reads.set(`${input.kind}:${input.path}`, await sha256(data));
    }
    return (await fingerprintOf(provider, ctx.stack.components[name]!, prepared, reads)) === previous.fingerprint;
  } catch {
    return false; // a file went missing, a reference broke: let the deploy run and report it
  }
}

async function fingerprintOf(provider: string, spec: unknown, prepared: Prepared, reads: ReadonlyMap<string, string>): Promise<string> {
  const canonical = JSON.stringify({
    v: 1,
    provider,
    spec,
    env: Object.entries(prepared.env).sort(([a], [b]) => a.localeCompare(b)),
    proxy: Object.entries(prepared.proxy).sort(([a], [b]) => a.localeCompare(b)),
    secretEnvKeys: [...prepared.secretEnvKeys].sort(),
    wired: prepared.wired.map((w) => [w.component, w.provider, w.resourceId]),
    ...(prepared.schedules.length ? { schedules: prepared.schedules } : {}),
    ...(prepared.meshProxy ? { meshProxy: prepared.meshProxy } : {}),
    reads: [...reads.entries()].sort(([a], [b]) => a.localeCompare(b)),
  });
  return sha256(canonical);
}

async function sha256(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Deploy one component on `provider`, loading what it references from `records`
 * and `loadSecrets`. Used by relocate to create a component elsewhere and to
 * redeploy the components that read it.
 */
export async function deployComponent(
  ctx: DeployContext,
  name: string,
  provider: string,
  records: Readonly<Record<string, ResourceRecord>>,
  loadSecrets: (component: string) => Promise<Outputs>,
): Promise<DeployResult> {
  const values: Record<string, Outputs> = {};
  const secretKeys: Record<string, Set<string>> = {};
  for (const d of dependencies(ctx.stack)[name] ?? []) {
    const r = records[d];
    if (!r) throw new Error(`${name} needs ${d}, which is not deployed`);
    const secrets = await loadSecrets(d);
    values[d] = { ...r.outputs, ...secrets };
    secretKeys[d] = new Set(Object.keys(secrets));
  }
  return (await deployWith(ctx, name, provider, values, secretKeys, records)).result;
}

export interface DestroyTarget {
  component: string;
  record: ResourceRecord;
  /** Holds data: a database, a bucket or a queue. Deleting it loses that data. */
  stateful: boolean;
  /** Deployed components that stay and still reference this one. */
  dependents: string[];
  /** Found by `freeweave adopt`, not created by FreeWeave. */
  adopted: boolean;
}

/**
 * What `down` would delete, dependents before what they depend on.
 * Components no longer in stack.yaml (orphans) go first. Pure.
 */
export function planDestroy(
  stack: Stack,
  resources: Readonly<Record<string, ResourceRecord>>,
  options: { only?: readonly string[]; keepData?: boolean; includeAdopted?: boolean } = {},
): { targets: DestroyTarget[]; skipped: { component: string; reason: string }[] } {
  const skipped: { component: string; reason: string }[] = [];
  const wanted = new Set<string>();
  for (const name of options.only ?? Object.keys(resources)) {
    const record = resources[name];
    if (!record) skipped.push({ component: name, reason: "not deployed" });
    else if (options.keepData && STATEFUL.has(record.layer)) skipped.push({ component: name, reason: "kept (--keep-data)" });
    else if (record.adopted && !options.includeAdopted) skipped.push({ component: name, reason: "adopted, not created by FreeWeave: kept (--include-adopted deletes it too)" });
    else wanted.add(name);
  }

  const inStack = (n: string) => n in stack.components;
  const deps = dependencies(stack);
  const order = [
    ...[...wanted].filter((n) => !inStack(n)).sort(),
    ...deployOrder(stack).reverse().filter((n) => wanted.has(n)),
  ];
  const targets = order.map((name) => {
    const record = resources[name]!;
    const dependents = Object.keys(resources).filter((other) => !wanted.has(other) && (deps[other] ?? []).includes(name));
    return { component: name, record, stateful: STATEFUL.has(record.layer), dependents, adopted: record.adopted === true };
  });
  return { targets, skipped };
}

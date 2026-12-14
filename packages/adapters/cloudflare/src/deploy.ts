import { basename } from "node:path";
import type { Credential, DeployInput, DeployResult } from "@freeweave/core";
import { CloudflareApiError, type CloudflareClient } from "./api.js";
import { enableWorkersDev, ensureWorkersSubdomain } from "./subdomain.js";
import { deleteHyperdrive, hyperdriveName, listHyperdrives, parsePostgresUrl, upsertHyperdrive } from "./hyperdrive.js";
import { syncConsumers } from "./queues.js";
import { explainDurableObjectError, planDurableObjects } from "./durable-objects.js";

/** Workers runtime date the uploaded module targets. Bump deliberately. */
export const COMPATIBILITY_DATE = "2026-11-01";

/** FreeWeave region hint → R2 location hint. */
export function r2LocationHint(regionHint?: string): string | undefined {
  if (!regionHint) return undefined;
  if (regionHint.startsWith("ap-")) return "apac";
  if (regionHint.startsWith("oc-")) return "oc";
  if (regionHint === "eu-west") return "weur";
  if (regionHint.startsWith("eu-")) return "eeur";
  if (regionHint === "us-west") return "wnam";
  if (regionHint.startsWith("us-")) return "enam";
  return undefined;
}

/** Binding name for a dependency: component name in UPPER_SNAKE (db → DB, user-files → USER_FILES). */
export const bindingName = (component: string) => component.toUpperCase().replace(/[^A-Z0-9]/g, "_");

type Binding =
  | { type: "plain_text"; name: string; text: string }
  | { type: "secret_text"; name: string; text: string }
  | { type: "d1"; name: string; database_id: string }
  | { type: "r2_bucket"; name: string; bucket_name: string }
  | { type: "hyperdrive"; name: string; id: string }
  | { type: "queue"; name: string; queue_name: string }
  | { type: "service"; name: string; service: string }
  | { type: "durable_object_namespace"; name: string; class_name: string };

/** D1 database. D1 has no network URL: Workers reach it through a binding named after the component. */
export async function deployD1(api: CloudflareClient, input: DeployInput, cred: Credential): Promise<DeployResult> {
  if (input.spec.layer === "database" && input.spec.engine !== "sqlite") {
    throw new Error(`D1 is SQLite; ${input.component} asks for ${input.spec.engine}.`);
  }
  const db = await api.post<{ uuid: string; name: string }>(`/accounts/${cred.accountId}/d1/database`, { name: input.resourceName });
  input.log(`D1 database ${db.name} created`);
  return {
    resourceId: db.uuid,
    outputs: { id: db.uuid, name: db.name, binding: bindingName(input.component), url: `d1://${db.uuid}` },
    secrets: {},
  };
}

/** R2 bucket, located near the stack's region hint. */
export async function deployR2(api: CloudflareClient, input: DeployInput, cred: Credential): Promise<DeployResult> {
  const locationHint = r2LocationHint(input.regionHint);
  const bucket = await api.post<{ name: string }>(`/accounts/${cred.accountId}/r2/buckets`, {
    name: input.resourceName,
    ...(locationHint ? { locationHint } : {}),
  });
  input.log(`R2 bucket ${bucket.name} created${locationHint ? ` (${locationHint})` : ""}`);
  return {
    resourceId: bucket.name,
    outputs: {
      bucket: bucket.name,
      binding: bindingName(input.component),
      endpoint: `https://${cred.accountId}.r2.cloudflarestorage.com/${bucket.name}`,
    },
    secrets: {},
  };
}

/**
 * Worker from a pre-built ES module (spec.main). env becomes plain_text bindings,
 * secret-derived env becomes secret_text, and Cloudflare-hosted dependencies are
 * bound natively (D1 → d1, R2 → r2_bucket, a queue → queue, to send). An outside Postgres
 * (Neon, Supabase) goes through Hyperdrive unless spec.hyperdrive is false. The Worker is made
 * the consumer of the queues in spec.consumes. Classes in spec.durableObjects are bound as Durable Object
 * namespaces; new ones are created (SQLite-backed) by a migration sent with the upload. Re-running uploads a new version.
 */
export async function deployWorker(api: CloudflareClient, input: DeployInput, cred: Credential): Promise<DeployResult> {
  if (input.spec.layer !== "backend") throw new Error("deployWorker only handles backends");
  if (!input.spec.main) {
    throw new Error(`Set components.${input.component}.main to the built Worker module (e.g. ./apps/api/dist/index.js).`);
  }
  // Bundle the entry and its imports when we can; otherwise upload the file as it is.
  let code: Uint8Array;
  let nodeBuiltins = false;
  if (input.spec.bundle && input.bundle) {
    ({ code, nodeBuiltins } = await input.bundle(input.spec.main));
    input.log(`bundled ${input.spec.main} (${Math.round(code.byteLength / 1024)} KB)`);
  } else {
    code = await input.readFile(input.spec.main);
  }
  const moduleName = basename(input.spec.main).replace(/\.(c|m)?tsx?$/, ".js");

  const bindings: Binding[] = Object.entries(input.env).map(([name, text]) =>
    input.secretEnvKeys.includes(name) ? { type: "secret_text", name, text } : { type: "plain_text", name, text },
  );
  for (const dep of input.dependencies.filter((d) => d.provider === "cloudflare")) {
    const name = bindingName(dep.component);
    if (bindings.some((b) => b.name === name)) {
      throw new Error(`Binding ${name} for ${dep.component} clashes with an env variable of the same name.`);
    }
    if (dep.layer === "database") bindings.push({ type: "d1", name, database_id: dep.resourceId });
    if (dep.layer === "storage") bindings.push({ type: "r2_bucket", name, bucket_name: dep.resourceId });
    if (dep.layer === "queue") bindings.push({ type: "queue", name, queue_name: dep.outputs.name ?? dep.resourceId });
    // Another Worker of the stack: a Worker can't fetch a workers.dev URL on its own account (error 1042),
    // so it gets a service binding, Cloudflare's internal path. env.<NAME>.fetch(url) reaches it.
    if (dep.layer === "backend") bindings.push({ type: "service", name, service: dep.resourceId });
  }
  const consumes = [...new Set(input.spec.consumes)].map((component) => {
    const dep = input.dependencies.find((d) => d.component === component);
    if (!dep || dep.provider !== "cloudflare") {
      throw new Error(`${input.component} consumes ${component}, which is not a Cloudflare queue; a Worker can only consume Cloudflare Queues.`);
    }
    return { id: dep.resourceId, component };
  });
  // Durable Object classes it exports: bound by name, new ones created by a migration with the upload.
  const durableObjects = await planDurableObjects(api, input, cred.accountId!);
  for (const b of durableObjects.bindings) {
    if (bindings.some((o) => o.name === b.name)) {
      throw new Error(`Durable Object binding ${b.name} clashes with another binding or env variable of the same name.`);
    }
  }
  bindings.push(...durableObjects.bindings);
  // Before creating anything: without a workers.dev subdomain nothing could call this Worker.
  const subdomain = await ensureWorkersSubdomain(api, cred.accountId!, input.log);
  const hyperdrives = input.spec.hyperdrive ? await bindHyperdrives(api, input, cred.accountId!, bindings) : null;

  const form = new FormData();
  form.append(
    "metadata",
    new Blob(
      [
        JSON.stringify({
          main_module: moduleName,
          compatibility_date: COMPATIBILITY_DATE,
          // node:* imports need the Node.js compatibility layer.
          ...(nodeBuiltins ? { compatibility_flags: ["nodejs_compat"] } : {}),
          bindings,
          ...(durableObjects.migration ? { migrations: durableObjects.migration } : {}),
        }),
      ],
      { type: "application/json" },
    ),
  );
  form.append(moduleName, new Blob([new Uint8Array(code)], { type: "application/javascript+module" }), moduleName);

  const accountPath = `/accounts/${cred.accountId}/workers`;
  await api.put(`${accountPath}/scripts/${input.resourceName}`, form).catch((e: unknown) => {
    throw explainDurableObjectError(e, input);
  });
  input.log(`Worker ${input.resourceName} uploaded (${bindings.length} bindings)`);
  if (durableObjects.migration) {
    input.log(`Durable Objects created: ${durableObjects.migration.new_sqlite_classes.join(", ")} (SQLite, migration ${durableObjects.migration.new_tag})`);
  }
  if (hyperdrives) await removeStaleHyperdrives(api, input, cred.accountId!, hyperdrives);
  // Also when it only sends: that detaches it from queues it stopped consuming. A Worker with no
  // queue in its stack at all is left alone, so tokens without Queues access keep working.
  if (consumes.length > 0 || input.dependencies.some((d) => d.layer === "queue")) {
    await syncConsumers(api, cred.accountId!, input.resourceName, consumes, input.log);
  }

  // Expose it on workers.dev so other components can call it.
  const outputs: Record<string, string> = { script: input.resourceName };
  for (const [component, id] of Object.entries(hyperdrives?.bound ?? {})) outputs[`hyperdrive_${bindingName(component)}`] = id;
  outputs.url = await enableWorkersDev(api, cred.accountId!, input.resourceName, subdomain);
  return { resourceId: input.resourceName, outputs, secrets: {} };
}

/**
 * One Hyperdrive config per outside Postgres the Worker reads. A failure (token
 * without Hyperdrive Edit, the 10-config limit) is logged and the Worker keeps
 * its plain connection string, so a deploy never breaks over the pool.
 */
async function bindHyperdrives(
  api: CloudflareClient,
  input: DeployInput,
  accountId: string,
  bindings: Binding[],
): Promise<{ bound: Record<string, string>; existing: { id: string; name: string }[] } | null> {
  const targets = input.dependencies.filter((d) => d.provider !== "cloudflare" && d.layer === "database");
  let existing: { id: string; name: string }[];
  try {
    existing = await listHyperdrives(api, accountId, input.resourceName);
  } catch (e) {
    if (!(e instanceof CloudflareApiError)) throw e;
    if (targets.length > 0) input.log(`Hyperdrive skipped: ${e.message} (the token needs Hyperdrive Edit)`);
    return null;
  }
  const bound: Record<string, string> = {};
  for (const dep of targets) {
    const origin = parsePostgresUrl(dep.secrets?.url ?? "");
    if (!origin) continue;
    const name = bindingName(dep.component);
    if (bindings.some((b) => b.name === name)) {
      throw new Error(`Binding ${name} for ${dep.component} clashes with an env variable of the same name.`);
    }
    try {
      const id = await upsertHyperdrive(api, accountId, hyperdriveName(input.resourceName, dep.component), origin, existing);
      bindings.push({ type: "hyperdrive", name, id });
      bound[dep.component] = id;
      input.log(`Hyperdrive ${name} → ${dep.component} (${origin.host})`);
    } catch (e) {
      if (!(e instanceof CloudflareApiError)) throw e;
      input.log(`Hyperdrive for ${dep.component} skipped: ${e.message}`);
    }
  }
  return { bound, existing };
}

/** Configs this Worker made for databases it no longer reads. Runs after the upload drops their bindings. */
async function removeStaleHyperdrives(
  api: CloudflareClient,
  input: DeployInput,
  accountId: string,
  hyperdrives: { bound: Record<string, string>; existing: { id: string; name: string }[] },
): Promise<void> {
  const keep = new Set(Object.values(hyperdrives.bound));
  for (const c of hyperdrives.existing.filter((c) => !keep.has(c.id))) {
    try {
      await deleteHyperdrive(api, accountId, c.id);
      input.log(`Hyperdrive ${c.name} removed`);
    } catch (e) {
      if (!(e instanceof CloudflareApiError)) throw e;
      input.log(`could not remove Hyperdrive ${c.name}: ${e.message}`);
    }
  }
}

import type { DeployInput } from "@freeweave/core";
import { CloudflareApiError, type CloudflareClient } from "./api.js";

/**
 * Durable Objects for a Worker (stack.yaml `durableObjects`). A class is created by a migration
 * sent with the script upload; Cloudflare keeps the tag of the last one it applied on the script
 * (`migration_tag`) and rejects an upload whose `old_tag` doesn't match it. So each deploy reads
 * the classes that already exist for the script and the current tag, and migrates only classes
 * that are new. A class is never deleted here: that would delete its data. `down` deletes the
 * script with ?force=true, which takes its classes with it.
 *
 * Read 2026-12-12 (Cloudflare docs):
 * - https://developers.cloudflare.com/durable-objects/reference/durable-object-class-migrations-legacy/
 *   `new_sqlite_classes` creates SQLite-backed classes; a deployed class can't be switched to SQLite later.
 * - https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/
 *   metadata.migrations { old_tag, new_tag, new_sqlite_classes, … }; binding
 *   { type: "durable_object_namespace", name, class_name }.
 * - https://developers.cloudflare.com/api/resources/durable_objects/subresources/namespaces/methods/list/
 *   namespaces carry { id, name, class, script, use_sqlite }.
 * Wrangler's newer `exports` field replaces `migrations` in wrangler config, but the upload API still takes
 * `migrations`, and a Worker can't mix the two, so FreeWeave keeps to `migrations`.
 */

export interface DurableObjectNamespace {
  id: string;
  class: string;
  script: string;
  use_sqlite?: boolean;
}

export interface DurableObjectMigration {
  old_tag?: string;
  new_tag: string;
  new_sqlite_classes: string[];
}

export interface DurableObjectPlan {
  bindings: { type: "durable_object_namespace"; name: string; class_name: string }[];
  /** Absent when every class already exists. */
  migration?: DurableObjectMigration;
}

const TAG = /^freeweave-(\d+)$/;

/** The next tag after `current`: freeweave-1, freeweave-2, … (a tag wrangler set starts the count at 1). */
export function nextMigrationTag(current?: string): string {
  const n = current?.match(TAG)?.[1];
  return `freeweave-${n ? Number(n) + 1 : 1}`;
}

/** Namespaces (classes) that belong to a script. */
export async function scriptNamespaces(api: CloudflareClient, accountId: string, script: string): Promise<DurableObjectNamespace[]> {
  const all = await api.list<DurableObjectNamespace>(`/accounts/${accountId}/workers/durable_objects/namespaces`, 1000);
  return all.filter((n) => n.script === script);
}

/** The tag of the last migration applied to a script, or undefined (no script yet, or never migrated). */
async function migrationTag(api: CloudflareClient, accountId: string, script: string): Promise<string | undefined> {
  const scripts = await api.get<{ id: string; migration_tag?: string }[]>(`/accounts/${accountId}/workers/scripts`);
  return scripts.find((s) => s.id === script)?.migration_tag || undefined;
}

/** Bindings for every class in the spec, and the migration that creates the new ones. */
export async function planDurableObjects(api: CloudflareClient, input: DeployInput, accountId: string): Promise<DurableObjectPlan> {
  if (input.spec.layer !== "backend" || input.spec.durableObjects.length === 0) return { bindings: [] };
  const wanted = input.spec.durableObjects;
  let existing: DurableObjectNamespace[];
  let tag: string | undefined;
  try {
    [existing, tag] = await Promise.all([
      scriptNamespaces(api, accountId, input.resourceName),
      migrationTag(api, accountId, input.resourceName),
    ]);
  } catch (e) {
    if (e instanceof CloudflareApiError && (e.status === 401 || e.status === 403)) {
      throw new Error(`Could not read Durable Objects: ${e.message}. The token needs 'Workers Scripts: Edit'.`);
    }
    throw e;
  }
  const have = new Set(existing.map((n) => n.class));
  for (const n of existing) {
    if (!wanted.some((w) => w.className === n.class)) {
      input.log(
        `Durable Object class ${n.class} is no longer in durableObjects; its data is kept. Keep exporting the class ` +
          `(Cloudflare refuses a script missing it), or \`freeweave down\` deletes it with the Worker.`,
      );
    } else if (n.use_sqlite === false) {
      input.log(`Durable Object class ${n.class} is key-value backed (made before FreeWeave); it is kept as it is.`);
    }
  }
  const added = wanted.filter((w) => !have.has(w.className)).map((w) => w.className);
  const bindings = wanted.map((w) => ({ type: "durable_object_namespace" as const, name: w.binding, class_name: w.className }));
  if (added.length === 0) return { bindings };
  return { bindings, migration: { ...(tag ? { old_tag: tag } : {}), new_tag: nextMigrationTag(tag), new_sqlite_classes: added } };
}

/** Upload errors about Durable Objects, said in stack.yaml terms. */
export function explainDurableObjectError(e: unknown, input: DeployInput): unknown {
  if (!(e instanceof CloudflareApiError) || input.spec.layer !== "backend" || input.spec.durableObjects.length === 0) return e;
  const text = e.details.join(" ");
  if (/free plan|plan does not|not (available|allowed|entitled)|upgrade/i.test(text)) {
    return new Error(
      `Cloudflare refused the Durable Objects of ${input.component}: ${e.message}. The Workers Free plan only allows ` +
        `SQLite-backed classes, which is what FreeWeave creates; a class made earlier with a key-value backend can't be ` +
        `changed, and new ones need the account's plan to include Durable Objects.`,
    );
  }
  if (/durable object|class|export|migration/i.test(text)) {
    return new Error(
      `Cloudflare refused the Durable Objects of ${input.component}: ${e.message}. Check that ${input.spec.main} exports ` +
        `every class in durableObjects (export class ChatRoom extends DurableObject { … }) next to its default export.`,
    );
  }
  return e;
}

import type { Credential, DeployInput, DeployResult } from "@freeweave/core";
import { CloudflareApiError, type CloudflareClient } from "./api.js";

/**
 * Cloudflare Queues (https://developers.cloudflare.com/api/resources/queues/).
 * A Worker sends through a `queue` binding and receives through a consumer, which is
 * attached to the queue (not declared in the Worker's upload metadata).
 */

export interface QueueConsumer {
  consumer_id: string;
  script_name?: string;
  type: string;
}

export interface QueueInfo {
  queue_id: string;
  queue_name: string;
  consumers?: QueueConsumer[];
}

/** One queue, named `<project>-<component>`. Workers get it as a binding named after the component. */
export async function deployQueue(api: CloudflareClient, input: DeployInput, cred: Credential, binding: string): Promise<DeployResult> {
  const queue = await api.post<QueueInfo>(`/accounts/${cred.accountId}/queues`, { queue_name: input.resourceName });
  input.log(`Queue ${queue.queue_name} created`);
  return {
    resourceId: queue.queue_id,
    outputs: { id: queue.queue_id, name: queue.queue_name, binding },
    secrets: {},
  };
}

export function listQueues(api: CloudflareClient, accountId: string): Promise<QueueInfo[]> {
  return api.list<QueueInfo>(`/accounts/${accountId}/queues`, 100);
}

/**
 * Make `script` the Worker consumer of exactly the queues in `consume` (by id): attach it where it
 * is missing and detach it from queues it no longer lists. Runs after the script is uploaded,
 * since a consumer must name an existing Worker.
 */
export async function syncConsumers(
  api: CloudflareClient,
  accountId: string,
  script: string,
  consume: readonly { id: string; component: string }[],
  log: (m: string) => void,
): Promise<void> {
  const queues = await listQueues(api, accountId);
  const wanted = new Set(consume.map((c) => c.id));
  for (const c of consume) {
    const queue = queues.find((q) => q.queue_id === c.id);
    if (!queue) throw new Error(`Queue ${c.component} (${c.id}) is gone from Cloudflare. Remove it from .freeweave/state.json and run up again.`);
    if ((queue.consumers ?? []).some((x) => x.type === "worker" && x.script_name === script)) continue;
    try {
      await api.post(`/accounts/${accountId}/queues/${c.id}/consumers`, { script_name: script, type: "worker" });
    } catch (e) {
      if (!(e instanceof CloudflareApiError)) throw e;
      const others = (queue.consumers ?? []).filter((x) => x.script_name !== script).map((x) => x.script_name ?? x.type);
      throw new Error(`Could not make ${script} consume ${queue.queue_name}: ${e.message}${others.length ? ` (it already has a consumer: ${others.join(", ")})` : ""}`);
    }
    log(`${script} consumes queue ${queue.queue_name}`);
  }
  for (const queue of queues.filter((q) => !wanted.has(q.queue_id))) {
    for (const x of (queue.consumers ?? []).filter((x) => x.type === "worker" && x.script_name === script)) {
      await api.request("DELETE", `/accounts/${accountId}/queues/${queue.queue_id}/consumers/${x.consumer_id}`);
      log(`${script} no longer consumes queue ${queue.queue_name}`);
    }
  }
}

/** Detach `script` from every queue it consumes, before the script itself is deleted. */
export async function removeConsumersOf(api: CloudflareClient, accountId: string, script: string): Promise<void> {
  for (const queue of await listQueues(api, accountId)) {
    for (const x of (queue.consumers ?? []).filter((x) => x.type === "worker" && x.script_name === script)) {
      await api.request("DELETE", `/accounts/${accountId}/queues/${queue.queue_id}/consumers/${x.consumer_id}`);
    }
  }
}

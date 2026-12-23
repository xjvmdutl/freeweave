import { deployComponent, type DeployContext, type ResourceRecord } from "./executor.js";
import type { Layer, ManagedDnsRecord, Outputs, RelocationRecord } from "./types.js";

/** Where an unfinished relocation stands. The original resource exists at every step. */
export type RelocationStage = "started" | "created" | "verified" | "switched";

/** DNS cutover state persisted in RelocationRun so --rollback restores live DNS and --finish cleans verification TXT records. */
export interface RelocationDnsState {
  dnsProvider: string;
  zoneId: string;
  zoneName: string;
  hostname: string;
  /** Pre-verification TXT records created for the target before cutover. */
  verificationRecords: ManagedDnsRecord[];
  /** Previous live routing records (CNAME/A/AAAA) replaced during cutover. */
  previousRouting: ManagedDnsRecord[];
  /** New routing records written during cutover. */
  currentRouting: ManagedDnsRecord[];
}

/** A relocation in progress, persisted after every step (state.json `relocations`). */
export interface RelocationRun {
  component: string;
  layer: Layer;
  from: string;
  to: string;
  stage: RelocationStage;
  startedAt: string;
  /** The resource being moved away from: untouched until --finish. */
  old: ResourceRecord;
  /** The resource on the target provider, once created. */
  new?: ResourceRecord;
  /** Deployed components that read this one's outputs: redeployed at the switch. */
  redeploy: string[];
  /** Databases: make the source read-only before copying (default). false = the user stopped writes. */
  freeze?: boolean;
  /** The source database was made read-only; --rollback undoes it. */
  readOnly?: boolean;
  /** Custom-domain DNS records staged/swapped on a managed zone during this relocation. */
  dns?: RelocationDnsState;
}

/** Secret outputs of one component: the live set, the new resource's, and the old one's after the switch. */
export type SecretSlot = "current" | "next" | "previous";

export interface RelocationIO extends DeployContext {
  /** state.resources as it stands. */
  records(): Readonly<Record<string, ResourceRecord>>;
  setRecord(component: string, record: ResourceRecord): Promise<void>;
  saveRun(run: RelocationRun | null): Promise<void>;
  loadSecrets(component: string, slot: SecretSlot): Promise<Outputs>;
  saveSecrets(component: string, slot: SecretSlot, secrets: Outputs): Promise<void>;
  dropSecrets(component: string, slot: SecretSlot): Promise<void>;
  addHistory(record: RelocationRecord): Promise<void>;
  /** HTTP status of a GET to the url (health check). */
  check(url: string): Promise<number>;
  /** Databases: refuse new writes on the source (old) database. */
  freezeSource?(run: RelocationRun): Promise<void>;
  /** Databases: allow writes on the source again (rollback). */
  unfreezeSource?(run: RelocationRun): Promise<void>;
  /** Databases: copy the source into the new database and compare row counts; throws on a mismatch. */
  copyData?(run: RelocationRun): Promise<{ tables: number; rows: number }>;
  /** Custom domains: attach domain on target and upsert pre-verification TXT records without touching live routing. */
  prepareDomain?(run: RelocationRun): Promise<RelocationDnsState | undefined>;
  /** Custom domains: swap live CNAME/A/AAAA routing records to the target and return updated DNS state. */
  cutoverDomain?(run: RelocationRun): Promise<RelocationDnsState | undefined>;
  /** Custom domains (--rollback): restore previous routing records and delete staged verification records. */
  rollbackDomain?(run: RelocationRun): Promise<void>;
  /** Custom domains (--finish): delete stale verification TXT records while keeping live routing intact. */
  finishDomain?(run: RelocationRun): Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

const CHECK_ATTEMPTS = 5;
const CHECK_DELAY_MS = 3000;

export class RelocationError extends Error {
  constructor(message: string, readonly run: RelocationRun) {
    super(message);
    this.name = "RelocationError";
  }
}

const iso = (io: RelocationIO) => (io.now ?? (() => new Date()))().toISOString();

/** Start a relocation: the run record that --apply advances. */
export function startRun(component: string, layer: Layer, old: ResourceRecord, to: string, redeploy: string[], now: Date): RelocationRun {
  return { component, layer, from: old.provider, to, stage: "started", startedAt: now.toISOString(), old, redeploy };
}

/**
 * Advance a relocation up to the switch: create on the target, check it, then point
 * the components that read it at the new outputs. Each finished step is saved, so a
 * failure can be resumed (--resume) or undone (--rollback). Stops at "switched";
 * deleting the original is a separate, explicit --finish.
 */
export async function advanceRelocation(start: RelocationRun, io: RelocationIO): Promise<RelocationRun> {
  let run = start;
  const save = async (next: RelocationRun) => {
    run = next;
    await io.saveRun(run);
  };
  const name = run.component;

  if (run.stage === "started") {
    if (run.layer === "storage") throw new RelocationError("moving storage objects is not available yet", run);
    if (run.layer === "queue") throw new RelocationError("moving a queue is not available", run);
    if (run.layer === "observability") throw new RelocationError("moving an observability stack is not available", run);
    if (run.layer === "email") throw new RelocationError("moving an email provider is not available", run);
    if (run.layer === "database" && !io.copyData) throw new RelocationError("no way to copy database data here", run);
    const target = io.adapters.find((a) => a.meta.id === run.to);
    io.log(`Creating ${name} on ${target?.meta.displayName ?? run.to}…`);
    const result = await deployComponent(io, name, run.to, io.records(), (c) => io.loadSecrets(c, "current"));
    await io.saveSecrets(name, "next", result.secrets);
    await save({
      ...run,
      stage: "created",
      new: { provider: run.to, layer: run.layer, resourceId: result.resourceId, outputs: result.outputs, at: iso(io) },
    });
  }

  if (run.stage === "created" && run.layer === "database") {
    if (run.freeze !== false && !run.readOnly) {
      io.log(`Making ${name} on ${run.from} read-only…`);
      try {
        await io.freezeSource!(run);
      } catch (e) {
        throw new RelocationError(
          `could not make the source read-only (${e instanceof Error ? e.message : String(e)}). ` +
            "Stop every app that writes to it, then run --resume --no-freeze",
          run,
        );
      }
      await save({ ...run, readOnly: true });
    }
    io.log(`Copying ${name}…`);
    const { tables, rows } = await io.copyData!(run).catch((e: Error) => {
      throw new RelocationError(e.message, run);
    });
    io.log(`${tables} table(s), ${rows} row(s) copied; counts match`);
    await save({ ...run, stage: "verified" });
  }

  if (run.stage === "created") {
    const url = run.new!.outputs.url;
    if (url) {
      // A new site can take a few seconds to answer everywhere: retry before failing.
      const healthy = (status: number) => (run.layer === "frontend" ? status >= 200 && status < 400 : status < 500);
      const sleep = io.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
      let last = "";
      for (let attempt = 1; attempt <= CHECK_ATTEMPTS; attempt++) {
        io.log(`Checking ${url}${attempt > 1 ? ` (attempt ${attempt}/${CHECK_ATTEMPTS})` : ""}…`);
        try {
          const status = await io.check(url);
          if (healthy(status)) {
            last = "";
            break;
          }
          last = `${url} answered ${status}`;
        } catch (e) {
          last = `${url} did not answer: ${e instanceof Error ? e.message : String(e)}`;
        }
        if (attempt < CHECK_ATTEMPTS) await sleep(CHECK_DELAY_MS);
      }
      if (last) throw new RelocationError(last, run);
    } else {
      io.log(`${name} has no url to check; skipping the health check`);
    }
    if (io.prepareDomain && !run.dns) {
      const dns = await io.prepareDomain(run);
      if (dns) await save({ ...run, dns });
    }
    await save({ ...run, stage: "verified" });
  }

  if (run.stage === "verified") {
    if (io.cutoverDomain && !run.dns?.currentRouting.length) {
      const dns = await io.cutoverDomain(run);
      if (dns) await save({ ...run, dns });
    }
    // Point the component at the new resource once; a resumed switch only redeploys.
    const current = io.records()[name];
    if (current?.provider !== run.new!.provider || current.resourceId !== run.new!.resourceId) {
      // Secrets first: dependents read "current".
      await io.saveSecrets(name, "previous", await io.loadSecrets(name, "current"));
      await io.saveSecrets(name, "current", await io.loadSecrets(name, "next"));
      await io.dropSecrets(name, "next");
      await io.setRecord(name, run.new!);
    }
    await redeployDependents(run, io);
    await save({ ...run, stage: "switched" });
  }

  return run;
}

async function redeployDependents(run: RelocationRun, io: RelocationIO): Promise<void> {
  for (const dep of run.redeploy) {
    const record = io.records()[dep];
    if (!record) continue;
    io.log(`Redeploying ${dep} on ${record.provider}…`);
    const result = await deployComponent(io, dep, record.provider, io.records(), (c) => io.loadSecrets(c, "current"));
    await io.setRecord(dep, { ...record, resourceId: result.resourceId, outputs: result.outputs, at: iso(io) });
    if (Object.keys(result.secrets).length) await io.saveSecrets(dep, "current", result.secrets);
  }
}

/** --finish: delete the original, record the move (starts the ping-pong window), forget the run. */
export async function finishRelocation(run: RelocationRun, io: RelocationIO): Promise<{ deleted: boolean }> {
  if (run.stage !== "switched") {
    throw new RelocationError(`${run.component} is not switched yet (stage: ${run.stage}); use --resume first`, run);
  }
  const source = io.adapters.find((a) => a.meta.id === run.from);
  let deleted = false;
  if (source?.implemented.deploy.includes(run.layer)) {
    io.log(`Deleting ${run.component} on ${source.meta.displayName}…`);
    await source.destroy({ resourceId: run.old.resourceId, layer: run.layer }, io.credentialFor(run.from));
    deleted = true;
  } else {
    io.log(`${source?.meta.displayName ?? run.from} cannot delete ${run.layer}: remove ${run.old.resourceId} yourself`);
  }
  if (io.finishDomain && run.dns) {
    await io.finishDomain(run);
  }
  await io.dropSecrets(run.component, "previous");
  await io.addHistory({ component: run.component, from: run.from, to: run.to, at: iso(io) });
  await io.saveRun(null);
  return { deleted };
}

/** --rollback: back to the original. The original's data was never changed, so nothing is lost. */
export async function rollbackRelocation(start: RelocationRun, io: RelocationIO): Promise<void> {
  let run = start;
  const save = async (next: RelocationRun) => {
    run = next;
    await io.saveRun(run);
  };
  const name = run.component;
  if (run.dns && io.rollbackDomain) {
    await io.rollbackDomain(run);
    await save({ ...run, dns: undefined });
  }
  if (run.stage === "switched") {
    await io.saveSecrets(name, "next", await io.loadSecrets(name, "current"));
    await io.saveSecrets(name, "current", await io.loadSecrets(name, "previous"));
    await io.dropSecrets(name, "previous");
    await io.setRecord(name, run.old);
    await redeployDependents(run, io);
    await save({ ...run, stage: "created" });
  }
  if (run.readOnly) {
    io.log(`Allowing writes on ${name} at ${run.from} again…`);
    await io.unfreezeSource!(run);
    await save({ ...run, readOnly: false });
  }
  if (run.new) {
    const target = io.adapters.find((a) => a.meta.id === run.to)!;
    io.log(`Deleting ${name} on ${target.meta.displayName}…`);
    await target.destroy({ resourceId: run.new.resourceId, layer: run.layer }, io.credentialFor(run.to));
  }
  await io.dropSecrets(name, "next");
  await io.saveRun(null);
}

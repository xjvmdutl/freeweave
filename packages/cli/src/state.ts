import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RelocationRecord, RelocationRun, ResourceRecord } from "@freeweave/core";
import type { ProbeRecord } from "./meshprobe.js";

/**
 * Local state in .freeweave/state.json. Never holds secrets: API tokens and secret
 * deploy outputs (passwords, connection strings) live in the OS keychain.
 */
export interface State {
  tosAcceptedAt: string | null;
  /**
   * The stack project whose resources this directory's state records, set by the first `up`. State
   * belongs to the directory, so a second project here would share it, and its `down` would delete
   * the first project's resources too.
   */
  project?: string | null;
  /** provider → account id (one account per provider). */
  accounts: Record<string, string>;
  /** component → what `up` deployed (public outputs only). */
  resources: Record<string, ResourceRecord>;
  history: RelocationRecord[];
  /** component → relocation under way (`freeweave relocate`). */
  relocations: Record<string, RelocationRun>;
  /** Mesh edge ("web>api") → key epoch, and the next one while a rotation is under way. Not secret. */
  meshEpochs?: Record<string, { current: number; next?: number }>;
  /** Last live probe of the mesh (`up` or `freeweave mesh status`): what the graph's locks show. */
  meshProbe?: ProbeRecord;
  /** Names set with `freeweave secrets set` (the keychain can't list its entries). Never values. */
  secrets?: string[];
  /**
   * provider → the user's word (`freeweave guard confirm`) that a spend guard FreeWeave can't check is in place,
   * for that account. Ignored once the provider says the guard is missing, or for another account.
   */
  spendGuards?: Record<string, { accountId: string; confirmedAt: string }>;
}

const empty = (): State => ({ tosAcceptedAt: null, accounts: {}, resources: {}, history: [], relocations: {} });

export const stateDir = (cwd: string) => join(cwd, ".freeweave");
const statePath = (cwd: string) => join(stateDir(cwd), "state.json");

export function loadState(cwd: string): State {
  const p = statePath(cwd);
  if (!existsSync(p)) return empty();
  return { ...empty(), ...(JSON.parse(readFileSync(p, "utf8")) as Partial<State>) };
}

export function saveState(cwd: string, state: State): void {
  mkdirSync(stateDir(cwd), { recursive: true });
  writeFileSync(statePath(cwd), JSON.stringify(state, null, 2) + "\n");
}

/**
 * Why `project` can't use this directory's state, or null if it can: another project's resources are
 * recorded here. A state with no resources is free, whatever project it last held.
 */
export function projectMismatch(state: State, project: string): string | null {
  const other = state.project;
  if (!other || other === project || Object.keys(state.resources).length === 0) return null;
  return `This directory's state (.freeweave/state.json) belongs to project ${other}, not ${project}: run ${project} from its own directory, or \`freeweave down\` ${other} first.`;
}

/** component → provider it is deployed on, for the planner. */
export const deployedMap = (state: State): Record<string, string> =>
  Object.fromEntries(Object.entries(state.resources).map(([c, r]) => [c, r.provider]));

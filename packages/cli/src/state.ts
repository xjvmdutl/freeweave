import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeEnv, type RelocationRecord, type RelocationRun, type ResourceRecord } from "@freeweave/core";
import type { ProbeRecord } from "./meshprobe.js";

/**
 * Local state in .freeweave/state.json (or .freeweave/state.<env>.json for named environments).
 * Never holds secrets: API tokens and secret deploy outputs live in the OS keychain.
 *
 * Compliance: `accounts`, `tosAcceptedAt`, and `spendGuards` always live in .freeweave/state.json
 * and are shared across every environment so one provider can never hold two accounts.
 */
export interface State {
  tosAcceptedAt: string | null;
  /**
   * The stack project whose resources this directory's state records, set by the first `up`. State
   * belongs to the directory, so a second project here would share it, and its `down` would delete
   * the first project's resources too.
   */
  project?: string | null;
  /** provider → account id (one account per provider, shared across all environments). */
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

/** File name inside `.freeweave/`: `state.json` for default, `state.<env>.json` for named environments. */
export function stateFileName(env?: string): string {
  const clean = normalizeEnv(env);
  return clean ? `state.${clean}.json` : "state.json";
}

export function statePath(cwd: string, env?: string): string {
  return join(stateDir(cwd), stateFileName(env));
}

function readRawState(path: string): Partial<State> {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Partial<State>;
}

export function loadState(cwd: string, env?: string): State {
  const base: State = { ...empty(), ...readRawState(statePath(cwd)) };
  const clean = normalizeEnv(env);
  if (!clean) return base;
  const envRaw = readRawState(statePath(cwd, clean));
  return {
    ...empty(),
    ...envRaw,
    // Shared across all environments (one account per provider).
    tosAcceptedAt: base.tosAcceptedAt,
    accounts: base.accounts,
    ...(base.spendGuards ? { spendGuards: base.spendGuards } : {}),
  };
}

export function saveState(cwd: string, state: State, env?: string): void {
  mkdirSync(stateDir(cwd), { recursive: true });
  const clean = normalizeEnv(env);
  if (!clean) {
    writeFileSync(statePath(cwd), JSON.stringify(state, null, 2) + "\n");
    return;
  }
  const envState: Partial<State> = {
    project: state.project ?? null,
    resources: state.resources,
    history: state.history,
    relocations: state.relocations,
    ...(state.meshEpochs ? { meshEpochs: state.meshEpochs } : {}),
    ...(state.meshProbe ? { meshProbe: state.meshProbe } : {}),
    ...(state.secrets ? { secrets: state.secrets } : {}),
  };
  writeFileSync(statePath(cwd, clean), JSON.stringify(envState, null, 2) + "\n");

  // Keep shared directory-level fields synced in state.json without touching default's resources.
  const base: State = { ...empty(), ...readRawState(statePath(cwd)) };
  const sharedChanged =
    base.tosAcceptedAt !== state.tosAcceptedAt ||
    JSON.stringify(base.accounts) !== JSON.stringify(state.accounts) ||
    JSON.stringify(base.spendGuards ?? null) !== JSON.stringify(state.spendGuards ?? null);
  if (sharedChanged) {
    const updatedBase: State = {
      ...base,
      tosAcceptedAt: state.tosAcceptedAt ?? base.tosAcceptedAt,
      accounts: state.accounts,
      ...(state.spendGuards ? { spendGuards: state.spendGuards } : {}),
    };
    if (!state.spendGuards) delete updatedBase.spendGuards;
    writeFileSync(statePath(cwd), JSON.stringify(updatedBase, null, 2) + "\n");
  }
}

/**
 * Why `project` can't use this directory's state, or null if it can: another project's resources are
 * recorded here. A state with no resources is free, whatever project it last held.
 */
export function projectMismatch(state: State, project: string, env?: string): string | null {
  const other = state.project;
  if (!other || other === project || Object.keys(state.resources).length === 0) return null;
  const file = stateFileName(env);
  return `This directory's state (.freeweave/${file}) belongs to project ${other}, not ${project}: run ${project} from its own directory, or \`freeweave down\` ${other} first.`;
}

/** component → provider it is deployed on, for the planner. */
export const deployedMap = (state: State): Record<string, string> =>
  Object.fromEntries(Object.entries(state.resources).map(([c, r]) => [c, r.provider]));

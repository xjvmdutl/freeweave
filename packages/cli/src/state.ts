import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RelocationRecord, RelocationRun, ResourceRecord } from "@freeweave/core";

/**
 * Local state in .freeweave/state.json. Never holds secrets: API tokens and secret
 * deploy outputs (passwords, connection strings) live in the OS keychain.
 */
export interface State {
  tosAcceptedAt: string | null;
  /** provider → account id (one account per provider). */
  accounts: Record<string, string>;
  /** component → what `up` deployed (public outputs only). */
  resources: Record<string, ResourceRecord>;
  history: RelocationRecord[];
  /** component → relocation under way (`freeweave relocate`). */
  relocations: Record<string, RelocationRun>;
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

/** component → provider it is deployed on, for the planner. */
export const deployedMap = (state: State): Record<string, string> =>
  Object.fromEntries(Object.entries(state.resources).map(([c, r]) => [c, r.provider]));

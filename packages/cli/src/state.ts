import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RelocationRecord } from "@freeweave/core";

/**
 * Local state in .freeweave/state.json. Never holds secrets: API tokens belong
 * in the OS keychain (coming in v0.2), so this file only records account ids.
 */
export interface State {
  tosAcceptedAt: string | null;
  /** provider → account id (one account per provider). */
  accounts: Record<string, string>;
  placements: Record<string, { provider: string; at: string }>;
  history: RelocationRecord[];
}

const empty = (): State => ({ tosAcceptedAt: null, accounts: {}, placements: {}, history: [] });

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

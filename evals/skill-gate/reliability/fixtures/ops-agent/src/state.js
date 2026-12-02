import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** The state of the agent: which jobs are done. It is read again after every restart. */
export function loadState(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { done: [] };
}

export function saveState(path, state) {
  writeFileSync(path, JSON.stringify(state));
}

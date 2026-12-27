import { renameSync, writeFileSync } from "node:fs";

// Writes the state to a temporary file, then renames it over the real one.
export function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, path);
}

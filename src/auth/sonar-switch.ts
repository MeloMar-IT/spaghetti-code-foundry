import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile, writeJsonFile } from "./store.js";

/**
 * The repositories kept out of SonarQube (#1350). The switch is not in `repos.json`: that file's schema is strict, so an
 * older version could not read a field it does not know. `auth/repos.ts` adds it to the records and splits it out again.
 * A broken file is an error, like a broken `repos.json`: it is never read as "all on".
 */
export const sonarOffPath = (): string => join(dataHome(), "sonar-off.json");

// not strict: a field a later version adds must not stop this one
const FileSchema = z.object({ version: z.literal(1), off: z.array(z.string().min(1).max(100)).max(100_000) });

export function readSonarOff(): Set<string> {
  return new Set(readJsonFile(sonarOffPath(), FileSchema, { version: 1 as const, off: [] }).off);
}

/** Writes the ids, only when they differ from the file's (no file is made for an empty list). Only inside withAuthLock. */
export function writeSonarOffLocked(ids: Iterable<string>): void {
  const next = new Set(ids);
  const now = readSonarOff();
  if (next.size === now.size && [...next].every((id) => now.has(id))) return;
  if (!next.size && !existsSync(sonarOffPath())) return;
  writeJsonFile(sonarOffPath(), { version: 1, off: [...next].sort((a, b) => (a < b ? -1 : 1)) });
}

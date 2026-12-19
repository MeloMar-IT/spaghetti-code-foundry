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

/**
 * The repositories whose daily release is held on new serious findings (#1536): `settings.sonar_draft: "on"`. Kept beside
 * `repos.json` for the same reason as the switch above.
 */
export const sonarHoldPath = (): string => join(dataHome(), "sonar-hold.json");

const HoldSchema = z.object({ version: z.literal(1), on: z.array(z.string().min(1).max(100)).max(100_000) });

export function readSonarHold(): Set<string> {
  return new Set(readJsonFile(sonarHoldPath(), HoldSchema, { version: 1 as const, on: [] }).on);
}

/** The ids, or undefined when the file is unreadable. */
export function tryReadSonarHold(): Set<string> | undefined {
  try {
    return readSonarHold();
  } catch {
    return undefined;
  }
}

/**
 * Writes the ids, only when they differ from the file's. Only inside withAuthLock. A broken file never stops a change of the
 * records: it is left as it is until a switch is turned on, which replaces it.
 */
export function writeSonarHoldLocked(ids: Iterable<string>): void {
  const next = new Set(ids);
  const now = tryReadSonarHold();
  if (!now) {
    if (!next.size) return;
    console.error("sonar: sonar-hold.json was unreadable and is written again");
  }
  if (now && next.size === now.size && [...next].every((id) => now.has(id))) return;
  if (!next.size && !existsSync(sonarHoldPath())) return;
  writeJsonFile(sonarHoldPath(), { version: 1, on: [...next].sort((a, b) => (a < b ? -1 : 1)) });
}

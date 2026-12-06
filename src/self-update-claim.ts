import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * One decision wins for an unconfirmed install: before the server confirms it, and before the supervisor stops it for
 * a timeout, each takes the same exclusive claim. The claim is a file next to the record, one per install.
 */

export type ClaimBy = "confirm" | "timeout";

const prefix = (file: string): string => `${basename(file)}.claim-`;

const claimFile = (file: string, p: { to: string; stamp?: number }): string => join(dirname(file), `${prefix(file)}${p.to}-${p.stamp ?? 0}`);

/**
 * True when `who` holds the claim (also from before). False when somebody else does. When the file cannot be made or
 * read for another reason, the server gets false (it stays held) and the supervisor true (going back still works).
 */
export function claimStart(file: string, p: { to: string; stamp?: number }, who: ClaimBy): boolean {
  const path = claimFile(file, p);
  try {
    writeFileSync(path, who, { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") return who === "timeout";
  }
  try {
    return readFileSync(path, "utf8") === who;
  } catch {
    return who === "timeout";
  }
}

/** Gives back the claim of one install: only the server does, when it could not write the record. Never throws. */
export function releaseClaim(file: string, p: { to: string; stamp?: number }): void {
  try {
    rmSync(claimFile(file, p), { force: true });
  } catch {
    // stays: the start is then not confirmed
  }
}

/** Removes every claim of this record. Only while no server runs. Never throws. */
export function clearClaims(file: string): void {
  try {
    for (const name of readdirSync(dirname(file))) {
      if (!name.startsWith(prefix(file))) continue;
      try {
        rmSync(join(dirname(file), name), { force: true });
      } catch {
        // the key per install keeps an old file from blocking a later update
      }
    }
  } catch {
    // no data folder yet
  }
}

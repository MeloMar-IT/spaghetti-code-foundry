import { randomBytes } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Actor } from "../evidence/identity.js";
import { isPersonActor } from "./untrusted.js";

/** The run-folder note a resume by a person leaves (#1972). red_develop and wait_develop_move read it to start the count again. */
export const PERSON_RESUME_FILE = "person-resume";

/**
 * Writes the note when a person (an account or the command line) resumes the run. The note holds the resume number and a random
 * part: every person's resume gets its own value, so a resume that is repeated after a crash cannot be taken for an earlier one.
 * The write goes through a temporary file, so a failed write never leaves half a note. Returns undefined when nothing was to be
 * written or the write worked, else the error text; it never throws. Without the note the run keeps its count (the run stops as before).
 */
export function notePersonResume(runDir: string, resumes: number, actor: Actor | undefined): string | undefined {
  if (!isPersonActor(actor)) return undefined;
  const file = join(runDir, PERSON_RESUME_FILE);
  try {
    writeFileSync(`${file}.tmp`, `${resumes}.${randomBytes(8).toString("hex")}\n`);
    renameSync(`${file}.tmp`, file);
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

import { createHash } from "node:crypto";
import { z } from "zod";
import type { DiffResult } from "../engine/diff.js";
import { readInside } from "../engine/no-follow-read.js";
import type { RunSummary } from "../engine/state.js";

/**
 * The reading side of the workspace record (#1473): what the server wrote about the workspace of a run in a run container while the
 * run was going (src/containers/workspace-record.ts). After the run the server never runs git on that workspace: the run page, Ask
 * Foundry and the evidence read this record. Every reader here is synchronous, runs no process and never throws.
 */

export const WORKSPACE_RECORD_FILE = "workspace-record.json";
export const WORKSPACE_RECORD_VERSION = 1;
/** The patch files of the record: `workspace-record-<generation>.diff` and `workspace-record-<base>-<final>.diff`. */
export const PATCH_FILE = /^workspace-record-[0-9a-f]{1,16}(?:-[0-9a-f]{40,64})?\.diff$/;

const JSON_MAX = 8_000_000;
/** The most bytes of the run diff the record keeps (UTF-8); the writer cuts at this exact limit, so the reader never refuses its own file. */
export const DIFF_PATCH_BYTES = 2_000_000;
/** The most bytes of the commits' patch the record keeps (UTF-8). */
export const COMMIT_PATCH_BYTES = 5_000_000;
export const RECORD_ENTRIES_MAX = 20_000;

/** The longest prefix of `text` of at most `max` UTF-8 bytes that does not end in the middle of a character. */
export function cutUtf8(text: string, max: number): { text: string; cut: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return { text, cut: false };
  let end = max;
  // the byte after the cut is a continuation byte: the character is split, so the cut moves back to where it starts
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString("utf8"), cut: true };
}

const Oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const PatchFileName = z.string().regex(PATCH_FILE);
const Path = z.string().max(4096);
const ChangeSchema = z.object({ status: z.string().length(1), path: Path, from: Path.optional() }).strict();

export const WorkspaceRecordSchema = z
  .object({
    version: z.literal(WORKSPACE_RECORD_VERSION),
    /** When the capture ended: the `observedAt` of the look-ups. */
    at: z.string().datetime(),
    step: z.string().max(400),
    head: Oid.optional(),
    branch: z.string().max(500).optional(),
    diff: z.object({ base: Oid.optional(), stat: z.string().max(1_000_000), truncated: z.boolean(), file: PatchFileName, sha256: Sha256 }).strict().optional(),
    status: z.object({ staged: z.array(ChangeSchema).max(RECORD_ENTRIES_MAX), unstaged: z.array(ChangeSchema).max(RECORD_ENTRIES_MAX), untracked: z.array(Path).max(RECORD_ENTRIES_MAX) }).strict().optional(),
    log: z.array(z.object({ sha: z.string().max(64), date: z.string().max(64), subject: z.string().max(2000) }).strict()).max(20).optional(),
    commits: z.object({ base: Oid, final: Oid, file: PatchFileName, sha256: Sha256 }).strict().optional(),
  })
  .strict();
export type WorkspaceRecord = z.infer<typeof WorkspaceRecordSchema>;

/** Whether the run used a run container: it is decided by what happened (a start of the container), not by today's setting. */
export const ranInContainer = (s: Pick<RunSummary, "containerStarts">): boolean => (s.containerStarts?.length ?? 0) > 0;

const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

/** The record of a run folder, or undefined (none, not JSON, a wrong version or shape). */
export function readWorkspaceRecord(runDir: string): WorkspaceRecord | undefined {
  const read = readInside(runDir, WORKSPACE_RECORD_FILE, JSON_MAX);
  if (!read.ok) return undefined;
  try {
    const parsed = WorkspaceRecordSchema.safeParse(JSON.parse(read.bytes.toString("utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** A patch file the record names, when it is there and its hash is the recorded one. */
export function readRecordedPatch(runDir: string, file: string, hash: string, max: number): string | undefined {
  if (!PATCH_FILE.test(file)) return undefined;
  const read = readInside(runDir, file, max);
  return read.ok && sha256(read.bytes) === hash ? read.bytes.toString("utf8") : undefined;
}

const NONE: DiffResult = { stat: "", patch: "", truncated: false };

/** The run diff of the record, in the shape of `runDiff`. Empty when there is no record, no diff in it, or the patch is damaged. */
export function recordedRunDiff(runDir: string, select?: (patch: string) => string): DiffResult {
  const d = readWorkspaceRecord(runDir)?.diff;
  if (!d) return NONE;
  const patch = readRecordedPatch(runDir, d.file, d.sha256, DIFF_PATCH_BYTES);
  if (patch === undefined) return NONE;
  return { ...(d.base ? { base: d.base } : {}), stat: d.stat, patch: select ? select(patch) : patch, truncated: d.truncated };
}

/** The patch `base..final` of the record for the evidence, only when the record was made for exactly these two commits. */
export function recordedCommitPatch(runDir: string, base: string | undefined, final: string | undefined): string | undefined {
  if (!base || !final) return undefined;
  const c = readWorkspaceRecord(runDir)?.commits;
  if (!c || c.base !== base || c.final !== final) return undefined;
  return readRecordedPatch(runDir, c.file, c.sha256, COMMIT_PATCH_BYTES);
}

/** The commit HEAD was at when the record was made, or undefined. */
export const recordedHead = (runDir: string): string | undefined => readWorkspaceRecord(runDir)?.head;

/** The base the record was made from, when it is `base` (the paths base of the run): the base of a run in a container, validated. */
export function recordedBase(runDir: string, base: string | undefined): string | undefined {
  if (!base) return undefined;
  return readWorkspaceRecord(runDir)?.commits?.base === base ? base : undefined;
}

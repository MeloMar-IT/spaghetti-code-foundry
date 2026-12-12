// A workspace record written by hand (#1473), for the tests of the readers: the run page, Ask Foundry, the evidence and the eval controls.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { WORKSPACE_RECORD_FILE, type WorkspaceRecord } from "../src/containers/workspace-record-read.js";

export const REC_BASE = "b".repeat(40);
export const REC_HEAD = "a".repeat(40);
export const REC_AT = "2026-02-03T04:05:06.000Z";

export interface RecordOptions {
  head?: string | null;
  base?: string | null;
  patch?: string;
  stat?: string;
  truncated?: boolean;
  /** `null`: the record has no status. */
  status?: WorkspaceRecord["status"] | null;
  log?: WorkspaceRecord["log"] | null;
  /** `null`: no diff in the record. */
  diff?: boolean;
  commits?: string | null;
  branch?: string;
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Writes `workspace-record.json` and its patch files into `runDir`. Returns the record. */
export function writeRecord(runDir: string, o: RecordOptions = {}): WorkspaceRecord {
  const head = o.head === null ? undefined : (o.head ?? REC_HEAD);
  const base = o.base === null ? undefined : (o.base ?? REC_BASE);
  const patch = o.patch ?? "diff --git a/a.txt b/a.txt\n+changed\n";
  const commits = o.commits === null ? undefined : (o.commits ?? "diff --git a/c.txt b/c.txt\n+committed\n");
  const record: WorkspaceRecord = {
    version: 1,
    at: REC_AT,
    step: "build",
    ...(head ? { head } : {}),
    ...(o.branch ? { branch: o.branch } : {}),
    ...(o.diff === false ? {} : { diff: { ...(base ? { base } : {}), stat: o.stat ?? " a.txt | 1 +\n", truncated: o.truncated ?? false, file: "workspace-record-1.diff", sha256: sha(patch) } }),
    ...(o.status === null ? {} : { status: o.status ?? { staged: [], unstaged: [{ status: "M", path: "a.txt" }], untracked: [] } }),
    ...(o.log === null ? {} : { log: o.log ?? [{ sha: "abc1234", date: "2026-01-01T00:00:00+00:00", subject: "first" }] }),
    ...(commits !== undefined && base && head ? { commits: { base, final: head, file: `workspace-record-${base.slice(0, 16)}-${head}.diff`, sha256: sha(commits) } } : {}),
  };
  if (o.diff !== false) writeFileSync(join(runDir, "workspace-record-1.diff"), patch);
  if (record.commits && commits !== undefined) writeFileSync(join(runDir, record.commits.file), commits);
  writeFileSync(join(runDir, WORKSPACE_RECORD_FILE), `${JSON.stringify(record)}\n`);
  return record;
}

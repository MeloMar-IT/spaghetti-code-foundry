import { rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { appendAuditLocked, scanAuditLocked } from "../auth/audit.js";
import { dataHome, readJsonFile, writeJsonFile } from "../auth/store.js";
import { recordDeployLocked } from "./delivery-history.js";

/**
 * The stored deploys (#1790): `deploys.json` (the newest deploy of each environment, by GitHub repository) and the journal
 * `deploys-pending.json` that finishes a write which was cut off. Only the functions marked "inside withAuthLock" may be called
 * under the lock; every other function here reads or writes nothing but the files named.
 */

export const deploysPath = (): string => join(dataHome(), "deploys.json");
export const deploysPendingPath = (): string => join(dataHome(), "deploys-pending.json");

export const RecordSchema = z.strictObject({
  id: z.uuid(),
  environment: z.string().min(1).max(40),
  githubEnvironment: z.string().min(1).max(255),
  workflow: z.string().min(1).max(100),
  workflowRef: z.string().min(1).max(255),
  ref: z.string().min(1).max(255),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  by: z.string().min(1).max(100),
  startedAt: z.iso.datetime(),
  state: z.enum(["starting", "queued", "running", "succeeded", "failed", "unknown"]),
  runId: z.number().int().min(1).optional(),
  url: z.string().max(500).optional(),
  reason: z.string().max(400).optional(),
  checkedAt: z.iso.datetime().optional(),
});
export type DeployRecord = z.infer<typeof RecordSchema>;

// each record is read as `unknown` and checked on its own, so a bad one does not stop the file from loading
const FileSchema = z.object({ version: z.literal(1), repos: z.record(z.string().min(1).max(200), z.record(z.string().min(1).max(40), z.unknown())) });
export type Repos = Record<string, Record<string, unknown>>;

// The journal of one deploy write: the whole record it saves, and the audit line it owes.
const PendingSchema = z.strictObject({
  version: z.literal(1),
  githubRepo: z.string().min(1).max(200),
  record: RecordSchema,
  by: z.string().min(1).max(100),
  target: z.string().min(1).max(255),
  detail: z.string().min(1).max(2000),
  result: z.enum(["ok", "failed"]),
});
type Pending = z.infer<typeof PendingSchema>;
export type Journal = Omit<Pending, "version">;

export type AuditResult = "ok" | "failed" | "unknown";

/** A write that did not happen yet: kept until it does (see DeployService.settle). */
export interface Owed {
  githubRepo: string;
  rec: DeployRecord;
  audit: { result: AuditResult; reason?: string; target: string };
}

/** The stored records of the file. A missing file is none; a broken file throws a StoreError. */
export function readRepos(): Repos {
  return readJsonFile(deploysPath(), FileSchema, { version: 1 as const, repos: {} }).repos;
}

/** The record of one environment of a GitHub repository; a record this version cannot read is undefined. */
export function recordOf(repos: Repos, githubRepo: string, env: string): DeployRecord | undefined {
  const raw = repos[githubRepo]?.[env];
  if (raw === undefined) return undefined;
  const r = RecordSchema.safeParse(raw);
  return r.success ? r.data : undefined;
}

/** The readable records of the other environments of a GitHub repository. */
function othersOf(repos: Repos, githubRepo: string, env: string): DeployRecord[] {
  const out: DeployRecord[] = [];
  for (const name of Object.keys(repos[githubRepo] ?? {})) {
    const r = name === env ? undefined : recordOf(repos, githubRepo, name);
    if (r) out.push(r);
  }
  return out;
}

/** The run ids that no deploy of this environment may take: those held by the other environments, and `prior` (this environment's earlier runs). */
export function takenRuns(repos: Repos, githubRepo: string, env: string, prior?: ReadonlySet<number>): Set<number> {
  const out = new Set<number>(prior);
  for (const r of othersOf(repos, githubRepo, env)) if (r.runId !== undefined) out.add(r.runId);
  return out;
}

/**
 * Does another environment's deploy of the same workflow and branch overlap this one, so that both could own the same run? Each deploy
 * looks for its run from `startedAt - skew` to `startedAt + findMs`; two such windows that overlap cannot be told apart. A record with a
 * run id of its own, or a failed one, takes no run and is left out.
 */
export function siblingOverlaps(
  repos: Repos,
  githubRepo: string,
  env: string,
  workflow: string,
  branch: string,
  startedAt: number,
  o: { skew: number; findMs: number },
): boolean {
  const from = startedAt - o.skew;
  const to = startedAt + o.findMs;
  return othersOf(repos, githubRepo, env).some((r) => {
    if (r.runId !== undefined || r.state === "failed" || r.workflow !== workflow || r.workflowRef !== branch) return false;
    const at = Date.parse(r.startedAt);
    return at - o.skew <= to && from <= at + o.findMs;
  });
}

/** Inside withAuthLock: saves one record of the file. */
export function saveRecord(repos: Repos, githubRepo: string, rec: DeployRecord): void {
  // every final state passes here (a follower's write, an unknown after a restart, a journal replay): the delivery history is written
  // first, so a failed history write leaves the record as it was and the journal, if any, is replayed later (#1794)
  recordDeployLocked(githubRepo, rec);
  repos[githubRepo] = { ...(repos[githubRepo] ?? {}), [rec.environment]: rec };
  writeJsonFile(deploysPath(), { version: 1, repos });
}

/** The audit detail of a deploy: fixed words, the names and the commit; never text from GitHub or gh. */
export function auditDetail(r: { environment: string; ref: string; commit?: string; id?: string }, result: AuditResult, reason?: string): string {
  const parts = [`result ${result}`, `environment ${r.environment}`, `ref ${r.ref}`, `commit ${r.commit ?? "unknown"}`];
  if (r.id) parts.push(`deploy ${r.id}`);
  if (reason) parts.push(reason);
  return parts.join(", ").slice(0, 2000);
}

export function journalOf(githubRepo: string, rec: DeployRecord, a: { result: AuditResult; reason?: string; target: string }): Journal {
  return {
    githubRepo,
    record: rec,
    by: rec.by,
    target: a.target,
    detail: auditDetail(rec, a.result, a.reason),
    result: a.result === "ok" ? "ok" : "failed",
  };
}

/** Inside withAuthLock: whether the one audit line of a deploy is in the log. */
export function auditedLocked(id: string): boolean {
  let found = false;
  scanAuditLocked(
    (r) => {
      if (r.action === "deploy-start" && r.detail?.includes(`deploy ${id}`)) found = true;
    },
    undefined,
    '"deploy-start"',
  );
  return found;
}

/**
 * Inside withAuthLock. The deploy write, in this order: the journal (with the whole record), the record, the audit line unless it is
 * there already, then the journal is removed. A cut-off write is finished by the next one, from the journal alone, so no step is
 * repeated twice.
 */
export function writeDeployLocked(j: Journal): void {
  writeJsonFile(deploysPendingPath(), { version: 1, ...j });
  saveRecord(readRepos(), j.githubRepo, j.record);
  if (!auditedLocked(j.record.id)) appendAuditLocked(j.by, { action: "deploy-start", result: j.result, target: j.target, detail: j.detail });
  rmSync(deploysPendingPath(), { force: true });
}

/** Inside withAuthLock: finishes a leftover journal first. */
export function replayPendingLocked(): void {
  const p = readJsonFile(deploysPendingPath(), PendingSchema.optional(), undefined);
  if (p) writeDeployLocked(p);
}

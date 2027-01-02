import { join } from "node:path";
import { z } from "zod";
import { appendAuditLocked, scanAuditLocked } from "../auth/audit.js";
import { repoIdsOf } from "../auth/repos.js";
import { RepoError } from "../auth/repo-url.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import { environmentsOf } from "./config.js";
import { recordVerdictLocked } from "./delivery-history.js";
import { readRepos, recordOf, type DeployRecord } from "./deploy-store.js";
import { MAX_PATHS } from "./smoke.js";

/**
 * The checks of the running app (#1933): `environment-checks.json`, by GitHub repository (lower case) and environment. Each entry
 * holds `checks` (the records), `queued` (deploys that succeeded and wait for their check) and `pendingAudit` (the `smoke-start`
 * line that is owed until it is written; its operation id is in the line, so a replay never writes a second one).
 * Records are read one by one: one this version cannot read is kept on every write and still counts for "checked once".
 * `id`, `sourceId`, `createdAt` and `state` are the frozen envelope of version 1: a later version may add fields, never change these.
 */

export const environmentChecksPath = (): string => join(dataHome(), "environment-checks.json");

export const MAX_CHECKS = 20;
export const MAX_QUEUE_REPO = 200;
export const MAX_ARTIFACTS = 20;
export const WINDOW_MS = 86_400_000;
const MAX_REPOS = 100_000;
const MAX_ENVS = 10_000;
const SHA = /^[0-9a-f]{40}$/;

const STATES = ["starting", "running", "passed", "failed", "unknown"] as const;
const WORKFLOW_STATES = ["starting", "queued", "running", "succeeded", "failed", "unknown"] as const;

const PathSchema = z.strictObject({
  path: z.string().min(1).max(500),
  url: z.string().min(1).max(1000),
  status: z.number().int().min(100).max(599).optional(),
  ms: z.number().int().min(0),
  error: z.enum(["timeout", "failed"]).optional(),
});

const ArtifactSchema = z.strictObject({
  id: z.number().int().min(1),
  name: z.string().min(1).max(200),
  bytes: z.number().int().min(0),
  url: z.string().min(1).max(500),
});

const WorkflowSchema = z.strictObject({
  file: z.string().min(1).max(100),
  state: z.enum(WORKFLOW_STATES),
  startedAt: z.iso.datetime(),
  runId: z.number().int().min(1).optional(),
  url: z.string().max(500).regex(/^https:\/\/github\.com\//).optional(),
  artifacts: z.array(ArtifactSchema).max(MAX_ARTIFACTS).optional(),
  artifactsLeft: z.number().int().min(0).optional(),
  artifactsError: z.string().max(400).optional(),
  reason: z.string().max(400).optional(),
});

export const CheckRecordSchema = z.strictObject({
  id: z.uuid(),
  source: z.enum(["deploy", "preview"]),
  sourceId: z.uuid(),
  environment: z.string().min(1).max(40),
  githubEnvironment: z.string().min(1).max(255),
  commit: z.string().regex(SHA),
  by: z.string().min(1).max(100),
  issue: z.number().int().min(1).optional(),
  runId: z.string().regex(/^[\w-]{1,128}$/).optional(),
  createdAt: z.iso.datetime(),
  checkedAt: z.iso.datetime(),
  state: z.enum(STATES),
  address: z.string().min(1).max(500).optional(),
  paths: z.array(PathSchema).max(MAX_PATHS + 1),
  skipped: z.number().int().min(0),
  failing: z.string().max(500).optional(),
  reason: z.string().max(400).optional(),
  workflow: WorkflowSchema.optional(),
});
export type CheckRecord = z.infer<typeof CheckRecordSchema>;

export const QueuedSchema = z.strictObject({
  source: z.literal("deploy"),
  sourceId: z.uuid(),
  environment: z.string().min(1).max(40),
  githubEnvironment: z.string().min(1).max(255),
  commit: z.string().regex(SHA),
  ref: z.string().min(1).max(255),
  by: z.string().min(1).max(100),
  at: z.iso.datetime(),
});
export type QueuedCheck = z.infer<typeof QueuedSchema>;

const AuditOwedSchema = z.strictObject({
  op: z.uuid(),
  by: z.string().min(1).max(100),
  target: z.string().min(1).max(255),
  detail: z.string().min(1).max(2000),
  result: z.enum(["ok", "failed"]),
});

const EntrySchema = z.looseObject({ checks: z.array(z.unknown()), queued: z.array(z.unknown()).optional(), pendingAudit: z.unknown().optional() });
type Entry = z.infer<typeof EntrySchema>;
const FileSchema = z.object({ version: z.literal(1), repos: z.record(z.string().min(1).max(200), z.record(z.string().min(1).max(255), z.unknown())) });

export type CheckRepos = Record<string, Record<string, unknown>>;

const repoKey = (githubRepo: string): string => githubRepo.toLowerCase();
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const byTime = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The stored checks. A missing file is none; a broken one throws. */
export function readChecks(): CheckRepos {
  return readJsonFile(environmentChecksPath(), FileSchema, { version: 1 as const, repos: {} }).repos;
}

const write = (repos: CheckRepos): void => writeJsonFile(environmentChecksPath(), { version: 1, repos });

/**
 * The entry as stored; `undefined` when there is none. An entry that cannot be read throws, so a write never replaces it; so does an
 * audit line this version cannot settle (a newer version's debt), which a write would otherwise overwrite.
 */
function entryOf(repos: CheckRepos, key: string, env: string): Entry | undefined {
  const raw = repos[key]?.[env];
  if (raw === undefined) return undefined;
  const r = EntrySchema.safeParse(raw);
  if (!r.success) throw new RepoError("bad-settings", "environment-checks.json holds an entry this version cannot read");
  if (r.data.pendingAudit !== undefined && !AuditOwedSchema.safeParse(r.data.pendingAudit).success) {
    throw new RepoError("bad-settings", "environment-checks.json holds an audit line this version cannot write; the file is not changed");
  }
  return r.data;
}

/** The entry as stored, or `undefined` when it is missing or unreadable (reads only). */
function lenientEntry(repos: CheckRepos, key: string, env: string): Entry | undefined {
  const r = EntrySchema.safeParse(repos[key]?.[env]);
  return r.success ? r.data : undefined;
}

function withEntry(repos: CheckRepos, key: string, env: string, entry: Entry): void {
  const { queued, pendingAudit, ...rest } = entry;
  const next: Record<string, unknown> = { ...rest };
  if (queued && queued.length > 0) next.queued = queued;
  if (pendingAudit !== undefined) next.pendingAudit = pendingAudit;
  const envs = { ...repos[key] };
  if (!Object.hasOwn(envs, env) && Object.keys(envs).length >= MAX_ENVS) throw new RepoError("limit", "too many environments have checks");
  if (!repos[key] && Object.keys(repos).length >= MAX_REPOS) throw new RepoError("limit", "too many repositories have checks");
  envs[env] = next;
  repos[key] = envs;
}

/** Every readable record: where it is and the record. */
export function allChecks(repos: CheckRepos): { githubRepo: string; env: string; rec: CheckRecord }[] {
  const out: { githubRepo: string; env: string; rec: CheckRecord }[] = [];
  for (const [githubRepo, envs] of Object.entries(repos)) {
    for (const env of Object.keys(envs)) {
      for (const raw of lenientEntry(repos, githubRepo, env)?.checks ?? []) {
        const r = CheckRecordSchema.safeParse(raw);
        if (r.success) out.push({ githubRepo, env, rec: r.data });
      }
    }
  }
  return out;
}

/**
 * Whether every entry and every record of the file can be read. `allChecks` leaves out what it cannot read, so a record that is
 * missing from it is only known to be deleted when this is true (#1793 review: a bad deploy must not return as a target).
 */
export function historyComplete(repos: CheckRepos): boolean {
  for (const envs of Object.values(repos)) {
    for (const raw of Object.values(envs)) {
      const r = EntrySchema.safeParse(raw);
      if (!r.success || !(r.data.checks ?? []).every((c) => CheckRecordSchema.safeParse(c).success)) return false;
    }
  }
  return true;
}

/** The readable records of one environment. */
export function checksOf(repos: CheckRepos, githubRepo: string, env: string): CheckRecord[] {
  return allChecks({ [repoKey(githubRepo)]: { [env]: repos[repoKey(githubRepo)]?.[env] } }).map((x) => x.rec);
}

/** Every readable queued source: where it is and the entry. */
export function allQueued(repos: CheckRepos): { githubRepo: string; env: string; q: QueuedCheck }[] {
  const out: { githubRepo: string; env: string; q: QueuedCheck }[] = [];
  for (const [githubRepo, envs] of Object.entries(repos)) {
    for (const env of Object.keys(envs)) {
      for (const raw of lenientEntry(repos, githubRepo, env)?.queued ?? []) {
        const r = QueuedSchema.safeParse(raw);
        if (r.success) out.push({ githubRepo, env, q: r.data });
      }
    }
  }
  return out;
}

const hasSourceId = (list: readonly unknown[] | undefined, sourceId: string, otherThan?: string): boolean =>
  (list ?? []).some((raw) => isObject(raw) && raw.sourceId === sourceId && (otherThan === undefined || raw.id !== otherThan));

/**
 * Does a record of this source exist? Lenient: any raw object of the repository's `checks` with that `sourceId` counts, also one
 * that a newer version wrote and this one cannot read.
 */
export function hasSource(repos: CheckRepos, githubRepo: string, sourceId: string, otherThan?: string): boolean {
  const key = repoKey(githubRepo);
  return Object.keys(repos[key] ?? {}).some((env) => hasSourceId(lenientEntry(repos, key, env)?.checks, sourceId, otherThan));
}

/** How many queued entries an environment entry holds, readable or not (a raw entry that is not an object holds none). */
const queuedLen = (raw: unknown): number => (isObject(raw) && Array.isArray(raw.queued) ? raw.queued.length : 0);

/** A queued entry is live while it is readable and younger than the window; one this version cannot read is always kept. */
const liveQueued = (list: readonly unknown[], now: number): unknown[] =>
  list.filter((raw) => {
    const q = QueuedSchema.safeParse(raw);
    return !q.success || now - Date.parse(q.data.at) < WINDOW_MS;
  });

/** The raw entry with its queue replaced by `queued` (the key is left out when the list is empty). */
function withQueued(raw: Record<string, unknown>, queued: unknown[]): Record<string, unknown> {
  const { queued: _old, ...rest } = raw;
  return queued.length > 0 ? { ...rest, queued } : rest;
}

// ── the owed audit line ──

/** Inside withAuthLock: whether the `smoke-start` line of this operation id is in the log (the watch rounds use it too). */
export function smokeAuditWrittenLocked(op: string): boolean {
  let found = false;
  scanAuditLocked(
    (r) => {
      if (r.action === "smoke-start" && r.detail?.includes(`op ${op}`)) found = true;
    },
    undefined,
    '"smoke-start"',
  );
  return found;
}

function settle(repos: CheckRepos, key: string, env: string, entry: Entry, owed: z.infer<typeof AuditOwedSchema>): void {
  if (!smokeAuditWrittenLocked(owed.op)) appendAuditLocked(owed.by, { action: "smoke-start", result: owed.result, target: owed.target, detail: owed.detail });
  const { pendingAudit: _done, ...rest } = entry;
  withEntry(repos, key, env, rest);
  write(repos);
}

/** Inside withAuthLock: writes the audit line of every entry that still owes one. A failure throws, so the caller's write stops. */
export function replaySmokeAuditsLocked(): void {
  const repos = readChecks();
  for (const key of Object.keys(repos)) {
    for (const env of Object.keys(repos[key] ?? {})) {
      const entry = lenientEntry(repos, key, env);
      if (!entry || entry.pendingAudit === undefined) continue;
      const owed = AuditOwedSchema.safeParse(entry.pendingAudit);
      if (owed.success) settle(repos, key, env, entry, owed.data);
    }
  }
}

/** The audit lines a cut-off write left are written (at start-up). Never throws; false when they could not be written, so the caller tries again. */
export function replaySmokeAudits(): boolean {
  try {
    withAuthLock(replaySmokeAuditsLocked);
    return true;
  } catch {
    return false;
  }
}

/** The audit line of a workflow start: fixed words and names; never text from GitHub or gh. */
export function smokeAuditDetail(rec: CheckRecord, result: "ok" | "failed"): string {
  const parts = [
    `smoke workflow ${rec.workflow?.file ?? "unknown"} started by the Foundry`,
    `environment ${rec.environment} (${rec.githubEnvironment})`,
    `commit ${rec.commit}`,
    `result ${result}`,
  ];
  if (rec.workflow?.reason) parts.push(rec.workflow.reason);
  parts.push(`op ${rec.id}`);
  return parts.join(", ").slice(0, 2000);
}

// ── writes ──

const isOpen = (r: CheckRecord): boolean =>
  r.state === "starting" || r.state === "running" || r.workflow?.state === "starting" || r.workflow?.state === "queued" || r.workflow?.state === "running";

/** The id of the environment's latest deploy (`deploys.json`), matched to the repository in any case. Throws when that file cannot be read. */
function latestDeployId(githubRepo: string, env: string): string | undefined {
  const deploys = readRepos();
  const key = Object.keys(deploys).find((k) => repoKey(k) === repoKey(githubRepo));
  return key ? recordOf(deploys, key, env)?.id : undefined;
}

/**
 * Inside withAuthLock: saves one record. Returns false, with nothing written, when another record of the same source exists (also
 * one this version cannot read). The same id replaces its record. Open work and unreadable records are never dropped; of the
 * completed ones the newest 20 stay, and the record of the environment's latest deploy. With `audit`, the line is owed in the file,
 * written unless it is there, and the debt is removed. A failed write or audit settlement throws and changes nothing.
 */
export function saveCheckLocked(githubRepo: string, env: string, rec: CheckRecord, audit?: { result: "ok" | "failed" }, log?: (m: string) => void): boolean {
  replaySmokeAuditsLocked();
  const repos = readChecks();
  const key = repoKey(githubRepo);
  if (hasSource(repos, githubRepo, rec.sourceId, rec.id)) return false;
  const entry = entryOf(repos, key, env) ?? { checks: [] };
  const raws: unknown[] = [];
  const readable: CheckRecord[] = [];
  for (const raw of entry.checks) {
    const r = CheckRecordSchema.safeParse(raw);
    if (!r.success) raws.push(raw);
    else if (r.data.id !== rec.id) readable.push(r.data);
  }
  readable.push(rec);
  const open = readable.filter(isOpen);
  let done = readable.filter((r) => !isOpen(r)).sort((a, b) => byTime(a.createdAt, b.createdAt));
  try {
    const latest = latestDeployId(githubRepo, env);
    done = [...done.slice(-MAX_CHECKS), ...done.slice(0, -MAX_CHECKS).filter((r) => r.source === "deploy" && r.sourceId === latest)];
  } catch {
    // the latest deploy cannot be told: nothing completed is dropped
    log?.("smoke: deploys.json could not be read; no completed check is dropped");
  }
  const checks: unknown[] = [...raws, ...[...open, ...done].sort((a, b) => byTime(a.createdAt, b.createdAt))];
  const queued = (entry.queued ?? []).filter((q) => !hasSourceId([q], rec.sourceId));
  const next: Entry = { ...entry, checks, queued };
  const owed: z.infer<typeof AuditOwedSchema> | undefined = audit
    ? { op: rec.id, by: rec.by, target: githubRepo.slice(0, 255), detail: smokeAuditDetail(rec, audit.result), result: audit.result }
    : undefined;
  if (owed) next.pendingAudit = owed;
  // the delivery history first (#1794): a failed write throws here, so the check record is not saved without it
  if (rec.source === "deploy") recordVerdictLocked(githubRepo, env, { id: rec.id, deployId: rec.sourceId, at: rec.checkedAt, state: rec.state });
  withEntry(repos, key, env, next);
  write(repos);
  if (owed) settle(repos, key, env, next, owed);
  return true;
}

/**
 * Inside withAuthLock: queues a source. Skips one that has a record or is queued. Expired entries are dropped from every environment of
 * the repository first, so none of them holds a place. The queue cap counts all of the repository's queued entries. A full queue, an
 * unreadable entry or a failed write throws, and nothing is written.
 */
export function queueCheckLocked(githubRepo: string, env: string, q: QueuedCheck, now: number = Date.now()): void {
  const repos = readChecks();
  const key = repoKey(githubRepo);
  if (hasSource(repos, githubRepo, q.sourceId)) return;
  const target = entryOf(repos, key, env) ?? { checks: [] };
  const envs: Record<string, unknown> = { ...(repos[key] ?? {}) };
  for (const name of Object.keys(envs)) {
    if (name === env) continue;
    const raw = envs[name];
    const r = EntrySchema.safeParse(raw);
    if (!r.success || r.data.queued === undefined || !isObject(raw)) continue;
    envs[name] = withQueued(raw, liveQueued(r.data.queued, now));
  }
  const kept = liveQueued(target.queued ?? [], now);
  if (hasSourceId(kept, q.sourceId)) return;
  const others = Object.keys(envs).filter((name) => name !== env).reduce((n, name) => n + queuedLen(envs[name]), 0);
  if (others + kept.length >= MAX_QUEUE_REPO) throw new RepoError("limit", "too many deploys wait for their check");
  repos[key] = envs;
  withEntry(repos, key, env, { ...target, queued: [...kept, q] });
  write(repos);
}

/** The settings of an environment's smoke check: none (no such setting, or the environment is gone), set, or unreadable. */
export type SmokeSettings = { state: "none" } | { state: "set"; paths: string[]; workflow?: string } | { state: "unreadable" };

/** The smoke settings of an environment in `environments.json`. Only a confirmed absence is "none"; a read or validation failure is "unreadable". */
export function smokeSettingsOf(githubRepo: string, envName: string): SmokeSettings {
  let id: string | undefined;
  try {
    id = repoIdsOf(githubRepo)[0];
  } catch {
    return { state: "unreadable" };
  }
  if (!id) return { state: "none" };
  let entry: ReturnType<typeof environmentsOf>;
  try {
    entry = environmentsOf({ id, url: `https://github.com/${githubRepo}` });
  } catch {
    return { state: "unreadable" };
  }
  if (!entry) return { state: "none" };
  if ("error" in entry) return { state: "unreadable" };
  const smoke = entry.environments.find((e) => e.name === envName)?.smoke;
  return smoke ? { state: "set", paths: smoke.paths, ...(smoke.workflow ? { workflow: smoke.workflow } : {}) } : { state: "none" };
}

/**
 * The deploy hook (`onSucceeded`), inside withAuthLock and before the success record is saved: queues the deploy for its check when its
 * environment has smoke settings. Settings that cannot be read throw, so the success is not saved without its queue entry. A throw stops
 * the success save, so the earlier record stays and the follower tries again.
 */
export function queueDeployCheckLocked(githubRepo: string, rec: DeployRecord): void {
  const settings = smokeSettingsOf(githubRepo, rec.environment);
  if (settings.state === "unreadable") throw new RepoError("bad-settings", "the environments of this repository cannot be read; the check after the deploy is not queued");
  if (settings.state === "none") return;
  queueCheckLocked(githubRepo, rec.environment, {
    source: "deploy",
    sourceId: rec.id,
    environment: rec.environment,
    githubEnvironment: rec.githubEnvironment,
    commit: rec.commit,
    ref: rec.workflowRef,
    by: rec.by,
    at: new Date().toISOString(),
  });
}

// ── what is shown ──

export interface SmokeView {
  source: "deploy" | "preview";
  environment: string;
  commit: string;
  state: CheckRecord["state"];
  checkedAt: string;
  address?: string;
  paths: CheckRecord["paths"];
  skipped: number;
  failing?: string;
  reason?: string;
  workflow?: {
    file: string;
    state: (typeof WORKFLOW_STATES)[number];
    url?: string;
    artifacts: NonNullable<NonNullable<CheckRecord["workflow"]>["artifacts"]>;
    artifactsLeft?: number;
    artifactsError?: string;
    reason?: string;
  };
}

/** Everything from the first `?` or `#` on is cut: a query string or fragment may hold a secret, commas and spaces included (#1934). */
function cutAtQuery(s: string): string {
  const i = s.search(/[?#]/);
  return i < 0 ? s : s.slice(0, i);
}
/** The address or path to show: without its query string or fragment. */
const noQuery = (s: string): string => cutAtQuery(s);
/** A reason is cut at the first `?` or `#`. */
const cutReason = (s: string): string => cutAtQuery(s).trimEnd();

/** What is shown of a record (no `by`; no query string or fragment in any address). */
function viewOf(r: CheckRecord): SmokeView {
  const w = r.workflow;
  const reason = r.reason ? cutReason(r.reason) : "";
  const wReason = w?.reason ? cutReason(w.reason) : "";
  const wError = w?.artifactsError ? cutReason(w.artifactsError) : "";
  return {
    source: r.source,
    environment: r.environment,
    commit: r.commit,
    state: r.state,
    checkedAt: r.checkedAt,
    ...(r.address ? { address: noQuery(r.address) } : {}),
    paths: r.paths.map((p) => ({ ...p, path: noQuery(p.path), url: noQuery(p.url) })),
    skipped: r.skipped,
    ...(r.failing ? { failing: noQuery(r.failing) } : {}),
    ...(reason ? { reason } : {}),
    ...(w
      ? {
          workflow: {
            file: w.file,
            state: w.state,
            ...(w.url ? { url: noQuery(w.url) } : {}),
            artifacts: (w.artifacts ?? []).map((a) => ({ ...a, url: noQuery(a.url) })),
            ...(w.artifactsLeft ? { artifactsLeft: w.artifactsLeft } : {}),
            ...(wError ? { artifactsError: wError } : {}),
            ...(wReason ? { reason: wReason } : {}),
          },
        }
      : {}),
  };
}

/** The check of a source to show (no `by`). Never throws. */
export function smokeOf(githubRepo: string, sourceId: string): SmokeView | undefined {
  try {
    const found = allChecks(readChecks()).find((x) => repoKey(x.githubRepo) === repoKey(githubRepo) && x.rec.sourceId === sourceId);
    return found ? viewOf(found.rec) : undefined;
  } catch {
    return undefined;
  }
}

export interface SmokeFinder {
  /** The newest deploy check of `commit` in the GitHub environment `githubEnvironment` (any case). */
  deploy(githubRepo: string, githubEnvironment: string, commit: string): SmokeView | undefined;
  /** The check whose source is the preview record `previewRecordId`; undefined when it has none. */
  preview(githubRepo: string, previewRecordId: string): SmokeView | undefined;
}

const newer = (a: CheckRecord, b: CheckRecord): boolean => a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.id > b.id);

/** Reads environment-checks.json at most once (on the first lookup); a missing or broken file gives no checks. Never throws. */
export function smokeFinder(): SmokeFinder {
  let loaded: { githubRepo: string; rec: CheckRecord }[] | undefined;
  const all = (): { githubRepo: string; rec: CheckRecord }[] => {
    if (!loaded) {
      try {
        loaded = allChecks(readChecks()).map((x) => ({ githubRepo: repoKey(x.githubRepo), rec: x.rec }));
      } catch {
        loaded = [];
      }
    }
    return loaded;
  };
  return {
    deploy(githubRepo, githubEnvironment, commit) {
      const repo = repoKey(githubRepo);
      const env = githubEnvironment.toLowerCase();
      const sha = commit.toLowerCase();
      let best: CheckRecord | undefined;
      for (const x of all()) {
        const r = x.rec;
        if (x.githubRepo !== repo || r.source !== "deploy" || r.commit !== sha || r.githubEnvironment.toLowerCase() !== env) continue;
        if (!best || newer(r, best)) best = r;
      }
      return best ? viewOf(best) : undefined;
    },
    preview(githubRepo, previewRecordId) {
      const repo = repoKey(githubRepo);
      let best: CheckRecord | undefined;
      for (const x of all()) {
        const r = x.rec;
        if (x.githubRepo !== repo || r.source !== "preview" || r.sourceId !== previewRecordId) continue;
        if (!best || newer(r, best)) best = r;
      }
      return best ? viewOf(best) : undefined;
    },
  };
}

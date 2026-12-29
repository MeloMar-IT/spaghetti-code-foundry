import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { appendAuditLocked, scanAuditLocked } from "../auth/audit.js";
import type { RepoRecord } from "../auth/repos.js";
import { RepoError } from "../auth/repo-url.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import { idsOfRecord } from "../containers/run-docker.js";
import { readEnvironmentsFile, type Environment } from "./config.js";

/**
 * Preview environments (#1791, part 4 of 7 of #1637). Two files, both outside `repos.json` and `environments.json` (their schemas
 * are strict, so an older version could not read a new field):
 * - `preview-environments.json`: the name of the environment a repository uses for previews, by record id.
 * - `preview-deploys.json`: the newest previews per story, by GitHub repository (lower case) and issue: one record per commit, 20 at most.
 * A record or setting and its audit line are two writes. The audit line is owed in the file itself (`pending`, `pendingAudit`)
 * until it is written, and its operation id is in the line, so a replay never writes a second one.
 * A save of the list with a preview environment first saves an intent (`intents`, by record id) in the settings file; settling it
 * applies the setting only when the stored list is the one saved, and removes the intent in the same write (#1914).
 */

export const MAX_PREVIEWS_PER_ISSUE = 20;
const MAX_IDS = 100_000;
const MAX_ISSUES = 100_000;
const SHA = /^[0-9a-f]{40}$/;

const bad = (message: string): RepoError => new RepoError("bad-settings", message);
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ── the setting ──

export const previewEnvironmentsPath = (): string => join(dataHome(), "preview-environments.json");

const PendingSettingSchema = z.strictObject({
  op: z.uuid(),
  by: z.string().min(1).max(100),
  id: z.string().min(1).max(100),
  detail: z.string().min(1).max(2000),
});
type PendingSetting = z.infer<typeof PendingSettingSchema>;

/**
 * A save of the environments list together with a preview environment (#1914): written before the list, so a cut-off save is
 * finished or dropped at the next start. Kept per record id; an entry that this version cannot read is kept and never applied.
 */
const IntentSchema = z.strictObject({
  op: z.uuid(),
  time: z.iso.datetime(),
  by: z.string().min(1).max(100),
  id: z.string().min(1).max(100),
  all: z.array(z.string().min(1).max(100)).max(100),
  name: z.string().min(1).max(100).nullable(),
  /** `JSON.stringify` of the list the request saves (`null` clears it). */
  list: z.string().max(1_000_000),
});
export type PreviewIntent = z.infer<typeof IntentSchema>;

const SettingsFileSchema = z.object({
  version: z.literal(1),
  repos: z.record(z.string().min(1).max(100), z.unknown()),
  pending: z.unknown().optional(),
  intents: z.record(z.string().min(1).max(100), z.unknown()).optional(),
});

interface SettingsFile {
  repos: Record<string, unknown>;
  pending?: PendingSetting;
  /** Raw entries: every write keeps them, also the ones this version cannot read. */
  intents?: Record<string, unknown>;
}

function readSettingsFile(): SettingsFile {
  const f = readJsonFile(previewEnvironmentsPath(), SettingsFileSchema, { version: 1 as const, repos: {} });
  const p = PendingSettingSchema.safeParse(f.pending);
  return { repos: f.repos, ...(p.success ? { pending: p.data } : {}), ...(f.intents ? { intents: f.intents } : {}) };
}

function writeSettingsFile(f: SettingsFile): void {
  const repos: Record<string, unknown> = {};
  for (const id of Object.keys(f.repos).sort(byText)) repos[id] = f.repos[id];
  const hasIntents = f.intents !== undefined && Object.keys(f.intents).length > 0;
  writeJsonFile(previewEnvironmentsPath(), { version: 1, repos, ...(f.pending ? { pending: f.pending } : {}), ...(hasIntents ? { intents: f.intents } : {}) });
}

function settingAudited(p: PendingSetting): boolean {
  let found = false;
  scanAuditLocked(
    (r) => {
      if (r.action === "repo-change" && r.target === p.id && r.detail === p.detail) found = true;
    },
    undefined,
    '"repo-change"',
  );
  return found;
}

/** Inside withAuthLock: finishes a leftover setting change (its audit line) first. */
function replaySettingLocked(): void {
  const f = readSettingsFile();
  if (!f.pending) return;
  if (!settingAudited(f.pending)) appendAuditLocked(f.pending.by, { action: "repo-change", result: "ok", target: f.pending.id, detail: f.pending.detail });
  writeSettingsFile({ repos: f.repos, ...(f.intents ? { intents: f.intents } : {}) });
}

const readIntent = (f: SettingsFile, id: string): PreviewIntent | undefined => {
  if (!f.intents || !Object.hasOwn(f.intents, id)) return undefined;
  const p = IntentSchema.safeParse(f.intents[id]);
  return p.success ? p.data : undefined;
};

/** Does `environments.json` hold the list of the intent (for `null`: no entry of the repository)? */
function listStored(intent: PreviewIntent, stored: Record<string, unknown>): boolean {
  if (intent.list === "null") return [...intent.all, intent.id].every((i) => !Object.hasOwn(stored, i));
  return Object.hasOwn(stored, intent.id) && JSON.stringify(stored[intent.id]) === `{"environments":${intent.list}}`;
}

/** The records of the repository without the preview setting, plus `name` for `id`. Throws when there would be too many. */
function reposWith(f: SettingsFile, ids: { id: string; all: readonly string[] }, name: string | null): Record<string, unknown> {
  const repos = { ...f.repos };
  for (const i of [...ids.all, ids.id]) delete repos[i];
  if (name !== null) {
    repos[ids.id] = name;
    if (Object.keys(repos).length > MAX_IDS) throw new RepoError("limit", "too many repositories name a preview environment");
  }
  return repos;
}

/**
 * Inside withAuthLock: removes the intent at `id`; with `apply` and a stored list that matches it, the preview setting changes
 * in the same write (the audit line follows, owed in the file until it is written). A failed read of `environments.json` throws
 * before any write, so the intent stays.
 */
function settleIntentLocked(f: SettingsFile, id: string, intent: PreviewIntent, apply: boolean): { applied: boolean } {
  const doApply = apply && listStored(intent, readEnvironmentsFile());
  const intents = { ...f.intents };
  delete intents[id];
  if (!doApply) {
    writeSettingsFile({ repos: f.repos, intents });
    return { applied: false };
  }
  const repos = reposWith(f, intent, intent.name);
  if (JSON.stringify(repos) === JSON.stringify(f.repos)) {
    writeSettingsFile({ repos: f.repos, intents });
    return { applied: true };
  }
  const op = randomUUID();
  const pending: PendingSetting = { op, by: intent.by, id: intent.id, detail: `${previewSettingDetail(intent.name)}, op ${op}` };
  writeSettingsFile({ repos, intents, pending });
  appendAuditLocked(intent.by, { action: "repo-change", result: "ok", target: intent.id, detail: pending.detail });
  writeSettingsFile({ repos, intents });
  return { applied: true };
}

/**
 * Saves the intent of a repository (before its list is saved); another repository's intent is kept. An intent of the same
 * repository that is still unsettled is settled first, so it is never overwritten; when that cannot be done, nothing is saved.
 */
export function recordPreviewIntent(ids: { id: string; all: readonly string[] }, list: Environment[] | null, name: string | null, by: string): PreviewIntent {
  return withAuthLock(() => {
    replaySettingLocked();
    const f = readSettingsFile();
    if (f.intents && Object.hasOwn(f.intents, ids.id)) {
      const earlier = readIntent(f, ids.id);
      // an entry this version cannot read cannot be settled here: it is not overwritten either
      if (!earlier) throw new RepoError("bad-settings", "the preview environment of this repository is waiting to be settled; try again in a moment");
      settleIntentLocked(f, ids.id, earlier, true);
    }
    const again = readSettingsFile();
    const intent: PreviewIntent = { op: randomUUID(), time: new Date().toISOString(), by, id: ids.id, all: [...ids.all], name, list: JSON.stringify(list) };
    writeSettingsFile({ repos: again.repos, intents: { ...again.intents, [ids.id]: intent } });
    return intent;
  });
}

/** Ends the intent of `id` that has this `op`: applies it when asked and the stored list matches, else drops it. Another op changes nothing. */
export function settlePreviewIntent(id: string, op: string, apply: boolean): { applied: boolean } {
  return withAuthLock(() => {
    replaySettingLocked();
    const f = readSettingsFile();
    const intent = readIntent(f, id);
    if (!intent || intent.op !== op) return { applied: false };
    return settleIntentLocked(f, id, intent, apply);
  });
}

/**
 * At start-up: the audit lines of a setting change that was cut off are written, and every intent written at or before
 * `intentsBefore` (ms) is settled as applied when its list is stored, else dropped. A later intent may belong to a request that
 * is still running and is not touched. An intent that cannot be settled stays. Never throws.
 */
export function replayPreviewEnvironmentPending(intentsBefore?: number): void {
  try {
    withAuthLock(() => {
      replaySettingLocked();
      if (intentsBefore === undefined) return;
      for (const id of Object.keys(readSettingsFile().intents ?? {})) {
        // an audit line still owed by the last settlement is written first; when that fails, recovery stops, so the
        // next settlement cannot overwrite the owed line (the replay throws out of the loop)
        replaySettingLocked();
        try {
          const f = readSettingsFile();
          const intent = readIntent(f, id);
          if (intent && Date.parse(intent.time) <= intentsBefore) settleIntentLocked(f, id, intent, true);
        } catch {
          // this intent stays and is tried at the next start
        }
      }
    });
  } catch {
    // tried again at the next change or start
  }
}

/** The environment a record names for previews: the entry of any record of the same repository counts. */
export function previewEnvironmentOf(rec: Pick<RepoRecord, "id" | "url">, stored?: Record<string, unknown>): string | undefined {
  let repos = stored;
  if (!repos) {
    try {
      repos = readSettingsFile().repos;
    } catch {
      return undefined;
    }
  }
  for (const id of idsOfRecord(rec)) {
    if (!Object.hasOwn(repos, id)) continue;
    const v = repos[id];
    return typeof v === "string" && v.length > 0 ? v : undefined;
  }
  return undefined;
}

/**
 * Checks the value of `preview_environment`: null or "" clears it; a name must be an environment of the list that has a workflow.
 * A bad value throws a RepoError whose message starts with the field name.
 */
export function checkPreviewEnvironment(raw: unknown, list: readonly Pick<Environment, "name" | "workflow">[] | null | undefined): string | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw !== "string") throw bad("preview_environment: the name of an environment, or null");
  const found = (list ?? []).find((e) => e.name === raw);
  if (!found) throw bad("preview_environment: not an environment of this repository");
  if (!found.workflow) throw bad("preview_environment: this environment has no workflow; set one in the environments list");
  return found.name;
}

/** The audit detail of a saved setting. */
export const previewSettingDetail = (name: string | null): string => `preview environment: ${name ?? "none"}`;

/**
 * Saves the preview environment of a repository (or clears it with `null`); the other records of the same repository are removed.
 * Order: the file with a pending marker, the audit line (unless it is there), then the marker is removed. A line that cannot be
 * written is written at the next change or start.
 */
export function setPreviewEnvironment(ids: { id: string; all: readonly string[] }, name: string | null, by: string): { changed: boolean } {
  return withAuthLock(() => {
    replaySettingLocked();
    const f = readSettingsFile();
    const repos = reposWith(f, ids, name);
    if (JSON.stringify(repos) === JSON.stringify(f.repos)) return { changed: false };
    const intents = f.intents ? { intents: f.intents } : {};
    const op = randomUUID();
    const pending: PendingSetting = { op, by, id: ids.id, detail: `${previewSettingDetail(name)}, op ${op}` };
    writeSettingsFile({ repos, pending, ...intents });
    appendAuditLocked(by, { action: "repo-change", result: "ok", target: ids.id, detail: pending.detail });
    writeSettingsFile({ repos, ...intents });
    return { changed: true };
  });
}

// ── the records ──

export const previewDeploysPath = (): string => join(dataHome(), "preview-deploys.json");

export const PREVIEW_STATES = ["starting", "queued", "ready", "failed", "slow"] as const;
export type PreviewState = (typeof PREVIEW_STATES)[number];

export const PreviewRecordSchema = z
  .strictObject({
    id: z.uuid(),
    issue: z.number().int().min(1),
    runId: z.string().regex(/^[\w-]{1,128}$/),
    environment: z.string().min(1).max(40),
    githubEnvironment: z.string().min(1).max(255),
    workflow: z.string().min(1).max(100),
    branch: z.string().min(1).max(200),
    commit: z.string().regex(SHA).optional(),
    by: z.string().min(1).max(100),
    startedAt: z.iso.datetime(),
    checkedAt: z.iso.datetime(),
    state: z.enum(PREVIEW_STATES),
    ghRunId: z.number().int().min(1).optional(),
    url: z.string().max(500).regex(/^https:\/\//).optional(),
    reason: z.string().max(400).optional(),
  })
  // only a start that failed before the commit was known (no token, not previewable) has none
  .refine((r) => r.commit !== undefined || r.state === "failed", { message: "a record without a commit has failed" });
export type PreviewRecord = z.infer<typeof PreviewRecordSchema>;

const AuditOwedSchema = z.strictObject({
  op: z.uuid(),
  by: z.string().min(1).max(100),
  target: z.string().min(1).max(255),
  detail: z.string().min(1).max(2000),
  result: z.enum(["ok", "failed"]),
});
export type AuditOwed = z.infer<typeof AuditOwedSchema>;

const IssueSchema = z.object({ commits: z.array(z.unknown()).max(MAX_PREVIEWS_PER_ISSUE * 2), pendingAudit: z.unknown().optional() });
const DeploysFileSchema = z.object({ version: z.literal(1), repos: z.record(z.string().min(1).max(200), z.record(z.string().min(1).max(12), z.unknown())) });

export type PreviewRepos = Record<string, Record<string, unknown>>;

/** The stored previews. A missing file is none; a broken one throws. */
export function readPreviews(): PreviewRepos {
  return readJsonFile(previewDeploysPath(), DeploysFileSchema, { version: 1 as const, repos: {} }).repos;
}

const repoKey = (githubRepo: string): string => githubRepo.toLowerCase();

function issueEntry(repos: PreviewRepos, githubRepo: string, issue: number): { commits: unknown[]; pendingAudit?: unknown } {
  const r = IssueSchema.safeParse(repos[repoKey(githubRepo)]?.[String(issue)]);
  return r.success ? { commits: r.data.commits, ...(r.data.pendingAudit !== undefined ? { pendingAudit: r.data.pendingAudit } : {}) } : { commits: [] };
}

/** The records of one story that this version can read (a bad one is skipped). */
export function recordsOf(repos: PreviewRepos, githubRepo: string, issue: number): PreviewRecord[] {
  const out: PreviewRecord[] = [];
  for (const raw of issueEntry(repos, githubRepo, issue).commits) {
    const r = PreviewRecordSchema.safeParse(raw);
    if (r.success) out.push(r.data);
  }
  return out;
}

/** The record of one commit of a story. */
export function previewRecordOf(repos: PreviewRepos, githubRepo: string, issue: number, commit: string): PreviewRecord | undefined {
  const c = commit.toLowerCase();
  return recordsOf(repos, githubRepo, issue).find((r) => r.commit === c);
}

/** Every readable record: where it is and the record. */
export function allRecords(repos: PreviewRepos): { githubRepo: string; rec: PreviewRecord }[] {
  const out: { githubRepo: string; rec: PreviewRecord }[] = [];
  for (const [githubRepo, issues] of Object.entries(repos)) {
    for (const key of Object.keys(issues)) {
      const issue = Number.parseInt(key, 10);
      if (!Number.isSafeInteger(issue) || issue < 1) continue;
      for (const rec of recordsOf(repos, githubRepo, issue)) out.push({ githubRepo, rec });
    }
  }
  return out;
}

function auditWritten(op: string): boolean {
  let found = false;
  scanAuditLocked(
    (r) => {
      if (r.action === "preview-start" && r.detail?.includes(`op ${op}`)) found = true;
    },
    undefined,
    '"preview-start"',
  );
  return found;
}

function settle(repos: PreviewRepos, key: string, issueKey: string, entry: { commits: unknown[]; pendingAudit?: unknown }): void {
  const owed = AuditOwedSchema.safeParse(entry.pendingAudit);
  if (!owed.success) return;
  if (!auditWritten(owed.data.op)) appendAuditLocked(owed.data.by, { action: "preview-start", result: owed.data.result, target: owed.data.target, detail: owed.data.detail });
  repos[key] = { ...repos[key], [issueKey]: { commits: entry.commits } };
  writeJsonFile(previewDeploysPath(), { version: 1, repos });
}

/** Inside withAuthLock: writes the audit line of every record that still owes one. */
export function replayAuditsLocked(): void {
  const repos = readPreviews();
  for (const [key, issues] of Object.entries(repos)) {
    for (const issueKey of Object.keys(issues)) {
      const e = IssueSchema.safeParse(issues[issueKey]);
      if (e.success && e.data.pendingAudit !== undefined) settle(repos, key, issueKey, { commits: e.data.commits, pendingAudit: e.data.pendingAudit });
    }
  }
}

/** The audit lines a cut-off write left are written (at start-up). Never throws. */
export function replayPreviewAudits(): void {
  try {
    withAuthLock(replayAuditsLocked);
  } catch {
    // tried again at the next write
  }
}

/** The audit line of a start: fixed words and names; never text from GitHub or gh. */
export function previewAuditDetail(r: PreviewRecord, result: "ok" | "failed"): string {
  const parts = [
    `preview started by the Foundry, run ${r.runId}`,
    `environment ${r.environment} (${r.githubEnvironment})`,
    `branch ${r.branch}`,
    `commit ${r.commit ?? "unknown"}`,
    `result ${result}`,
  ];
  if (r.reason) parts.push(r.reason);
  parts.push(`op ${r.id}`);
  return parts.join(", ").slice(0, 2000);
}

/**
 * Inside withAuthLock: saves one record (the same id replaces; a record of the same run with no commit is dropped when a commit
 * comes; the newest 20 stay). With `audit`, the line is owed in the file, written unless it is there, then the debt is removed.
 */
export function saveRecordLocked(githubRepo: string, rec: PreviewRecord, audit?: { result: "ok" | "failed" }): void {
  replayAuditsLocked();
  const repos = readPreviews();
  const key = repoKey(githubRepo);
  if (!repos[key] && Object.keys(repos).length >= MAX_IDS) throw new RepoError("limit", "too many repositories have previews");
  const issueKey = String(rec.issue);
  // a commit has one record: a commit that is sent again (the branch went back to it) replaces its old record
  let list = recordsOf(repos, githubRepo, rec.issue).filter((r) => r.id !== rec.id && !(rec.commit !== undefined && r.commit === rec.commit));
  // a record with no commit is replaced by the next one of the same run (with or without a commit)
  list = list.filter((r) => !(r.commit === undefined && r.runId === rec.runId));
  list.push(rec);
  list.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
  const commits: unknown[] = list.slice(-MAX_PREVIEWS_PER_ISSUE);
  const owed: AuditOwed | undefined = audit
    ? { op: rec.id, by: rec.by, target: githubRepo.slice(0, 255), detail: previewAuditDetail(rec, audit.result), result: audit.result }
    : undefined;
  const issues = { ...repos[key] };
  if (!issues[issueKey] && Object.keys(issues).length >= MAX_ISSUES) throw new RepoError("limit", "too many stories have previews");
  issues[issueKey] = owed ? { commits, pendingAudit: owed } : { commits };
  repos[key] = issues;
  writeJsonFile(previewDeploysPath(), { version: 1, repos });
  if (owed) settle(repos, key, issueKey, { commits, pendingAudit: owed });
}

// ── what is shown ──

export interface PreviewView {
  environment: string;
  state: PreviewState;
  branch: string;
  commit?: string;
  startedAt: string;
  runId: string;
  /** Only when the state is `ready`: an https:// link. */
  url?: string;
  reason?: string;
}

export const isHttpsUrl = (u: unknown): u is string => typeof u === "string" && u.length <= 500 && /^https:\/\/[^\s()<>]+$/.test(u);

/**
 * A saved "ready" says what the environment served when it was written. It is shown as ready, with its link, only after this process
 * has seen the environment serve that commit; else it is shown as queued. Memory only, so it holds when a write fails and a restart
 * starts from nothing.
 */
const verified = new Set<string>();
export const verifyPreview = (id: string): void => void verified.add(id);
export const unverifyPreview = (id: string): void => void verified.delete(id);
export const isPreviewVerified = (id: string): boolean => verified.has(id);
export const forgetVerifiedPreviews = (): void => verified.clear();

const viewOf = (r: PreviewRecord): PreviewView => {
  const hidden = r.state === "ready" && !verified.has(r.id);
  return {
    environment: r.environment,
    state: hidden ? "queued" : r.state,
    branch: r.branch,
    ...(r.commit ? { commit: r.commit } : {}),
    startedAt: r.startedAt,
    runId: r.runId,
    ...(r.state === "ready" && !hidden && isHttpsUrl(r.url) ? { url: r.url } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
  };
};

/**
 * The preview of a story to show: the record of `commit` when it is given, else the newest one; `branch` and `by` (the starter)
 * narrow it when given. Never throws.
 */
export function previewOf(githubRepo: string, issue: number, o?: ShownFilter): PreviewView | undefined {
  const rec = shownRecord(githubRepo, issue, o);
  return rec ? viewOf(rec) : undefined;
}

/** The id of the record `previewOf` shows for the same arguments (#1934); the check of a preview is found by it. Never throws. */
export function previewIdOf(githubRepo: string, issue: number, o?: ShownFilter): string | undefined {
  return shownRecord(githubRepo, issue, o)?.id;
}

interface ShownFilter {
  commit?: string;
  branch?: string;
  by?: string;
}

function shownRecord(githubRepo: string, issue: number, o?: ShownFilter): PreviewRecord | undefined {
  const f: ShownFilter = o ?? {};
  try {
    const list = recordsOf(readPreviews(), githubRepo, issue)
      .filter((r) => (f.commit === undefined || r.commit === f.commit.toLowerCase()) && (f.branch === undefined || r.branch === f.branch) && (f.by === undefined || r.by === f.by))
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
    return list[0];
  } catch {
    return undefined;
  }
}

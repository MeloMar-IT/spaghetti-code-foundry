import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { SnapshotIncomplete, appendAuditLocked, snapshotAudit, tailAuditLocked, type AuditRecord, type AuditSnapshot } from "../auth/audit.js";
import type { RepoRecord } from "../auth/repos.js";
import { RepoError } from "../auth/repo-url.js";
import { authLockHeld, dataHome, readJsonFile, StoreError, withAuthLock, writeJsonFile } from "../auth/store.js";
import { idsOfRecord } from "../containers/run-docker.js";

/**
 * The environments an admin names for a repository (#1812, part 1 of 4 of #1788): up to 10, each with its GitHub deployment
 * environment and optional workflow, watch time and smoke check. They live in `environments.json` (not in `repos.json`: its
 * schema is strict, so an older version could not read a new field). Nothing reads the list yet.
 */

export const MAX_ENVIRONMENTS = 10;
export const MAX_ENV_NAME = 40;
export const MAX_GITHUB_ENV = 255;
export const MAX_WORKFLOW = 100;
export const MAX_WATCH_MINUTES = 1440;
export const MAX_SMOKE_PATHS = 20;
export const MAX_SMOKE_PATH = 300;
export const MAX_ENVIRONMENTS_TEXT = 50_000;

const NAME_RE = /^[A-Za-z0-9][\w.-]*$/;
const GITHUB_ENV_RE = /^[\x20-\x7e]+$/;
const WORKFLOW_RE = /^[A-Za-z0-9_][\w.-]*$/;
const SMOKE_PATH_RE = /^\/[\x21-\x7e]*$/;

const workflowField = z
  .string()
  .max(MAX_WORKFLOW, `at most ${MAX_WORKFLOW} characters`)
  .refine((w) => WORKFLOW_RE.test(w) && (w.endsWith(".yml") || w.endsWith(".yaml")), {
    message: "a workflow file name in .github/workflows, such as deploy.yml (no folder)",
  });

const smokePath = z
  .string()
  .min(1, "a path that starts with /")
  .max(MAX_SMOKE_PATH, `at most ${MAX_SMOKE_PATH} characters`)
  .refine((p) => SMOKE_PATH_RE.test(p), { message: "a path that starts with / (printable characters, no spaces)" });

export const EnvironmentSchema = z.strictObject({
  name: z
    .string()
    .min(1, `1 to ${MAX_ENV_NAME} characters`)
    .max(MAX_ENV_NAME, `1 to ${MAX_ENV_NAME} characters`)
    .refine((n) => NAME_RE.test(n), { message: "letters, digits, '.', '_' and '-' only; starts with a letter or digit" }),
  github_environment: z
    .string()
    .min(1, `1 to ${MAX_GITHUB_ENV} characters`)
    .max(MAX_GITHUB_ENV, `1 to ${MAX_GITHUB_ENV} characters`)
    .refine((n) => GITHUB_ENV_RE.test(n) && n === n.trim(), { message: "printable ASCII characters, with no space at the start or end" }),
  production: z.boolean().optional(),
  workflow: workflowField.optional(),
  watch_minutes: z.number().int("a whole number of minutes from 1 to 1440").min(1, "a whole number of minutes from 1 to 1440").max(MAX_WATCH_MINUTES, "a whole number of minutes from 1 to 1440").optional(),
  smoke: z
    .strictObject({
      paths: z.array(smokePath).min(1, `1 to ${MAX_SMOKE_PATHS} paths`).max(MAX_SMOKE_PATHS, `1 to ${MAX_SMOKE_PATHS} paths`),
      workflow: workflowField.optional(),
    })
    .optional(),
});

export type Environment = z.output<typeof EnvironmentSchema>;

export const EnvironmentsSchema = z
  .array(EnvironmentSchema)
  .max(MAX_ENVIRONMENTS, `at most ${MAX_ENVIRONMENTS} environments`)
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    let production = false;
    list.forEach((e, i) => {
      const key = e.name.toLowerCase();
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: [i, "name"], message: `the name "${e.name}" is used twice` });
      seen.add(key);
      if (e.production === true) {
        if (production) ctx.addIssue({ code: "custom", path: [i, "production"], message: "only one environment can be the production environment" });
        production = true;
      }
    });
  });

const StoredEntrySchema = z.strictObject({ environments: EnvironmentsSchema });

function issuesText(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  return issues.map((i) => `${["environments", ...i.path.map(String)].join(".")}: ${i.message}`).join("; ");
}

const bad = (message: string): RepoError => new RepoError("bad-settings", message);

/**
 * Checks the value of `environments`: a list, YAML or JSON text of a list, or null. Returns the list, or null to clear it
 * (null, an empty list, empty text). A bad value throws a RepoError whose message starts with the field path.
 */
export function checkEnvironments(raw: unknown): Environment[] | null {
  let value = raw;
  if (typeof value === "string") {
    if (value.length > MAX_ENVIRONMENTS_TEXT) throw bad(`environments: at most ${MAX_ENVIRONMENTS_TEXT} characters of text`);
    if (value.trim() === "") return null;
    try {
      value = parse(value);
    } catch (e) {
      const first = (e instanceof Error ? e.message : "").split("\n")[0] ?? "";
      throw bad(`environments: not valid YAML or JSON: ${first}`);
    }
  }
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) throw bad("environments: a list of environments, YAML or JSON text of the list, or null");
  const res = EnvironmentsSchema.safeParse(value);
  if (!res.success) throw bad(issuesText(res.error.issues));
  return res.data.length === 0 ? null : res.data;
}

/** The body of `PUT admin/repos/:id/environments`: `{ environments: list | text | null }`. */
export function checkEnvironmentsInput(body: unknown): Environment[] | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw bad('environments: the body is { "environments": a list, YAML or JSON text, or null }');
  // `preview_environment` (#1791) is read by checkPreviewEnvironment (preview-store.ts); it is the only other key
  const keys = Object.keys(body).filter((k) => k !== "preview_environment");
  if (keys.length !== 1 || keys[0] !== "environments") throw bad('environments: the body is { "environments": a list, YAML or JSON text, or null, "preview_environment": a name or null }');
  return checkEnvironments((body as { environments?: unknown }).environments);
}

/** The audit detail of a saved list. */
export function environmentsDetail(list: readonly Environment[]): string {
  return list.length === 0 ? "environments: none" : `environments: ${list.map((e) => e.name).join(", ")}`;
}

// ── the store ──

export const environmentsPath = (): string => join(dataHome(), "environments.json");

// Each entry is read as `unknown` and checked on its own, so one the version cannot read does not stop the file from loading.
const FileSchema = z.object({ version: z.literal(1), repos: z.record(z.string().min(1).max(100), z.unknown()) });
const MAX_IDS = 100_000;

/** The stored entries by record id. A missing file gives `{}`; a broken one throws. */
export function readEnvironmentsFile(): Record<string, unknown> {
  return readJsonFile(environmentsPath(), FileSchema, { version: 1 as const, repos: {} }).repos;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function sortedEntries(repos: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {};
  for (const id of Object.keys(repos).sort(byText)) sorted[id] = repos[id];
  return sorted;
}

export const environmentsPendingPath = (): string => join(dataHome(), "environments-pending.json");

/**
 * A change whose audit line may not be written yet (the same idea as ai-accounts-pending.ts). It is saved before environments.json
 * changes and removed once the line is written. `after` is the whole file as it reads once the change is in: at the next save, a
 * file that matches `after` means the change happened, so its line is written; any other file means it never happened, so the
 * record is only dropped.
 */
const PendingSchema = z.strictObject({
  version: z.literal(1),
  time: z.iso.datetime(),
  by: z.string().min(1).max(100),
  id: z.string().min(1).max(100),
  detail: z.string().min(1).max(2000),
  after: z.string(),
});
type Pending = z.infer<typeof PendingSchema>;

/** The change is saved, but its audit line is not written yet; the line is written at the next change. */
export class EnvironmentsAuditPending extends Error {}

/** The pending record could not be checked against the audit log; nothing was saved. Try again. */
export class EnvironmentsBusy extends Error {}

/** The most audit log a save reads, before the lock, to look for a leftover line. A larger read ends that try (see EnvironmentsBusy). */
export const LOOKUP_MAX_BYTES = 32 * 1024 * 1024;

/** The most time one save spends on all its looks at the audit log. A look that runs out is not repeated (see EnvironmentsBusy). */
export const LOOKUP_MAX_MS = 5_000;

/** Test seams: fewer tries, a hook between the look and the lock, and smaller limits (or a given time limit) for the look. */
export interface TestHooks {
  attempts?: number;
  beforeLock?: () => void;
  lookup?: { maxBytes?: number; chunk?: number; deadline?: AbortSignal };
}

/** One match function for the replay and the purge keeper, so they cannot drift apart. */
function matchesPending(r: AuditRecord, p: Pending): boolean {
  return r.time >= p.time && r.by === p.by && r.action === "repo-change" && r.target === p.id && r.detail === p.detail;
}

const isEnvironmentsLine = (r: AuditRecord): boolean => r.action === "repo-change" && r.detail?.startsWith("environments: ") === true;

/** The pending record as a person left it, or undefined when there is none or it cannot be read. Never throws. */
function peekPending(): Pending | undefined {
  try {
    return readJsonFile(environmentsPendingPath(), PendingSchema.optional(), undefined);
  } catch {
    return undefined;
  }
}

/** What the unlocked look at the log found for one pending record. Only the lines that match this record are kept. */
type Lookup = { pending: Pending; snap: AuditSnapshot };

/**
 * Finishes a leftover change first: writes its audit line when the file has the change and the line is missing. Only inside
 * withAuthLock. Returns false when the lookup cannot finish (no usable snapshot, or the log changed under it): the record stays.
 */
function replayPendingLocked(lookup: Lookup | undefined): boolean {
  const p = readJsonFile(environmentsPendingPath(), PendingSchema.optional(), undefined);
  if (!p) return true;
  if (JSON.stringify(sortedEntries(readEnvironmentsFile())) === p.after) {
    // the snapshot only holds the lines of the record read before the lock; another record needs another look
    if (!lookup || JSON.stringify(lookup.pending) !== JSON.stringify(p)) return false;
    // a line the snapshot found is enough; otherwise only the bytes added since the snapshot are read
    const found = lookup.snap.records.length > 0;
    const tail = found ? [] : tailAuditLocked(lookup.snap, (r) => matchesPending(r, p));
    if (tail === undefined) return false;
    if (!found && tail.length === 0) {
      appendAuditLocked(p.by, { action: "repo-change", result: "ok", target: p.id, detail: p.detail });
    }
  }
  rmSync(environmentsPendingPath(), { force: true });
  return true;
}

/**
 * For the audit clean-up (only inside withAuthLock): keeps the lines of a change whose pending record is still there, so the
 * replay does not write them twice. A record that cannot be read keeps every environments change line.
 */
export function environmentsPurgeKeeperLocked(): (r: AuditRecord) => boolean {
  if (!authLockHeld()) throw new Error("environmentsPurgeKeeperLocked must run inside withAuthLock");
  let p: Pending | undefined;
  try {
    p = readJsonFile(environmentsPendingPath(), PendingSchema.optional(), undefined);
  } catch (e) {
    if (e instanceof StoreError) return isEnvironmentsLine;
    throw e;
  }
  if (!p) return () => false;
  const pending = p;
  return (r) => matchesPending(r, pending);
}

/**
 * Saves the list of a repository (or clears it with `null`). The entries of the other records of the same GitHub repository are
 * removed. `changed` tells whether the stored state differs now. Order: a pending record, the file, the audit line, then the
 * record is removed. If the audit line fails, the change is saved and EnvironmentsAuditPending is thrown; the next save writes the line.
 */
export async function setRepoEnvironments(
  ids: { id: string; all: readonly string[] },
  list: Environment[] | null,
  by: string,
  opts?: TestHooks,
): Promise<{ environments: Environment[]; changed: boolean }> {
  const attempts = opts?.attempts ?? 3;
  // one time limit for all the looks of this save (the timer is unref'd by AbortSignal.timeout)
  const deadline = opts?.lookup?.deadline ?? AbortSignal.timeout(LOOKUP_MAX_MS);
  for (let i = 0; i < attempts; i++) {
    // a leftover record is looked up in the log before the lock (async, in chunks); under the lock only the new bytes are read
    let lookup: Lookup | undefined;
    let incomplete = false;
    const pending = existsSync(environmentsPendingPath()) ? peekPending() : undefined;
    if (pending) {
      try {
        const limit = { maxBytes: opts?.lookup?.maxBytes ?? LOOKUP_MAX_BYTES, signal: deadline, done: (r: AuditRecord) => matchesPending(r, pending) };
        lookup = { pending, snap: await snapshotAudit((r) => matchesPending(r, pending), opts?.lookup?.chunk, limit) };
      } catch (e) {
        lookup = undefined; // the locked step still drops a record that never happened, and otherwise the save tries again
        incomplete = e instanceof SnapshotIncomplete;
      }
    }
    opts?.beforeLock?.();
    const res = withAuthLock(() => (replayPendingLocked(lookup) ? saveLocked(ids, list, by) : undefined));
    if (res) return res;
    if (incomplete) break; // the same limit would stop the next look too: the record stays
  }
  throw new EnvironmentsBusy("the pending audit line of an earlier environments change could not be checked");
}

function saveLocked(
  ids: { id: string; all: readonly string[] },
  list: Environment[] | null,
  by: string,
): { environments: Environment[]; changed: boolean } {
  const environments = list ?? [];
  {
    // (inside withAuthLock, after the leftover change is settled)
    const repos = readEnvironmentsFile();
    const before = JSON.stringify(sortedEntries(repos));
    for (const i of [...ids.all, ids.id]) delete repos[i];
    if (list !== null) {
      repos[ids.id] = { environments: list };
      if (Object.keys(repos).length > MAX_IDS) throw new RepoError("limit", "too many repositories name environments");
    }
    const sorted = sortedEntries(repos);
    const after = JSON.stringify(sorted);
    if (after === before) return { environments, changed: false };
    const pending: Pending = { version: 1, time: new Date().toISOString(), by, id: ids.id, detail: environmentsDetail(environments), after };
    writeJsonFile(environmentsPendingPath(), pending);
    if (Object.keys(sorted).length > 0 || existsSync(environmentsPath())) writeJsonFile(environmentsPath(), { version: 1, repos: sorted });
    try {
      appendAuditLocked(by, { action: "repo-change", result: "ok", target: ids.id, detail: pending.detail });
    } catch {
      throw new EnvironmentsAuditPending("the audit line of the environments change is not written yet");
    }
    rmSync(environmentsPendingPath(), { force: true });
    return { environments, changed: true };
  }
}

export type RepoEnvironments = { id: string; environments: Environment[] } | { id: string; error: string };

/** The list of a record: the entry of any record of the same repository counts. An entry this version cannot read gives an error. */
export function environmentsOf(rec: Pick<RepoRecord, "id" | "url">, stored: Record<string, unknown> = readEnvironmentsFile()): RepoEnvironments | undefined {
  for (const id of idsOfRecord(rec)) {
    if (!Object.hasOwn(stored, id)) continue;
    const res = StoredEntrySchema.safeParse(stored[id]);
    if (res.success) return { id, environments: res.data.environments };
    return { id, error: "the environments of this repository cannot be read by this version of the Foundry (environments.json); save them again" };
  }
  return undefined;
}

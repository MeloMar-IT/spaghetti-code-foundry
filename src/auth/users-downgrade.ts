import { existsSync, readFileSync, rmSync } from "node:fs";
import { z } from "zod";
import { readConfigText, storedConfigTree } from "../config.js";
import { auditPath, prepareAuditBatchLocked } from "./audit.js";
import { grantText, replayAuditsLocked } from "./roles.js";
import { removeSessionsLocked } from "./sessions.js";
import { withAuthLock, writeJsonFile } from "./store.js";
import { clearUndoneMarkLocked, markUndoneLocked } from "./users-downgrade-mark.js";
import { NewerAccountFieldsSchema, downgradeUndone, holdsAccessFields, holdsNewerFields, readUsersFile, settleJiraAuditLocked, usersDowngradePath, usersFileProblem, writeUsersFileLocked, type User, type UsersFile } from "./users.js";

/**
 * Going back to the version before grants (release-2026-12-21, #1795).
 *
 * That version rejects the whole of users.json when an account has a field it does not know, so every sign-in would fail.
 * `scf user downgrade` takes the newer fields out, keeps them in users-downgrade.json (the sidecar) and blocks the person
 * accounts that had them, because only a block narrows access on the older version. `scf user downgrade-undo` puts the fields
 * back. Undo never changes a status: an admin unblocks each account by hand after checking it.
 *
 * Compatibility mode: while a sidecar exists and no undo has put fields back, writeUsersFileLocked refuses any newer field, so
 * the older version stays readable. An undo that stopped before its committed save also refuses account writes, so a retry
 * cannot restore a grant removed in between. The mode ends once undo has committed, even if kept entries remain in the sidecar;
 * the end is recorded in users-downgrade-undone.json (#2060), so it stays when the last newer field is removed later.
 * Crash safety: the sidecar is written before users.json changes and holds the audit lines not written yet. Once users.json
 * has changed, `committed` is set: the lines are then true whatever the state is later. A line already in the audit log is
 * not written again (matched by time, actor, action, account and detail), so every step can run again.
 */

/** The account fields release-2026-12-21 does not know. A new account field goes here too (a test checks it). */
export const NEWER_ACCOUNT_FIELDS = ["grants", "groupAccess", "handGrants", "owedAudit", "jiraAccountId", "linearUserId", "scim"] as const;

export const downgradePath = usersDowngradePath;

const BY = "cli";
const PREPARED_DETAIL = "none (prepared for an older version)";
const PENDING_MESSAGE = "an audit line of an earlier downgrade step is still pending (the audit log cannot be written); try again when it can be written";

const EntrySchema = NewerAccountFieldsSchema.extend({ id: z.uuid(), blocked: z.boolean() }).strict();
const PendingSchema = z
  .object({
    by: z.string().min(1).max(64),
    time: z.iso.datetime(),
    /** What must be true of the account for an uncommitted line to be written: otherwise the step never happened. */
    expect: z.enum(["stripped", "blocked", "restored", "discarded"]),
    event: z.union([
      z.object({ action: z.literal("block"), userId: z.uuid() }).strict(),
      z.object({ action: z.literal("grant-change"), result: z.literal("ok"), target: z.uuid(), detail: z.string().min(1).max(2000) }).strict(),
    ]),
  })
  .strict();
const SidecarSchema = z
  .object({
    version: z.literal(1),
    prepared: z.iso.datetime(),
    entries: z.array(EntrySchema),
    /** Set once users.json has changed for the step that owns `pendingAudit`: its lines are written whatever the state is later. */
    committed: z.boolean(),
    pendingAudit: z.array(PendingSchema),
  })
  .strict();
type Entry = z.infer<typeof EntrySchema>;
type Pending = z.infer<typeof PendingSchema>;
type Sidecar = z.infer<typeof SidecarSchema>;

export interface AccountRef {
  id: string;
  email: string;
}
export interface DowngradeResult {
  stripped: AccountRef[];
  blocked: AccountRef[];
}
export interface UndoResult {
  /** No sidecar: nothing to undo. */
  none: boolean;
  restored: AccountRef[];
  /** Restored accounts the downgrade blocked and that are still blocked: an admin unblocks them by hand. */
  stillBlocked: AccountRef[];
  skipped: { id: string; email?: string; why: string }[];
}

const hasSidecar = (): boolean => existsSync(downgradePath());
const EMPTY: Sidecar = { version: 1, prepared: new Date(0).toISOString(), committed: false, entries: [], pendingAudit: [] };
const readSidecar = (): Sidecar => {
  if (!hasSidecar()) return EMPTY;
  return SidecarSchema.parse(JSON.parse(readFileSync(downgradePath(), "utf8")));
};
const saveSidecar = (s: Sidecar): void => writeJsonFile(downgradePath(), s);
const ref = (u: Pick<User, "id" | "email">): AccountRef => ({ id: u.id, email: u.email });
type Newer = Pick<User, (typeof NEWER_ACCOUNT_FIELDS)[number]>;
/** The newer fields an account (or entry) holds, and only those. */
const fieldsOf = (u: Newer): Newer => ({
  ...(u.grants !== undefined ? { grants: u.grants } : {}),
  ...(u.groupAccess !== undefined ? { groupAccess: u.groupAccess } : {}),
  ...(u.handGrants !== undefined ? { handGrants: u.handGrants } : {}),
  ...(u.owedAudit !== undefined ? { owedAudit: u.owedAudit } : {}),
  ...(u.jiraAccountId !== undefined ? { jiraAccountId: u.jiraAccountId } : {}),
  ...(u.linearUserId !== undefined ? { linearUserId: u.linearUserId } : {}),
  ...(u.scim !== undefined ? { scim: u.scim } : {}),
});
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function stripped(u: User): User {
  const { grants: _grants, groupAccess: _groupAccess, handGrants: _handGrants, owedAudit: _owedAudit, jiraAccountId: _jiraAccountId, linearUserId: _linearUserId, scim: _scim, ...rest } = u;
  return rest;
}

function restoredText(e: Entry): string {
  const parts: string[] = [];
  if (e.grants?.length) parts.push(e.grants.map(grantText).join(", "));
  if (e.groupAccess) parts.push(`group access: ${e.groupAccess.workspaces.join(", ") || "none"}`);
  if (e.jiraAccountId !== undefined) parts.push("Jira account mapping"); // never the id
  if (e.linearUserId !== undefined) parts.push("Linear user mapping"); // never the id
  return (parts.join("; ") || "none").slice(0, 2000);
}

/** The identity of an audit line: the same for the pending line and for the line it became in the log. */
const lineKey = (time: string, by: string, action: string, id: string, detail: string | undefined): string =>
  JSON.stringify([time, by, action, id, detail ?? ""]);
const pendingKey = (p: Pending): string =>
  lineKey(p.time, p.by, p.event.action, p.event.action === "block" ? p.event.userId : p.event.target, "detail" in p.event ? p.event.detail : undefined);

/** The lines already in the audit log, by identity. Only inside withAuthLock. */
function writtenKeys(): Set<string> {
  const keys = new Set<string>();
  if (!existsSync(auditPath())) return keys;
  for (const text of readFileSync(auditPath(), "utf8").split("\n")) {
    if (!text) continue;
    try {
      const e = JSON.parse(text) as { time?: string; by?: string; action?: string; userId?: string; target?: string; detail?: string };
      if (e.time && e.by && e.action) keys.add(lineKey(e.time, e.by, e.action, (e.userId ?? e.target) as string, e.detail));
    } catch {
      // a damaged line is not ours to judge: it is kept as it is
    }
  }
  return keys;
}

/** True when the state is what an uncommitted line says. Only inside withAuthLock. */
function stillTrue(p: Pending, users: readonly User[]): boolean {
  if (p.expect === "discarded") return true;
  const id = p.event.action === "block" ? p.event.userId : p.event.target;
  const u = users.find((x) => x.id === id);
  if (!u) return false;
  if (p.expect === "blocked") return u.status === "blocked";
  return p.expect === "stripped" ? !holdsNewerFields(u) : holdsNewerFields(u);
}

/**
 * Writes the lines that are not in the audit log yet. A line that cannot be written is kept by the caller: the first failure is
 * thrown after the others were tried. Only inside withAuthLock.
 */
function writePending(list: readonly Pending[]): void {
  const written = writtenKeys();
  let failed = false;
  let error: unknown;
  for (const p of list) {
    const key = pendingKey(p);
    if (written.has(key)) continue;
    try {
      const batch = prepareAuditBatchLocked(p.by, [p.event], p.time);
      try {
        batch.write();
      } finally {
        batch.close();
      }
      written.add(key);
    } catch (e) {
      if (!failed) error = e;
      failed = true;
    }
  }
  if (failed) throw error;
}

/** Saves the sidecar with `pending` and `entries` (default: those of `base`), or removes it when nothing is left. Only inside withAuthLock. */
function settle(base: Sidecar, pending: readonly Pending[], entries: readonly Entry[] = base.entries): void {
  if (!entries.length && !pending.length) {
    rmSync(downgradePath(), { force: true });
    clearUndoneMarkLocked(); // after the sidecar: a stop in between leaves a stale mark, which matches no later sidecar
  } else saveSidecar({ ...base, entries: [...entries], pendingAudit: [...pending] });
}

/**
 * Writes the pending audit lines and drops the ones that cannot be true any more. A committed line is always written; an
 * uncommitted one only while the state still shows its step. Removes the sidecar when nothing is left in it. Only inside
 * withAuthLock. Returns how many lines are still pending (a line that cannot be written is kept).
 */
export function replayDowngradeAuditsLocked(): number {
  if (!hasSidecar()) return 0;
  const side = readSidecar();
  if (!side.pendingAudit.length) return 0;
  const users = readUsersFile().users;
  const kept: Pending[] = [];
  for (const p of side.pendingAudit) {
    if (!side.committed && !stillTrue(p, users)) continue;
    try {
      writePending([p]);
    } catch {
      kept.push(p); // not lost: tried again at the next start or command
    }
  }
  settle(side, kept);
  return kept.length;
}

/** Replays the pending lines at the start of the server. Takes the lock itself. Never throws. */
export function replayDowngradeAudits(log?: (message: string) => void): void {
  try {
    const left = withAuthLock(() => replayDowngradeAuditsLocked());
    if (left) log?.(`users-downgrade: ${left} audit line(s) still pending`);
  } catch {
    log?.("users-downgrade: pending audit lines cannot be replayed");
  }
}

/**
 * Takes the fields an older version does not know out of users.json and blocks the active person accounts that had them.
 * Refuses (and writes nothing) while a sidecar exists, while an audit line of a role or grant change is pending, and while the
 * config has an `identity` section (the older config rejects it). Writes nothing when no account has such a field.
 */
export function prepareDowngrade(now = new Date()): DowngradeResult {
  return withAuthLock(() => {
    if (hasSidecar()) throw new Error("a downgrade is already prepared; run: scf user downgrade-undo first");
    if (replayAuditsLocked() > 0) throw new Error("a role or grant change is still waiting for its audit line; start the server once, or try again when the audit log can be written");
    if (storedConfigTree(readConfigText()).identity !== undefined) {
      throw new Error("config.yaml has an identity section, which the older version rejects: copy the section aside and remove it by hand, then run this again; put it back after downgrade-undo");
    }
    // the owed audit line of a Jira mapping change is a top-level field of users.json that the older version rejects too
    try {
      settleJiraAuditLocked();
    } catch {
      throw new Error("a Jira account change is still waiting for its audit line; start the server once, or try again when the audit log can be written");
    }
    const file = readUsersFile();
    const entries: Entry[] = [];
    const blocked: User[] = [];
    const strippedRefs: AccountRef[] = [];
    const users = file.users.map((u) => {
      if (!holdsNewerFields(u)) return u;
      strippedRefs.push(ref(u));
      const block = u.role === "user" && u.status === "active" && holdsAccessFields(u); // a Jira account id alone changes no access
      entries.push(EntrySchema.parse({ id: u.id, ...fieldsOf(u), blocked: block }));
      const next = stripped(u);
      if (!block) return next;
      blocked.push(u);
      return { ...next, status: "blocked" as const };
    });
    if (!entries.length) return { stripped: [], blocked: [] };

    const time = now.toISOString();
    const pendingAudit: Pending[] = [
      ...blocked.map((u): Pending => ({ by: BY, time, expect: "blocked", event: { action: "block", userId: u.id } })),
      ...entries.map((e): Pending => ({ by: BY, time, expect: "stripped", event: { action: "grant-change", result: "ok", target: e.id, detail: PREPARED_DETAIL } })),
    ];
    const next: UsersFile = { ...file, users };
    const problem = usersFileProblem(next);
    if (problem) throw new Error(`users.json would not be valid after the downgrade (${problem}); nothing was changed`);
    // 1. the sidecar with the lines, 2. the sessions, 3. users.json, 4. committed, 5. the lines, 6. the lines cleared
    const side: Sidecar = { version: 1, prepared: time, committed: false, entries, pendingAudit };
    clearUndoneMarkLocked(); // a mark of an earlier downgrade
    saveSidecar(side);
    const ids = new Set(blocked.map((u) => u.id));
    removeSessionsLocked((s) => ids.has(s.userId));
    writeUsersFileLocked(next, { downgradePrepare: true });
    const committed: Sidecar = { ...side, committed: true };
    saveSidecar(committed);
    writePending(pendingAudit);
    settle(committed, []);
    return { stripped: strippedRefs, blocked: blocked.map(ref) };
  });
}

/**
 * Puts the saved fields back. An entry is restored when its account is a person account that has none of the fields; the status is
 * never changed. An entry whose account is gone, is an admin or service account, or has a different value of a field is skipped
 * and stays in the sidecar until it is restored or discarded. Refused while lines of an earlier step cannot be written yet.
 */
export function undoDowngrade(now = new Date()): UndoResult {
  return withAuthLock(() => {
    const result: UndoResult = { none: false, restored: [], stillBlocked: [], skipped: [] };
    if (!hasSidecar()) return { ...result, none: true };
    if (replayDowngradeAuditsLocked() > 0) throw new Error(PENDING_MESSAGE);
    if (!hasSidecar()) return { ...result, none: true };
    const side = readSidecar();
    const file = readUsersFile();
    const byId = new Map(file.users.map((u) => [u.id, u]));
    const todo = new Map<string, Entry>();
    const done: Entry[] = [];
    const keep: Entry[] = [];
    for (const e of side.entries) {
      const u = byId.get(e.id);
      const skip = (why: string) => {
        result.skipped.push({ id: e.id, ...(u ? { email: u.email } : {}), why });
        keep.push(e);
      };
      if (!u) skip("the account no longer exists");
      else if (same(fieldsOf(u), fieldsOf(e))) done.push(e); // restored already
      else if (u.kind === "service" || (u.role !== "user" && holdsAccessFields(e))) skip("the account is an admin or service account now");
      else if (holdsNewerFields(u)) skip("the account has grants, group access, a Jira account or a Linear user again; check them by hand, then discard this entry");
      else {
        const trial = usersFileProblem({ ...file, users: file.users.map((x) => (x.id === e.id ? { ...x, ...fieldsOf(e) } : x)) });
        if (trial) skip(`the saved fields are not valid for the account (${trial})`);
        else todo.set(e.id, e);
      }
    }
    const time = now.toISOString();
    const lines = [...todo.values()].map((e): Pending => ({ by: BY, time, expect: "restored", event: { action: "grant-change", result: "ok", target: e.id, detail: restoredText(e) } }));
    // 1. the sidecar with the lines (uncommitted), 2. users.json, 3. committed, 4. the lines, 5. the finished entries leave the sidecar
    const committed: Sidecar = { ...side, committed: true };
    if (todo.size) {
      saveSidecar({ ...side, committed: false, pendingAudit: lines });
      writeUsersFileLocked({ ...file, users: file.users.map((u) => ({ ...u, ...fieldsOf(todo.get(u.id) ?? {}) })) }, { downgradeUndo: true });
      // the mark before the committed save: if it cannot be written, the sidecar stays uncommitted and account writes stay refused
      markUndoneLocked(side.prepared);
      // only the skipped entries stay listed: a retry must not restore a grant an admin removed since (#1958). Until this save is
      // in place, the sidecar is uncommitted and writeUsersFileLocked refuses other account writes.
      saveSidecar({ ...committed, entries: keep, pendingAudit: lines });
      writePending(lines);
    } else if (done.length) markUndoneLocked(side.prepared);
    settle(committed, [], keep);
    for (const e of [...done, ...todo.values()]) {
      const u = byId.get(e.id)!;
      result.restored.push(ref(u));
      if (e.blocked && u.status === "blocked") result.stillBlocked.push(ref(u));
    }
    return result;
  });
}

/** Drops one entry of the sidecar that cannot be restored, and writes its audit line. Throws when there is no such entry. */
export function discardEntry(id: string, now = new Date()): void {
  withAuthLock(() => {
    if (!hasSidecar()) throw new Error("no downgrade is prepared");
    if (replayDowngradeAuditsLocked() > 0) throw new Error(PENDING_MESSAGE);
    if (!hasSidecar()) throw new Error("no downgrade is prepared");
    const side = readSidecar();
    // an uncommitted sidecar may list entries that an unfinished undo has already restored: committing it here would lift the write
    // guard while those entries still exist, so the next undo would restore a grant removed in between (#1958)
    if (!side.committed) throw new Error("an unfinished scf user downgrade-undo must finish first: run scf user downgrade-undo, then discard the entry");
    if (!side.entries.some((e) => e.id === id)) throw new Error(`no entry for the account ${id}`);
    const line: Pending = { by: BY, time: now.toISOString(), expect: "discarded", event: { action: "grant-change", result: "ok", target: id, detail: "discarded (downgrade-undo)" } };
    // the entry leaves the sidecar together with its line: a stop in between writes the line again at the next start, never twice
    const next: Sidecar = { ...side, committed: true, entries: side.entries.filter((e) => e.id !== id), pendingAudit: [line] };
    saveSidecar(next);
    writePending([line]);
    settle(next, []);
  });
}

/** The hint for the start lines while a downgrade is prepared; undefined when there is none. Never throws. */
export function downgradeHint(): string | undefined {
  try {
    if (!hasSidecar()) return undefined;
    const side = readSidecar();
    if (downgradeUndone()) {
      const k = side.entries.length;
      return `${k} ${k === 1 ? "entry" : "entries"} of scf user downgrade could not be restored; run: scf user downgrade-undo, or give one up with: scf user downgrade-undo --discard <id>`;
    }
    const n = side.entries.filter((e) => e.blocked).length;
    return `users.json is prepared for an older version and ${n} account(s) are blocked; run: scf user downgrade-undo`;
  } catch {
    return "users.json is prepared for an older version; run: scf user downgrade-undo";
  }
}

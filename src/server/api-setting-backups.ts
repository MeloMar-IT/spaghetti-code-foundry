import type { IncomingMessage, ServerResponse } from "node:http";
import { MONITOR_ACTOR, auditActions } from "../auth/audit.js";
import { liveRedactor } from "../credentials/redact.js";
import type { User } from "../auth/users.js";
import { approveControllerSuggestion, dismissControllerSuggestion, findControllerSuggestion, listControllerSuggestions, previewControllerSuggestion } from "../repos/controller-suggestions.js";
import type { ControllerDeps } from "../repos/watcher-controller.js";
import { changeDetail, watcherChanges } from "../auth/audit-changes.js";
import { getRepo } from "../auth/repos.js";
import { DELETED_OWNER, ownerNames } from "../auth/run-owner.js";
import { SettingBackupError, cleanReason, listSettingBackups, findSettingBackup, shownSettingBackups, type SettingBackup } from "../repos/setting-backups.js";
import { storedEntryOf, undoProblems, undoWatcherChange } from "../repos/watchers.js";
import { guardedRepos, guardedWatchers, watcherChecks, watcherRows } from "./api-repos.js";
import { reasonOf } from "./change-reason.js";
import { HttpError, readJson, send } from "./http.js";
import type { ApiContext, Route } from "./server.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_RE = /^[\w.-]{1,100}$/;
const LIMIT_DEFAULT = 50;
const LIMIT_MAX = 200;
const NO_REPO = "the repository of this watcher is not connected any more";

/** Runs store code; a refused undo becomes 404 (no such change) or 409. */
function refusals<T>(fn: () => T): () => T {
  return () => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof SettingBackupError) throw new HttpError(e.code === "not-found" ? 404 : 409, e.message);
      throw e;
    }
  };
}

/** The filters of the list: strict, and no message quotes a value. */
function filterOf(req: { url?: string }) {
  const q = new URL(req.url ?? "/", "http://x").searchParams;
  for (const k of new Set(q.keys())) if (!["repo", "watcher", "limit"].includes(k)) throw new HttpError(400, "the filters are repo, watcher and limit");
  for (const k of ["repo", "watcher", "limit"]) if (q.getAll(k).length > 1) throw new HttpError(400, `"${k}" is given more than once`);
  const repo = q.get("repo");
  const watcher = q.get("watcher");
  const limit = q.get("limit");
  if (repo !== null && !UUID_RE.test(repo)) throw new HttpError(400, '"repo" must be a repository id');
  if (watcher !== null && !ID_RE.test(watcher)) throw new HttpError(400, '"watcher" is not a watcher id');
  const n = limit === null ? LIMIT_DEFAULT : /^\d{1,4}$/.test(limit) ? Number.parseInt(limit, 10) : 0;
  if (n < 1 || n > LIMIT_MAX) throw new HttpError(400, `"limit" must be a whole number from 1 to ${LIMIT_MAX}`);
  return { ...(repo !== null ? { repoId: repo } : {}), ...(watcher !== null ? { watcherId: watcher } : {}), limit: n };
}

/** Who made a change, in words: the Foundry's own controller is no account. */
export function backupByName(by: string, names: Map<string, string>): string {
  return by === MONITOR_ACTOR ? "the Foundry" : (names.get(by) ?? DELETED_OWNER);
}

/** A backup for the API: who, when, why, the masked diff and whether it can be undone. Never the stored values. */
function view(b: SettingBackup, names: Map<string, string>, why: string | undefined) {
  const changes = b.withheld
    ? (b.paths ?? []).map((path) => ({ path }))
    : watcherChanges(b.before ?? {}, b.after ?? {}).map((c) => ({ path: c.path, ...(c.old !== undefined && c.new !== undefined ? { old: c.old, new: c.new } : {}) }));
  return {
    id: b.id, at: b.at, by: { id: b.by, name: backupByName(b.by, names) }, actor: b.actor,
    ...(b.reason ? { reason: b.reason } : {}), action: b.action, repoId: b.repoId, watcherId: b.watcherId,
    ...(b.undoOf ? { undoOf: b.undoOf } : {}), ...(b.withheld ? { withheld: true } : {}), changes,
    canUndo: why === undefined, ...(why !== undefined ? { cannotUndo: why } : {}),
  };
}

/** The audit lines of an undo. */
function undoLines(id: string, before: object | null, after: object | null): string[] {
  if (!after) return [`watcher ${id}: removed (undo)`];
  if (!before) return [`watcher ${id}: added again (undo)`];
  return watcherChanges(before as Record<string, unknown>, after as Record<string, unknown>).map((c) => changeDetail(c, `watcher ${id} (undo): `));
}

/** The suggestions whose approval or dismissal runs now: a second one of the same id answers 409. */
const handling = new Set<string>();

/** What the controller saves with: the same checks as a person's save, the audit and the follow-up of the server. */
function controllerDeps(ctx: ApiContext): ControllerDeps {
  return {
    checksFor: async (repoId) => {
      const rec = guardedRepos(ctx, () => getRepo(repoId));
      return rec ? watcherChecks(ctx, rec) : undefined;
    },
    audit: (by, repoId, lines) => auditActions(ctx.diagLog, by, "repo-change", repoId, lines),
    onSaved: () => ctx.watchers.sync(),
    settings: () => ctx.config().controller,
  };
}

const STATUS = { refused: 409, failed: 503 } as const;

/** `admin/controller-suggestions`: the suggestions of the controller that wait for an admin (#1316). */
async function suggestionRoutes(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, seg: string[], method: string, user: User): Promise<boolean> {
  if (seg.length === 2 && method === "GET") {
    const filter = filterOf(req);
    return send(res, 200, guardedWatchers(ctx, () => listControllerSuggestions(filter))), true;
  }
  if (seg.length !== 4 || method !== "POST" || !["preview", "approve", "dismiss"].includes(seg[3]!)) return false;
  const id = seg[2]!;
  const reason = seg[3] === "dismiss" ? reasonOf(req) : undefined;
  const shown = seg[3] === "approve" ? approvalShown(await readJson(req)) : "";
  const found = guardedWatchers(ctx, () => findControllerSuggestion(UUID_RE.test(id) ? id : ""));
  if (!found) throw new HttpError(404, "no such suggestion");
  if (!guardedRepos(ctx, () => getRepo(found.repoId))) throw new HttpError(409, NO_REPO);
  if (handling.has(id)) throw new HttpError(409, "this suggestion is being handled; wait for it to finish");
  handling.add(id);
  try {
    if (seg[3] === "preview") {
      const out = await previewControllerSuggestion(id, controllerDeps(ctx));
      if (out.status === "preview") return send(res, 200, out.preview), true;
      throw outcomeError(out);
    }
    if (seg[3] === "approve") {
      const out = await approveControllerSuggestion(id, { by: user.id, shown }, controllerDeps(ctx));
      if (out.status !== "applied") throw outcomeError(out);
      const row = watcherRows(ctx).find((w) => w.id === found.watcherId && w.repoId === found.repoId) ?? null;
      return send(res, 200, { outcome: out, watcher: row }), true;
    }
    const gone = guardedWatchers(ctx, () => dismissControllerSuggestion(id, user.id));
    if (!gone) throw new HttpError(404, "no such suggestion");
    const redactor = liveRedactor();
    const why = reason === undefined ? "" : `: ${cleanReason(reason, redactor) ?? ""}`;
    auditActions(ctx.diagLog, user.id, "repo-change", gone.repoId, [`watcher ${gone.watcherId} (controller): suggestion dismissed: ${gone.path}${why}`.replace(/: $/, "")]);
    return send(res, 200, { ok: true }), true;
  } finally {
    handling.delete(id);
  }
}

/** The `shown` of an approval: the body is `{ shown }` with the 64 hex characters of a preview. */
function approvalShown(body: unknown): string {
  const shown = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>).shown : undefined;
  if (typeof shown !== "string" || !/^[0-9a-f]{64}$/.test(shown)) throw new HttpError(400, 'the body is { "shown": <the code of the preview> }');
  return shown;
}

function outcomeError(out: { status: string; why?: string }): HttpError {
  if (out.status === "not-found") return new HttpError(404, "no such suggestion");
  const status = out.status === "failed" ? STATUS.failed : STATUS.refused;
  return new HttpError(status, out.why ?? "the change was not saved");
}

/** The backups of watcher changes and their undo, for admins (the permission table decides who gets here). */
export const settingBackupRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] === "admin" && seg[1] === "controller-suggestions") return suggestionRoutes(ctx, req, res, seg, method, user);
  if (seg[0] !== "admin" || seg[1] !== "setting-backups") return false;
  const taken = () => ctx.fileConfig().watchers.map((x) => x.id);
  if (seg.length === 2 && method === "GET") {
    const filter = filterOf(req);
    const answer = guardedWatchers(ctx, () => {
      const entryOf = storedEntryOf();
      const names = ownerNames();
      const problem = undoProblems(taken());
      const repoGone = new Map<string, boolean>();
      const gone = (repoId: string) => {
        if (!repoGone.has(repoId)) repoGone.set(repoId, !guardedRepos(ctx, () => getRepo(repoId)));
        return repoGone.get(repoId)!;
      };
      return listSettingBackups(filter, entryOf).map((b) => view(b, names, gone(b.repoId) ? NO_REPO : problem(b)));
    });
    return send(res, 200, answer), true;
  }
  if (seg.length === 4 && seg[3] === "undo" && method === "POST") {
    const reason = reasonOf(req);
    const id = seg[2]!;
    const found = guardedWatchers(ctx, refusals(() => findSettingBackup(id, shownSettingBackups(storedEntryOf()))));
    if (!guardedRepos(ctx, () => getRepo(found.repoId))) throw new HttpError(409, NO_REPO);
    const r = guardedWatchers(ctx, refusals(() => undoWatcherChange(id, { by: user.id, actor: "person", reason }, taken())));
    auditActions(ctx.diagLog, user.id, "repo-change", found.repoId, undoLines(found.watcherId, r.before, r.after));
    ctx.watchers.sync();
    const row = watcherRows(ctx).find((w) => w.id === found.watcherId && w.repoId === found.repoId) ?? null;
    return send(res, 200, { undo: view(r.undo, ownerNames(), undefined), watcher: row }), true;
  }
  return false;
};

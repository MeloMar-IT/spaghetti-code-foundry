import { configChanges, shownPath, shownValue } from "../auth/audit-changes.js";
import { ownerNames } from "../auth/run-owner.js";
import { StoreError } from "../auth/store.js";
import { configVersion, parseConfigText, readConfigText, storedConfigTree, type Config } from "../config.js";
import { SettingBackupError } from "../repos/setting-backups.js";
import { findConfigBackup, listConfigBackups, planConfigUndo, shownConfigBackups, storedKeysOfUndo, type ConfigBackup, type ConfigChange } from "../settings/config-backups.js";
import { saveConfigBody } from "./api-admin.js";
import { backupByName } from "./api-setting-backups.js";
import { reasonOf } from "./change-reason.js";
import { configView, storedConfigProblem } from "./config-view.js";
import { HttpError, send } from "./http.js";
import type { Route } from "./server.js";

const LIMIT_DEFAULT = 50;
const LIMIT_MAX = 200;

/** The `limit` of the list: strict, and no message quotes a value. */
function limitOf(req: { url?: string }): number {
  const q = new URL(req.url ?? "/", "http://x").searchParams;
  for (const k of q.keys()) if (k !== "limit") throw new HttpError(400, "the only filter is limit");
  if (q.getAll("limit").length > 1) throw new HttpError(400, '"limit" is given more than once');
  const raw = q.get("limit");
  if (raw === null) return LIMIT_DEFAULT;
  const n = /^\d{1,4}$/.test(raw) ? Number.parseInt(raw, 10) : 0;
  if (n < 1 || n > LIMIT_MAX) throw new HttpError(400, `"limit" must be a whole number from 1 to ${LIMIT_MAX}`);
  return n;
}

/** The changes as shown: values cut; a list of watchers per option (owner and task masked); a withheld one has its path only. */
function shownChanges(c: ConfigChange): { path: string; old?: string; new?: string }[] {
  if (c.withheld) return [{ path: shownPath(c.path) }];
  if (c.path.length === 1 && c.path[0] === "watchers") {
    const each = configChanges({ watchers: c.before }, { watchers: c.after });
    return each.length ? each : [{ path: "watchers" }];
  }
  return [{ path: shownPath(c.path), old: shownValue(c.before), new: shownValue(c.after) }];
}

function view(b: ConfigBackup, names: Map<string, string>, why: string | undefined) {
  return {
    id: b.id, at: b.at, by: { id: b.by, name: backupByName(b.by, names) }, ...(b.reason ? { reason: b.reason } : {}),
    source: b.source, action: b.action, ...(b.undoOf ? { undoOf: b.undoOf } : {}), ...(b.withheld ? { withheld: true } : {}),
    changes: b.changes.flatMap((c) => shownChanges(c)),
    canUndo: why === undefined, ...(why !== undefined ? { cannotUndo: why } : {}),
  };
}

/** Why the change cannot be undone now; undefined when it can. */
function refusal(current: Config | undefined, b: ConfigBackup, history: readonly ConfigBackup[], storedNow: object): string | undefined {
  if (!current) return "config.yaml is not valid; fix the file first";
  try {
    planConfigUndo(current, b, history, storedNow);
    return undefined;
  } catch (e) {
    if (e instanceof SettingBackupError) return e.message;
    throw e;
  }
}

/** Runs backup code: a refused undo is 404 or 409, a broken backup file 500 with the kind in the server log only. */
function guarded<T>(diagLog: ((m: string) => void) | undefined, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof SettingBackupError) throw new HttpError(e.code === "not-found" ? 404 : 409, e.message);
    if (e instanceof StoreError) {
      diagLog?.(`backup: config-backups.json ${e.kind}`);
      throw new HttpError(500, "the backups of the settings cannot be read; see the server log");
    }
    throw e;
  }
}

function currentConfig(text: string): Config | undefined {
  try {
    return parseConfigText(text);
  } catch {
    return undefined;
  }
}

/** `settings/backups`: the backups of settings changes and their undo, for admins (the permission table decides who gets here). */
export const configBackupRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "settings" || seg[1] !== "backups") return false;
  if (seg.length === 2 && method === "GET") {
    const limit = limitOf(req);
    const answer = guarded(ctx.diagLog, () => {
      const text = readConfigText();
      const current = currentConfig(text);
      const storedNow = storedConfigTree(text);
      const history = shownConfigBackups();
      const names = ownerNames();
      return listConfigBackups(limit).map((b) => view(b, names, refusal(current, b, history, storedNow)));
    });
    return send(res, 200, answer), true;
  }
  if (seg.length === 4 && seg[3] === "undo" && method === "POST") {
    const reason = reasonOf(req);
    // No await from the read to the write, so two saves cannot interleave.
    const text = readConfigText();
    let current: Config;
    try {
      current = parseConfigText(text);
    } catch (e) {
      throw new HttpError(400, `invalid config: ${storedConfigProblem(e)}`);
    }
    const { id, next, keys } = guarded(ctx.diagLog, () => {
      const history = shownConfigBackups();
      const found = findConfigBackup(seg[2]!, history);
      return { id: found.id, next: planConfigUndo(current, found, history, storedConfigTree(text)), keys: storedKeysOfUndo(found) };
    });
    // as the Settings page sends it: plugins, services and connectors are never part of a save
    delete next.plugins;
    delete next.services;
    delete next.connectors;
    delete next.github_enterprise;
    delete next.code_platform_hosts;
    const out = saveConfigBody(ctx, req, user.id, text, next, {
      action: "undo", reason, undoOf: id, ...(keys.put.length || keys.drop.length ? { storedKeys: keys } : {}),
    });
    res.setHeader("x-config-version", configVersion(out.text));
    return send(res, 200, { undo: out.backup ? view(out.backup, ownerNames(), undefined) : null, config: configView(out.config), ...(out.warning ? { warning: out.warning } : {}) }), true;
  }
  return false;
};

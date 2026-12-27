import { writeAudit } from "../auth/audit.js";
import type { User } from "../auth/users.js";
import { ActionRefused } from "./help-actions.js";
import { signIn } from "./help-story-actions.js";
import { HttpError, readJson, send, str } from "./http.js";
import { runChange, viewChange, type ChangeOutcome, type ChangeView } from "./repo-change.js";
import type { ApiContext, Route } from "./server.js";
import { findItem, settleItem } from "./turn-actions.js";
import { markActed, wasActed } from "./your-turn.js";

/**
 * "Run it" of Your turn (#952): `POST your-turn/change`. Without `shown` it answers what the change would do; with the
 * `shown` of that answer it runs exactly that. The item, its stamp and the question's digest are checked as for every
 * action of Your turn.
 */

export interface ChangeBody {
  key: string;
  stamp: string;
  digest: string;
  shown?: string;
}

export function readChange(body: Record<string, unknown>): ChangeBody {
  const key = str(body, "key");
  const stamp = str(body, "stamp");
  const digest = str(body, "digest");
  if (body.shown !== undefined && (typeof body.shown !== "string" || !/^[0-9a-f]{64}$/.test(body.shown))) throw new HttpError(400, `"shown" is not one this server made`);
  return { key, stamp, digest, ...(body.shown === undefined ? {} : { shown: body.shown as string }) };
}

export async function turnChange(ctx: ApiContext, user: User, req: ChangeBody, now = new Date()): Promise<{ view: ChangeView } | { outcome: ChangeOutcome }> {
  const admin = user.role === "admin";
  const item = findItem(ctx, req.key, user, admin, now);
  const { repo, issue } = item.next;
  if (issue === undefined) throw new HttpError(409, "this item has no issue to act on");
  if (wasActed(ctx, item.key, item.stamp, now)) throw new HttpError(409, "this is done already — it is continuing");
  if (req.stamp !== item.stamp) throw new HttpError(409, "this item changed meanwhile — look at it again");
  const check = () => {
    const found = findItem(ctx, req.key, user, admin, now);
    const cfg = ctx.watchers.tracked().find((t) => t.watcher.id === found.watcher)?.watcher;
    if (!cfg) throw new ActionRefused("not-applies", 409, "the watcher no longer waits for this — look again in a moment");
    return { user, cfg };
  };
  const record = (detail: string): boolean => {
    try {
      writeAudit(user.id, { action: "turn-approve", result: "ok", target: `${repo}#${issue}`, detail: `repository change; ${detail}` }, 0);
      return true;
    } catch {
      ctx.diagLog?.("audit.jsonl not written (repository change)");
      return false;
    }
  };
  try {
    const session = await signIn(ctx, check().cfg, admin);
    const request = { ctx, about: { kind: "story" as const, repo, issue }, check, session, digest: req.digest };
    if (req.shown === undefined) return { view: await viewChange(request) };
    const outcome = await runChange({ ...request, shown: req.shown, approve: (view) => record(`branch ${view.branch}; shown ${view.shown}; approved`) });
    record(`branch ${outcome.branch}; ${outcome.result}${outcome.commit ? `; commit ${outcome.commit}` : ""}`);
    if (outcome.commit && outcome.result !== "unconfirmed") markActed(ctx, item.key, item.stamp, now);
    return { outcome };
  } catch (e) {
    if (e instanceof ActionRefused) throw new HttpError(e.status, e.message);
    throw e;
  }
}

export const turnChangeRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "your-turn" || seg[1] !== "change" || seg[2] || method !== "POST") return false;
  const change = readChange(await readJson(req));
  await settleItem(ctx, change.key, user);
  return send(res, 200, await turnChange(ctx, user as User, change)), true;
};

/**
 * One active install (#1044): see this install, retire it, make it active again, and watch again after another install
 * was seen. Admin only.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { auditAction } from "../auth/audit.js";
import type { User } from "../auth/users.js";
import {
  activateInstall, ensureInstall, installName, otherInstall, parseHandover, readHandover, resumeFromOther, retireInstall, retiredState, retiredText, HANDOVER_KIND,
} from "../data/install.js";
import { HttpError, readOptionalJson, send } from "./http.js";
import type { ApiContext } from "./server.js";

export async function installRoute(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, home: string, what: string | undefined, method: string, user: User): Promise<boolean> {
  if (what === undefined && method === "GET") {
    send(res, 200, { id: ensureInstall(home)?.id ?? null, retired: retiredState(home) ?? null, other: otherInstall(home) ?? null, handover: readHandover(home) ?? null });
    return true;
  }
  if (method !== "POST") return false;
  const audit = (action: "install-retire" | "install-activate" | "install-resume", detail: string) => auditAction(ctx.diagLog, user.id, action, "data", detail.slice(0, 500));

  if (what === "retire") {
    const body = await readOptionalJson(req);
    let movedTo: string;
    let at = new Date();
    if (body.kind === HANDOVER_KIND) {
      const handover = parseHandover(body);
      if (!handover) throw new HttpError(400, "the hand-over file is not valid");
      if (handover.from !== ensureInstall(home)?.id) throw new HttpError(409, "this hand-over file is for another install, not for this one");
      movedTo = handover.name;
      at = new Date(handover.at);
    } else {
      movedTo = installName(body.to);
      if (!movedTo) throw new HttpError(400, "say where the Foundry moved: `to` (a name), or send the content of the hand-over file");
    }
    if (retiredState(home)) throw new HttpError(409, "this install is already retired");
    const retired = retireInstall(home, { movedTo, at, keepDays: ctx.config().retired.keep_days });
    audit("install-retire", retiredText(retired));
    ctx.installChanged?.();
    send(res, 200, { retired, running: ctx.scheduler.queue().active.length });
    return true;
  }
  if (what === "activate") {
    const was = retiredState(home);
    if (!was || !activateInstall(home)) throw new HttpError(409, "this install is not retired");
    audit("install-activate", `active again (was ${retiredText(was)})`);
    ctx.installChanged?.();
    send(res, 200, { active: true });
    return true;
  }
  if (what === "resume") {
    const seen = otherInstall(home);
    if (!seen || !resumeFromOther(home)) throw new HttpError(409, "no other install was seen");
    audit("install-resume", `watchers started again after another install was seen${seen.repo ? ` on ${seen.repo}` : ""}`);
    ctx.installChanged?.();
    send(res, 200, { watching: true });
    return true;
  }
  return false;
}

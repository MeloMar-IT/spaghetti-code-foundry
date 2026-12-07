/**
 * After an import (#1042): what waits for the owner, and the confirmation that starts the watchers, the schedules and
 * the queue. Admin only.
 */
import type { ServerResponse } from "node:http";
import { auditAction } from "../auth/audit.js";
import { confirmImport, importPause } from "../data/import-pause.js";
import { HttpError, send } from "./http.js";
import type { ApiContext } from "./server.js";
import type { User } from "../auth/users.js";

export function importRoute(ctx: ApiContext, res: ServerResponse, home: string, what: string, method: string, user: User): boolean {
  if (what === "import" && method === "GET") {
    send(res, 200, { paused: importPause(home) ?? null });
    return true;
  }
  if (what !== "import-confirm" || method !== "POST") return false;
  const pause = importPause(home);
  if (!pause) throw new HttpError(409, "there is no import to confirm");
  confirmImport(home);
  auditAction(ctx.diagLog, user.id, "data-import-confirm", "data", `watchers and schedules started after the import from ${pause.host || "another computer"}`);
  ctx.importConfirmed?.();
  send(res, 200, { confirmed: true });
  return true;
}

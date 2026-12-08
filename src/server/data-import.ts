/**
 * After an import (#1042): what waits for the owner, and the confirmation that starts the watchers, the schedules and
 * the queue. The confirmation is refused while a required item of the redo list is missing on this computer, unless the
 * owner overrides it (#1043). Admin only.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { auditAction } from "../auth/audit.js";
import { confirmImport, importPause } from "../data/import-pause.js";
import { takeOver, type Handover } from "../data/install.js";
import { missingAfterImport } from "../data/machine-check.js";
import { thisMachine } from "../data/machine.js";
import { HttpError, readOptionalJson, send } from "./http.js";
import type { ApiContext } from "./server.js";
import type { User } from "../auth/users.js";

export async function importRoute(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, home: string, what: string, method: string, user: User): Promise<boolean> {
  if (what === "import" && method === "GET") {
    send(res, 200, { paused: importPause(home) ?? null });
    return true;
  }
  if (what !== "import-confirm" || method !== "POST") return false;
  const override = (await readOptionalJson(req)).override === true;
  const nothing = () => new HttpError(409, "there is no import to confirm");
  if (!importPause(home)) throw nothing();
  const missing = await missingAfterImport(home, thisMachine({ claudeBin: ctx.opts.claudeBin }));
  const names = missing === "unreadable" ? ["the redo list cannot be read"] : missing.map((i) => i.name);
  if (names.length && !override) {
    throw new HttpError(409, `not started: this computer still misses: ${names.join(", ")}. Check with \`scf doctor --new-machine\`, or confirm again with the override (--override).`, undefined, {
      missing: missing === "unreadable" ? [] : missing.map((i) => ({ id: i.id, name: i.name, how: i.how })),
      canOverride: true,
    });
  }
  // another confirmation may have come first while this computer was checked
  const pause = importPause(home);
  if (!pause) throw nothing();
  // before the pause ends: what the old install wrote until now must not pause the watchers that start
  let handover: Handover | undefined;
  try {
    handover = takeOver(home);
  } catch {
    ctx.diagLog?.("! the hand-over file could not be written");
  }
  confirmImport(home);
  const overridden = names.length ? ` (overridden, missing: ${names.join(", ")})` : "";
  auditAction(ctx.diagLog, user.id, "data-import-confirm", "data", `watchers and schedules started after the import from ${pause.host || "another computer"}${overridden}`.slice(0, 500));
  ctx.importConfirmed?.();
  send(res, 200, { confirmed: true, ...(handover ? { handover } : {}) });
  return true;
}

import { withAuthLock, writeJsonFile } from "./store.js";
import { prepareAuditLocked } from "./audit.js";
import { auditIdsPath, readAuditIds } from "./audit-ids.js";
import type { UserIo } from "./cli.js";

export const AUDIT_IDS_USAGE = "usage: scf audit ids on [--older-versions-read-ids] | off | status";
/** The option that says the admin has checked that no older version reads this data folder (or that it reads ids too). */
export const CONFIRM_OPTION = "older-versions-read-ids";
/** Said before the switch is turned on: a version before this one skips a line with an id. */
export const ON_WARNING = "A version before this one skips lines with an id: turn this on only when no older version reads this data folder, and the version the self-update falls back to reads ids too.";

const word = (on: boolean): string => (on ? "on" : "off");

/**
 * Turns the audit line ids on or off (#2132). A damaged `audit-ids.json` is reported (a StoreError) and left as it is.
 * The audit line is written first, then the switch: a crash between them leaves a line for a change that did not happen
 * (the next run writes it again), never a change without a line.
 */
export function setAuditIds(on: boolean, now = new Date()): "changed" | "unchanged" {
  return withAuthLock(() => {
    const was = readAuditIds()?.on === true;
    if (was === on) return "unchanged";
    const log = prepareAuditLocked("cli", { action: "settings-change", result: "ok", target: "audit-ids", detail: `${word(was)} -> ${word(on)}` }, now.toISOString(), on);
    try {
      try {
        log.write();
      } catch (e) {
        throw new Error("the audit line could not be written; audit ids were not changed", { cause: e });
      }
      writeJsonFile(auditIdsPath(), { version: 1, on, changed: now.toISOString() });
    } finally {
      log.close();
    }
    return "changed";
  });
}

/** `scf audit ids on|off|status`. The syntax is checked before any file is read. */
export async function auditCommand(args: { positionals: string[]; values: Record<string, unknown> }, io: Pick<UserIo, "out">): Promise<number> {
  const [area, sub, ...rest] = args.positionals;
  if (area !== "ids" || (sub !== "on" && sub !== "off" && sub !== "status") || rest.length) throw new Error(AUDIT_IDS_USAGE);
  // the confirmation belongs to `on` only; any other option is refused
  const confirmed = args.values[CONFIRM_OPTION] === true;
  const extra = Object.entries(args.values).some(([k, v]) => v !== undefined && !(k === CONFIRM_OPTION && sub === "on"));
  if (extra) throw new Error(AUDIT_IDS_USAGE);

  if (sub === "status") {
    const file = readAuditIds();
    io.out(file?.on === true ? `audit ids: on (since ${file.changed})` : "audit ids: off");
    return 0;
  }
  const on = sub === "on";
  if (on && readAuditIds()?.on !== true && !confirmed) {
    // the gate: the command cannot know which older version reads this folder, so the admin must say so before anything changes
    throw new Error(`${ON_WARNING}\nadd --${CONFIRM_OPTION} to turn audit ids on. Nothing was changed.\n${AUDIT_IDS_USAGE}`);
  }
  if (setAuditIds(on) === "unchanged") {
    io.out(`audit ids are already ${word(on)}; nothing was changed`);
    return 0;
  }
  if (on) {
    io.out(`audit ids are on: each new line of audit.jsonl gets an id. ${ON_WARNING}`);
  } else {
    io.out("audit ids are off: new lines get no id. Lines written with an id keep it");
  }
  return 0;
}

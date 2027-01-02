import { existsSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile, StoreError, withAuthLockAsync, writeJsonFile } from "./store.js";
import { prepareAuditLocked, snapshotAudit, SnapshotIncomplete, tailAuditLocked, type AuditRecord, type AuditSnapshot } from "./audit.js";
import { auditIdsPath, readAuditIds, type AuditIdsFile } from "./audit-ids.js";
import type { UserIo } from "./cli.js";

export const AUDIT_IDS_USAGE = "usage: scf audit ids on [--older-versions-read-ids] | off | status";
/** The option that says the admin has checked that no older version reads this data folder (or that it reads ids too). */
export const CONFIRM_OPTION = "older-versions-read-ids";
/** Said before the switch is turned on: a version before this one skips a line with an id. */
export const ON_WARNING = "A version before this one skips lines with an id: turn this on only when no older version reads this data folder, and the version the self-update falls back to reads ids too.";
/** The one line the server logs when a pending change cannot be confirmed. */
export const AMBIGUOUS_LOG = "audit ids: a pending change cannot be confirmed; see scf audit ids status";
/** The limits of the unlocked look at the audit log for a line that is still owed (one deadline for all attempts). */
export const SETTLE_LOOKUP_MAX_BYTES = 64 * 1024 * 1024;
export const SETTLE_LOOKUP_MAX_MS = 10_000;

const word = (on: boolean): string => (on ? "on" : "off");

/** The journal of a change of the switch: written before the switch, removed after the audit line is in the log. */
export const auditIdsIntentPath = (): string => join(dataHome(), "audit-ids-intent.json");

export const AuditIdsIntentSchema = z
  .object({ version: z.literal(1), by: z.literal("cli"), time: z.iso.datetime(), was: z.boolean(), on: z.boolean(), eventId: z.uuid().optional() })
  .strict();
export type AuditIdsIntent = z.infer<typeof AuditIdsIntentSchema>;

/** The pending change; undefined when there is none. A damaged file throws the StoreError of readJsonFile. */
export function readAuditIdsIntent(): AuditIdsIntent | undefined {
  return readJsonFile<AuditIdsIntent | undefined>(auditIdsIntentPath(), AuditIdsIntentSchema, undefined);
}

const lineOf = (i: AuditIdsIntent) => ({ action: "settings-change" as const, result: "ok" as const, target: "audit-ids", detail: `${word(i.was)} -> ${word(i.on)}` });

/** Is this line the one the journal owes: same change (time, actor, action, target, detail) and the same id (none when ids are off). */
function ownLine(r: AuditRecord, i: AuditIdsIntent): boolean {
  const ev = lineOf(i);
  return r.time === i.time && r.by === "cli" && r.action === ev.action && r.target === ev.target && r.detail === ev.detail
    && (i.eventId === undefined ? r.id === undefined : r.id === i.eventId);
}

/** What the switch file proves about a journal: the change happened, never happened, or cannot be told. */
export type IntentEvidence = "shown" | "never" | "ambiguous";

/**
 * Only this code writes the switch file, so a missing file proves the change never happened. The same state at the same
 * time proves it did. Anything else (another state, an earlier or a later time) may come from an older version that
 * writes the switch without a journal and with its own clock: it proves nothing.
 */
export function intentEvidence(i: AuditIdsIntent, file: AuditIdsFile | undefined): IntentEvidence {
  if (!file) return "never";
  return file.on === i.on && file.changed === i.time ? "shown" : "ambiguous";
}

/** The text for a journal that cannot be confirmed (refusals and status). */
function ambiguousText(i: AuditIdsIntent, file: AuditIdsFile | undefined): string {
  const shows = file ? `the switch shows ${word(file.on)} at ${file.changed}, which does not prove that change` : "the switch file is missing";
  return `an earlier change of audit ids to ${word(i.on)} (at ${i.time}) cannot be confirmed: ${shows}. Nothing was changed. Check audit.jsonl for that change, then remove audit-ids-intent.json from the data folder to go on.`;
}

export class AuditIdsAmbiguousError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditIdsAmbiguousError";
  }
}

/**
 * The keeper of the clean-up (#2168): while a journal is pending, its change's lines stay however old they are, so a
 * line that is still owed is never removed and written again. A damaged journal keeps them too. Only inside withAuthLock.
 */
export function auditIdsKeeperLocked(): (r: AuditRecord) => boolean {
  let pending = true;
  try {
    pending = readAuditIdsIntent() !== undefined;
  } catch {
    // a damaged journal: keep the lines
  }
  return (r) => pending && r.action === "settings-change" && r.target === "audit-ids";
}

/** What the look at the log found for one journal. Only lines that match this journal are kept in the snapshot. */
export interface OwedLookup {
  intent: AuditIdsIntent;
  snap: AuditSnapshot;
}

export interface SettleOptions {
  maxBytes?: number;
  signal?: AbortSignal;
  chunk?: number;
  attempts?: number;
  /** For tests: called after the look and before the lock. */
  beforeLock?: () => void;
}

export type SettleResult = "none" | "written" | "found" | "dropped" | "ambiguous" | "unchecked";

/**
 * Settles a change that was journaled but not finished. Only inside withAuthLock.
 * - No switch file: the change never happened; the journal is dropped and no line is written ("dropped").
 * - The switch shows the change at its time: the line is looked up (the snapshot, then the bytes added since). Found: the
 *   journal is removed. Missing: the line is written once, then the journal is removed.
 * - Any other switch state cannot prove the change: the journal is kept and nothing is written ("ambiguous").
 * - "unchecked": the look does not fit this journal or the log changed under it; the journal is kept.
 * A StoreError or a write error keeps the journal.
 */
export function settleAuditIdsLocked(lookup: OwedLookup | undefined): SettleResult {
  const intent = readAuditIdsIntent();
  if (!intent) return "none";
  const evidence = intentEvidence(intent, readAuditIds());
  if (evidence === "never") {
    rmSync(auditIdsIntentPath(), { force: true });
    return "dropped";
  }
  if (evidence === "ambiguous") return "ambiguous";
  if (!lookup || lookup.intent.time !== intent.time || lookup.intent.eventId !== intent.eventId || lookup.intent.on !== intent.on || lookup.intent.was !== intent.was) return "unchecked";
  if (lookup.snap.records.length > 0) {
    rmSync(auditIdsIntentPath(), { force: true });
    return "found";
  }
  const tail = tailAuditLocked(lookup.snap, (r) => ownLine(r, intent));
  if (tail === undefined) return "unchecked";
  if (tail.length > 0) {
    rmSync(auditIdsIntentPath(), { force: true });
    return "found";
  }
  const ev = lineOf(intent);
  const log = prepareAuditLocked("cli", { ...ev, ...(intent.eventId ? { id: intent.eventId } : {}) }, intent.time, intent.on);
  try {
    log.write();
  } finally {
    log.close();
  }
  rmSync(auditIdsIntentPath(), { force: true });
  return "written";
}

/** The journal and the switch as a person left them, or undefined when either cannot be read (the locked step reports that). */
function peek(): { intent: AuditIdsIntent; evidence: IntentEvidence } | undefined {
  try {
    const intent = readAuditIdsIntent();
    return intent ? { intent, evidence: intentEvidence(intent, readAuditIds()) } : undefined;
  } catch {
    return undefined;
  }
}

/** The look at the log before the lock: async, in chunks, bounded, and it stops at the chunk where the owed line is. */
async function lookUpOwed(o: SettleOptions & { signal: AbortSignal }): Promise<{ lookup?: OwedLookup; incomplete: boolean }> {
  if (!existsSync(auditIdsIntentPath())) return { incomplete: false };
  const p = peek();
  if (p?.evidence !== "shown") return { incomplete: false };
  const { intent } = p;
  try {
    const snap = await snapshotAudit((r) => ownLine(r, intent), o.chunk, {
      maxBytes: o.maxBytes ?? SETTLE_LOOKUP_MAX_BYTES,
      signal: o.signal,
      done: (r) => ownLine(r, intent),
    });
    return { lookup: { intent, snap }, incomplete: false };
  } catch (e) {
    return { incomplete: e instanceof SnapshotIncomplete };
  }
}

/**
 * Looks, then settles under the lock and runs `then` in the same lock hold. Up to `attempts` looks when the log or the
 * journal was replaced between the look and the lock; a limit that was reached stops at once. "unchecked" keeps the journal.
 */
async function settleThen<T>(o: SettleOptions | undefined, then: (r: Exclude<SettleResult, "unchecked">) => T): Promise<T | "unchecked"> {
  const attempts = o?.attempts ?? 3;
  const signal = o?.signal ?? AbortSignal.timeout(SETTLE_LOOKUP_MAX_MS);
  for (let n = 0; n < attempts; n++) {
    const { lookup, incomplete } = await lookUpOwed({ ...o, signal });
    o?.beforeLock?.();
    // async wait for a lock another process holds: the event loop (requests, timers) keeps running meanwhile (#2187)
    const res = await withAuthLockAsync((): { value: T } | undefined => {
      let r: SettleResult;
      try {
        r = settleAuditIdsLocked(lookup);
      } catch (e) {
        if (e instanceof StoreError && e.file === auditIdsIntentPath()) throw e;
        throw new Error("an earlier change of audit ids still waits for its audit line; nothing was changed", { cause: e });
      }
      return r === "unchecked" ? undefined : { value: then(r) };
    });
    if (res) return res.value;
    if (incomplete) break; // the same limit would stop the next look too
  }
  return "unchecked";
}

/** Settles a pending change (look without the lock, then the lock). Never removes a journal it cannot prove. */
export function settleAuditIds(o?: SettleOptions): Promise<SettleResult> {
  return settleThen(o, (r) => r);
}

/** At the start of the server: settles a pending change. Never rejects; logs one fixed line when it cannot settle. */
export async function replayAuditIdsChange(log: (m: string) => void = () => undefined, o?: SettleOptions): Promise<void> {
  let said: string | undefined;
  try {
    if (!existsSync(auditIdsIntentPath())) return;
    const r = await settleAuditIds(o);
    if (r === "ambiguous") said = AMBIGUOUS_LOG;
    else if (r === "unchecked") said = "audit ids: the pending change cannot be settled";
  } catch {
    said = "audit ids: the pending change cannot be settled";
  }
  if (said === undefined) return;
  try {
    log(said);
  } catch {
    // the log sink is not ours to fix
  }
}

/**
 * Turns the audit line ids on or off (#2132, #2168, #2187). A damaged `audit-ids.json` is reported (a StoreError) and left as it is.
 * Order: settle an earlier change, open the log, save the journal, save the switch, add the line, remove the journal.
 * A crash or failure between the writes is settled by the next call or at the start of the server, so a success line
 * is written exactly once and only for a change that was made. A journal the switch cannot prove is kept: the change is refused.
 */
export async function setAuditIds(on: boolean, now = new Date(), o?: SettleOptions & { prepareAudit?: typeof prepareAuditLocked }): Promise<"changed" | "unchanged"> {
  const res = await settleThen(o, (r) => {
    if (r === "ambiguous") {
      const waiting = readAuditIdsIntent();
      throw new AuditIdsAmbiguousError(waiting ? ambiguousText(waiting, readAuditIds()) : "an earlier change of audit ids cannot be confirmed");
    }
    return changeLocked(on, now, o?.prepareAudit ?? prepareAuditLocked);
  });
  if (res === "unchecked") {
    throw new Error("an earlier change of audit ids still waits for its audit line: the audit log could not be checked for it now; nothing was changed");
  }
  return res;
}

function changeLocked(on: boolean, now: Date, prepareAudit: typeof prepareAuditLocked): "changed" | "unchanged" {
  const was = readAuditIds()?.on === true;
  if (was === on) return "unchanged";
  const time = now.toISOString();
  const eventId = on ? randomUUID() : undefined;
  const log = prepareAudit("cli", { ...lineOf({ version: 1, by: "cli", time, was, on }), ...(eventId ? { id: eventId } : {}) }, time, on);
  try {
    writeJsonFile(auditIdsIntentPath(), { version: 1, by: "cli", time, was, on, ...(eventId ? { eventId } : {}) });
    try {
      writeJsonFile(auditIdsPath(), { version: 1, on, changed: time });
    } catch (e) {
      try {
        rmSync(auditIdsIntentPath(), { force: true });
      } catch {
        // a left-over journal is dropped later: the switch does not show it
      }
      throw new Error("the switch could not be saved; audit ids were not changed", { cause: e });
    }
    try {
      log.write();
    } catch (e) {
      throw new Error(
        `audit ids were turned ${word(on)}, but the audit line could not be written now; it is kept and written at the next "scf audit ids on|off" or at the start of the server`,
        { cause: e },
      );
    }
    try {
      rmSync(auditIdsIntentPath(), { force: true });
    } catch {
      // the line is in the log: a left-over journal is found and removed later
    }
  } finally {
    log.close();
  }
  return "changed";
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
    const waiting = readAuditIdsIntent();
    if (waiting) {
      io.out(
        intentEvidence(waiting, file) === "ambiguous"
          ? ambiguousText(waiting, file)
          : `a change to ${word(waiting.on)} waits for its audit line; it is written at the next start of the server or the next "scf audit ids on|off"`,
      );
    }
    return 0;
  }
  const on = sub === "on";
  if (on && readAuditIds()?.on !== true && !confirmed) {
    // the gate: the command cannot know which older version reads this folder, so the admin must say so before anything changes
    throw new Error(`${ON_WARNING}\nadd --${CONFIRM_OPTION} to turn audit ids on. Nothing was changed.\n${AUDIT_IDS_USAGE}`);
  }
  if ((await setAuditIds(on)) === "unchanged") {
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

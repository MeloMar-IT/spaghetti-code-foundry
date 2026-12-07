/**
 * One active install (#1044). Every data folder has an install id (`install.json`); the status comments carry it, so a
 * Foundry can see that another one works on the same repositories. Two files stop an install: `retired.json` (the work
 * moved to another computer) and `other-install.json` (another install was seen). As long as such a file is there it
 * holds, also when its content cannot be read.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { printable } from "./manifest.js";

export const INSTALL_FILE = "install.json";
export const RETIRED_FILE = "retired.json";
export const OTHER_INSTALL_FILE = "other-install.json";
export const HANDOVER_FILE = "handover.json";
export const HANDOVER_KIND = "foundry-handover";

const ID_RE = /^[0-9a-f]{32}$/;
export const isInstallId = (v: unknown): v is string => typeof v === "string" && ID_RE.test(v);
const newId = () => randomBytes(16).toString("hex");

export interface InstallRecord {
  version: 1;
  id: string;
  /** The install this one was imported from. */
  from?: { id: string; name: string };
  /** Status comments of that install edited before this time say nothing: it was known then. */
  quiet: Record<string, string>;
  /** Comments of any other install edited before this time say nothing (set when the install is made active again). */
  quietBefore?: string;
}

export interface Retired {
  /** When the work moved; "" when the file cannot be read. */
  at: string;
  movedTo: string;
  /** Until this time the data is meant to be kept as the way back. */
  keepUntil: string;
}

export interface OtherInstall {
  at: string;
  id: string;
  repo: string;
  issue: number;
}

export interface Handover {
  version: 1;
  kind: typeof HANDOVER_KIND;
  /** The install that hands over (the old computer). */
  from: string;
  /** The install that took over. */
  to: string;
  name: string;
  at: string;
}

const text = (v: unknown) => (typeof v === "string" ? v : "");
/** A name of a computer, as it may be shown. */
export const installName = (v: unknown): string => printable(text(v)).trim().slice(0, 100);

function there(home: string, file: string): boolean {
  try {
    lstatSync(join(home, file));
    return true;
  } catch (e) {
    // anything but "not there" keeps the stop
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function read(home: string, file: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(readFileSync(join(home, file), "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function save(home: string, file: string, value: object): void {
  mkdirSync(home, { recursive: true });
  const tmp = join(home, `${file}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, join(home, file));
}

export function readInstall(home: string): InstallRecord | undefined {
  const d = read(home, INSTALL_FILE);
  if (!d || !isInstallId(d.id)) return undefined;
  const from = d.from as { id?: unknown; name?: unknown } | undefined;
  const quiet = d.quiet && typeof d.quiet === "object" ? Object.entries(d.quiet).filter(([k, v]) => isInstallId(k) && typeof v === "string") : [];
  return {
    version: 1,
    id: d.id,
    ...(from && isInstallId(from.id) ? { from: { id: from.id, name: installName(from.name) } } : {}),
    quiet: Object.fromEntries(quiet) as Record<string, string>,
    ...(typeof d.quietBefore === "string" ? { quietBefore: d.quietBefore } : {}),
  };
}

/** The record of this data folder, made when there is none. Undefined when the file is there and cannot be used. */
export function ensureInstall(home: string, from?: { id: string; name: string }): InstallRecord | undefined {
  const have = readInstall(home);
  if (have || there(home, INSTALL_FILE)) return have;
  const record: InstallRecord = { version: 1, id: newId(), ...(from && isInstallId(from.id) ? { from: { id: from.id, name: installName(from.name) } } : {}), quiet: {} };
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, INSTALL_FILE), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  } catch {
    return readInstall(home);
  }
  return record;
}

export const isRetired = (home: string): boolean => there(home, RETIRED_FILE);

export function retiredState(home: string): Retired | undefined {
  if (!isRetired(home)) return undefined;
  const d = read(home, RETIRED_FILE) ?? {};
  return { at: text(d.at), movedTo: installName(d.movedTo), keepUntil: text(d.keepUntil) };
}

/** "retired, moved to <name> on <date>" */
export const retiredText = (r: Retired): string => `retired, moved to ${r.movedTo || "another computer"}${r.at ? ` on ${r.at.slice(0, 10)}` : ""}`;

/** The commands that start runs or watch; a retired install refuses them. */
const STARTS: ReadonlySet<string> = new Set(["run", "resume", "approve", "reject", "watch"]);
/** The helpers launchd starts as `scf <name> run`; on a retired install they do nothing. */
const HELPERS: ReadonlySet<string> = new Set(["analyst", "governor", "housekeeping", "flaky", "limits", "blockage", "digest", "watchdog"]);

/** What a command of the command line does on a retired install: refused, skipped (a helper), or nothing special. */
export function retiredCommand(home: string, cmd: string | undefined, arg: string | undefined): { refuse: string } | { skip: string } | undefined {
  const starts = STARTS.has(cmd ?? "");
  if (!starts && !(arg === "run" && HELPERS.has(cmd ?? ""))) return undefined;
  const r = retiredState(home);
  if (!r) return undefined;
  if (starts) return { refuse: `this install is ${retiredText(r)}: nothing starts here. \`scf admin activate\` is the way back.` };
  return { skip: `this install is ${retiredText(r)}: the helper does nothing` };
}

/** `at`: when the work moved. The keep time counts from `now`, the day this install is told. */
export function retireInstall(home: string, o: { movedTo: string; at: Date; keepDays: number; now?: Date }): Retired {
  const r: Retired = { at: o.at.toISOString(), movedTo: installName(o.movedTo), keepUntil: new Date((o.now ?? new Date()).getTime() + o.keepDays * 86_400_000).toISOString() };
  save(home, RETIRED_FILE, { version: 1, ...r });
  rmSync(join(home, OTHER_INSTALL_FILE), { recursive: true, force: true });
  return r;
}

/** The way back. Comments the other install wrote up to now say nothing; later ones stop the watchers again. */
export function activateInstall(home: string, now = new Date()): boolean {
  if (!isRetired(home)) return false;
  const record = ensureInstall(home);
  if (record) save(home, INSTALL_FILE, { ...record, quietBefore: now.toISOString() });
  rmSync(join(home, RETIRED_FILE), { recursive: true, force: true });
  return true;
}

export const isOtherInstallPaused = (home: string): boolean => there(home, OTHER_INSTALL_FILE);

export function otherInstall(home: string): OtherInstall | undefined {
  if (!isOtherInstallPaused(home)) return undefined;
  const d = read(home, OTHER_INSTALL_FILE) ?? {};
  return { at: text(d.at), id: isInstallId(d.id) ? d.id : "", repo: text(d.repo), issue: Number.isSafeInteger(d.issue) ? (d.issue as number) : 0 };
}

export function noteOtherInstall(home: string, seen: OtherInstall): void {
  save(home, OTHER_INSTALL_FILE, { version: 1, ...seen });
}

/** The owner says the other install is stopped: watch again, until it writes something new. */
export function resumeFromOther(home: string, now = new Date()): boolean {
  const seen = otherInstall(home);
  if (!seen) return false;
  const record = ensureInstall(home);
  if (record) {
    const quiet = seen.id ? { ...record.quiet, [seen.id]: now.toISOString() } : record.quiet;
    save(home, INSTALL_FILE, seen.id ? { ...record, quiet } : { ...record, quietBefore: now.toISOString() });
  }
  rmSync(join(home, OTHER_INSTALL_FILE), { recursive: true, force: true });
  return true;
}

export function parseHandover(v: unknown): Handover | undefined {
  const d = v as Partial<Record<keyof Handover, unknown>> | null | undefined;
  if (!d || d.version !== 1 || d.kind !== HANDOVER_KIND || !isInstallId(d.from) || !isInstallId(d.to)) return undefined;
  const at = text(d.at);
  if (Number.isNaN(Date.parse(at))) return undefined;
  return { version: 1, kind: HANDOVER_KIND, from: d.from, to: d.to, name: installName(d.name), at: new Date(at).toISOString() };
}

export const readHandover = (home: string): Handover | undefined => parseHandover(read(home, HANDOVER_FILE));

/**
 * The import is confirmed: this install takes over. What the old one wrote until now says nothing, and the file that
 * tells the old computer to retire is written. Undefined when the bundle did not name its install.
 */
export function takeOver(home: string, now = new Date(), name = hostname()): Handover | undefined {
  const record = readInstall(home);
  if (!record?.from) return undefined;
  const at = now.toISOString();
  save(home, INSTALL_FILE, { ...record, quiet: { ...record.quiet, [record.from.id]: at } });
  const handover: Handover = { version: 1, kind: HANDOVER_KIND, from: record.from.id, to: record.id, name: installName(name), at };
  save(home, HANDOVER_FILE, handover);
  return handover;
}

import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { procTable } from "./proc-read.js";

/** A process as `ps` shows it. `start` (the start time) tells a process from a later one that got the same pid. */
export interface ProcRow {
  pid: number;
  ppid: number;
  start: string;
}

const START = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{1,2}:\d{2}:\d{2} \d{4}$/;
const PS_ARGS = ["-A", "-o", "pid=,ppid=,lstart="];

/** `ps -A -o pid=,ppid=,lstart=` → rows. Lines that do not fit are skipped. The start has its blanks collapsed (Linux pads the day). */
export function parsePs(text: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S.*)(?<!\s)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const start = m[3]!.replace(/\s+/g, " ");
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || !START.test(start)) continue;
    rows.push({ pid, ppid, start });
  }
  return rows;
}

export const psPath = () => process.env.FACTORY_TEST_SLOT_PS || "ps";
export const psEnv = () => ({ ...process.env, LC_ALL: "C" });

/** Folder in a run folder where each running step process leaves an empty file named by its pid (all runs of a server share one pid). */
export const STEP_PIDS_DIR = "step-pids";

/**
 * Marks a step process of a run: `<run folder>/step-pids/<pid>`. The run folder is the one above `logs/` that holds `logFile`;
 * any other log file gets no mark. Best effort, never throws. Returns the function that removes the mark.
 */
export function markStep(logFile: string, pid: number): () => void {
  const logs = dirname(logFile);
  if (basename(logs) !== "logs") return () => {};
  const dir = join(dirname(logs), STEP_PIDS_DIR);
  const file = join(dir, String(pid));
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, "");
  } catch {
    return () => {};
  }
  return () => {
    try {
      rmSync(file, { force: true });
    } catch {
      // left behind: the reader checks the mark against the process table
    }
  };
}

/** Every process now; undefined when ps fails. Blocks: use it only when a step is being stopped. */
export function processTable(timeoutMs = 5000): ProcRow[] | undefined {
  try {
    const out = execFileSync(psPath(), PS_ARGS, { env: psEnv(), timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return parsePs(out);
  } catch {
    return linuxFallback();
  }
}

/** Where `ps` is missing or fails on Linux, /proc tells the same (the rows carry the same start text). Elsewhere: nothing. */
const linuxFallback = (): DetailRow[] | undefined => (process.platform === "linux" && !process.env.FACTORY_TEST_SLOT_PS ? procTable() : undefined);

export function processTableAsync(timeoutMs = 5000): Promise<ProcRow[] | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(psPath(), PS_ARGS, { env: psEnv(), timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" }, (err, stdout) => {
        resolve(err ? linuxFallback() : parsePs(stdout));
      });
    } catch {
      resolve(linuxFallback());
    }
  });
}

/** Every descendant of `root` (not root itself), breadth first. */
export function descendants<R extends { pid: number; ppid: number }>(rows: R[], root: number): R[] {
  const kids = new Map<number, R[]>();
  for (const r of rows) {
    const l = kids.get(r.ppid);
    if (l) l.push(r);
    else kids.set(r.ppid, [r]);
  }
  const seen = new Set<number>([root]);
  const out: R[] = [];
  const queue = [root];
  while (queue.length) {
    for (const k of kids.get(queue.shift()!) ?? []) {
      if (seen.has(k.pid)) continue;
      seen.add(k.pid);
      out.push(k);
      queue.push(k.pid);
    }
  }
  return out;
}

const never = (pid: number) => pid <= 1 || pid === process.pid;

/** Signals each row whose pid still has the same start time in `table` (read now when omitted). Never pid ≤ 1 or this process. Returns how many. */
export function signalRows(rows: ProcRow[], sig: NodeJS.Signals, table?: ProcRow[]): number {
  if (!rows.length) return 0;
  const now = table ?? processTable(2000);
  if (!now) return 0; // better to miss a process than to hit another one
  const starts = new Map(now.map((r) => [r.pid, r.start]));
  let n = 0;
  for (const r of rows) {
    if (never(r.pid) || starts.get(r.pid) !== r.start) continue;
    try {
      process.kill(r.pid, sig);
      n++;
    } catch {
      // already gone
    }
  }
  return n;
}

/** True when any of the processes answers signal 0. */
export function anyPidAlive(rows: ProcRow[]): boolean {
  for (const r of rows) {
    if (never(r.pid)) continue;
    try {
      process.kill(r.pid, 0);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EPERM") return true;
    }
  }
  return false;
}

/** One `pid ppid start` line per row; parsePs reads it back. */
export function formatRows(rows: ProcRow[]): string {
  return rows.map((r) => `${r.pid} ${r.ppid} ${r.start}\n`).join("");
}

export interface TrackerOptions {
  /** How often the descendants are noted (default 10 s). */
  everyMs?: number;
  /** Blocking table read, used when the step is stopped. */
  table?: () => ProcRow[] | undefined;
  tableAsync?: () => Promise<ProcRow[] | undefined>;
  /** Rows known from before. */
  remembered?: ProcRow[];
}

const key = (r: ProcRow) => `${r.pid} ${r.start}`;

/**
 * Remembers the descendants of a process while it runs, so those that left its process group
 * (or lost their parent) can still be stopped. A row counts only while its pid has the same start time.
 */
export class ProcessTracker {
  private known = new Map<string, ProcRow>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private polling = false;
  private rootStart: string | undefined;
  private rootGone = false;
  private readonly every: number;
  private readonly table: () => ProcRow[] | undefined;
  private readonly tableAsync: () => Promise<ProcRow[] | undefined>;

  constructor(
    private readonly root: number,
    o: TrackerOptions = {},
  ) {
    this.every = o.everyMs ?? 10_000;
    this.table = o.table ?? (() => processTable(2000));
    this.tableAsync = o.tableAsync ?? (() => processTableAsync());
    for (const r of o.remembered ?? []) this.known.set(key(r), { ...r });
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.poll(), this.every);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One look at the process table. Skipped while another runs or after stop(). */
  async poll(): Promise<void> {
    if (this.stopped || this.polling) return;
    this.polling = true;
    try {
      const t = await this.tableAsync();
      if (t && !this.stopped) this.fold(t);
    } catch {
      // keep what is known
    } finally {
      this.polling = false;
    }
  }

  /**
   * The processes to stop besides the group. Call it before the group is signalled.
   * When the table cannot be read, the rows remembered so far are returned unchecked:
   * the caller must validate them against a fresh table before it signals them.
   */
  toStop(): ProcRow[] {
    const t = this.table();
    if (t) this.fold(t);
    return this.remembered();
  }

  remembered(): ProcRow[] {
    return [...this.known.values()].map((r) => ({ ...r }));
  }

  private fold(table: ProcRow[]): void {
    const now = new Map(table.map((r) => [key(r), r]));
    // the root counts only while it is the same process (its pid may be reused after it ended)
    const rootRow = table.find((r) => r.pid === this.root);
    if (!rootRow) this.rootGone = true;
    else if (this.rootStart === undefined) this.rootStart = rootRow.start;
    else if (rootRow.start !== this.rootStart) this.rootGone = true;
    const next = new Map<string, ProcRow>();
    for (const k of this.known.keys()) {
      const cur = now.get(k);
      if (cur && cur.pid !== this.root) next.set(k, cur);
    }
    const roots = [...next.values()].map((r) => r.pid);
    if (!this.rootGone) roots.push(this.root);
    for (const root of roots) {
      for (const d of descendants(table, root)) if (d.pid !== this.root) next.set(key(d), d);
    }
    this.known = next;
  }
}

// What the tests left behind (tools/test-slot with FACTORY_TEST_SLOT_TRACK_FILE, #994).

/** A process with its group and command line. */
export interface DetailRow extends ProcRow {
  pgid: number;
  command: string;
}

const MAX_PS = 64 * 1024 * 1024;

/** `ps -A -o pid=,ppid=,pgid=,lstart=,command=` → rows. Lines that do not fit are skipped. */
export function parsePsDetails(text: string): DetailRow[] {
  const rows: DetailRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)(?:\s+(\S.*)(?<!\s))?\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const pgid = Number(m[3]);
    const start = m[4]!.replace(/\s+/g, " ");
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgid) || !START.test(start)) continue;
    rows.push({ pid, ppid, pgid, start, command: m[5] ?? "" });
  }
  return rows;
}

const psText = (args: string[], timeoutMs: number): Promise<string | undefined> =>
  new Promise((resolve) => {
    try {
      execFile(psPath(), args, { env: psEnv(), timeout: timeoutMs, maxBuffer: MAX_PS, encoding: "utf8" }, (err, stdout) => resolve(err ? undefined : stdout));
    } catch {
      resolve(undefined);
    }
  });

/** Every process now with its group and command; undefined when ps fails. */
export async function processDetailsAsync(timeoutMs = 2000): Promise<DetailRow[] | undefined> {
  const out = await psText(["-ww", "-A", "-o", "pid=,ppid=,pgid=,lstart=,command="], timeoutMs);
  return out === undefined ? linuxFallback() : parsePsDetails(out);
}

/**
 * The pids whose environment may carry the command's mark: started no earlier than the command and not known as its own
 * already. Reading every environment of a busy machine takes seconds; these are few.
 */
export function markCandidates(table: DetailRow[], known: ProcRow[], since: number, self: number): number[] {
  const seen = new Set(known.map((r) => r.pid));
  return table.filter((r) => r.pid > 1 && r.pid !== self && r.ppid !== self && !seen.has(r.pid) && Date.parse(r.start) >= since - 1000).map((r) => r.pid);
}

/**
 * Which of `pids` hold `<name>=1` in their environment. A process inherits it from the test command, also when it left the
 * command's group and lost its parent before anyone saw it. Linux reads /proc; elsewhere `ps -E`, which on macOS does not
 * show the environment of the programs of the system itself. Undefined when the environments cannot be read.
 */
export async function taggedPidsAsync(name: string, pids: number[], timeoutMs = 2000): Promise<Set<number> | undefined> {
  const found = new Set<number>();
  if (!pids.length) return found;
  if (process.platform === "linux") {
    await Promise.all(
      pids.map(async (pid) => {
        try {
          if ((await readFile(`/proc/${pid}/environ`, "utf8")).split("\0").includes(`${name}=1`)) found.add(pid);
        } catch {
          // gone, or another user's process
        }
      }),
    );
    return found;
  }
  // this process is in the list so that ps finds at least one: it fails when all the others are gone
  const out = await psText(["-wwE", "-o", "pid=,command=", "-p", [process.pid, ...pids].join(",")], timeoutMs);
  if (out === undefined) return undefined;
  const has = new RegExp(`\\s${name}=1(?:\\s|$)`);
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s/.exec(line);
    if (m && has.test(line)) found.add(Number(m[1]));
  }
  return found;
}

/** The main classes of the build daemons that serve any build of the machine. */
const DAEMON_CLASSES = new Set([
  "org.gradle.launcher.daemon.bootstrap.GradleDaemon",
  "org.jetbrains.kotlin.daemon.KotlinCompileDaemon",
  "org.mvndaemon.mvnd.daemon.Server",
]);
/** The daemon class names as they appear in a command line: a whole word, after a blank, `=`, `:` or `,` and before a blank or the end. */
const DAEMON_PATTERNS = [...DAEMON_CLASSES].map((c) => new RegExp(`(?:^|[\\s=:,])${c.replace(/\./g, "\\.")}(?=\\s|$)`));

/**
 * True for a `java` command line that names a build daemon's main class as a word anywhere in it. `ps` joins the arguments, so
 * blanks in a class path or a property value cannot be told from the separators between them. When in doubt the process counts
 * as a daemon: it is kept and named in the log, never stopped. A name that only shows inside another word does not count.
 */
export function isSharedDaemon(command: string): boolean {
  if (!/^(?:java|\/(?:(?! -).)*?\/java)\s/.test(command)) return false;
  return DAEMON_PATTERNS.some((p) => p.test(command));
}

/** The names that may be kept in the run's record and its evidence. */
export const PROGRAM_NAME = /^[A-Za-z0-9._+-]{1,64}$/;

/** The name of the program of a command line, without its path and arguments; "unknown" when it is not a plain name. */
export function programOf(command: string): string {
  const name = basename(command.trim().split(/\s+/)[0] ?? "");
  return PROGRAM_NAME.test(name) ? name : "unknown";
}

/** "40 s", "3 min", "2 h 5 min". */
export function ageText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/** A command line for one line of the step log: no control or line-break characters, at most 160 characters. */
export const shownCommand = (command: string): string => command.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 160);

export function leftoverLine(r: DetailRow, now: number): string {
  const started = Date.parse(r.start);
  const age = Number.isFinite(started) ? `running ${ageText(now - started)}` : "age unknown";
  return `test-slot: stopped a process the tests left behind: ${shownCommand(r.command)} (${age})`;
}

export interface LeftBehindOptions {
  /** The descendants the tracker noted. */
  remembered: ProcRow[];
  /** The process group (and pid) of the test command. */
  group: number;
  /** When the command started (ms): an older member of a group with that number is not the command's. */
  groupSince: number;
  /** The pids that carry the command's mark (see taggedPidsAsync). */
  tagged?: Set<number>;
  /** This process. */
  self: number;
}

/**
 * The processes of the test command that are still there: the remembered ones, the members of its group, the marked ones and
 * their descendants. Never pid ≤ 1, `self` or the command itself. `keep` holds the shared build daemons and what runs under
 * one: it may work for another run's build at this moment, so it cannot be stopped safely.
 */
export function leftBehind(table: DetailRow[], o: LeftBehindOptions): { stop: DetailRow[]; keep: DetailRow[] } {
  const known = new Set(o.remembered.map(key));
  const byPid = new Map(table.map((r) => [r.pid, r]));
  const mine = (r: DetailRow) => r.pid > 1 && r.pid !== o.self && r.pid !== o.group && !/<defunct>/.test(r.command);
  const picked = new Map<number, DetailRow>();
  for (const r of table) {
    // `ps` gives whole seconds
    const inGroup = r.pgid === o.group && Date.parse(r.start) >= o.groupSince - 1000;
    if (mine(r) && (known.has(key(r)) || inGroup || o.tagged?.has(r.pid))) picked.set(r.pid, r);
  }
  for (const root of [...picked.keys()]) {
    for (const d of descendants(table, root) as DetailRow[]) if (mine(d)) picked.set(d.pid, d);
  }
  const underDaemon = (r: DetailRow) => {
    const seen = new Set<number>();
    for (let c: DetailRow | undefined = r; c && c.pid > 1 && c.pid !== o.self && !seen.has(c.pid); c = byPid.get(c.ppid)) {
      if (isSharedDaemon(c.command)) return true;
      seen.add(c.pid);
    }
    return false;
  };
  const all = [...picked.values()];
  return { stop: all.filter((r) => !underDaemon(r)), keep: all.filter(underDaemon) };
}

export interface StopDeps {
  table: () => Promise<ProcRow[] | undefined>;
  /** The time between SIGTERM and SIGKILL (default 5 s). */
  graceMs?: number;
  sleep?: (ms: number) => Promise<void>;
  signal?: (rows: ProcRow[], sig: NodeJS.Signals, table: ProcRow[]) => unknown;
  alive?: (rows: ProcRow[]) => boolean;
}

export interface StopResult<R> {
  /** Confirmed gone. */
  stopped: R[];
  /** Still running after SIGKILL. */
  stubborn: R[];
  /** Could not be checked: the process table was not there. */
  unresolved: R[];
  /** False when a process table could not be read. */
  checked: boolean;
}

/**
 * SIGTERM (and SIGCONT), then SIGKILL after the grace time. A process gets a signal only when a table read just before it
 * shows the same pid with the same start time. A row that is no longer there at the first look ended by itself.
 */
export async function stopLeftovers<R extends ProcRow>(rows: R[], d: StopDeps): Promise<StopResult<R>> {
  const wait = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const signal = d.signal ?? signalRows;
  const alive = d.alive ?? anyPidAlive;
  const sameIn = (list: R[], t: ProcRow[]) => {
    const now = new Set(t.map(key));
    return list.filter((r) => now.has(key(r)));
  };
  const waitFor = async (list: R[], ms: number) => {
    for (let waited = 0; waited < ms && alive(list); waited += 100) await wait(100);
  };
  const result = (all: R[], stubborn: R[], unresolved: R[], checked: boolean): StopResult<R> => {
    const left = new Set<ProcRow>([...stubborn, ...unresolved]);
    return { stopped: all.filter((r) => !left.has(r)), stubborn, unresolved, checked };
  };

  const first = await d.table();
  if (!first) return { stopped: [], stubborn: [], unresolved: rows, checked: false };
  const same = sameIn(rows.filter((r) => !never(r.pid)), first);
  signal(same, "SIGTERM", first);
  signal(same, "SIGCONT", first); // a stopped process would never see the SIGTERM
  await waitFor(same, d.graceMs ?? 5000);
  if (!alive(same)) return result(same, [], [], true);
  const second = await d.table();
  if (!second) return result(same, [], same.filter((r) => alive([r])), false);
  const still = sameIn(same, second);
  signal(still, "SIGKILL", second);
  await waitFor(still, 1000);
  if (!alive(still)) return result(same, [], [], true);
  const last = await d.table();
  if (!last) return result(same, [], still.filter((r) => alive([r])), false);
  return result(same, sameIn(still, last).filter((r) => alive([r])), [], true);
}

// What test runs changed on this computer (tools/home-watch.mjs writes <run-dir>/home-changes.json). Here the engine closes a
// check that a killed step left open, and keeps per repository how many runs in a row had such changes: three give the admin
// one item. The run folder is written by repository code, so everything read from it is checked.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { isLocalRepoName } from "./auth/local-name.js";
import { readPlainFile } from "./engine/os-sandbox.js";
import type { RunSummary } from "./engine/state.js";
import { factoryHome } from "./flow/load.js";
import { withDataFileLock, writeAtomic } from "./skills/update-schedule.js";

export const HOME_REPORT_FILE = "home-changes.json";
const BEFORE_FILE = "home-before.json";
const LEDGER_FILE = "home-watch.json";
const LOCK_NAME = "home-watch.lock";
const MAX_REPORT = 64 * 1024;
const MAX_BEFORE = 64 * 1024 * 1024;
const MAX_LEDGER = 32 * 1024 * 1024;
const MAX_CHANGES = 50;
const MAX_RUNS = 200;
const RUNS_WITH_CHANGES = 20;
/** So many runs in a row with changes give the admin an item. */
export const STREAK = 3;
export const NOT_FINISHED_LINE = "home-watch: not checked — the step ended before the check could finish";

const cleanName = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?").slice(0, 200);
const Name = z.string().max(1000).transform(cleanName);
const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const ChangeSchema = z.union([
  z.strictObject({ kind: z.literal("keychain"), service: Name, account: Name, count: Count }),
  z.strictObject({ kind: z.enum(["home", "preferences"]), change: z.enum(["new", "changed"]), path: Name, background: z.boolean().optional() }),
]);
export type HomeChange = z.infer<typeof ChangeSchema>;

const ReportSchema = z.strictObject({
  version: z.literal(1),
  at: z.string().max(40),
  checks: Count,
  incomplete: Count,
  keychain: z.enum(["checked", "skipped", "failed"]),
  home: z.enum(["checked", "failed"]),
  changes: z.array(ChangeSchema).max(MAX_CHANGES),
  more: Count,
});
export type HomeReport = z.infer<typeof ReportSchema>;

const isFile = (path: string, max: number) => {
  try {
    const st = lstatSync(path);
    return st.isFile() && st.size <= max;
  } catch {
    return false;
  }
};

/** The report of a run; undefined without a plain, valid file of at most 64 KB. */
export function readHomeChanges(runDir: string): HomeReport | undefined {
  const path = join(runDir, HOME_REPORT_FILE);
  if (!isFile(path, MAX_REPORT)) return undefined;
  try {
    return ReportSchema.parse(JSON.parse(readPlainFile(path, MAX_REPORT)));
  } catch {
    return undefined;
  }
}

/** Is there a snapshot that no running shell will compare any more? */
function leftOpen(runDir: string): boolean {
  const path = join(runDir, BEFORE_FILE);
  try {
    lstatSync(path);
  } catch {
    return false;
  }
  let owner: unknown;
  try {
    if (isFile(path, MAX_BEFORE)) owner = (JSON.parse(readFileSync(path, "utf8")) as { owner?: unknown })?.owner;
  } catch {
    /* a broken file has no owner */
  }
  // pid 1 is the shell of a container, which is gone with it; a pid we may not signal is not our shell
  if (typeof owner !== "number" || !Number.isInteger(owner) || owner <= 1) return true;
  try {
    process.kill(owner, 0);
    return false;
  } catch {
    return true;
  }
}

const withIncomplete = (prev: HomeReport | undefined, now: Date): HomeReport => ({
  version: 1,
  at: now.toISOString(),
  checks: (prev?.checks ?? 0) + 1,
  incomplete: (prev?.incomplete ?? 0) + 1,
  keychain: prev?.keychain ?? "skipped",
  home: prev?.home ?? "failed",
  changes: prev?.changes ?? [],
  more: prev?.more ?? 0,
});

/**
 * After a shell step: a snapshot whose shell is gone (cancelled, timed out) counts as an incomplete check. Returns the line
 * for the step's log, or undefined. Nothing is compared: nothing more runs against the home folder after a kill. Never throws.
 */
export function closeHomeWatch(runDir: string, now = new Date()): string | undefined {
  try {
    if (!leftOpen(runDir)) return undefined;
    try {
      writeAtomic(join(runDir, HOME_REPORT_FILE), `${JSON.stringify(withIncomplete(readHomeChanges(runDir), now))}\n`);
    } finally {
      rmSync(join(runDir, BEFORE_FILE), { force: true, recursive: true });
    }
    return NOT_FINISHED_LINE;
  } catch {
    return undefined;
  }
}

/** The name a repository's runs are counted under; undefined for a run that is not counted. */
export function repoIdentity(run: Pick<RunSummary, "vars" | "repo" | "localTest">): string | undefined {
  if (run.localTest) return undefined;
  const name = run.vars?.github_repo;
  if (name && name !== "owner/repo" && (isLocalRepoName(name) || (name.length <= 200 && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)))) return name;
  if (!run.repo) return undefined;
  const path = resolve(run.repo);
  return `folder:${cleanName(basename(path)).slice(0, 60)}-${createHash("sha256").update(path).digest("hex").slice(0, 8)}`;
}

const RecordSchema = z.object({ runId: z.string().max(200), result: z.enum(["changed", "clean"]), changes: z.array(ChangeSchema).max(MAX_CHANGES).optional() });
const RepoLedgerSchema = z.object({ repo: z.string().max(300), since: z.string().max(40).optional(), runs: z.array(RecordSchema).max(MAX_RUNS) });
export type RepoLedger = z.infer<typeof RepoLedgerSchema>;

const counted = (c: HomeChange) => c.kind === "keychain" || !c.background;

function resultOf(r: HomeReport): "changed" | "clean" | undefined {
  if (r.changes.some(counted)) return "changed";
  return r.checks > 0 && r.incomplete === 0 && r.home === "checked" && r.keychain !== "failed" ? "clean" : undefined;
}

/** How many runs at the end of the list had changes. */
function streakOf(runs: RepoLedger["runs"]): number {
  let n = 0;
  while (n < runs.length && runs[runs.length - 1 - n]!.result === "changed") n++;
  return n;
}

/**
 * A repository's list with the latest report of one run. There is one record per run, in the order the runs were first
 * recorded: a run that settles again is updated in place, and one that once had changes stays "changed".
 */
export function nextHomeLedger(prev: RepoLedger | undefined, repo: string, runId: string, report: HomeReport, now: Date): RepoLedger | undefined {
  const result = resultOf(report);
  const at = prev?.runs.findIndex((r) => r.runId === runId) ?? -1;
  if (!result || (at >= 0 && prev!.runs[at]!.result === "changed" && result === "clean")) return prev;
  const record = { runId, result, ...(result === "changed" ? { changes: report.changes } : {}) };
  const all = [...(prev?.runs ?? [])];
  if (at >= 0) all[at] = record;
  else all.push(record);
  const runs = all.slice(-MAX_RUNS).map((r, i, list) => (i < list.length - RUNS_WITH_CHANGES ? { runId: r.runId, result: r.result } : r));
  const since = streakOf(runs) >= STREAK ? (prev?.since ?? now.toISOString()) : undefined;
  return { repo, ...(since ? { since } : {}), runs };
}

const dataHome = () => process.env.FACTORY_HOME ?? factoryHome();

/** The state file by repository (lower case). A missing or broken file, and a broken entry, read as nothing. */
function readLedger(file: string): Record<string, RepoLedger> {
  const out: Record<string, RepoLedger> = Object.create(null);
  try {
    if (!isFile(file, MAX_LEDGER)) return out;
    const raw = JSON.parse(readFileSync(file, "utf8")) as { repos?: Record<string, unknown> };
    for (const [key, value] of Object.entries(raw?.repos ?? {})) {
      const entry = RepoLedgerSchema.safeParse(value);
      if (entry.success) out[key] = entry.data;
    }
  } catch {
    /* start again */
  }
  return out;
}

/**
 * Called at every end of a start of a run (also a waiting or stopped one). The server and the command line write the same
 * file, so it is changed under a lock. A problem is one log line. Never throws.
 */
export function recordHomeChanges(run: Pick<RunSummary, "runId" | "runDir" | "vars" | "repo" | "localTest">, o: { home?: string; now?: Date; log?: (line: string) => void } = {}): void {
  try {
    const now = o.now ?? new Date();
    let report = readHomeChanges(run.runDir);
    // a check left open (the engine stopped in the middle) counts here only: the run's evidence may already name the file
    if (leftOpen(run.runDir)) report = withIncomplete(report, now);
    const repo = report && repoIdentity(run);
    if (!report || !repo) return;
    const home = o.home ?? dataHome();
    const file = join(home, LEDGER_FILE);
    withDataFileLock(home, LOCK_NAME, 5000, () => {
      const repos = readLedger(file);
      const key = repo.toLowerCase();
      const next = nextHomeLedger(repos[key], repo, run.runId, report, now);
      if (!next || next === repos[key]) return;
      repos[key] = next;
      writeAtomic(file, `${JSON.stringify({ version: 1, repos })}\n`);
    });
  } catch (e) {
    const code = (e as { code?: unknown } | undefined)?.code;
    try {
      o.log?.(`! the home folder changes of this run could not be recorded (${typeof code === "string" ? code : "error"})`);
    } catch {
      /* nothing more to do */
    }
  }
}

export interface HomeNotice {
  key: string;
  repo: string;
  since: string;
  /** Runs in a row with changes. */
  runs: number;
  /** What the runs of the streak changed: counted changes first, newest run first. */
  changes: HomeChange[];
  lastRunId: string;
}

const changeId = (c: HomeChange) => (c.kind === "keychain" ? JSON.stringify([c.kind, c.service, c.account]) : JSON.stringify([c.kind, c.path]));

/** The repositories whose last runs (three or more in a row) changed this computer. */
export function homeNotices(file = join(dataHome(), LEDGER_FILE)): HomeNotice[] {
  const out: HomeNotice[] = [];
  for (const [key, entry] of Object.entries(readLedger(file))) {
    const runs = streakOf(entry.runs);
    if (!entry.since || runs < STREAK) continue;
    const seen = new Map<string, HomeChange>();
    for (const r of entry.runs.slice(-runs).reverse()) {
      for (const c of r.changes ?? []) if (!seen.has(changeId(c))) seen.set(changeId(c), c);
    }
    const all = [...seen.values()];
    out.push({ key: `home-changes|${key}`, repo: entry.repo, since: entry.since, runs, changes: [...all.filter(counted), ...all.filter((c) => !counted(c))], lastRunId: entry.runs.at(-1)!.runId });
  }
  return out;
}

const cut = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** One change as a line of the page. */
export function homeChangeLine(c: HomeChange): string {
  if (c.kind === "keychain") return `new Keychain item: service "${c.service}", account "${c.account}"`;
  return `${c.change}: ${c.path}`;
}

const shortChange = (c: HomeChange) => (c.kind === "keychain" ? `Keychain item ${c.service}${c.account ? ` (${c.account})` : ""}` : c.path);

/** The title of the item: short enough to survive a grouped notice, which shows 60 characters of it. */
export function homeChangeTitle(n: Pick<HomeNotice, "repo" | "changes">): string {
  const first = n.changes[0];
  return first ? `${cut(n.repo, 28)}: ${cut(shortChange(first), 28)}` : cut(n.repo, 58);
}

/** The sentence of the notice. Each part is bounded, so the first change stays in a notice of 300 characters. */
export function homeChangeSummary(n: Pick<HomeNotice, "repo" | "changes" | "runs">): string {
  const [first, second, ...rest] = n.changes;
  const what = [first && cut(shortChange(first), 60), second && cut(shortChange(second), 40)].filter(Boolean).join(", ");
  return `${cut(n.repo, 40)}: tests changed ${what || "this computer"}${rest.length ? ` and ${rest.length} more` : ""}, ${n.runs} runs in a row`;
}

/** Where tools/home-watch.mjs looks. The account's real home folder, not $HOME: a sandbox replaces that one. */
export function homeWatchEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  let home = env.SCF_WATCH_HOME;
  if (!home) {
    try {
      home = userInfo().homedir;
    } catch {
      home = undefined; // an account without an entry: the check says that it was not made
    }
  }
  return { ...(home ? { FACTORY_WATCH_HOME: home } : {}), FACTORY_WATCH_SECURITY: env.SCF_SECURITY_BIN || "/usr/bin/security" };
}

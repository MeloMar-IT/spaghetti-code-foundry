import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanLine } from "../errors.js";
import { factoryHome } from "../flow/load.js";
import { appendCapped, type LogLookup } from "./guard.js";
import { countRepair, repairStateFile } from "./repair-state.js";
import { isRepairClass, isRepairName, REPAIRS, type RepairClass, type RepairName } from "./repairs.js";

/**
 * One line for every automatic repair (what, where, the result), in monitor-repairs.jsonl. The daily digest lists them.
 * Writing never throws: a repair never fails because of its log line.
 */

export type RepairResult = "done" | "failed";

export interface RepairInput {
  repair: RepairName;
  what: string;
  where: string;
  result: RepairResult;
  /** Names one occurrence of the repair. Only a hash of it is stored. */
  key: string;
  /** Names the thing being repaired, the same for every occurrence. Only a hash of it is stored. */
  subject?: string;
}

export interface RepairEntry extends RepairInput {
  at: string;
  class: RepairClass;
  /** Set when the repair state could not take this occurrence: the monitor counts it at its next check. */
  uncounted?: true;
}

export interface RepairOptions {
  now?: Date;
  file?: string;
  maxBytes?: number;
  /** Called with a short text when the line could not be written (never throws). */
  onError?: (msg: string) => void;
}

/** Each of the two files stays within this many bytes. */
export const MAX_REPAIR_BYTES = 256 * 1024;
const MAX_REMEMBERED = 500;

export const repairFile = (): string => join(process.env.FACTORY_HOME ?? factoryHome(), "monitor-repairs.jsonl");
export const olderRepairFile = (file = repairFile()): string => join(dirname(file), "monitor-repairs.1.jsonl");

/** A cache of what this process wrote, so a repeat check skips the file read. The files stay the record: see lookupRepair. */
const written = new Set<string>();
export const resetRepairMemory = (): void => written.clear();

/**
 * Is an entry with this key and result already in either file? A file that cannot be read gives "unknown", not "no",
 * unless the other file has the entry. Read on every call, so a restart, a full cache or a check
 * that repeats (while a budget holds the story) does not give a second line. Once the older file rotates the entry away,
 * the same occurrence can be written again; the cap bounds how far back this goes.
 */
function lookupRepair(file: string, key: string, result: RepairResult): LogLookup {
  let unreadable = false;
  for (const f of [olderRepairFile(file), file]) {
    let text: string;
    try {
      text = readFileSync(f, "utf8");
    } catch (e) {
      // A missing file (or a path under a file) has no entries; any other failure means we cannot tell.
      const code = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined;
      if (code !== "ENOENT" && code !== "ENOTDIR") unreadable = true;
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.includes(`"key":"${key}"`)) continue;
      try {
        const e = JSON.parse(line) as RepairEntry;
        if (e.key === key && e.result === result) return "yes";
      } catch {
        // a broken line is not an entry
      }
    }
  }
  return unreadable ? "unknown" : "no";
}

/** The hash of a repair subject, as the repair log and the repair state store it. */
export const subjectHash = (s: string): string => hash(s);
const hash = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** True when this occurrence is in the log now, written earlier or just now. Never throws. */
export function repairRecorded(r: RepairInput, o: RepairOptions = {}): boolean {
  try {
    return lookupRepair(o.file ?? repairFile(), hash(r.key), r.result) === "yes";
  } catch {
    return false;
  }
}

/** Writes one line. False when nothing was written (unknown name, repeated report, a log that cannot be read, or a file that cannot be written). Never throws. */
export function recordRepair(r: RepairInput, o: RepairOptions = {}): boolean {
  try {
    if (!isRepairName(r.repair) || (r.result !== "done" && r.result !== "failed")) return false;
    const file = o.file ?? repairFile();
    const key = hash(r.key);
    const seen = `${file}|${key}|${r.result}`;
    if (written.has(seen)) return false;
    const found = lookupRepair(file, key, r.result);
    if (found === "yes") {
      written.add(seen);
      return false;
    }
    if (found === "unknown") {
      // Nothing is written or counted: a line may already be there, and it is written at a later call once the log can be read.
      try {
        o.onError?.("the repair log could not be read: no line is written, so none is repeated");
      } catch {
        // the repair goes on
      }
      return false;
    }
    const entry: RepairEntry = {
      at: (o.now ?? new Date()).toISOString(),
      repair: r.repair,
      class: REPAIRS.find((x) => x.name === r.repair)!.repair,
      what: cleanLine(r.what).slice(0, 200),
      where: cleanLine(r.where).slice(0, 100),
      result: r.result,
      key,
      ...(r.subject ? { subject: hash(r.subject) } : {}),
    };
    // Counted in the repair state first. A line the state could not take is flagged, so the monitor counts it at its next check.
    const counted = entry.subject === undefined
      || countRepair(repairStateFile(dirname(file)), { at: entry.at, repair: entry.repair, what: entry.what, where: entry.where, result: entry.result, subject: entry.subject, key }, o.onError);
    const line: RepairEntry = counted ? entry : { ...entry, uncounted: true };
    const ok = appendCapped(file, JSON.stringify(line) + "\n", {
      older: olderRepairFile(file), lock: join(dirname(file), "monitor-repairs.lock"),
      maxBytes: o.maxBytes ?? MAX_REPAIR_BYTES, label: "the repair log", onError: o.onError,
    });
    if (!ok) return false;
    written.add(seen);
    if (written.size > MAX_REMEMBERED) written.delete(written.values().next().value!);
    return true;
  } catch {
    try {
      o.onError?.("the repair log could not be written (error)");
    } catch {
      // the repair goes on
    }
    return false;
  }
}

function parseEntry(line: string): RepairEntry | undefined {
  try {
    const e = JSON.parse(line) as RepairEntry;
    const ok = typeof e.at === "string" && !Number.isNaN(Date.parse(e.at)) && isRepairName(e.repair) && isRepairClass(e.class)
      && typeof e.what === "string" && typeof e.where === "string" && (e.result === "done" || e.result === "failed") && typeof e.key === "string";
    if (!ok) return undefined;
    // A subject that is not a hash is dropped; the line stays.
    if (e.subject !== undefined && !(typeof e.subject === "string" && /^[0-9a-f]{16}$/.test(e.subject))) delete e.subject;
    return e;
  } catch {
    return undefined;
  }
}

/** The entries since `from` (milliseconds), oldest first. Broken lines are skipped; a file that cannot be read gives nothing. */
export function repairsSince(from: number, o: Pick<RepairOptions, "file"> = {}): RepairEntry[] {
  const file = o.file ?? repairFile();
  const out: RepairEntry[] = [];
  for (const f of [olderRepairFile(file), file]) {
    let text: string;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      const e = parseEntry(line);
      if (e && Date.parse(e.at) >= from) out.push(e);
    }
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export const repairLine = (e: RepairEntry): string => `${e.what} (${e.where}): ${e.result}`;

/** The digest's lines: what the Foundry fixed alone, newest first, all of them. */
export const digestRepairLines = (entries: RepairEntry[]): string[] => entries.filter((e) => e.class === "auto").reverse().map(repairLine);

// ── the entry of each repair ──

const HERE = "this server";

export function retryRepair(r: { runId: string; repo: string; issue: string; step: string; attempt: number; of: number; at: string }, started: boolean): RepairInput {
  return {
    repair: "retry-after-time-limit",
    what: started ? `retry ${r.attempt} of ${r.of} after a time limit in ${r.step} (issue #${r.issue})` : `no retry left after a time limit in ${r.step} (issue #${r.issue})`,
    where: r.repo,
    result: started ? "done" : "failed",
    key: `retry|${r.runId}|${r.attempt}|${r.at}`,
    subject: `retry|${r.repo}|${r.issue}`,
  };
}

/** The detectors were run again because a measure stood still and no detector reported it (blind.ts). `done`: the second run covers it or the measure moved. */
export const rerunDetectorsRepair = (r: { measure: string; at: string }, result: RepairResult): RepairInput => ({
  repair: "rerun-detectors",
  what: result === "done" ? `the monitor ran its detectors again: ${r.measure} is covered or moves again` : `the monitor ran its detectors again: ${r.measure} still stands still and no detector reports it`,
  where: "src/monitor/blind.ts",
  result,
  key: `monitor-blind|${r.measure}|${r.at}`,
  subject: `monitor-blind|${r.measure}`,
});

export const bugStoryMade =(r: { detector: string; repo: string; issue: number }): RepairInput => ({
  repair: "bug-story", what: `bug story #${r.issue} made for ${r.detector}`, where: r.repo, result: "done", key: `bug-story|${r.repo}|${r.issue}`,
});

interface CiStory { repo: string; workflow: number; name: string; issue: number }
const ciSubject = (r: CiStory) => `ci|${r.repo}|${r.workflow}`;

export const ciStoryMade = (r: CiStory): RepairInput => ({
  repair: "ci-bug-story", what: `bug story #${r.issue} made for the red GitHub CI workflow ${r.name}`, where: r.repo, result: "done", key: `ci-story|${r.repo}|${r.issue}`, subject: ciSubject(r),
});

export const ciStoryClosed = (r: CiStory): RepairInput => ({
  repair: "ci-bug-story", what: `bug story #${r.issue} closed: GitHub CI workflow ${r.name} is green again`, where: r.repo, result: "done", key: `ci-green|${r.repo}|${r.issue}`, subject: ciSubject(r),
});

/** The note comes before the title, so the cut of a long line keeps it. */
export const botPrClosed = (r: { repo: string; number: number; title: string; unconfirmed?: boolean }): RepairInput => {
  const repo = r.repo.toLowerCase();
  return {
    repair: "close-bot-pr",
    what: `bot pull request #${r.number} closed${r.unconfirmed ? " (check that its branch was deleted)" : ""}: ${r.title}`,
    where: r.repo,
    result: "done",
    key: `bot-pr|${repo}|${r.number}`,
    subject: `bot-prs|${repo}`,
  };
};

export const bugStoryFixFailed =(r: { detector: string; fingerprint: string; repo?: string; issue: number; count: number; at?: string }): RepairInput => ({
  repair: "bug-story",
  what: `the fix of bug story #${r.issue} for ${r.detector} failed (${r.count} ${r.count === 1 ? "time" : "times"})`,
  where: r.repo ?? HERE,
  result: "failed",
  key: `fix-failed|${r.repo ?? ""}|${r.issue}|${r.fingerprint}|${r.count}|${r.at ?? ""}`,
});

interface Demotion { kind: string; id: string; name: string; detector: string; fingerprint: string; at: string }
const component = (r: Demotion) => `${r.kind === "flows" ? "flow" : "repository"} ${r.name}`;
const demotionKey = (r: Demotion) => `autonomy|${r.kind}|${r.id}|${r.fingerprint}|${r.at}`;

const demotionSubject = (r: Demotion) => `autonomy|${r.kind}|${r.id}`;

export const autonomyLowered = (r: Demotion & { from: string; to: string }): RepairInput => ({
  repair: "lower-autonomy", what: `autonomy of the ${component(r)} lowered from ${r.from} to ${r.to} (finding: ${r.detector})`, where: r.name, result: "done", key: demotionKey(r), subject: demotionSubject(r),
});

export const autonomyRefused = (r: Demotion): RepairInput => ({
  repair: "lower-autonomy", what: `autonomy of the ${component(r)} could not be lowered (finding: ${r.detector})`, where: r.name, result: "failed", key: demotionKey(r), subject: demotionSubject(r),
});

interface ServiceStart { name: string; restarts: number; at: string }
const serviceKey = (r: ServiceStart) => `service|${r.name}|${r.restarts}|${r.at}`;
const serviceSubject = (r: ServiceStart) => `service|${r.name}`;

export const serviceStarted = (r: ServiceStart): RepairInput => ({
  repair: "start-service", what: `managed service ${r.name} started again after it stopped`, where: HERE, result: "done", key: serviceKey(r), subject: serviceSubject(r),
});

export const serviceNotStarted = (r: ServiceStart): RepairInput => ({
  repair: "start-service", what: `managed service ${r.name} could not be started again`, where: HERE, result: "failed", key: serviceKey(r), subject: serviceSubject(r),
});

export function safeRestartRepair(restart: { why: "new_version" | "data_folder" | "settings" | "health"; since: string } | undefined, at: string): RepairInput {
  const why = { new_version: " for a new version", data_folder: " for a moved data folder", settings: " for a changed setting" };
  // a health restart does not wait for all runs: only for push, merge and release steps
  const what = restart?.why === "health"
    ? "server restarted at a safe moment, with no push, merge or release step cut"
    : `server restarted${restart ? why[restart.why] : ""} once no run was active`;
  return { repair: "safe-restart", what, where: HERE, result: "done", key: `restart|${restart?.why ?? ""}|${restart?.since ?? at}` };
}

/** A restart for memory that stayed above its limit; `at` is when the growth was seen. */
export const memoryRestartRepair = (r: { at: string; limitMb: number }): RepairInput => ({
  repair: "memory-restart", what: `server restarted because its memory stayed above ${r.limitMb} MB`, where: HERE, result: "done", key: `memory|${r.at}`,
});

/** A self-update ran failed test files alone and marked these as load-sensitive; `passed`: the tests then counted as passed. */
export const loadSensitiveRetry = (r: { commit: string; files: string[]; at: string }, passed: boolean): RepairInput => ({
  repair: "retry-load-sensitive-test",
  what: `self-update to ${r.commit.slice(0, 7)}: the tests ${passed ? "count as passed" : "still failed"}; passed alone (load-sensitive): ${r.files.join(", ")}`,
  where: HERE,
  result: passed ? "done" : "failed",
  key: `load-test|${r.commit}|${r.at}`,
});

export const wedgedServerRestart = (r: { at: string }, result: RepairResult): RepairInput => ({
  repair: "restart-wedged-server",
  what: result === "done" ? "the watchdog restarted the stalled server" : "the watchdog could not restart the stalled server",
  where: HERE,
  result,
  key: `wedged|${r.at}`,
  subject: "wedged",
});

export const labelCorrected = (r: { repo: string; issue: number; label: string | undefined; runId: string; at: string }, result: RepairResult): RepairInput => ({
  repair: "correct-labels",
  what: `label of #${r.issue} ${result === "done" ? "set" : "could not be set"} to ${r.label ?? "no status label"} to match its newest run`,
  where: r.repo,
  result,
  key: `label|${r.repo}|${r.issue}|${r.runId}|${r.label ?? ""}|${r.at}`,
  subject: `label|${r.repo}|${r.issue}`,
});

/** `dependency` is "#12" or "owner/name#12". One story and dependency is one occurrence. */
export const dependencyCountedDone = (r: { repo: string; issue: number; dependency: string }): RepairInput => ({
  repair: "completed-dependency", what: `dependency ${r.dependency} of #${r.issue} is closed and counted as done`, where: r.repo, result: "done",
  key: `dependency|${r.repo}|${r.issue}|${r.dependency.toLowerCase()}`,
});

/** A dependency that could not be read but was closed when last seen. One story and dependency is one occurrence. */
export const unreadDependencyCountedDone = (r: { repo: string; issue: number; dependency: string; seen: string }): RepairInput => ({
  repair: "unread-dependency", what: `dependency ${r.dependency} of #${r.issue} could not be read; counted as done because it was closed when last seen (${r.seen.slice(0, 10)})`,
  where: r.repo, result: "done", key: `unread-dependency|${r.repo}|${r.issue}|${r.dependency.toLowerCase()}`,
});

/**
 * The entry for a finished step of a hotfix run, or undefined when the step merged nothing and failed nothing:
 * `push_main` that pushed is done; a failed `push_main`, `merge_main` or `red_main` is a merge that could not land.
 */
export function hotfixMergeRepair(r: { hotfix: string | undefined; stepId: string; ok: boolean; output: string; runId: string; visit: number; at: string; vars: Record<string, string> }): RepairInput | undefined {
  if (r.hotfix !== "on") return undefined;
  const pushed = r.stepId === "push_main" && /^PUSHED:/m.test(r.output);
  if (!pushed && !(!r.ok && ["push_main", "merge_main", "red_main"].includes(r.stepId))) return undefined;
  const main = r.vars.main_branch || "main";
  const issue = r.vars.issue ? ` of #${r.vars.issue}` : "";
  return {
    repair: "hotfix-merge",
    what: pushed ? `hotfix${issue} merged into ${main}` : `hotfix${issue} could not be merged into ${main} (step ${r.stepId})`,
    where: r.vars.github_repo || HERE,
    result: pushed ? "done" : "failed",
    key: `hotfix|${r.runId}|${r.stepId}|${r.visit}|${r.at}`,
    subject: `hotfix|${r.vars.github_repo || HERE}|${r.vars.issue || r.runId}`,
  };
}

/**
 * The entry for a `push_feature` step of a run that replaced test values (tools/secret-scan `--fix-tests`), read from the
 * state file it left in the run folder. The rewrite is the repair, so it is logged as done even when the push that follows
 * fails for another reason (the history was changed locally). A push the scan still stops is failed. Only counts are taken
 * from the file. After a stop, a later success is the owner's work: no second line. One key per run: one line per result.
 */
export function testValuesRepair(r: { stepId: string; ok: boolean; output: string; history: { id: string; ok: boolean; output?: string }[]; runDir: string; runId: string; vars: Record<string, string> }): RepairInput | undefined {
  if (r.stepId !== "push_feature") return undefined;
  const stopped = (o: string | undefined) => /^PUSH_SCAN_STOP:/m.test(o ?? "");
  if (r.ok && r.history.some((h) => h.id === r.stepId && !h.ok && stopped(h.output))) return undefined;
  let state: { values?: unknown; files?: unknown };
  try {
    state = JSON.parse(readFileSync(join(r.runDir, "push-scan-fix.json"), "utf8")) as typeof state;
  } catch {
    return undefined;
  }
  const { values, files } = state ?? {};
  if (typeof values !== "number" || typeof files !== "number") return undefined;
  const issue = r.vars.issue ? ` of #${r.vars.issue}` : "";
  const base = { repair: "test-values-faked" as const, where: r.vars.github_repo || HERE, key: `test-values|${r.runId}`, subject: `test-values|${r.runId}` };
  if (r.ok || !stopped(r.output)) {
    const done = `fake values put in ${files} test file(s)${issue} after the push scan blocked it (${values} value(s))`;
    return { ...base, what: r.ok ? done : `${done}; the push did not finish, the run goes on from there`, result: "done" };
  }
  return { ...base, what: `the push${issue} is still blocked by the scan after fake values were put in test files`, result: "failed" };
}

/**
 * The entry for the check after a conflict agent that ended without a result (`check_merge`, `check_merge_back`): a pass
 * (MERGE_CHECKED) is done, a stop with files left (MERGE_LEFT) is failed. The text holds no file names.
 */
export function conflictTreeRepair(r: { stepId: string; ok: boolean; output: string; runId: string; visit: number; at: string; vars: Record<string, string> }): RepairInput | undefined {
  if (r.stepId !== "check_merge" && r.stepId !== "check_merge_back") return undefined;
  const clean = r.ok && /^MERGE_CHECKED:/m.test(r.output);
  const left = !r.ok && /^MERGE_LEFT:/m.test(r.output);
  if (!clean && !left) return undefined;
  const issue = r.vars.issue ? ` (#${r.vars.issue})` : "";
  return {
    repair: clean ? "conflict-tree-clean" : "conflict-tree-left",
    what: clean
      ? `the conflict agent ended without a result; the merge${issue} was clean, is committed and goes to the tests`
      : `the conflict agent ended without a result and conflicts are left${issue}; the run stopped`,
    where: r.vars.github_repo || HERE,
    result: clean ? "done" : "failed",
    key: `conflict-tree|${r.runId}|${r.stepId}|${r.visit}|${r.at}`,
    subject: `conflict-tree|${r.vars.github_repo || HERE}|${r.vars.issue || r.runId}`,
  };
}

/**
 * The entry for a gitflow run that lost the race for develop: a `wait_quiet_develop` that stopped the run is failed; a
 * later `push_develop` that landed the work is done (it prints DEVELOP_LANDED only after such a stop).
 */
export function developLoopRepair(r: { stepId: string; ok: boolean; output: string; runId: string; visit: number; at: string; vars: Record<string, string> }): RepairInput | undefined {
  const stopped = r.stepId === "wait_quiet_develop" && !r.ok && /^DEVELOP_KEPT_MOVING:/m.test(r.output);
  const landed = r.stepId === "push_develop" && r.ok && /^DEVELOP_LANDED:/m.test(r.output);
  if (!stopped && !landed) return undefined;
  const dev = r.vars.develop_branch || "develop";
  const issue = r.vars.issue ? ` (#${r.vars.issue})` : "";
  return {
    repair: "develop-kept-moving",
    what: stopped ? `${dev} kept moving; the work is kept on the feature branch${issue}` : `${dev} is quiet again: the work${issue} landed after it kept moving`,
    where: r.vars.github_repo || HERE,
    result: stopped ? "failed" : "done",
    key: `develop-moving|${r.runId}|${r.stepId}|${r.visit}|${r.at}`,
    subject: `develop-moving|${r.vars.github_repo || HERE}|${r.vars.issue || r.runId}`,
  };
}

/**
 * The entries for a finished `release_gate` step of release-daily: one per `FIX_STORY: <tests|ci> <commit> <#n|-> <made|found|none>` line.
 * The key names the repository, branch, check and commit, so a second run on the same red commit adds no second line.
 */
export function releaseHeldRepairs(r: { stepId: string; output: string; vars: Record<string, string> }): RepairInput[] {
  if (r.stepId !== "release_gate") return [];
  const repo = r.vars.github_repo || HERE;
  const branch = r.vars.develop_branch || "develop";
  const out: RepairInput[] = [];
  for (const m of r.output.matchAll(/^FIX_STORY: (tests|ci) ([0-9a-f]{7,64}) (#\d+|-) (made|found|none)$/gm)) {
    const [, kind, commit, story, how] = m as unknown as [string, "tests" | "ci", string, string, string];
    out.push({
      repair: "release-held",
      what: `release to main held: ${kind === "ci" ? "CI" : "tests"} on ${branch} red at ${commit.slice(0, 7)}; ${how === "none" ? "no fix story" : `fix story ${story}`}`,
      where: repo,
      result: how === "none" ? "failed" : "done",
      key: `release-held|${repo}|${branch}|${kind}|${commit}`,
      subject: `release-held|${repo}|${branch}`,
    });
  }
  return out;
}

// The incident record (<data>/monitor-incidents.json): one entry per serious fault. Pure detection and merge, then the file.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRefinementRun } from "../auth/run-owner.js";
import type { CiRed, CiRun } from "../ci-watch.js";
import { redactText } from "../credentials/redact.js";
import type { RunBrief, RunSummary } from "../engine/state.js";
import { safeSentence } from "../failure.js";
import { factoryHome } from "../flow/load.js";
import { markLost } from "../reliability/record.js";
import type { LiveRed } from "../red-base.js";
import { TEST_TRIES, type UpdateState } from "../self-update-state.js";
import { ownerRepo, when } from "./detectors.js";
import type { Finding } from "./findings.js";
import type { ProductFaultFacts } from "./postmortem.js";
import {
  applyRecovery, cleanGapScan, MAX_RECOVERY_ENTRIES, mergeRecovery, needed, readRecovery, recoveryFile, recoveryOf, type RecoveryEntry,
} from "./incident-recovery.js";
import { cleanFaultFacts, cleanLogin } from "./record-fields.js";
import type { RepairEntry } from "./repair-log.js";

export const INCIDENT_KINDS = ["self-update", "red-branch", "release", "failed-runs", "watchdog-restart", "budget", "restore-drill", "product-fault"] as const;
export type IncidentKind = (typeof INCIDENT_KINDS)[number];
export const FAILED_RUNS_IN_A_ROW = 3;
export const RED_FOR_MS = 3_600_000;
export const MAX_INCIDENTS = 500;
/** Postmortems still waiting for their issue are kept at the limit while there are at most this many (GitHub down, or no target). */
export const MAX_PENDING_POSTMORTEMS = 100;
const awaitsIssue = (r: Incident): boolean => !!r.postmortem && r.postmortem.issue === undefined;
export const MAX_EVIDENCE = 20;
/** The newest successes of each release workflow that are kept: they end the failures read later. */
export const MAX_SUCCESSES = 200;
/** The red conclusions of a GitHub workflow run. */
const RED = ["failure", "timed_out", "startup_failure"];

export interface IncidentEvidence {
  runs?: string[]; workflowRuns?: number[]; times?: string[]; findings?: string[];
  steps?: string[]; targets?: string[]; commit?: string; branch?: string; workflow?: string; trigger?: "rollback" | "tries";
  /** A product fault (#1807): the fault id, its bug story and why it is serious. No fault text is kept here. */
  fault?: string; story?: number; serious?: "urgent" | "back";
}
export interface Incident {
  id: string; kind: IncidentKind; repo?: string; subject: string; key: string; endKey?: string;
  start: string; end?: string;
  /** The newest failure of a failed-runs or release incident: a success after it ends the incident. */
  last?: string;
  seenAt: string; summary: string; evidence: IncidentEvidence;
  /** The written postmortem (postmortem-check.ts). With it, the incident is never written up again. */
  postmortem?: PostmortemRef;
  /** A product fault only (#1921): its facts as they were when the incident ended. The postmortem is written from this copy. */
  faultFacts?: ProductFaultFacts;
  /** A product fault only (#1921): the incident ended, but its facts could not be copied yet. The end is kept (so a later recurrence is a new episode); the copy is retried at each check and the postmortem waits. */
  factsPending?: true;
  /** When writing the postmortem failed last. */
  writeTriedAt?: string;
  /** A red branch only: the start of the red streak each source (`base`, `ci:<workflow>`, `findings`) was last seen with (#1328). */
  streaks?: Record<string, string>;
}
/**
 * Where the search for a product fault's gap stories stopped (#2003). The issue list is newest first. `top`: the newest creation time
 * read so far. `next`: the last page read (the next check reads it again, so the boundary is found). `boundary`: the last issue of
 * that page; without it in the next batch the list moved too much and the search starts again. `head`: the last issue of the newest
 * page when it was read; it tells that the newest page still reaches back when many issues share one time.
 */
export interface GapScan { repo: string; top: string; next: number; boundary: { number: number; created_at: string }; head?: { number: number; created_at: string } }
export interface PostmortemRef {
  /** The file name in the postmortems folder. */
  file: string;
  at: string;
  /** Set once the issue is filed. */
  repo?: string;
  issue?: number;
  url?: string;
  /** An issue may have been made in `repo`: it is searched before anything is made. */
  attempt?: { repo: string; at: string; pages: number; /** The login of the account that made the issue (#1921), in lower case. */ by?: string };
  /** A product fault: where the search for its gap stories goes on at the next check (#2003). */
  gapScan?: GapScan;
  /** When filing the issue was tried last without success. */
  triedAt?: string;
  /** The gaps the incident shows, each with its story (gap-stories.ts). */
  gaps?: GapRef[];
  /** The file and the issue list every gap with its story. */
  gapsListed?: true;
  /** When the work on the gaps failed last. */
  gapsTriedAt?: string;
  /** Since when a run record that the gap stories need is missing (#1973). Older versions leave it out. */
  runsMissingSince?: string;
}
export const GAP_KINDS = ["detector", "chain-test", "retry", "cause-test", "early-signal"] as const;
export type GapKind = (typeof GAP_KINDS)[number];
export interface GapRef {
  kind: GapKind;
  /** The story, when there is one: filed for this gap, or an open one that already covers it. */
  repo?: string;
  issue?: number;
  url?: string;
  /** An open story that was there already covers the gap: no story was filed. */
  covered?: true;
  /** The story has no build label: the owner decides (Your turn). */
  held?: true;
  /** A story may have been made: it is searched for before another is made. */
  attempt?: true;
  /** The login of the account that makes the story (#1921), saved with `attempt`. */
  by?: string;
}
/** How far the runs of one release workflow have been read. */
export interface WorkflowProgress {
  readAt?: string;
  /** The newest run id of the last finished read. */
  seen?: number;
  /** While catching up: the next page, and the newest run id when the catch-up began. */
  page?: number;
  top?: number;
  /** The newest successes: they end the incidents of failures that are read later. */
  ok?: { id: number; at: string }[];
}
export interface IncidentFile {
  version: 1;
  /** Must stay the first array: the data export reads the records of the first array. */
  incidents: Incident[];
  release?: { repo: string; workflows: Record<string, WorkflowProgress> };
  /** Ended incidents up to this time were dropped at the limit: they are not recorded again. */
  droppedBefore?: string;
}
export interface Signal {
  kind: IncidentKind; subject: string; key: string; start: string; repo?: string; summary: string;
  evidence: IncidentEvidence; last?: string; end?: string; endKey?: string;
  /** A red branch only: the start of the red streak of each source that is red now (see Incident.streaks). */
  streaks?: Record<string, string>;
  /** Keeps an open record alive but never makes one. */
  onlyKeep?: true;
  /** A product fault only: the times that show it happened (its newest alert, the newest `back` decision). Not stored. */
  seen?: string[];
}
export interface Recovery { subject: string; key: string; at: string }
/** `presence`: an open record that nothing matches has ended. */
export interface KindResult { kind: IncidentKind; signals: Signal[]; presence?: boolean; recoveries?: Recovery[] }
export interface IncidentInput {
  now: Date; briefs: RunBrief[]; stepOf?: (b: RunBrief) => string | undefined;
  update?: { state: UpdateState; broken: boolean }; findings: Finding[];
  /** Undefined: not known, so no red-branch incident ends. */
  baseReds?: LiveRed[]; ciReds?: CiRed[];
  developBranch?: (repo: string) => string | undefined;
  repairs?: RepairEntry[];
  release?: { repo: string; workflows: { file: string; runs: CiRun[]; ok: { id: number; at: string }[] }[] };
  selfRepo?: string;
  /** The repositories whose error budget is spent (#1134). Undefined: not known, so no budget incident ends. */
  budgets?: BudgetSpent[];
  /** The restore drill of the backups (#1045): `since` and `why` while it fails. Undefined: not known, so no incident ends. */
  drill?: { since?: string; why?: string };
  /** The product faults that have a bug story (#1807). Undefined: not known, so no record ends. */
  productFaults?: ProductFaultInput[];
}
/**
 * One product fault with a bug story. `serious` is why it counts; `end` is set while the check after the release says `gone`;
 * `lastSeen` is the newest alert; `back` is when a check last decided that the fault came back (also without a new alert: a health check).
 */
export interface ProductFaultInput { id: string; repo: string; start: string; story: number; serious?: "urgent" | "back"; end?: string; lastSeen?: string; back?: string }
/** A repository whose error budget is spent: since when (the start of this budget period) and each spent target with its budget, in words. */
export interface BudgetSpent { repo: string; since: string; spent: string[] }

const iso = (ms: number) => new Date(ms).toISOString();
const clean = (t: string) => safeSentence(redactText(t), 100);

// ---- the file

export const incidentsFile = (): string => join(process.env.FACTORY_HOME ?? factoryHome(), "monitor-incidents.json");

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
const isIncident = (v: unknown): v is Incident =>
  isObject(v) && ["id", "subject", "key", "summary"].every((k) => typeof v[k] === "string") && (INCIDENT_KINDS as readonly unknown[]).includes(v.kind)
  && isTime(v.start) && isTime(v.seenAt) && (v.end === undefined || isTime(v.end)) && isObject(v.evidence)
  && (v.last === undefined || isTime(v.last)) && (v.endKey === undefined || typeof v.endKey === "string")
  && (v.repo === undefined || typeof v.repo === "string");

// Persisted values are checked field by field: a damaged part is dropped, the rest of the file is kept.
const int = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) ? v : undefined);
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const strings = (v: unknown, ok: (x: string) => boolean = () => true): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string" && ok(x)).slice(0, MAX_EVIDENCE);
  return out.length ? out : undefined;
};
const numbers = (v: unknown): number[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out = v.flatMap((x): number[] => {
    const n = int(x);
    return n === undefined ? [] : [n];
  }).slice(0, MAX_EVIDENCE);
  return out.length ? out : undefined;
};

/** Keeps the parts of an evidence that have the right shape; the rest is dropped. */
export function cleanEvidence(v: unknown): IncidentEvidence {
  if (!isObject(v)) return {};
  const out: IncidentEvidence = {};
  const runs = strings(v.runs);
  if (runs) out.runs = runs;
  const workflowRuns = numbers(v.workflowRuns);
  if (workflowRuns) out.workflowRuns = workflowRuns;
  const times = strings(v.times, isTime);
  if (times) out.times = times;
  const findings = strings(v.findings);
  if (findings) out.findings = findings;
  const steps = strings(v.steps);
  if (steps) out.steps = steps;
  const targets = strings(v.targets);
  if (targets) out.targets = targets;
  const commit = text(v.commit);
  if (commit !== undefined) out.commit = commit;
  const branch = text(v.branch);
  if (branch !== undefined) out.branch = branch;
  const workflow = text(v.workflow);
  if (workflow !== undefined) out.workflow = workflow;
  if (v.trigger === "rollback" || v.trigger === "tries") out.trigger = v.trigger;
  if (typeof v.fault === "string" && /^[0-9a-f]{64}$/.test(v.fault)) out.fault = v.fault;
  const story = int(v.story);
  if (story !== undefined && story > 0) out.story = story;
  if (v.serious === "urgent" || v.serious === "back") out.serious = v.serious;
  return out;
}

const cleanGaps = (v: unknown): GapRef[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out = v.flatMap((g): GapRef[] => {
    if (!isObject(g) || !(GAP_KINDS as readonly unknown[]).includes(g.kind)) return [];
    const issue = int(g.issue);
    const repo = text(g.repo);
    const url = text(g.url);
    const ok = issue !== undefined && issue > 0 && repo !== undefined;
    const by = cleanLogin(g.by);
    return [{
      kind: g.kind as GapKind,
      ...(ok ? { repo, issue } : {}),
      ...(ok && url !== undefined ? { url } : {}),
      ...(ok && g.covered === true ? { covered: true as const } : {}),
      ...(ok && g.held === true ? { held: true as const } : {}),
      ...(g.attempt === true ? { attempt: true as const } : {}),
      ...(g.attempt === true && by ? { by } : {}),
    }];
  }).slice(0, GAP_KINDS.length);
  return out.length ? out : undefined;
};

const cleanPostmortem = (v: unknown): PostmortemRef | undefined => {
  if (!isObject(v) || typeof v.file !== "string" || !isTime(v.at)) return undefined;
  const repo = text(v.repo);
  const issue = int(v.issue);
  const url = text(v.url);
  const a = isObject(v.attempt) ? v.attempt : undefined;
  const pages = int(a?.pages);
  const by = cleanLogin(a?.by);
  const attempt = a && typeof a.repo === "string" && isTime(a.at) && pages !== undefined && pages >= 1 ? { repo: a.repo, at: a.at, pages, ...(by ? { by } : {}) } : undefined;
  const gaps = cleanGaps(v.gaps);
  const gapScan = cleanGapScan(v.gapScan);
  return {
    file: v.file, at: v.at,
    ...(repo !== undefined ? { repo } : {}),
    ...(issue !== undefined && issue > 0 ? { issue } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(attempt ? { attempt } : {}),
    ...(gapScan ? { gapScan } : {}),
    ...(isTime(v.triedAt) ? { triedAt: v.triedAt } : {}),
    ...(gaps ? { gaps } : {}),
    ...(v.gapsListed === true ? { gapsListed: true as const } : {}),
    ...(isTime(v.gapsTriedAt) ? { gapsTriedAt: v.gapsTriedAt } : {}),
    ...(isTime(v.runsMissingSince) ? { runsMissingSince: v.runsMissingSince } : {}),
  };
};

/** A record as stored, with its optional parts checked; a damaged part is dropped. */
/** The streak starts of a red branch: only the entries whose value is a time are kept. */
const cleanStreaks = (v: unknown): Record<string, string> | undefined => {
  if (!isObject(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, t] of Object.entries(v)) if (k.length > 0 && isTime(t)) out[k] = t;
  return Object.keys(out).length ? out : undefined;
};

/**
 * The login of each pending gap story as the side file last committed it (#2005). It sits at the top of the record, where an older
 * version keeps it when it drops the inline logins, so a replaced login cannot be confused with the committed one.
 */
const cleanGapLogins = (v: unknown): Partial<Record<GapKind, string>> | undefined => {
  if (!isObject(v)) return undefined;
  const out: Partial<Record<GapKind, string>> = {};
  for (const k of GAP_KINDS) {
    const by = cleanLogin(v[k]);
    if (by) out[k] = by;
  }
  return Object.keys(out).length ? out : undefined;
};

/** A pending gap with no login of its own takes the committed one. */
const withLogins = (ref: PostmortemRef | undefined, logins: Partial<Record<GapKind, string>> | undefined): PostmortemRef | undefined => {
  if (!ref?.gaps || !logins) return ref;
  return {
    ...ref,
    gaps: ref.gaps.map((g) => {
      const by = logins[g.kind];
      return g.attempt && g.issue === undefined && !g.by && by ? { ...g, by } : g;
    }),
  };
};

const cleanRecord = (i: Incident & { gapLogins?: unknown }): Incident => {
  const { postmortem, writeTriedAt, streaks, faultFacts, factsPending, gapLogins, ...rest } = i;
  const ref = withLogins(cleanPostmortem(postmortem), cleanGapLogins(gapLogins));
  const kept = cleanStreaks(streaks);
  const facts = i.kind === "product-fault" ? cleanFaultFacts(faultFacts) : undefined;
  const pending = i.kind === "product-fault" && factsPending === true && !facts;
  return {
    ...rest, evidence: cleanEvidence(i.evidence), ...(ref ? { postmortem: ref } : {}), ...(isTime(writeTriedAt) ? { writeTriedAt } : {}),
    ...(kept ? { streaks: kept } : {}), ...(facts ? { faultFacts: facts } : {}), ...(pending ? { factsPending: true as const } : {}),
  };
};

const cleanProgress =(v: unknown): WorkflowProgress | undefined => {
  if (!isObject(v)) return undefined;
  const readAt = isTime(v.readAt) ? v.readAt : undefined;
  const seen = int(v.seen);
  const page = int(v.page);
  const top = int(v.top);
  const ok = Array.isArray(v.ok)
    ? v.ok.flatMap((x): { id: number; at: string }[] => {
      if (!isObject(x)) return [];
      const id = int(x.id);
      return id !== undefined && isTime(x.at) ? [{ id, at: x.at }] : [];
    }).slice(-MAX_SUCCESSES)
    : undefined;
  return {
    ...(readAt !== undefined ? { readAt } : {}),
    ...(seen !== undefined ? { seen } : {}),
    ...(page !== undefined && page >= 2 ? { page } : {}),
    ...(top !== undefined ? { top } : {}),
    ...(ok ? { ok } : {}),
  };
};

const cleanRelease = (v: unknown): IncidentFile["release"] => {
  if (!isObject(v) || typeof v.repo !== "string" || !isObject(v.workflows)) return undefined;
  const workflows = Object.fromEntries(Object.entries(v.workflows).flatMap(([file, p]): [string, WorkflowProgress][] => {
    const clean = cleanProgress(p);
    return clean ? [[file, clean]] : [];
  }));
  return { repo: v.repo, workflows };
};

/**
 * The records of product faults (#1807) live in a file of their own beside the incident file. An older version drops a kind it
 * does not know and saves the rest, so a rollback would delete them from the main file; it never reads or writes this one.
 */
export const faultIncidentsFile = (file: string): string => `${file.replace(/\.json$/, "")}.product-faults.json`;
const isFaultKind = (i: Incident): boolean => i.kind === "product-fault";

interface Records { j?: Record<string, unknown>; incidents: Incident[]; broken: boolean; partial: boolean }

/** One file of records. Missing: empty. Not a file of version 1: empty and `broken`. A bad record is left out. Other read errors throw. */
function readRecords(file: string): Records {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { incidents: [], broken: false, partial: false };
    throw e;
  }
  try {
    const j: unknown = JSON.parse(text);
    if (!isObject(j) || j.version !== 1 || !Array.isArray(j.incidents)) return { incidents: [], broken: true, partial: false };
    const incidents = (j.incidents as unknown[]).filter(isIncident).map(cleanRecord);
    return { j, incidents, broken: false, partial: incidents.length < j.incidents.length };
  } catch {
    return { incidents: [], broken: true, partial: false };
  }
}

interface Parts { main: Records; side: Records; recovery: { entries: RecoveryEntry[]; broken: boolean }; sideKept: Incident[]; incidents: Incident[] }

function readParts(file: string): Parts {
  const main = readRecords(file);
  const side = readRecords(faultIncidentsFile(file));
  const recovery = readRecovery(recoveryFile(file));
  const sideKept = side.incidents.filter(isFaultKind);
  const ids = new Set(sideKept.map((i) => i.id));
  // A value kept in the side file always wins; the recovery file fills in only what an older version dropped.
  const incidents = applyRecovery([...main.incidents.filter((i) => !isFaultKind(i) || !ids.has(i.id)), ...sideKept], recovery.entries);
  return { main, side, recovery, sideKept, incidents };
}

function compose(p: Parts): { file: IncidentFile; broken: boolean; partial?: boolean } {
  const j = p.main.j;
  const release = j ? cleanRelease(j.release) : undefined;
  const partial = p.main.partial || p.side.partial || p.sideKept.length < p.side.incidents.length;
  return {
    file: { version: 1, incidents: p.incidents, ...(release ? { release } : {}), ...(j && isTime(j.droppedBefore) ? { droppedBefore: j.droppedBefore } : {}) },
    broken: p.main.broken || p.side.broken || p.recovery.broken,
    ...(partial ? { partial: true } : {}),
  };
}

/** Read only. Missing: empty. Not a file of version 1: empty and `broken`. A bad record is left out. Other read errors throw. */
export function readIncidents(file = incidentsFile()): { file: IncidentFile; broken: boolean; partial?: boolean } {
  return compose(readParts(file));
}

/**
 * As readIncidents; a broken file is kept as `<file>.broken`. Throws when it cannot be moved, so it is never written over.
 * Records that are left out are lost at the next save: that is noted beside the file first.
 */
export function loadIncidents(file = incidentsFile()): { file: IncidentFile; broken: boolean } {
  const p = readParts(file);
  const side = faultIncidentsFile(file);
  if (p.main.broken) renameSync(file, `${file}.broken`);
  if (p.side.broken) renameSync(side, `${side}.broken`);
  const rec = recoveryFile(file);
  if (p.recovery.broken) renameSync(rec, `${rec}.broken`);
  if (p.main.partial) markLost(file);
  if (p.side.partial || p.sideKept.length < p.side.incidents.length) markLost(side);
  return compose(p);
}

function writeAtomic(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** A copy of a record without the gap-scan place, which is kept in the recovery file. */
function withoutScan(i: Incident): Incident {
  if (!i.postmortem?.gapScan) return i;
  const { gapScan: _scan, ...pm } = i.postmortem;
  return { ...i, postmortem: pm };
}

/**
 * The side copy of a record: no gap-scan place, and the logins of the pending gaps under `gapLogins` (see cleanGapLogins). The
 * side file is written in one step, so the committed login is never ambiguous, even after an older version strips the inline one.
 */
function sideCopy(i: Incident): Incident & { gapLogins?: Record<string, string> } {
  const base = withoutScan(i);
  const pending = (base.postmortem?.gaps ?? []).flatMap((g): [string, string][] => (g.attempt && g.issue === undefined && g.by ? [[g.kind, g.by]] : []));
  return pending.length ? { ...base, gapLogins: Object.fromEntries(pending) } : base;
}

/**
 * The records of product faults go to their own file (see faultIncidentsFile); the main file holds only the kinds an older version
 * knows. The values an older version would drop (logins, gap-scan place) go to the recovery file first. Order: recovery, side,
 * main, then the recovery file without entries that are no longer needed. A file on disk that cannot be read is never written over.
 */
export function saveIncidents(data: IncidentFile, file = incidentsFile()): void {
  mkdirSync(dirname(file), { recursive: true });
  const side = faultIncidentsFile(file);
  const rec = recoveryFile(file);
  const faults = data.incidents.filter(isFaultKind);
  const old = readRecovery(rec);
  if (old.broken) throw new Error("the recovery file of the incident record cannot be read; it is not written over");
  const onDisk = readRecords(side);
  if (onDisk.broken) throw new Error("the product-fault file of the incident record cannot be read; it is not written over");
  const fresh = recoveryOf(faults);
  const kept = mergeRecovery(needed(onDisk.incidents.filter(isFaultKind), old.entries), fresh);
  if (kept.length > MAX_RECOVERY_ENTRIES) throw new Error("the recovery file would go over its limit; nothing is written");
  if (kept.length || existsSync(rec)) writeAtomic(rec, { version: 1, entries: kept });
  if (faults.length || existsSync(side)) writeAtomic(side, { version: 1, incidents: faults.map(sideCopy) });
  writeAtomic(file, { ...data, incidents: data.incidents.filter((i) => !isFaultKind(i)) });
  if (JSON.stringify(kept) !== JSON.stringify(fresh)) writeAtomic(rec, { version: 1, entries: fresh });
}

// ---- detection, one function per kind

export function selfUpdateIncidents(update: IncidentInput["update"], findings: Finding[], selfRepo?: string): KindResult | undefined {
  if (!update || update.broken) return undefined;
  const f = update.state.failed;
  const trigger = !f ? undefined : f.back !== undefined ? ("rollback" as const) : (f.tries ?? 0) >= TEST_TRIES ? ("tries" as const) : undefined;
  if (!f || !trigger || !isTime(f.at)) return { kind: "self-update", signals: [], presence: true };
  const prints = findings.filter((x) => !x.gone && x.detector.startsWith("self-update")).map((x) => x.fingerprint);
  const sha = f.commit.slice(0, 7);
  return {
    kind: "self-update", presence: true,
    signals: [{
      kind: "self-update", subject: f.commit, key: `${f.commit}|${f.at}`, start: f.at, ...(selfRepo ? { repo: selfRepo } : {}),
      summary: trigger === "rollback" ? `The self-update to ${sha} was rolled back.` : `The self-update to ${sha} was given up after ${f.tries} tries.`,
      evidence: { commit: f.commit, times: [f.at], trigger, ...(prints.length ? { findings: prints } : {}) },
    }],
  };
}

export function redIncidents(o: Pick<IncidentInput, "baseReds" | "ciReds" | "findings" | "developBranch" | "now">): KindResult {
  const subjects = new Map<string, { repo: string; branch: string; since: number; evidence: IncidentEvidence; streaks: Record<string, string> }>();
  // `source` names the streak (`base`, `ci:<workflow>`, `findings`): each has its own start, which tells a streak that went on
  // from one that began again. Every CI workflow has its own, so the oldest one can recover while a younger one stays red.
  const add = (repo: string, branch: string, since: string, source: string, evidence: IncidentEvidence) => {
    const t = Date.parse(since);
    if (Number.isNaN(t)) return;
    const subject = `${repo.toLowerCase()}|${branch}`;
    const have = subjects.get(subject);
    if (!have) {
      subjects.set(subject, { repo, branch, since: t, evidence: { branch: clean(branch), ...evidence }, streaks: { [source]: iso(t) } });
      return;
    }
    have.since = Math.min(have.since, t);
    have.evidence = union(have.evidence, evidence);
    const earlier = have.streaks[source];
    if (!earlier || t < Date.parse(earlier)) have.streaks[source] = iso(t);
  };
  for (const r of o.ciReds ?? []) add(r.repo, r.branch, r.since, `ci:${r.workflow}`, { workflowRuns: [r.runId] });
  for (const r of o.baseReds ?? []) add(r.repo, r.branch, r.since, "base", { commit: r.commit });
  for (const f of o.findings) {
    if (f.gone || f.detector !== "develop-red" || !f.repo) continue;
    let branch: string | undefined;
    try {
      branch = o.developBranch?.(f.repo);
    } catch {
      // the usual name
    }
    add(f.repo, branch || "develop", f.firstSeen, "findings", { findings: [f.fingerprint] });
  }
  return {
    kind: "red-branch", presence: !!o.baseReds && !!o.ciReds,
    signals: [...subjects].map(([subject, s]) => ({
      kind: "red-branch" as const, subject, key: `${subject}|${iso(s.since)}`, start: iso(s.since), repo: s.repo,
      summary: `The branch ${clean(s.branch)} of ${s.repo} was red for more than an hour.`,
      evidence: { ...s.evidence, times: [iso(s.since)] },
      streaks: s.streaks,
      ...(o.now.getTime() - s.since < RED_FOR_MS ? { onlyKeep: true as const } : {}),
    })),
  };
}

/** One incident per failed execution of a release workflow; the first success after it ends it. */
export function releaseIncidents(release: NonNullable<IncidentInput["release"]>): KindResult {
  const signals: Signal[] = [];
  const recoveries: Recovery[] = [];
  for (const w of release.workflows) {
    const subject = `${release.repo.toLowerCase()}|${w.file}`;
    for (const ok of w.ok) recoveries.push({ subject, key: `${subject}|${ok.id}`, at: ok.at });
    for (const r of w.runs) {
      if (!RED.includes(r.conclusion)) continue;
      signals.push({
        kind: "release", subject, key: `${subject}|${r.id}`, start: r.at, last: r.at, repo: release.repo,
        summary: `The release workflow ${w.file} of ${release.repo} failed.`,
        evidence: { workflow: w.file, workflowRuns: [r.id], times: [r.at] },
      });
    }
  }
  return { kind: "release", signals, recoveries };
}

/** Streaks of failed runs per repository, from every run there is. Cancelled, stopped and interrupted runs neither count nor reset. */
export function failedRunIncidents(briefs: RunBrief[], now: Date, stepOf?: IncidentInput["stepOf"]): KindResult {
  type Entry = { b: RunBrief; repo: string; at: number };
  const repos = new Map<string, Entry[]>();
  for (const b of briefs) {
    if ((b.status !== "failed" && b.status !== "succeeded") || b.interrupted || b.localTest || isRefinementRun(b.source)) continue;
    const repo = ownerRepo({ vars: { github_repo: b.githubRepo ?? "" } } as unknown as RunSummary);
    const at = when(b as unknown as RunSummary);
    if (!repo || !Number.isFinite(at) || at > now.getTime()) continue;
    const key = repo.toLowerCase();
    const list = repos.get(key) ?? [];
    list.push({ b, repo, at });
    repos.set(key, list);
  }
  const signals: Signal[] = [];
  const recoveries: Recovery[] = [];
  for (const [subject, list] of repos) {
    list.sort((a, b) => a.at - b.at || a.b.dirName.localeCompare(b.b.dirName));
    let streak: Entry[] = [];
    const close = (ok?: Entry) => {
      const first = streak[0];
      if (first && streak.length >= FAILED_RUNS_IN_A_ROW) {
        const kept = streak.slice(-MAX_EVIDENCE);
        const steps = [...new Set(kept.flatMap((x) => stepOf?.(x.b) || []))];
        signals.push({
          kind: "failed-runs", subject, key: `${subject}|${first.b.dirName}`, start: iso(first.at), last: iso(streak[streak.length - 1]!.at), repo: first.repo,
          summary: `${streak.length} runs of ${first.repo} failed in a row.`,
          evidence: { runs: kept.map((x) => x.b.dirName), ...(steps.length ? { steps } : {}), times: kept.map((x) => iso(x.at)) },
          ...(ok ? { end: iso(ok.at), endKey: ok.b.dirName } : {}),
        });
      }
      streak = [];
    };
    for (const x of list) {
      if (x.b.status === "failed") {
        streak.push(x);
        continue;
      }
      recoveries.push({ subject, key: x.b.dirName, at: iso(x.at) });
      close(x);
    }
    close();
  }
  return { kind: "failed-runs", signals, recoveries };
}

export function watchdogIncidents(repairs: RepairEntry[] | undefined, now: Date): KindResult | undefined {
  if (!repairs) return undefined;
  return {
    kind: "watchdog-restart",
    signals: repairs.filter((e) => e.repair === "restart-wedged-server" && e.result === "done").map((e) => ({
      kind: "watchdog-restart" as const, subject: `restart|${e.at}`, key: `restart|${e.at}`, start: e.at, end: now.toISOString(),
      summary: "The watchdog restarted the stalled server.", evidence: { times: [e.at] },
    })),
  };
}

/** A Reliability 2 target that has used its error budget is an incident (#1134). One record for each budget period: the period is from the budget being spent until it is back. */
export function budgetIncidents(budgets: BudgetSpent[] | undefined): KindResult | undefined {
  if (!budgets) return undefined;
  const signals: Signal[] = [];
  for (const b of budgets) {
    if (!isTime(b.since)) continue;
    const subject = b.repo.toLowerCase();
    signals.push({
      kind: "budget", subject, key: `${subject}|${b.since}`, start: b.since, repo: b.repo,
      summary: `${clean(b.repo)} used up the error budget of a reliability target.`,
      evidence: { times: [b.since], targets: b.spent.map((t) => safeSentence(redactText(t), 200)) },
    });
  }
  return { kind: "budget", signals, presence: true };
}

/** A restore drill that failed is an incident (#1045). One record from the first failed drill until a drill passes again. */
export function drillIncidents(drill: IncidentInput["drill"]): KindResult | undefined {
  if (!drill) return undefined;
  const { since, why } = drill;
  const signals: Signal[] = isTime(since)
    ? [{
      kind: "restore-drill", subject: "restore-drill", key: `drill|${since}`, start: since,
      summary: `The restore drill of the backups failed${why ? `: ${safeSentence(redactText(why), 200)}` : "."}`,
      evidence: { times: [since] },
    }]
    : [];
  return { kind: "restore-drill", signals, presence: true };
}

/** A serious product fault is an incident (#1807): from its first alert until the check after the release says it is gone. A fault that is not serious only ends a record. */
export function productFaultIncidents(list: ProductFaultInput[] | undefined): KindResult | undefined {
  if (!list) return undefined;
  const signals: Signal[] = [];
  for (const f of list) {
    if (!/^[0-9a-f]{64}$/.test(f.id) || !isTime(f.start)) continue;
    const subject = `${f.repo.toLowerCase()}|${f.id}`;
    const seen = [f.lastSeen, f.back].filter(isTime).sort((a, b) => Date.parse(a) - Date.parse(b));
    signals.push({
      kind: "product-fault", subject, key: subject, start: f.start, repo: f.repo,
      // The summary never names the repository: a name would make the whole value be left out.
      summary: f.serious === "back" ? "A product fault came back after its fix was released." : "A product fault was marked urgent.",
      evidence: { fault: f.id, story: f.story, ...(f.serious ? { serious: f.serious } : {}) },
      // The evidence that the fault happened again after an episode ended (see faultEpisode).
      ...(seen.length ? { seen, last: seen[seen.length - 1] } : {}),
      ...(isTime(f.end) ? { end: f.end } : {}),
      ...(f.serious ? {} : { onlyKeep: true as const }),
    });
  }
  return { kind: "product-fault", signals };
}

export function detectIncidents(i: IncidentInput): KindResult[] {
  return [
    selfUpdateIncidents(i.update, i.findings, i.selfRepo),
    redIncidents(i),
    i.release ? releaseIncidents(i.release) : undefined,
    failedRunIncidents(i.briefs, i.now, i.stepOf),
    watchdogIncidents(i.repairs, i.now),
    budgetIncidents(i.budgets),
    drillIncidents(i.drill),
    productFaultIncidents(i.productFaults),
  ].filter((r): r is KindResult => !!r);
}

// ---- merge

function union(a: IncidentEvidence, b: IncidentEvidence): IncidentEvidence {
  const both = <T>(x: T[] = [], y: T[] = []): T[] => [...new Set([...x, ...y])].slice(-MAX_EVIDENCE);
  const out: IncidentEvidence = { ...a, ...b };
  if (out.runs) out.runs = both(a.runs, b.runs);
  if (out.workflowRuns) out.workflowRuns = both(a.workflowRuns, b.workflowRuns);
  if (out.times) out.times = both(a.times, b.times);
  if (out.findings) out.findings = both(a.findings, b.findings);
  if (out.steps) out.steps = both(a.steps, b.steps);
  return out;
}

/** Is this signal the fault the record already holds (when the key differs)? */
function same(r: Incident, s: Signal): boolean {
  if (r.kind !== s.kind || r.subject !== s.subject) return false;
  // A self-update lasts as long as it is seen: an open record is the same fault.
  if (s.kind === "self-update") return !r.end;
  // A red streak is identified by its start (the key). A streak that began again after a recovery is a new fault: the old record ends.
  // The sources of one red branch overlap (#1328): when one turns green, the streak that is left starts later and has another key.
  // It is the same fault when a source streak has the same start as the record's: the streak went on. A streak that began again
  // (a new start for every source it still has) is a new fault, and the old record ends. The record's evidence is not used:
  // it keeps what was red earlier, so it cannot tell a streak that went on from one that began again.
  // A record from before #1328 has no streaks (#1343). Its sources cannot be told apart, and a start after its seenAt does not prove
  // a recovery (seenAt moves only when the evidence changes), so it goes on with any red signal of the same branch. It ends through
  // presence when none is left. It takes the streaks of the signal once every source was read (see mergeIncidents).
  if (s.kind === "red-branch") {
    if (r.end || !s.streaks) return false;
    if (!r.streaks) return true;
    return Object.entries(s.streaks).some(([k, t]) => r.streaks?.[k] === t);
  }
  if (s.kind !== "failed-runs") return false;
  if (s.endKey && r.endKey === s.endKey) return true;
  // The same streak only when they share a run: an old open record never takes over a new fault.
  return (!r.end || Date.parse(r.end) >= Date.parse(s.start)) && !!s.evidence.runs?.some((x) => r.evidence.runs?.includes(x));
}

/**
 * The episodes of a product fault (#1807), one record each:
 * - open: no `end`. There is at most one, and the signal belongs to it.
 * - ended: `end` is set by a `gone` check, is never before `start`, and the record never changes again.
 * - recurrence: a serious fault with an alert or a `back` decision after the newest episode ended opens a new one. It starts at
 *   the first such time and is keyed by the end of the one before. Without that evidence (a check decided again) there is none.
 * The check of the fault can be older than its alerts (it is decided later), so an end before the start of the episode is the end of
 * an earlier one and is left out. Returns the signal as it applies to the episode, and the record when there is one.
 */
function faultEpisode(s: Signal, incidents: Incident[], droppedBefore?: string): { s: Signal; r?: Incident } {
  const episodes = incidents.filter((x) => x.kind === s.kind && x.subject === s.subject).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  let r = episodes.find((x) => !x.end) ?? episodes[episodes.length - 1];
  // The newest ended episode, or one that was dropped at the limit: what happened after it is a new one.
  const over = r?.end ? iso(Math.max(Date.parse(r.start), Date.parse(r.end))) : !r && droppedBefore && Date.parse(s.start) <= Date.parse(droppedBefore) ? droppedBefore : undefined;
  const again = over && !s.onlyKeep ? s.seen?.find((t) => Date.parse(t) > Date.parse(over)) : undefined;
  if (again) {
    s = { ...s, key: `${s.subject}|${over}`, start: again };
    r = undefined;
  }
  if (s.end && Date.parse(s.end) < Date.parse(r?.start ?? s.start)) s = { ...s, end: undefined };
  return { s, ...(r ? { r } : {}) };
}

export function mergeIncidents(cur: Incident[], results: KindResult[], now: Date, droppedBefore?: string): { incidents: Incident[]; fresh: Incident[]; ended: Incident[]; droppedBefore?: string } {
  const stamp = now.toISOString();
  const incidents = cur.map((r) => ({ ...r }));
  const wasOpen = new Set(incidents.filter((r) => !r.end).map((r) => r.id));
  const fresh: Incident[] = [];
  const matched = new Set<Incident>();
  for (const result of results) {
    for (const original of [...result.signals].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
      let s = original;
      let r: Incident | undefined;
      if (s.kind === "product-fault") ({ s, r } = faultEpisode(s, incidents, droppedBefore));
      else r = incidents.find((x) => x.key === s.key && x.kind === s.kind) ?? incidents.find((x) => same(x, s));
      if (r) {
        matched.add(r);
        if (r.end) continue;
        // The sources the signal has now are the streaks that are red: the record takes their starts (the others keep theirs).
        // A legacy record (no streaks) waits for a check that read every source, so a source that could not be read is not lost (#1343).
        if (s.streaks && (r.streaks || result.presence)) r.streaks = { ...r.streaks, ...s.streaks };
        const evidence = union(r.evidence, s.evidence);
        if (!s.onlyKeep && (r.summary !== s.summary || JSON.stringify(evidence) !== JSON.stringify(r.evidence))) {
          r.summary = s.summary;
          r.seenAt = stamp;
          r.evidence = evidence;
        }
        if (s.last && (!r.last || Date.parse(s.last) > Date.parse(r.last))) r.last = s.last;
        if (s.end) {
          r.end = s.end;
          if (s.endKey) r.endKey = s.endKey;
        }
        continue;
      }
      if (s.onlyKeep || (droppedBefore && Date.parse(s.last ?? s.start) <= Date.parse(droppedBefore))) continue;
      const { onlyKeep: _, seen: _s, end, ...rest } = s;
      const made: Incident = { id: createHash("sha256").update(`${s.kind}|${s.key}`).digest("hex").slice(0, 12), ...rest, ...(end ? { end } : {}), seenAt: stamp };
      incidents.push(made);
      matched.add(made);
      fresh.push(made);
    }
    for (const r of incidents) {
      if (r.kind !== result.kind || r.end) continue;
      const ok = result.recoveries
        ?.filter((x) => x.subject === r.subject && Date.parse(x.at) > Date.parse(r.last ?? r.start))
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
      if (ok) {
        r.end = ok.at;
        r.endKey = ok.key;
      } else if (result.presence && !matched.has(r)) r.end = stamp;
    }
  }
  const ended = incidents.filter((r) => r.end && (wasOpen.has(r.id) || fresh.includes(r)));
  let floor = droppedBefore;
  const over = incidents.length - MAX_INCIDENTS;
  if (over > 0) {
    // Oldest first, as always: the cutoff only moves forward in time, so a record found later below it is not recorded. A
    // postmortem that waits for its issue is kept while there are few of them, so its retry is not lost in an outage.
    const pending = incidents.filter(awaitsIssue).length;
    const kept = (r: Incident) => awaitsIssue(r) && pending <= MAX_PENDING_POSTMORTEMS;
    const old = incidents.filter((r) => r.end && !kept(r)).sort((a, b) => Date.parse(a.last ?? a.start) - Date.parse(b.last ?? b.start)).slice(0, over);
    for (const r of old) {
      incidents.splice(incidents.indexOf(r), 1);
      const at = r.last ?? r.start;
      if (!floor || Date.parse(at) > Date.parse(floor)) floor = at;
    }
  }
  return { incidents, fresh, ended, ...(floor ? { droppedBefore: floor } : {}) };
}

/** The text of one record, for the command line. */
export function incidentLines(i: Incident): string[] {
  const e = i.evidence;
  const parts = [
    e.runs?.length ? `runs: ${e.runs.join(", ")}` : "",
    e.workflowRuns?.length ? `GitHub runs: ${e.workflowRuns.join(", ")}` : "",
    e.times?.length ? `times: ${e.times.join(", ")}` : "",
    e.findings?.length ? `findings: ${e.findings.join(", ")}` : "",
    e.targets?.length ? `targets: ${e.targets.join("; ")}` : "",
  ].filter(Boolean);
  return [
    `${i.id}  ${i.kind}  ${i.repo ?? "the Foundry"}  ${i.start} → ${i.end ?? "open"}`,
    `    ${i.summary}`,
    ...(parts.length ? [`    ${parts.join("; ")}`] : []),
    ...(i.postmortem ? [`    postmortem: ${i.postmortem.file} (${i.postmortem.issue !== undefined ? `issue #${i.postmortem.issue}` : "issue pending"})`] : []),
  ];
}

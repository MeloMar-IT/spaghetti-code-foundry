import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { factoryHome } from "../flow/load.js";
import { REPAIR_FAILED } from "./repair-state.js";
import type { DeadReason } from "./chains.js";
import type { ShareDay } from "./test-times.js";

export type Severity = "critical" | "major" | "minor";
const RANK: Record<Severity, number> = { critical: 0, major: 1, minor: 2 };

/** What a finding shows as proof. Never a run id; times are ISO text. */
export interface Evidence {
  counts?: Record<string, number>;
  /** At most 5 times. */
  times?: string[];
  steps?: string[];
  /** At most 5 cleaned lines. */
  lines?: string[];
  flows?: string[];
  watchers?: string[];
  repos?: string[];
  /** `dead-chain`: the issue the chains wait for, why it will never be built, and up to 5 chains of issue numbers. */
  deadEnd?: { issue: number; reason: DeadReason; chains: number[][] };
  /** Names of failing tests (at most 20), as the test output printed them: cleaned before a story shows them. */
  tests?: string[];
  /** The state sources a finding rests on (branch-red, red-fix-blocked, red-fix-failed, red-fix-waiting: `base`, `ci`); kept apart from `lines`, which are cut. */
  sources?: string[];
  /** The commit (40 hex digits) the finding is about. */
  commit?: string;
  /** Memory samples (at most 12): times and whole MB only. */
  memory?: { at: string; mb: number }[];
  /** A test file that takes a large share of the suite (slow-test-file): its name and, per local day (oldest first), its share and times. */
  testFile?: { file: string; days: ShareDay[] };
  /** The slowest test files of a slow run (at most 10): cleaned before a story shows them. */
  slowest?: { file: string; seconds: number }[];
}

/** A memory sample that is safe to show: an ISO time and a whole number of MB. */
export function isMemorySample(x: unknown): x is { at: string; mb: number } {
  const m = x as { at?: unknown; mb?: unknown } | null;
  return !!m && typeof m.at === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(m.at) && !Number.isNaN(Date.parse(m.at)) && Number.isInteger(m.mb) && (m.mb as number) >= 0;
}

/** What a detector returns. */
export interface FindingInput {
  detector: string;
  /** The same for the same problem again: never a run id or a time. */
  fingerprint: string;
  severity: Severity;
  /** One plain sentence. */
  summary: string;
  evidence: Evidence;
  /** "foundry": the Foundry's own mechanics. "project": may only mean that a watched project is broken. */
  about: "foundry" | "project";
  /** The repository (owner/repo) the problem concerns, when there is one. */
  repo?: string;
  /** ISO; when the fault became one this detector reports: its condition passed the detector's limit, the N-th event happened, or the later event that makes it a fault happened. Never stored. */
  reportableAt?: string;
}

/** What a bug story tried (#1360): its published title and, for a buildable story, its cleaned cause. */
export interface StoryAttempt { title?: string; cause?: string }

/** A bug story a newer one replaced (#1360 keeps what it tried, for the next investigation and for a person). */
export interface EarlierStory {
  repo: string;
  issue: number;
  url?: string;
  closedAt?: string;
  attempt?: StoryAttempt;
  /** The commit that fixed it (40 hex digits), kept so its changed files can still be read (#1430). */
  fixCommit?: string;
  /** Bare paths of the files its fix commit changed (at most 10). */
  changed?: string[];
  seenAfter?: string;
  clockAt?: string;
  clockWhy?: "update" | "restart" | "waited";
}

/** The id of a place held before a story is made (#2001). */
export const RESERVATION_RE = /^rs-[0-9a-f]{24}$/;
const goodReservation = (v: unknown): v is string => typeof v === "string" && RESERVATION_RE.test(v);

/** The bug story written for a finding (see report.ts). Times are ISO text. */
export interface StoryRef {
  /** The place this story held in monitor-stories.json (rs-<24 hex>) until the count took it (#2001, #2021); the count settles it when it takes the story from this file. */
  reservation?: string;
  /** owner/repo the story lives in. */
  repo: string;
  issue: number;
  url: string;
  /** When the story was made. */
  at: string;
  /** In how many checks the finding was seen since the story was made or adopted. */
  seen: number;
  /** When GitHub was last asked about this story (the "seen again" comment goes out at most every 6 hours). */
  lookedAt?: string;
  /** When the story was closed as completed. */
  closedAt?: string;
  /** The story was closed as not planned: no new story, until it is reopened. */
  muted?: boolean;
  /** The commit that fixed it (40 hex digits), from the run that built the story. */
  fixCommit?: string;
  /** When the 24-hour clock started, and why: the running Foundry has the fix, the server restarted, or the wait ran out. */
  clockAt?: string;
  clockWhy?: "update" | "restart" | "waited";
  /** Milliseconds of normal work (checks that did not see the problem) since the clock started. */
  workedMs?: number;
  /** The first check after the clock started that saw the problem with new proof: the fix did not work. */
  seenAfter?: string;
  /** When the finding became fixed. */
  fixedAt?: string;
  /** The "not seen since the fix" comment: `due` (to write), `tried` (a post was started and may be lost). */
  fixNote?: "due" | "tried";
  /** When the "not seen since the fix" comment was written (or found). */
  notedAt?: string;
  /** The cause (repository, flow, step, error line) the story was made for: findings with the same one may join it (#1357). */
  cause?: string;
  /** The story belongs to another finding with the same cause: the fingerprint whose marker it carries. */
  shares?: string;
  /** A finding that shares this story came back: no "not seen since the fix" comment for it. */
  noNote?: boolean;
  /** What this story tried (#1360). */
  attempt?: StoryAttempt;
  /** The files the fix commit changed, as bare paths (at most 10). Missing: not read yet or not known. */
  changed?: string[];
}

/** The local day of a time, as YYYY-MM-DD. */
export const dayOf = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * The episode of a finding: what it is about (detector, repository, flows, steps and log lines). The same fingerprint can stand
 * for another failure later, so a verdict of an investigation is only used for the episode it was made for (#1358).
 */
export function episodeOf(f: Pick<FindingInput, "detector" | "repo" | "evidence">): string {
  const e = f.evidence ?? {};
  return createHash("sha256").update(JSON.stringify([f.detector, f.repo ?? "", e.flows ?? [], e.steps ?? [], e.lines ?? []])).digest("hex").slice(0, 16);
}

/** What the investigation before a bug story found (#1358, see investigate.ts). Its texts are cleaned, and cleaned again before use. */
export interface FindingInvestigation {
  at: string;
  /** The repository the texts were cleaned for. */
  for?: string;
  /** The episode (see `episodeOf`) the verdict was made for: a verdict ends when its cause changes or the finding comes back. */
  episode: string;
  /** `template`: no usable answer, the story is made from the fixed template. */
  verdict: "bug" | "one-off" | "person" | "template";
  /** For `template`: why. */
  why?: "limit" | "failed" | "unclear" | "not_buildable" | "unsafe_text" | "text_check";
  title?: string;
  cause?: string;
  /** What the agent knows, each fact marked as seen, concluded or not known. */
  facts?: { kind: "observed" | "inferred" | "unknown"; text: string }[];
  where?: string[];
  outOfScope?: string[];
  reproduce?: string[];
  criteria?: string[];
  /** One offline test command of a fixed shape (see story-shape.ts). */
  verify?: string;
  unknowns?: string[];
  todo?: string;
  /** For a bug that came back after a fix (#1360): what the earlier fix tried and why it did not work, and how this one differs. */
  tried?: string;
  different?: string;
}

export interface Finding extends FindingInput {
  investigation?: FindingInvestigation;
  firstSeen: string;
  /** The earliest time of evidence the first check saw (ISO); the reliability target "fault found in time" (#1031) measures `firstSeen` against it. */
  evidenceAt?: string;
  /** When the fault could first be found, worked out at its first check (#1989); the target `fault_found` measures `firstSeen` against it. */
  detectableAt?: string;
  lastSeen: string;
  /** In how many checks it was seen (since it was first seen or reopened). */
  count: number;
  /** Not seen for 24 hours, or judged over at a check (see `resolved` in mergeFindings). */
  gone: boolean;
  /** The last 3 different local days it was seen on (oldest first). */
  days?: string[];
  /** A bug story is owed since then (kept until it is made, also when the problem goes away). */
  due?: string;
  report?: StoryRef;
  /** A check after the story's creation that did not see the finding (proof that the problem went away). */
  missedAt?: string;
  /** In how many checks in a row it was seen (a missed check resets it). A story is owed for a problem that lasts: 2 in a row. */
  streak?: number;
  /** The reasons a story for this finding was skipped and written to the monitor's log already (once per finding and reason). */
  skipped?: string[];
  /**
   * The fix failed: runs of its bug stories ended as failed. `at` is when the newest of them finished. `runs` names the
   * counted finishes, with no limit, so a run that can only be read later still counts, once. Every finish up to `from` is
   * counted; a record with neither is from an older version (or had a malformed list) and means `from` = `at`.
   */
  fixFailed?: { count: number; at: string; from?: string; runs?: { run: string; at: string }[] };
  /** First seen during the quiet time after a restart: it does not count for the circuit breaker. */
  quietStart?: boolean;
  /** Bug stories this finding had before, which a newer story replaced (newest last, at most 10). */
  earlier?: EarlierStory[];
  /** Bug stories made for this finding since the count started. Missing: 1 with a story, else 0. */
  tries?: number;
  /** Since when the finding needs a person: two stories did not fix it, so no third is made. */
  needsYou?: string;
  /** The automatic demotion of this finding (#647), set when it is new. `left`: components still to lower, as `repos:<owner/name>` or `flows:<name>`. */
  autoDemote?: { at: string; left: string[] };
  /**
   * The stored story reference had a bad repository, issue or time, so its story cannot be counted (#2001): when that story was made, or,
   * when that is not known, when this was seen. The count of stories is not known until the reference is found on GitHub again or it is 7 days old.
   */
  unaccountedAt?: string;
}

/** How long a made story matters for the count (`LEDGER_KEEP_DAYS` of story-ledger.ts), and so how long `unaccountedAt` is kept. */
export const STORY_COUNT_DAYS = 7;

const MAX_EVIDENCE_LINES = 11;
export const cleanText = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, 200);

/** The evidence as at most 11 plain lines for the admin: flows, watchers, counts (one line), times, steps, lines. Never throws. */
export function evidenceLines(e: Evidence | undefined): string[] {
  if (!e || typeof e !== "object") return [];
  const list = (label: string, v: unknown, n: number): string[] => {
    if (!Array.isArray(v)) return [];
    const items = v.filter((x): x is string => typeof x === "string").slice(0, n).map(cleanText).filter(Boolean);
    return items.length ? [cleanText(`${label}: ${items.join(", ")}`)] : [];
  };
  const out: string[] = [...list("Flows", e.flows, 5), ...list("Watchers", e.watchers, 5), ...list("Repositories", e.repos, 5)];
  if (e.counts && typeof e.counts === "object" && !Array.isArray(e.counts)) {
    const parts = Object.entries(e.counts).filter(([k, v]) => /^[\w.-]{1,40}$/.test(k) && typeof v === "number" && Number.isFinite(v)).slice(0, 6).map(([k, v]) => `${k} ${v}`);
    if (parts.length) out.push(cleanText(`Counts: ${parts.join(", ")}`));
  }
  out.push(...list("Times", e.times, 5), ...list("Steps", e.steps, 5), ...list("Failing tests", e.tests, 5));
  if (Array.isArray(e.memory)) {
    const samples = e.memory.filter(isMemorySample).slice(-5).map((m) => `${m.at} ${m.mb}`);
    if (samples.length) out.push(cleanText(`Memory (MB): ${samples.join(", ")}`));
  }
  const test = e.testFile as { file?: unknown; days?: unknown } | null | undefined;
  if (test && typeof test.file === "string" && Array.isArray(test.days)) {
    const days = (test.days as ({ day?: unknown; percent?: unknown } | null)[])
      .flatMap((d) => (typeof d?.day === "string" && typeof d.percent === "number" && Number.isFinite(d.percent) ? [`${d.percent}% on ${d.day}`] : []))
      .slice(-7);
    if (days.length) out.push(cleanText(`Test file: ${test.file}: ${days.join(", ")}`));
  }
  const slow =Array.isArray(e.slowest) ? e.slowest.filter((s) => typeof s?.file === "string" && Number.isFinite(s.seconds)).map((s) => `${s.file} (${s.seconds} s)`) : [];
  out.push(...list("Slowest test files", slow, 5));
  if (Array.isArray(e.lines)) for (const l of e.lines.filter((x): x is string => typeof x === "string").slice(0, 5)) if (cleanText(l)) out.push(cleanText(l));
  return out.slice(0, MAX_EVIDENCE_LINES);
}

export const MAX_EARLIER = 10;

export const GONE_AFTER_MS = 24 * 3_600_000;
export const PRUNE_AFTER_MS = 30 * 86_400_000;
export const MAX_FINDINGS = 500;
/** The limit for findings with a story or an owed story, which are not counted in MAX_FINDINGS. */
export const MAX_STORY_FINDINGS = 1000;

export const findingsFile = (): string => join(process.env.FACTORY_HOME ?? factoryHome(), "monitor-findings.json");

export interface Merged {
  findings: Finding[];
  fresh: Finding[];
  gone: Finding[];
  /** How many findings were dropped to keep the cap. */
  dropped: number;
}

const byLastSeen = (a: Finding, b: Finding) => Date.parse(a.lastSeen) - Date.parse(b.lastSeen);

/** The earliest valid time of the evidence that is not in the future (ISO), or undefined. */
function firstEvidence(e: Evidence | undefined, now: number): string | undefined {
  const times = (Array.isArray(e?.times) ? e!.times : []).map((x) => Date.parse(x)).filter((n) => Number.isFinite(n) && n <= now);
  return times.length ? new Date(Math.min(...times)).toISOString() : undefined;
}

/**
 * When a fault could first be found (#1989): the time its detector gave (`reportableAt`, capped at now). A detector that gives
 * none keeps the earliest evidence time that is not in the future: that never makes a fault look found sooner than it was
 * (the newest evidence did, for grouped and threshold detectors). Not every detector gives a time yet (follow-up).
 */
export function detectableTime(input: Pick<FindingInput, "evidence" | "reportableAt">, now: number): string | undefined {
  const due = typeof input.reportableAt === "string" ? Date.parse(input.reportableAt) : Number.NaN;
  if (Number.isFinite(due)) return new Date(Math.min(due, now)).toISOString();
  return firstEvidence(input.evidence, now);
}

/** Pure. Joins what a check found with what is stored. */
/** `resolved`: fingerprints known to be fixed (e.g. the server freed the lock); an open one that is not found now is gone at once, not after GONE_AFTER_MS. */
/** `unjudged`: fingerprints this check could not judge; an open one that is not found stays open, however old it is. */
export function mergeFindings(stored: Finding[], found: FindingInput[], now: Date, resolved?: ReadonlySet<string>, unjudged?: ReadonlySet<string>): Merged {
  const at = now.toISOString();
  const t = now.getTime();
  const old = new Map(stored.map((f) => [f.fingerprint, f]));
  const seen = new Set<string>();
  const fresh: Finding[] = [];
  const gone: Finding[] = [];
  const out: Finding[] = [];
  for (const given of found) {
    if (seen.has(given.fingerprint)) continue;
    seen.add(given.fingerprint);
    const { reportableAt, ...input } = given;
    const have = old.get(input.fingerprint);
    // A verdict holds only while the finding is seen with the same episode; a person's item goes with its verdict (#1358).
    const kept = have && !have.gone && have.investigation?.episode === episodeOf(input) ? have.investigation : undefined;
    const personStale = have?.investigation?.verdict === "person" && !kept;
    const carry = have ? { ...(have.report ? { report: have.report } : {}), ...(have.unaccountedAt ? { unaccountedAt: have.unaccountedAt } : {}), ...(have.due ? { due: have.due } : {}), ...(have.missedAt ? { missedAt: have.missedAt } : {}), ...(have.skipped ? { skipped: have.skipped } : {}), ...(have.fixFailed ? { fixFailed: have.fixFailed } : {}), ...(have.earlier ? { earlier: have.earlier } : {}), ...(have.tries !== undefined ? { tries: have.tries } : {}), ...(have.needsYou && !personStale ? { needsYou: have.needsYou } : {}), ...(kept ? { investigation: kept } : {}) } : {};
    const days = [...new Set([...(have?.days ?? []), dayOf(now)])].slice(-3);
    if (have && !have.gone) {
      out.push({ ...input, firstSeen: have.firstSeen, ...(have.evidenceAt ? { evidenceAt: have.evidenceAt } : {}), ...(have.detectableAt ? { detectableAt: have.detectableAt } : {}), lastSeen: at, count: have.count + 1, gone: false, streak: (have.streak ?? have.count) + 1, days, ...(have.quietStart ? { quietStart: true } : {}), ...(have.autoDemote ? { autoDemote: have.autoDemote } : {}), ...carry });
    } else {
      const evidenceAt = firstEvidence(input.evidence, t);
      const detectableAt = detectableTime({ evidence: input.evidence, reportableAt }, t);
      const f: Finding = { ...input, firstSeen: at, ...(evidenceAt ? { evidenceAt } : {}), ...(detectableAt ? { detectableAt } : {}), lastSeen: at, count: 1, gone: false, streak: 1, days, ...carry };
      fresh.push(f);
      out.push(f);
    }
  }
  for (const f of stored) {
    if (seen.has(f.fingerprint)) continue;
    const age = t - Date.parse(f.lastSeen);
    if (f.gone) {
      // A story that is made or owed is never pruned: it must survive a long outage of GitHub.
      if (age <= PRUNE_AFTER_MS || f.report || f.unaccountedAt || f.due || f.needsYou) out.push(f);
    } else if (f.detector === "skill-source-check") {
      // Not a detector of the monitor: the skill source sweeper opens, refreshes and clears these findings itself.
      out.push(f);
    } else if (f.detector === REPAIR_FAILED && !resolved?.has(f.fingerprint)) {
      // Only a repair that succeeded ends it: a state that is lost or cannot be read is no recovery.
      out.push({ ...f, streak: 0 });
    } else if ((f.detector === "error-budget-low" || f.detector === "error-budget-burn" || f.detector === "error-budget-edge" || f.detector === "error-budget-pending" || f.detector === "error-budget-shrink") && !resolved?.has(f.fingerprint)) {
      // Only a fresh reading that no longer shows the target ends it: no reading (a failed refresh, a restart) is no recovery (#1274, #1520, #1527, #2036).
      out.push({ ...f, streak: 0 });
    } else if (unjudged?.has(f.fingerprint) && !resolved?.has(f.fingerprint)) {
      // Its detector could not look: that is no recovery, and no miss either (#1678).
      out.push({ ...f, streak: 0 });
    } else if (age >= GONE_AFTER_MS || resolved?.has(f.fingerprint)) {
      const g = { ...f, gone: true, streak: 0, ...(f.report ? { missedAt: at } : {}) };
      gone.push(g);
      out.push(g);
    } else {
      // A missed check ends the streak of consecutive sightings.
      out.push({ ...f, streak: 0, ...(f.report ? { missedAt: at } : {}) });
    }
  }
  let dropped = 0;
  // Findings that owe a story or have one are counted apart, so they never crowd out new findings (and are not evicted by them).
  // An open finding that carries an automatic demotion (#647) is held too: evicting it would let it demote a second time.
  const held = (f: Finding) => !!(f.report || f.unaccountedAt || f.due || f.needsYou || (!f.gone && f.autoDemote));
  const plain = out.filter((f) => !held(f));
  const keptStories = out.filter(held);
  const drop = new Set<Finding>();
  if (plain.length > MAX_FINDINGS) {
    // Gone ones go first, then the open ones that were seen longest ago.
    const order = [...plain].sort((a, b) => Number(b.gone) - Number(a.gone) || byLastSeen(a, b));
    for (const f of order.slice(0, plain.length - MAX_FINDINGS)) drop.add(f);
  }
  if (keptStories.length > MAX_STORY_FINDINGS) {
    // Only archived ones (gone, story made, nothing owed) can go, the oldest first.
    const archived = keptStories.filter((f) => f.gone && !f.due && !f.needsYou).sort(byLastSeen);
    for (const f of archived.slice(0, keptStories.length - MAX_STORY_FINDINGS)) drop.add(f);
  }
  if (drop.size) {
    dropped = drop.size;
    const kept = out.filter((f) => !drop.has(f));
    out.length = 0;
    out.push(...kept);
    // What was not stored is not announced: only stored findings are new or gone.
    for (const list of [fresh, gone]) {
      const keep = list.filter((f) => !drop.has(f));
      list.length = 0;
      list.push(...keep);
    }
  }
  out.sort((a, b) => Number(a.gone) - Number(b.gone) || RANK[a.severity] - RANK[b.severity] || byLastSeen(b, a));
  return { findings: out, fresh, gone, dropped };
}

const isTime = (x: unknown): x is string => typeof x === "string" && !Number.isNaN(Date.parse(x));
const validReport = (r: unknown): r is StoryRef => {
  const x = r as StoryRef;
  return !!x && typeof x === "object" && typeof x.repo === "string" && Number.isSafeInteger(x.issue) && x.issue >= 1 && typeof x.url === "string" && isTime(x.at)
    && typeof x.seen === "number" && (x.lookedAt === undefined || isTime(x.lookedAt)) && (x.closedAt === undefined || isTime(x.closedAt))
    && (x.muted === undefined || typeof x.muted === "boolean")
    && (x.fixCommit === undefined || (typeof x.fixCommit === "string" && /^[0-9a-f]{40}$/.test(x.fixCommit)))
    && (x.clockAt === undefined || isTime(x.clockAt)) && (x.seenAfter === undefined || isTime(x.seenAfter))
    && (x.fixedAt === undefined || isTime(x.fixedAt)) && (x.notedAt === undefined || isTime(x.notedAt))
    && (x.workedMs === undefined || (typeof x.workedMs === "number" && Number.isFinite(x.workedMs) && x.workedMs >= 0))
    && (x.clockWhy === undefined || x.clockWhy === "update" || x.clockWhy === "restart" || x.clockWhy === "waited")
    && (x.fixNote === undefined || x.fixNote === "due" || x.fixNote === "tried");
};
/** A story reference without malformed fields of a shared story: the reference itself stays. */
function tidyReport(r: StoryRef): StoryRef {
  const { cause, shares, noNote, attempt, changed, reservation, ...rest } = r;
  const text = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 1000;
  const tried = tidyAttempt(attempt);
  const files = tidyChanged(changed);
  return { ...rest, ...(goodReservation(reservation) ? { reservation } : {}), ...(text(cause) ? { cause } : {}), ...(text(shares) ? { shares } : {}), ...(noNote === true ? { noNote } : {}), ...(tried ? { attempt: tried } : {}), ...(files ? { changed: files } : {}) };
}
/**
 * A report that fails the full check, reduced to what the count needs (#2001): the repository, the issue, the time it was made and the place it held. The
 * link is only for display (missing: empty). Nothing else is kept, so no half fix state is left. Undefined when the count fields are bad.
 */
function coreReport(r: unknown): StoryRef | undefined {
  if (!r || typeof r !== "object") return undefined;
  const { repo, issue, url, at, seen, reservation } = r as Record<string, unknown>;
  if (typeof repo !== "string" || typeof issue !== "number" || !Number.isSafeInteger(issue) || issue < 1 || !isTime(at)) return undefined;
  return {
    repo, issue, url: typeof url === "string" ? url : "", at, seen: typeof seen === "number" && Number.isFinite(seen) ? seen : 0,
    ...(goodReservation(reservation) ? { reservation } : {}),
  };
}
const shortText = (t: unknown): t is string => typeof t === "string" && t.length > 0 && t.length <= 300;
/** What a story tried, with only well-formed texts; undefined when none is left. */
function tidyAttempt(v: unknown): StoryAttempt | undefined {
  const x = v as { title?: unknown; cause?: unknown } | null | undefined;
  if (!x || typeof x !== "object") return undefined;
  const out: StoryAttempt = { ...(shortText(x.title) ? { title: x.title } : {}), ...(shortText(x.cause) ? { cause: x.cause } : {}) };
  return out.title || out.cause ? out : undefined;
}
/** The changed files of a fix: at most 10 paths of at most 200 characters. An empty list is a known empty change. */
function tidyChanged(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.length <= 10 && v.every((p) => typeof p === "string" && p.length > 0 && p.length <= 200) ? [...v] : undefined;
}
/** An entry of `earlier` with only well-formed fields. */
function tidyEarlier(e: EarlierStory): EarlierStory {
  const attempt = tidyAttempt(e.attempt);
  const changed = tidyChanged(e.changed);
  return {
    repo: e.repo,
    issue: e.issue,
    ...(typeof e.url === "string" ? { url: e.url } : {}),
    ...(isTime(e.closedAt) ? { closedAt: e.closedAt } : {}),
    ...(attempt ? { attempt } : {}),
    ...(typeof e.fixCommit === "string" && /^[0-9a-f]{40}$/.test(e.fixCommit) ? { fixCommit: e.fixCommit } : {}),
    ...(changed ? { changed } : {}),
    ...(isTime(e.seenAfter) ? { seenAfter: e.seenAfter } : {}),
    ...(isTime(e.clockAt) ? { clockAt: e.clockAt } : {}),
    ...(e.clockWhy === "update" || e.clockWhy === "restart" || e.clockWhy === "waited" ? { clockWhy: e.clockWhy } : {}),
  };
}
const VERDICTS = new Set(["bug", "one-off", "person", "template"]);
const WHYS = new Set(["limit", "failed", "unclear", "not_buildable", "unsafe_text"]);
const FACT_KINDS = new Set(["observed", "inferred", "unknown"]);
/** A stored investigation with only well-formed fields; undefined without a time and a verdict. */
function tidyInvestigation(v: unknown): FindingInvestigation | undefined {
  const x = v as Partial<Record<keyof FindingInvestigation, unknown>> | null | undefined;
  if (!x || typeof x !== "object" || !isTime(x.at) || typeof x.verdict !== "string" || !VERDICTS.has(x.verdict)) return undefined;
  if (typeof x.episode !== "string" || !/^[0-9a-f]{16}$/.test(x.episode)) return undefined;
  const text = (t: unknown): t is string => typeof t === "string" && t.length > 0 && t.length <= 300;
  const texts = (a: unknown): a is string[] => Array.isArray(a) && a.length > 0 && a.length <= 6 && a.every(text);
  const facts = Array.isArray(x.facts)
    ? x.facts.slice(0, 6).flatMap((p: unknown) => {
        const q = p as { kind?: unknown; text?: unknown } | null;
        return q && typeof q === "object" && typeof q.kind === "string" && FACT_KINDS.has(q.kind) && text(q.text) ? [{ kind: q.kind as "observed" | "inferred" | "unknown", text: q.text }] : [];
      })
    : [];
  return {
    at: x.at,
    episode: x.episode,
    ...(text(x.title) ? { title: x.title } : {}),
    ...(facts.length ? { facts } : {}),
    ...(texts(x.outOfScope) ? { outOfScope: x.outOfScope } : {}),
    ...(texts(x.criteria) ? { criteria: x.criteria } : {}),
    ...(text(x.verify) ? { verify: x.verify } : {}),
    ...(texts(x.unknowns) ? { unknowns: x.unknowns } : {}),
    verdict: x.verdict as FindingInvestigation["verdict"],
    ...(text(x.for) ? { for: x.for } : {}),
    ...(typeof x.why === "string" && WHYS.has(x.why) ? { why: x.why as FindingInvestigation["why"] } : {}),
    ...(text(x.cause) ? { cause: x.cause } : {}),
    ...(texts(x.where) ? { where: x.where } : {}),
    ...(texts(x.reproduce) ? { reproduce: x.reproduce } : {}),
    ...(text(x.todo) ? { todo: x.todo } : {}),
    ...(text(x.tried) ? { tried: x.tried } : {}),
    ...(text(x.different) ? { different: x.different } : {}),
  };
}

function tidyFixFailed({ count, at, from, runs }: NonNullable<Finding["fixFailed"]>): NonNullable<Finding["fixFailed"]> {
  const named = Array.isArray(runs) && runs.every((r) => !!r && typeof r === "object" && typeof r.run === "string" && isTime(r.at));
  // A malformed list takes `from` with it: with `from` alone, the runs counted after it would count again.
  const broken = runs !== undefined && !named;
  return { count, at, ...(isTime(from) && !broken ? { from } : {}), ...(named ? { runs: runs.map((r) => ({ run: r.run, at: r.at })) } : {}) };
}

const reducedReport = (r: unknown): { report?: StoryRef } => {
  const core = coreReport(r);
  return core ? { report: core } : {};
};

/** The mark of a story that cannot be counted (see `unaccountedAt`): the stored one, or a new one for a report without a usable reference. */
function unaccounted(report: unknown, mark: unknown): { unaccountedAt?: string } {
  const bad = report !== undefined && !coreReport(report);
  if (!bad && mark === undefined) return {};
  const now = Date.now();
  // A time in the future or a bad one is "now"; of two marks the later one holds.
  const time = (v: unknown): number => (isTime(v) ? Math.min(Date.parse(v), now) : now);
  const at = Math.max(...(mark === undefined ? [] : [time(mark)]), ...(bad ? [time((report as { at?: unknown } | null)?.at)] : []));
  return at >= now - STORY_COUNT_DAYS * 86_400_000 ? { unaccountedAt: new Date(at).toISOString() } : {};
}

/** The optional fields of a stored finding: a malformed one is dropped, the finding stays. */
function tidy(f: Finding): Finding {
  const { evidenceAt, detectableAt, days, due, report, missedAt, streak, skipped, fixFailed, quietStart, earlier, tries, needsYou, autoDemote, investigation, unaccountedAt, ...rest } = f;
  const checked = tidyInvestigation(investigation);
  // A person's item belongs to its verdict. A stored verdict that cannot be read (for example one from before `episode`) is
  // dropped, so its item goes with it: otherwise nothing can see that the item is stale and it stays out of the reports (#1358).
  const orphanPerson = !checked && !!investigation && typeof investigation === "object" && (investigation as { verdict?: unknown }).verdict === "person";
  return {
    ...rest,
    ...(checked ? { investigation: checked } : {}),
    ...(isTime(evidenceAt) ? { evidenceAt } : {}),
    ...(isTime(detectableAt) ? { detectableAt } : {}),
    ...(Number.isInteger(streak) && streak! >= 0 ? { streak } : {}),
    ...(Array.isArray(days) && days.every((d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) ? { days: days.slice(-3) } : {}),
    ...(isTime(due) ? { due } : {}),
    ...(validReport(report) ? { report: tidyReport(report) } : reducedReport(report)),
    ...unaccounted(report, unaccountedAt),
    ...(isTime(missedAt) ? { missedAt } : {}),
    ...(fixFailed && typeof fixFailed === "object" && Number.isInteger(fixFailed.count) && fixFailed.count > 0 && isTime(fixFailed.at) ? { fixFailed: tidyFixFailed(fixFailed) } : {}),
    ...(quietStart === true ? { quietStart } : {}),
    ...(Array.isArray(earlier) && earlier.length <= MAX_EARLIER && earlier.every((e) => !!e && typeof e === "object" && typeof e.repo === "string" && Number.isInteger(e.issue)) ? { earlier: earlier.map(tidyEarlier) } : {}),
    ...(Number.isInteger(tries) && tries! >= 0 ? { tries } : {}),
    ...(isTime(needsYou) && !orphanPerson ? { needsYou } : {}),
    ...(autoDemote && typeof autoDemote === "object" && isTime(autoDemote.at) && Array.isArray(autoDemote.left) && autoDemote.left.length <= 100 && autoDemote.left.every((k) => typeof k === "string" && k.length <= 300) ? { autoDemote: { at: autoDemote.at, left: [...autoDemote.left] } } : {}),
    ...(Array.isArray(skipped) && skipped.length <= 10 && skipped.every((x) => typeof x === "string" && x.length <= 40) ? { skipped } : {}),
  };
}

const SEVERITIES = new Set(["critical", "major", "minor"]);
const valid = (f: unknown): f is Finding => {
  const x = f as Finding;
  return !!x && typeof x === "object" && typeof x.detector === "string" && typeof x.fingerprint === "string" && SEVERITIES.has(x.severity)
    && typeof x.summary === "string" && typeof x.firstSeen === "string" && typeof x.lastSeen === "string"
    && typeof x.count === "number" && typeof x.gone === "boolean" && !!x.evidence && typeof x.evidence === "object";
};

/** Reads the findings and changes nothing. A missing file is empty; a file that cannot be read is empty and `broken`. */
export function readFindings(file = findingsFile()): { findings: Finding[]; broken: boolean } {
  if (!existsSync(file)) return { findings: [], broken: false };
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as { findings?: unknown };
    if (!Array.isArray(data.findings) || !data.findings.every(valid)) throw new Error("wrong shape");
    return { findings: data.findings.map(tidy), broken: false };
  } catch {
    return { findings: [], broken: true };
  }
}

/** Reads the findings. A missing file is empty. A broken file is kept as `<file>.broken` and reads as empty. */
export function loadFindings(file = findingsFile()): { findings: Finding[]; broken: boolean } {
  const r = readFindings(file);
  if (r.broken) {
    try {
      renameSync(file, `${file}.broken`);
    } catch {
      // nothing more to do: the file is read as empty anyway
    }
  }
  return r;
}

/** Writes through a temporary file, so a crash never leaves half a file. */
export function saveFindings(findings: Finding[], file = findingsFile()): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, findings }, null, 1));
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

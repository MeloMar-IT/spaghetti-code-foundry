import type { MonitorConfig } from "../config.js";
import { errorLine } from "../errors.js";
import { ghLogin, type RateReading, type RestIssue } from "../github.js";
import { safeTestFile } from "../self-update-tests.js";
import { ROLLBACK_DETECTOR } from "../environments/watch-store.js";
import { storeFor } from "../stories/store.js";
import { LABEL_WORDS } from "../words.js";
import { attemptsOf } from "./attempts.js";
import { causeOf, fixNoteFor, joinStory, openSiblings, recoveredCause, storyMarkerKey, storyMates } from "./cause.js";
import { cleanLines, cleanTestNames, type CleanDeps, type Names } from "./clean.js";
import { episodeOf, type Finding, type FindingInvestigation, type Severity, type StoryAttempt, type StoryRef } from "./findings.js";
import { cleanAnswer, heldOneOff, MAX_INVESTIGATIONS_PER_CHECK } from "./investigate.js";
import { buildableParts, checkStoryText, handedToPerson, type BuildableParts } from "./story-shape.js";
import { cameBack as fixCameBack, fixState, forgetFix, MAX_TRIES, mayFollow, triesOf } from "./fix.js";
import type { LogEntry, Mute, Verdict } from "./guard.js";
import { placesTaken, readMade } from "./story-ledger.js";
import { muteFor } from "./mutes.js";
import { bugStoryMade, recordRepair } from "./repair-log.js";
import { buildStory, explicitlyOwn, fixedComment, hashIn, isFixedComment, markerHash, seenAgainComment, type BuiltinSteps } from "./story.js";
import { withStoryLock } from "./story-lock.js";
import { buildLabelFor } from "./build-label.js";
import { isAskDetector } from "./work-detectors.js";

export { buildLabelFor };

const HOUR = 3_600_000;
const RANK: Record<Severity, number> = { critical: 0, major: 1, minor: 2 };
/** The "seen again" comment goes out at most this often per story. It is also how often a story of a finding that is not seen is looked at. */
export const COMMENT_EVERY_MS = 6 * HOUR;
/** At most this many calls to GitHub in one check (the manager's own reads of the request limit come on top). */
export const CALL_BUDGET = 6;
const CALL_TIMEOUT_MS = 20_000;
/** The skip reason of a finding that an admin muted. */
const MUTED = "muted";
/** The skip reason of a finding of a detector that asks first: its story is only made when an admin approves it. */
const ASK = "ask";
/** Pages (100 open stories each) searched for an open story by its marker: in a check (within CALL_BUDGET), and for "make a story now". */
const LOOKUP_PAGES = 3;
const NOW_LOOKUP_PAGES = 10;
/** The least number of calls a check keeps free after the search: one label and the story. */
const CREATE_CALLS = 2;
/** A partly read list of open stories is continued by the next checks for this long after its last page; then it starts again. */
const SCAN_KEEP_MS = COMMENT_EVERY_MS;

/** A search of the open stories with one label that spans checks: the next page to read, when it was last read, and the stories read so far. */
interface Scan { next: number; at: number; stories: Map<string, RestIssue> }

export interface Label { name: string; color: string; description: string }
const BUG: Label = { name: "bug", color: "d73a4a", description: "Something isn't working" };
const ENHANCEMENT: Label = { name: "enhancement", color: "a2eeef", description: "New feature or request" };

/**
 * The detectors whose stories do not get `bug`, but these labels and the build label. There is one story per thing (such as a test file), so before one is made all open
 * stories with its first label are searched for the marker.
 */
const STORY_LABELS: Readonly<Record<string, readonly Label[]>> = { "slow-test-file": [ENHANCEMENT] };
const ownLabels = (detector: string): readonly Label[] | undefined => (Object.hasOwn(STORY_LABELS, detector) ? STORY_LABELS[detector] : undefined);

/** The labels of a new story of a detector. The story is looked up by the first one. */
export function storyLabels(detector: string, buildLabel: string | undefined): Label[] {
  const own = ownLabels(detector);
  return [...(own ?? [BUG]), ...(buildLabel ? [{ name: buildLabel, color: "c2410c", description: LABEL_WORDS.trigger }] : [])].filter((l, i, all) => all.findIndex((x) => x.name === l.name) === i);
}

export const GAP_LABEL: Label = { name: "postmortem-gap", color: "5319e7", description: "A story for a gap an incident showed" };

/** The labels of a story for a gap of a postmortem: the build label only when the autonomy level lets the story be built. */
export function gapStoryLabels(buildLabel: string | undefined, allowed: boolean): Label[] {
  return [ENHANCEMENT, GAP_LABEL, ...(allowed && buildLabel ? [{ name: buildLabel, color: "c2410c", description: LABEL_WORDS.trigger }] : [])];
}

/** `complete`: every open story with the label was read. `calls`: how many calls it took. */
interface Lookup { stories: Map<string, RestIssue>; calls: number; complete: boolean }

/** The open stories with a label, by marker hash, from at most `pages` pages. */
async function openStories(target: string, label: string, pages: number): Promise<Lookup> {
  const r = await storeFor(target).listOpenByLabelPages(label, { fromPage: 1, pages, timeoutMs: CALL_TIMEOUT_MS });
  const complete = r.next === 1;
  // A later page that failed was a call too.
  const calls = r.pages.size + (!complete && r.pages.size < pages ? 1 : 0);
  return { stories: storiesByMarker([...r.pages.values()].flat()), calls, complete };
}

export interface ReporterDeps {
  config: () => MonitorConfig;
  /** The label that makes a watcher build an issue of this repository; undefined when no watcher does. */
  buildLabel: (repo: string) => string | undefined;
  names: (target: string) => Names;
  builtinSteps: () => BuiltinSteps;
  rateLimit?: () => RateReading | undefined;
  /** May bug stories be made now? Asked at the top of a check and again before each call that makes or touches a story. Without it, always. */
  guard?: () => Verdict;
  /** Writes one line to the monitor's own log (a story made or skipped, with the reason). */
  record?: (entry: LogEntry) => void;
  /** Holds a place of the day limit just before a story is made (#2001). Synchronous. Throws when it cannot be saved: no story is made then. Returns the reservation. */
  reserve?: (r: { detector: string; repo: string; fingerprint: string }) => string;
  /** Gives a reservation back when it is certain that no story was made. Never throws; a failure leaves the place counting. */
  release?: (reservation: string) => void;
  /** The product-fault stories that may exist but are not counted yet (their places of the day limit); undefined: cannot be read. */
  pendingFaults?: () => number | undefined;
  /** The admin's mutes in force at a time. Asked at the top of a check and again right before a story or a comment. Without it, nothing is muted. */
  mutes?: (now: Date) => Mute[];
  /** Does the detector ask first? Default: its class in `detectorInfo()`. */
  asks?: (detector: string) => boolean;
  /** The server log: only a cleaned error line goes there. */
  log?: (msg: string) => void;
  /** Looks at a finding before its story is made (see investigate.ts). Undefined: switched off. Without it, no finding is looked at. */
  investigate?: (f: Finding, target: string, now: Date) => Promise<FindingInvestigation | undefined>;
  /** For tests. */
  clean?: CleanDeps;
}

/**
 * Is it certain that a failed create made no story? Only when GitHub answered that it refused the request. After any other failure (a
 * timeout, a dropped connection, a server error, an answer that cannot be read) the story may exist, so its place stays held (#2001).
 */
export const createRefused = (e: unknown): boolean =>
  e instanceof Error && (e as Error & { killed?: unknown }).killed !== true && /\(HTTP (?:400|401|403|404|410|422|429)\)/.test(e.message);

/** The story of each finding on GitHub, by marker hash: an open one wins (the oldest of them), else the newest closed one. */
export function storiesByMarker(issues: RestIssue[]): Map<string, RestIssue> {
  const byHash = new Map<string, RestIssue>();
  for (const i of issues) {
    const h = hashIn(i.body ?? undefined);
    if (!h) continue;
    const have = byHash.get(h);
    const isOpen = (x: RestIssue) => x.state === "open";
    if (!have || (isOpen(i) && (!isOpen(have) || i.number < have.number)) || (!isOpen(i) && !isOpen(have) && i.number > have.number)) byHash.set(h, i);
  }
  return byHash;
}

/**
 * Applies what GitHub says about a story to its finding (changes `f`). A story that was made but whose save was lost is
 * taken up: it counts as a try. Returns true when the story was closed as not planned.
 */
export function adoptIssue(f: Finding, issue: RestIssue, target: string, stamp: string): boolean {
  const m = f.report && same(f.report.repo, target) ? f.report : undefined;
  const known = m?.issue === issue.number || (f.earlier ?? []).some((e) => same(e.repo, target) && e.issue === issue.number);
  if (!known) {
    f.tries = triesOf(f) + 1;
    delete f.needsYou;
  }
  delete f.unaccountedAt; // GitHub gave the reference back: the count can be told again
  // A story recovered here gets the cause its text proves, so others can join it; unknown when that cannot be proven (#1407).
  const cause = known ? undefined : recoveredCause(f, issue.body);
  // What a story that is taken up tried is only its title, from GitHub (a title with a hidden comment is not kept).
  const title = known || typeof issue.title !== "string" || issue.title.includes("<!--") ? undefined : issue.title;
  const tried = title ? attemptOf(title) : undefined;
  const r: StoryRef = m && m.issue === issue.number ? { ...m } : { repo: target, issue: issue.number, url: issue.html_url, at: issue.created_at, seen: 0, lookedAt: stamp, ...(cause ? { cause } : {}), ...(tried?.title ? { attempt: tried } : {}) };
  let next: StoryRef = r;
  let notPlanned = false;
  if (issue.state === "open") {
    // Open again: the clock and the verdict are forgotten.
    next = forgetFix(r);
    delete next.closedAt;
    delete next.muted;
    delete f.due;
  } else if (!issue.state_reason || issue.state_reason === "completed") {
    const closed = issue.closed_at ?? r.closedAt ?? stamp;
    // Closed at another time (reopened and closed again): the fix state starts over.
    next = r.closedAt !== undefined && Date.parse(r.closedAt) !== Date.parse(closed) ? forgetFix(r) : r;
    next.closedAt = closed;
    delete next.muted;
  } else {
    next = forgetFix(r);
    next.muted = true;
    delete f.due;
    notPlanned = true;
  }
  f.report = next;
  return notPlanned;
}

/** Why "make a story now" made none. */
export type StoryNowCode = "unknown" | "no_target" | "gone" | "off" | "unreadable" | "exists" | "muted" | "two_tries" | "incomplete" | "text_check" | "github";
/** `made: false`: the story was already on GitHub (its save was lost) and is taken up. */
export type StoryNowResult = { ok: true; made: boolean; issue: number; url: string } | { ok: false; code: StoryNowCode };

export interface ReportResult {
  findings: Finding[];
  /** What was done (one line each). */
  actions: string[];
  /** What waits or is wrong, as plain sentences (shown on the monitor's card). */
  notes: string[];
  /** How many bug stories this check made. */
  made?: number;
  /** The investigations this check started (a verdict came back); they count against MAX_INVESTIGATIONS_PER_CHECK. */
  investigated?: number;
  /** The calls to GitHub this check has spent in all (the ones passed in and its own). */
  calls?: number;
}

const same = (a: string | undefined, b: string | undefined) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

/** "file (N s)" for each entry that really is a safe test file and a time. */
const slowFiles = (list: Finding["evidence"]["slowest"]): string[] =>
  (Array.isArray(list) ? list : []).filter((s) => safeTestFile(s?.file) && Number.isFinite(s.seconds) && s.seconds >= 0).map((s) => `${s.file} (${s.seconds} s)`);

/** The cleaned log lines, test names and slow files of a finding for its story; undefined when they cannot be cleaned (or the finding is about another repository). */
export async function storyEvidence(f: { detector: string; repo?: string; evidence?: Finding["evidence"] }, target: string, names: Names, deps?: CleanDeps): Promise<{ lines: string[] | undefined; linesLeftOut: number; tests: string[] | undefined; slowest: string[] | undefined; localIssues: boolean }> {
  const foreign = (f.repo !== undefined && !same(f.repo, target)) || (f.evidence?.repos ?? []).some((r) => !same(r, target));
  const localIssues = explicitlyOwn(f, target);
  const raw = f.evidence?.lines ?? [];
  const tests = f.evidence?.tests ?? [];
  const slow = slowFiles(f.evidence?.slowest);
  const cleaned = raw.length === 0 ? { lines: [], leftOut: 0 } : foreign ? undefined : await cleanLines(raw, names, deps, f.detector);
  return {
    localIssues,
    lines: cleaned?.lines,
    linesLeftOut: cleaned?.leftOut ?? 0,
    tests: tests.length === 0 ? [] : foreign ? undefined : await cleanTestNames(tests, names, deps),
    slowest: slow.length === 0 ? [] : foreign ? undefined : await cleanTestNames(slow, names, deps),
  };
}
/** The reference of a story made just now, with the cause it was made for. */
function newStory(f: Finding, target: string, issue: RestIssue, stamp: string, tried?: StoryAttempt, reservation?: string): StoryRef {
  const cause = causeOf(f);
  return { repo: target, issue: issue.number, url: issue.html_url, at: stamp, seen: 0, lookedAt: stamp, ...(reservation ? { reservation } : {}),...(cause ? { cause } : {}), ...(tried && (tried.title || tried.cause) ? { attempt: tried } : {}) };
}

/** What a story tried, to be kept with it (#1360): its title and, for a buildable story, its cleaned cause. Texts are cut to what is stored. */
function attemptOf(title: string, cause?: string): StoryAttempt {
  const cut = (t: string | undefined) => (t ? t.replace(/\s+/g, " ").trim().slice(0, 300) : undefined);
  const t = cut(title);
  const c = cut(cause);
  return { ...(t ? { title: t } : {}), ...(c ? { cause: c } : {}) };
}

const plural = (n: number) =>`${n} bug ${n === 1 ? "story waits" : "stories wait"}`;
const stories = (n: number) => `${n} new bug ${n === 1 ? "story" : "stories"}`;
// "at most 3 new bug stories a day" / "at most 1 new bug story per check"

/** Writes bug stories for findings that last, once each, within limits. State lives in the findings (`due`, `report`). */
export class Reporter {
  /** `target|label` of labels this process knows to exist. Only a call that succeeded adds to it. */
  private labelsOk = new Set<string>();
  /** The searches of the automatic check that are not finished yet, by `target|label`. */
  private scans = new Map<string, Scan>();

  constructor(private d: ReporterDeps) {}

  /**
   * One step of the search for the open stories with a label, for the automatic check: at most `pages` pages, continued where
   * the last check stopped. Complete only when the last page was read in this search (no story with a marker can be missing).
   */
  private async scanOpen(target: string, label: string, pages: number, now: number): Promise<Lookup> {
    const key = `${target}|${label}`;
    const have = this.scans.get(key);
    const s: Scan = have && now - have.at < SCAN_KEEP_MS ? have : { next: 1, at: now, stories: new Map() };
    const r = await storeFor(target).listOpenByLabelPages(label, { fromPage: s.next, pages, timeoutMs: CALL_TIMEOUT_MS });
    for (const [hash, issue] of storiesByMarker([...r.pages.values()].flat())) if (!s.stories.has(hash)) s.stories.set(hash, issue);
    // A later page that failed was a call too.
    const calls = r.pages.size + (r.next !== 1 && r.pages.size < pages ? 1 : 0);
    if (r.next === 1) {
      this.scans.delete(key);
      return { stories: new Map(s.stories), calls, complete: true };
    }
    this.scans.set(key, { next: r.next, at: now, stories: s.stories });
    return { stories: new Map(s.stories), calls, complete: false };
  }

  private asks(f: Finding): boolean {
    return (this.d.asks ?? isAskDetector)(f.detector);
  }

  /**
   * An admin asked for the bug story of one finding. The waiting rules (severity, how long, the limits, the quiet time, the
   * circuit breaker) do not apply. The off switch, the mutes, "only once" and the two tries do. Makes at most that one story
   * (or takes up the one that is on GitHub already) and calls `save` with the changed finding. Never throws.
   */
  storyNow(input: Finding[], fingerprint: string, now: Date, by: string, save: (f: Finding) => void): Promise<StoryNowResult> {
    const target = this.d.config().report_to;
    const make = () => this.makeOne(input, fingerprint, now, by, save);
    return target ? withStoryLock(target, make) : make();
  }

  private async makeOne(input: Finding[], fingerprint: string, now: Date, by: string, save: (f: Finding) => void): Promise<StoryNowResult> {
    const no = (code: StoryNowCode): StoryNowResult => ({ ok: false, code });
    const found = input.find((x) => x.fingerprint === fingerprint);
    // a rollback proposal is decided on the repository page: it never gets a bug story (#1793)
    if (!found || found.detector === ROLLBACK_DETECTOR) return no("unknown");
    const target = this.d.config().report_to;
    if (!target) return no("no_target");
    if (found.gone) return no("gone");
    const f: Finding = { ...found };
    const stamp = now.toISOString();
    /** The switch is read again after every wait: off and an unreadable file stop it, the other verdicts do not. */
    const stopped = (): StoryNowResult | undefined => {
      const v = this.d.guard?.();
      return v && !v.go && (v.reason === "off" || v.reason === "unreadable") ? no(v.reason) : undefined;
    };
    const stop = stopped();
    if (stop) return stop;
    // A finding that asks first gets its next story here too (an approval), once the one it has did not fix it.
    const previous = f.report && same(f.report.repo, target) ? f.report.issue : undefined;
    // So does one the investigation handed to a person.
    const handed = !!f.needsYou && f.investigation?.verdict === "person";
    if (previous !== undefined && !((this.asks(f) || handed) && mayFollow(f))) return no("exists");
    if (muteFor(this.d.mutes?.(now) ?? [], f)) return no(MUTED);
    if (triesOf(f) >= MAX_TRIES) return no("two_tries");
    const rate = this.d.rateLimit?.();
    const core = rate && now.getTime() - Date.parse(rate.at) < HOUR ? rate.resources.core : undefined;
    if (core && core.remaining === 0 && core.reset * 1000 > now.getTime()) return no("github");
    try {
      const wanted = storyLabels(f.detector, this.d.buildLabel(target));
      const lookup = ownLabels(f.detector) ? await openStories(target, wanted[0]!.name, NOW_LOOKUP_PAGES) : undefined;
      const listed = lookup?.stories ?? storiesByMarker(await storeFor(target).listByLabel(BUG.name, CALL_TIMEOUT_MS));
      let match = listed.get(markerHash(f.fingerprint));
      // The story that is followed up may be outside the newest 100: it is read, as it may be open again.
      if (!match && previous !== undefined) match = (await storeFor(target).get(previous, CALL_TIMEOUT_MS)) ?? undefined;
      const afterList = stopped();
      if (afterList) return afterList;
      if (match) {
        const number = match.number;
        const old = previous !== undefined && (number === previous || (f.earlier ?? []).some((e) => same(e.repo, target) && e.issue === number));
        // A story that is not known was made before, and the save or the answer was lost: taken up, and it counts as a try.
        adoptIssue(f, match, target, stamp);
        // A story this finding had already, still closed and still to be followed up, does not stand in for the new one.
        if (!(old && match.state !== "open" && mayFollow(f))) {
          save(f);
          return { ok: true, made: false, issue: number, url: match.html_url };
        }
      }
      // Not every open story was read: one with this marker cannot be ruled out, so none is made.
      if (lookup && !lookup.complete) return no("incomplete");
      // A finding with the same cause has an open story: joined once GitHub says it is open still.
      for (const lead of openSiblings(f, input, target)) {
        const number = lead.report!.issue;
        const hit = listed.get(markerHash(storyMarkerKey(lead)));
        const issue = hit?.number === number ? hit : await storeFor(target).get(number, CALL_TIMEOUT_MS);
        const afterRead = stopped();
        if (afterRead) return afterRead;
        if (issue?.state !== "open") continue;
        if (muteFor(this.d.mutes?.(now) ?? [], f)) return no(MUTED);
        joinStory(f, lead, stamp);
        save(f);
        this.d.record?.({ event: "story-shared", detector: f.detector, fingerprint: f.fingerprint, repo: target, issue: number, by });
        return { ok: true, made: false, issue: number, url: issue.html_url };
      }
      for (const l of wanted.filter((x) => !this.labelsOk.has(`${target}|${x.name}`))) {
        await storeFor(target).createLabelIfMissing(l.name, l.color, l.description, CALL_TIMEOUT_MS);
        this.labelsOk.add(`${target}|${l.name}`);
        const afterLabel = stopped();
        if (afterLabel) return afterLabel;
      }
      const names = this.d.names(target);
      const story = buildStory(f, { ...(await storyEvidence(f, target, names, this.d.clean)), previous, builtinSteps: this.d.builtinSteps(), names, attempts: attemptsOf(f, target) });
      if ((await checkStoryText(story, f.fingerprint, names, this.d.clean)) !== "ok") return no("text_check");
      const late = stopped();
      if (late) return late;
      if (muteFor(this.d.mutes?.(now) ?? [], f)) return no(MUTED);
      // The place is held in the count before the story exists (#2001); nothing is awaited between here and the create.
      let held: string | undefined;
      try {
        held = this.d.reserve?.({ detector: f.detector, repo: target, fingerprint: f.fingerprint });
      } catch (e) {
        this.d.log?.(`bug stories: ${errorLine((e as Error).message)}`);
        return no("unreadable");
      }
      let issue: RestIssue;
      try {
        issue = await storeFor(target).create({ title: story.title, body: story.body, labels: wanted.map((l) => l.name) }, CALL_TIMEOUT_MS);
      } catch (e) {
        for (const l of wanted) this.labelsOk.delete(`${target}|${l.name}`);
        if (held && createRefused(e)) this.d.release?.(held);
        throw e;
      }
      // Written before the local save: a story that exists on GitHub must show in the log even when the save fails.
      this.d.record?.({ event: "story-made", detector: f.detector, fingerprint: f.fingerprint, repo: target, issue: issue.number, by, ...(held ? { reservation: held } : {}) });
      f.tries = triesOf(f) + 1;
      delete f.needsYou;
      delete f.due;
      delete f.skipped;
      delete f.investigation;
      f.report = newStory(f, target, issue, stamp, attemptOf(story.title), held);
      save(f);
      return { ok: true, made: true, issue: issue.number, url: issue.html_url };
    } catch (e) {
      this.d.log?.(`bug stories: ${errorLine((e as Error).message)}`);
      return no("github");
    }
  }

  /** `used`: calls to GitHub this check has spent already; they count against CALL_BUDGET. */
  report(input: Finding[], now: Date, save: (findings: Finding[]) => void, used = 0): Promise<ReportResult> {
    const target = this.d.config().report_to;
    const check = () => this.reportAll(input, now, save, used);
    return target ? withStoryLock(target, check) : check();
  }

  private async reportAll(input: Finding[], now: Date, save: (findings: Finding[]) => void, used: number): Promise<ReportResult> {
    const cfg = this.d.config();
    const target = cfg.report_to;
    if (!target) return { findings: input, actions: [], notes: [], made: 0, calls: used };
    const { per_day, per_check } = cfg.report_limits;
    const findings = input.map((f) => ({ ...f }));
    const actions: string[] = [];
    const notes: string[] = [];
    const t = now.getTime();
    const stamp = now.toISOString();
    let touched = false;
    let made = 0;
    let investigated = 0;
    // The calls to GitHub of this check so far (the ones passed in, and the ones this check made): handed to the next steps.
    let calls = used;
    const commit = () => {
      save(findings);
      touched = false;
    };
    const done = (): ReportResult => {
      for (const f of findings) {
        // Nothing owed any more (made, gone, adopted): the reasons are written again if it comes back.
        if (f.skipped && !(f.due && !muted(f) && !open(f)) && !owes(f) && !(f.skipped.includes(ASK) && asks(f) && !f.gone && !mine(f))) {
          delete f.skipped;
          touched = true;
        }
      }
      for (const f of findings) {
        if (!(f.report && same(f.report.repo, target) && f.report.muted && !f.gone)) continue;
        const text = `Bug story #${f.report.issue} was closed as not planned: no new story until it is reopened.`;
        if (!notes.includes(text)) notes.push(text); // once for a shared story
      }
      if (touched) commit();
      return { findings, actions, notes, made, calls, investigated };
    };

    const seenNow = (f: Finding) => !f.gone && f.lastSeen === stamp;
    const mine = (f: Finding): StoryRef | undefined => (f.report && same(f.report.repo, target) ? f.report : undefined);
    const open = (f: Finding) => !!mine(f) && !mine(f)!.closedAt && !mine(f)!.muted;
    const muted = (f: Finding) => !!mine(f)?.muted;
    const ripe = (f: Finding) => (f.severity === "minor" ? (f.days?.length ?? 0) >= 3 : (f.streak ?? f.count) >= 2);
    /** The problem is back after its story was closed as completed: the fix runs (the clock started), new proof was seen, and the usual rule is met. */
    const cameBack = (f: Finding): boolean => fixCameBack(f, { target, stamp });
    /** A story is owed for this finding (it is seen now, lasts, and has no story or a closed one). */
    const wouldOwe = (f: Finding): boolean => {
      if (!seenNow(f) || muted(f) || heldOneOff(f, t)) return false;
      const m = mine(f);
      return (!m && ripe(f)) || (!!m?.closedAt && cameBack(f));
    };
    /** Two bug stories were made since the count started: a third is not made, a person decides. */
    const spent = (f: Finding): boolean => triesOf(f) >= MAX_TRIES;
    /** A finding that asks first is never owed a story: an admin approves it. It still goes to a person after two tries. */
    const asks = (f: Finding): boolean => this.asks(f);
    const owes = (f: Finding): boolean => !asks(f) && wouldOwe(f) && !spent(f) && !f.needsYou;
    /** The gate: once it has said no in this check, it stays no. */
    let shut = undefined as Extract<Verdict, { go: false }> | undefined; // set by go(); the cast keeps TypeScript from narrowing it to undefined
    const go = (): boolean => {
      if (!shut) {
        const v = this.d.guard?.() ?? { go: true as const };
        if (!v.go) shut = v;
      }
      return !shut;
    };
    /** The admin's mutes: read at the top, and again right before a story or a comment (a mute may come in during the check). */
    let mutes = this.d.mutes?.(now) ?? [];
    const muteOf = (f: Finding) => muteFor(mutes, f);
    const markDue = (f: Finding) => {
      if (shut || f.due || !owes(f) || muteOf(f)) return;
      f.due = stamp;
      touched = true;
    };
    /** Writes a skipped story to the log, once per finding and reason. */
    const skip = (f: Finding, reason: string, by?: Mute) => {
      // A mute is remembered with its id (`muted:<id>`): another mute that takes over is logged again with its own reason.
      const key = by ? `${reason}:${by.id}` : reason;
      if (f.skipped?.includes(key)) return;
      f.skipped = [...(f.skipped ?? []).filter((r) => !by || !r.startsWith(`${reason}:`)), key];
      touched = true;
      this.d.record?.({ event: "story-skipped", reason, detector: f.detector, fingerprint: f.fingerprint, repo: target, ...(by ? { mute: by.id, text: by.reason, ...(by.until ? { until: by.until } : {}) } : {}) });
    };
    /** A muted finding that would be owed a story (or is owed one): the reason is logged once; nothing else happens. */
    const skipMuted = (f: Finding) => {
      const m = muteOf(f);
      if (m && (owes(f) || (f.due && !muted(f) && !open(f)))) skip(f, MUTED, m);
    };

    go(); // 1. May stories be made at all? A closed gate owes nothing new.

    // 2. Seen again.
    for (const f of findings) {
      const m = seenNow(f) ? mine(f) : undefined;
      if (m) {
        f.report = { ...m, seen: m.seen + 1 };
        touched = true;
      }
    }
    // 3. What is owed now.
    for (const f of findings) {
      if (asks(f)) {
        // Owed before its detector asked first: nothing is made alone now.
        if (f.due) {
          delete f.due;
          touched = true;
        }
        if (seenNow(f) && !mine(f) && !muteOf(f)) skip(f, ASK);
      }
      markDue(f);
    }

    for (const f of findings) {
      // A mute that ended: the reason is written again if the finding is muted again.
      if (f.skipped?.some((r) => r.startsWith(`${MUTED}:`)) && !muteOf(f)) {
        const left = f.skipped.filter((r) => !r.startsWith(`${MUTED}:`));
        if (left.length) f.skipped = left;
        else delete f.skipped;
        touched = true;
      }
      skipMuted(f);
    }

    /** Findings that would be owed a story but have used their tries: they become "needs you" once GitHub has been asked. */
    const handOver = () => findings.filter((f) => wouldOwe(f) && spent(f) && !f.needsYou && !muteOf(f));
    const queueOf = () => findings.filter((f) => f.due && !muted(f) && !open(f) && !muteOf(f)).sort((a, b) => RANK[a.severity] - RANK[b.severity] || Date.parse(a.due!) - Date.parse(b.due!));
    // A shared story is one story.
    // Every story made today (the Reporter's and the product faults', #1804) is counted in monitor-stories.json (#1852). A story of a finding
    // that the count does not have yet (made in this check) is added by its report reference. The count also takes the stories saved in
    // monitor-findings.json that are not in it yet (#1985). A count that cannot be read uses up the day.
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const ledgerMade = readMade(dayStart, { now });
    // The pending bug stories of product faults may already exist uncounted (a create whose answer got lost): they hold their places too (#1852).
    // A fault file that cannot be read gives undefined, and `placesTaken` then uses up the day (#1990).
    const pendingFaults = this.d.pendingFaults ? this.d.pendingFaults() : 0;
    const madeToday = () => placesTaken(dayStart, ledgerMade, findings.flatMap((f) => (f.report ? [{ repo: f.report.repo, issue: f.report.issue, at: f.report.at }] : [])), pendingFaults) ?? per_day;
    const siblings = (f: Finding) => openSiblings(f, findings, target);
    const allowedNow = () => Math.max(0, Math.min(per_check, per_day - madeToday()));
    let queue = queueOf();
    const look = findings.filter((f) => seenNow(f) && !muteOf(f) && mine(f) && t - Date.parse(mine(f)!.lookedAt ?? mine(f)!.at) >= COMMENT_EVERY_MS);
    const lookedAt = (f: Finding) => Date.parse(mine(f)!.lookedAt ?? mine(f)!.at);
    /** Stories of findings that are not seen now, not asked about for 6 hours (a close or a reopen is noticed this way), oldest first. */
    const quiet = findings.filter((f) => !seenNow(f) && mine(f) && !mine(f)!.muted && !muteOf(f) && t - lookedAt(f) >= COMMENT_EVERY_MS).sort((a, b) => lookedAt(a) - lookedAt(b));
    for (const f of findings) {
      if (!mine(f)?.fixNote || fixNoteFor(f, findings) !== "drop") continue;
      const { fixNote, ...rest } = mine(f)!;
      f.report = rest;
      touched = true;
    }
    /** The finding whose "not seen since the fix" comment is owed (one per check, the oldest first). */
    const note = findings.filter((f) => mine(f)?.fixNote && !muteOf(f) && fixNoteFor(f, findings) === "post").sort((a, b) => Date.parse(mine(a)!.fixedAt ?? stamp) - Date.parse(mine(b)!.fixedAt ?? stamp))[0];

    // 6. Notes that need no call.
    const label = this.d.buildLabel(target);
    if (!label) notes.push(`No watcher builds bug stories for ${target}: the stories only get the label bug.`);

    const shutNote = (n: number) => `${plural(n)}: ${shut!.note}.`;
    if (shut) {
      // No call to GitHub, no comment. Findings that are owed (or would be) wait; each reason is logged once.
      const waiting = findings.filter((f) => !muteOf(f) && (queue.includes(f) || owes(f)));
      for (const f of waiting) skip(f, shut.reason);
      if (waiting.length) notes.push(shutNote(waiting.length));
      return done();
    }

    // 7. Nothing to ask GitHub?
    const dayNote = (left: number) => ledgerMade ? `${plural(left)}: at most ${stories(per_day)} a day.` : `${plural(left)}: how many were made today is not known (monitor-stories.json, monitor-findings.json or the monitor's log).`;
    const checkNote = (left: number) => `${plural(left)}: at most ${stories(per_check)} per check.`;
    if (!look.length && !quiet.length && !note && !handOver().length && (!queue.length || (allowedNow() === 0 && !queue.some((f) => siblings(f).length || f.unaccountedAt)))) { // a lost reference is looked up on GitHub
      if (queue.length) {
        notes.push(dayNote(queue.length));
        for (const f of queue) skip(f, "day_limit");
      }
      return done();
    }
    // 8. GitHub's request limit is used up: ask nothing.
    const rate = this.d.rateLimit?.();
    const core = rate && t - Date.parse(rate.at) < HOUR ? rate.resources.core : undefined;
    if (core && core.remaining === 0 && core.reset * 1000 > t) {
      if (queue.length) notes.push(`${plural(queue.length)}: GitHub's request limit is used up.`);
      for (const f of queue) skip(f, "request_limit");
      return done();
    }

    // 9. Ask GitHub, within a budget of calls.
    const spend = (n: number) => (calls + n <= CALL_BUDGET ? ((calls += n), true) : false);
    const unresolved = new Set<Finding>();
    /** Owed stories that wait because not every open story could be searched for their marker. */
    const unsearched = new Set<Finding>();
    try {
      // The quiet stories are marked as asked before the call: a failed call waits another 6 hours. A story that is skipped only
      // for lack of budget gets its old time back below.
      const oldLooked = new Map<Finding, string | undefined>();
      if (quiet.length) {
        for (const f of quiet) {
          oldLooked.set(f, mine(f)!.lookedAt);
          f.report = { ...mine(f)!, lookedAt: stamp };
        }
        commit();
      }
      spend(1);
      const bugStories = storiesByMarker(await storeFor(target).listByLabel(BUG.name, CALL_TIMEOUT_MS));
      /** The searches for stories with labels of their own, by the first of those labels. */
      const lookups = new Map<string, Lookup>();
      const lookupLabel = (f: Finding): string | undefined => ownLabels(f.detector)?.[0]?.name;
      const storyOf = (f: Finding): RestIssue | undefined => {
        const label = lookupLabel(f);
        const list = label === undefined ? bugStories : lookups.get(label)?.stories;
        const own = list?.get(markerHash(f.fingerprint));
        const m = mine(f);
        if (!m?.shares) return own;
        // A shared finding takes the story it joined, or a newer one of its own (made, but the save was lost).
        if (own && own.number !== m.issue && !(f.earlier ?? []).some((e) => same(e.repo, target) && e.issue === own.number)) return own;
        const shared = list?.get(markerHash(storyMarkerKey(f)));
        return shared?.number === m.issue ? shared : undefined;
      };
      /** The findings whose story GitHub told about in this check: only such a story is joined. */
      const confirmed = new Set<Finding>();
      /** Applies what GitHub says about the story of a finding. */
      const apply = (f: Finding, issue: RestIssue) => {
        const text = `bug story #${issue.number} was closed as not planned: muted`;
        if (adoptIssue(f, issue, target, stamp) && !actions.includes(text)) actions.push(text);
        confirmed.add(f);
        touched = true;
      };
      // The stories that a waiting finding may join.
      const leads = new Set(findings.filter((f) => !muteOf(f) && (f.due || owes(f)) && !open(f)).flatMap(siblings));
      const syncing = findings.filter((f) => leads.has(f) || (!muteOf(f) && (queue.includes(f) || (seenNow(f) && mine(f)) || quiet.includes(f) || f === note)));
      // Only a finding that needs GitHub's word now costs the extra calls.
      const asked = new Set([...queue, ...look, ...quiet, ...handOver(), ...(note ? [note] : [])]);
      // The search keeps free what any waiting story needs (its new labels and itself), so it never holds up another story for good.
      const reserve = Math.max(CREATE_CALLS, ...queue.map((f) => storyLabels(f.detector, label).filter((l) => !this.labelsOk.has(`${target}|${l.name}`)).length + 1));
      for (const own of new Set(syncing.filter((f) => asked.has(f)).flatMap((f) => lookupLabel(f) ?? []))) {
        const pages = Math.min(LOOKUP_PAGES, CALL_BUDGET - calls - reserve);
        if (pages < 1 || !go()) break;
        const found = await this.scanOpen(target, own, pages, t);
        calls += found.calls;
        lookups.set(own, found);
      }
      for (const f of syncing) {
        const match = storyOf(f);
        if (match) {
          apply(f, match);
          continue;
        }
        const m = mine(f);
        // Quiet stories outside the newest 100 are read after the comments, with what is left of the budget.
        if (!m || !(leads.has(f) || queue.includes(f) || look.includes(f) || f === note || handOver().includes(f))) continue;
        // Not in the newest 100: read it, before a successor or a comment is decided from the local state.
        if (!go() || !spend(1)) {
          unresolved.add(f);
          continue;
        }
        const issue = await storeFor(target).get(m.issue, CALL_TIMEOUT_MS);
        if (issue) apply(f, issue);
        else {
          f.tries = triesOf(f); // a story from before the count still counts as one try
          delete f.report;
          touched = true;
        }
      }
      go(); // switched off while GitHub answered: nothing new becomes owed
      for (const f of findings) {
        markDue(f);
        // A story that is owed stays owed (also when the problem goes away) as long as the problem was seen after the fix started running.
        if (mine(f)?.closedAt && f.due && !(mine(f)!.clockAt && mine(f)!.seenAfter)) {
          delete f.due;
          touched = true;
        }
      }

      // Two tries, then a person: the finding is marked once, and the third story is not made.
      if (handOver().length) mutes = this.d.mutes?.(now) ?? mutes;
      for (const f of handOver()) {
        if (shut) break;
        if (unresolved.has(f)) continue; // GitHub was not asked about its story: decided at a later check
        f.needsYou = stamp;
        delete f.due;
        delete f.investigation; // an earlier verdict says nothing about this
        touched = true;
        this.d.record?.({ event: "story-skipped", reason: "two_tries", detector: f.detector, fingerprint: f.fingerprint, repo: target, ...(mine(f) ? { issue: mine(f)!.issue } : {}) });
      }

      // A story with labels of its own is only made when all open stories with that label were searched. It takes no slot while it waits.
      for (const f of queueOf()) {
        const own = lookupLabel(f);
        if (own !== undefined && !lookups.get(own)?.complete) unsearched.add(f);
      }

      /** A waiting finding joins the open story of its cause: no call, no limit. */
      const joinOpen = () => {
        for (const f of queueOf()) {
          const lead = shut || unresolved.has(f) ? undefined : siblings(f).find((x) => confirmed.has(x));
          if (!lead) continue;
          joinStory(f, lead, stamp);
          touched = true;
          const issue = f.report!.issue;
          this.d.record?.({ event: "story-shared", detector: f.detector, fingerprint: f.fingerprint, repo: target, issue });
          actions.push(`bug story #${issue} shared (${f.detector})`);
        }
      };
      joinOpen();

      // Recount: adopted stories count against the limits.
      queue = queueOf().filter((f) => !unresolved.has(f) && !unsearched.has(f));
      const allowed = allowedNow();
      const dayLeft = per_day - madeToday();
      let budgetOut = false;
      const names = queue.length ? this.d.names(target) : undefined;
      let slots = 0;
      for (const f of queue) {
        // Joined just now, or the story it may join could not be asked about yet: none of its own is made.
        if (!f.due || open(f) || siblings(f).length) continue;
        if (slots >= allowed || !go()) break;
        const wanted = storyLabels(f.detector, label);
        const missing = wanted.filter((l) => !this.labelsOk.has(`${target}|${l.name}`));
        // No money is spent on a finding whose story has no calls left in this check.
        if (calls + missing.length + 1 > CALL_BUDGET) {
          budgetOut = true;
          break;
        }
        // A verdict from before (the story was not made then) holds while the same story is owed for the same repository.
        const kept = f.investigation;
        let verdict = kept && (kept.verdict === "bug" || kept.verdict === "template") && Date.parse(kept.at) >= Date.parse(f.due) && same(kept.for, target) && kept.episode === episodeOf(f) ? kept : undefined;
        if (!verdict && this.d.investigate) {
          if (investigated >= MAX_INVESTIGATIONS_PER_CHECK) continue;
          verdict = await this.d.investigate(f, target, now);
          if (verdict) {
            investigated++;
            // The answer could not be cleaned now: nothing is stored, the finding stays due, and the next check asks again.
            if (verdict.verdict === "template" && verdict.why === "text_check") {
              skip(f, "text_check");
              continue;
            }
            f.investigation = verdict;
            const held = verdict.verdict === "one-off" || verdict.verdict === "person";
            if (held) {
              delete f.due;
              if (verdict.verdict === "person") f.needsYou = stamp;
              this.d.record?.({ event: "story-skipped", reason: verdict.verdict === "person" ? "for_person" : "one_off", detector: f.detector, fingerprint: f.fingerprint, repo: target });
            }
            commit();
            if (!go()) break;
            if (held) continue;
          }
        }
        // A bug verdict is written as a story only in a buildable shape; the texts are cleaned again, against the names of now.
        const nowNames = this.d.names(target);
        const attempts = attemptsOf(f, target);
        let parts: BuildableParts | undefined;
        if (verdict?.verdict === "bug") {
          const cleaned = await cleanAnswer(verdict, nowNames, this.d.clean);
          if (!cleaned) {
            skip(f, "text_check");
            continue;
          }
          // A problem that came back needs the account of the earlier try and a different line, or a person decides (#1360).
          parts = buildableParts(cleaned, attempts.length > 0);
          if (!parts) {
            f.investigation = handedToPerson(f, stamp, target, "not_buildable", attempts.length > 0);
            f.needsYou = stamp;
            delete f.due;
            this.d.record?.({ event: "story-skipped", reason: "not_buildable", detector: f.detector, fingerprint: f.fingerprint, repo: target });
            commit();
            continue;
          }
        }
        slots++;
        if (!spend(missing.length + 1)) {
          budgetOut = true;
          break;
        }
        let stopped = false;
        for (const l of missing) {
          if (!go()) {
            stopped = true; // switched off while the call before answered: no further call
            break;
          }
          await storeFor(target).createLabelIfMissing(l.name, l.color, l.description, CALL_TIMEOUT_MS);
          this.labelsOk.add(`${target}|${l.name}`);
        }
        if (stopped) break;
        const previous = mine(f)?.issue;
        const evidence = await storyEvidence(f, target, names!, this.d.clean);
        const story = buildStory(f, { ...evidence, previous, builtinSteps: this.d.builtinSteps(), buildable: parts, names: nowNames, attempts });
        // The whole text is checked last. Nothing is awaited between the checks of the switch and the mutes below and the call.
        const text = await checkStoryText(story, f.fingerprint, nowNames, this.d.clean);
        if (text === "unavailable") {
          skip(f, "text_check");
          continue;
        }
        if (text === "unsafe") {
          f.investigation = handedToPerson(f, stamp, target, "unsafe_text");
          f.needsYou = stamp;
          delete f.due;
          this.d.record?.({ event: "story-skipped", reason: "unsafe_text", detector: f.detector, fingerprint: f.fingerprint, repo: target });
          commit();
          continue;
        }
        if (!go()) break; // asked again right before the call, after the awaits and the building of the text
        // A mute may have come in during the check (another process): no story. The slot is not given to another finding.
        mutes = this.d.mutes?.(now) ?? mutes;
        const late = muteOf(f);
        if (late) {
          skip(f, MUTED, late);
          continue;
        }
        // The place is held in the count before the story exists (#2001). Synchronous: nothing is awaited between the checks above and the call.
        let held: string | undefined;
        try {
          held = this.d.reserve?.({ detector: f.detector, repo: target, fingerprint: f.fingerprint });
        } catch (e) {
          this.d.log?.(`bug stories: ${errorLine((e as Error).message)}`);
          skip(f, "unreadable");
          notes.push("The count of bug stories (monitor-stories.json) cannot be written: no story is made now.");
          break;
        }
        let issue: RestIssue;
        try {
          issue = await storeFor(target).create({ title: story.title, body: story.body, labels: wanted.map((l) => l.name) }, CALL_TIMEOUT_MS);
        } catch (e) {
          // A label may have been deleted: make sure of them again next time.
          for (const l of wanted) this.labelsOk.delete(`${target}|${l.name}`);
          // Given back only when it is certain that nothing was made; a lost answer keeps the place until the count settles it.
          if (held && createRefused(e)) this.d.release?.(held);
          throw e;
        }
        // Written before the local save: a story that exists on GitHub must show in the log even when the save fails.
        this.d.record?.({ event: "story-made", detector: f.detector, fingerprint: f.fingerprint, repo: target, issue: issue.number, ...(held ? { reservation: held } : {}) });
        recordRepair(bugStoryMade({ detector: f.detector, repo: target, issue: issue.number }));
        f.tries = triesOf(f) + 1;
        delete f.needsYou;
        f.report = newStory(f, target, issue, stamp, attemptOf(parts?.title ?? story.title, parts?.cause), held);
        delete f.due;
        delete f.skipped;
        delete f.investigation;
        commit();
        made++;
        actions.push(`bug story #${issue.number} made (${f.detector})`);
        confirmed.add(f);
        joinOpen();
      }

      // Comment: at most one, on an open story that was last looked at 6 hours ago or more.
      const open1: Finding[] = [];
      for (const f of look) {
        const m = mine(f);
        if (!m || m.lookedAt === stamp) continue;
        if (m.closedAt || m.muted) {
          f.report = { ...m, lookedAt: stamp };
          touched = true;
        } else open1.push(f);
      }
      open1.sort((a, b) => Date.parse(mine(a)!.lookedAt ?? mine(a)!.at) - Date.parse(mine(b)!.lookedAt ?? mine(b)!.at));
      const next = open1[0];
      if (next) mutes = this.d.mutes?.(now) ?? mutes;
      if (next && !muteOf(next) && go() && spend(1)) {
        // All findings of the story: none of them may comment on it again for 6 hours.
        const group = [next, ...storyMates(next, findings)].filter(mine);
        const before = group.map((f) => mine(f)!);
        for (const f of group) f.report = { ...mine(f)!, lookedAt: stamp };
        commit(); // saved first: a lost answer must not mean a second comment
        if (go()) {
          await storeFor(target).comment(mine(next)!.issue,seenAgainComment(next), CALL_TIMEOUT_MS);
          actions.push(`commented on bug story #${mine(next)!.issue}: seen again`);
        } else {
          // switched off while saving: no comment, and the story is looked at again later
          group.forEach((f, i) => (f.report = before[i]));
          commit();
        }
      }

      // "Not seen since the fix": at most one comment, on a story the sync just confirmed is still closed. Saved before the post.
      const owed = note && !unresolved.has(note) && mine(note)?.fixNote && fixNoteFor(note, findings) === "post" ? note : undefined;
      if (owed) mutes = this.d.mutes?.(now) ?? mutes;
      if (owed && !muteOf(owed) && go()) {
        const number = mine(owed)!.issue;
        // The one comment is for every finding of the story: they all remember the try and the post.
        const group = [owed, ...storyMates(owed, findings).filter((f) => mine(f)?.fixNote)];
        const setNote = (v: "due" | "tried" | undefined) => {
          for (const f of group) {
            const { fixNote, ...rest } = mine(f)!;
            f.report = v ? { ...rest, fixNote: v } : rest;
          }
        };
        const written = () => {
          setNote(undefined);
          for (const f of group) f.report = { ...mine(f)!, notedAt: stamp };
          commit();
        };
        let post = true;
        if (group.some((f) => mine(f)!.fixNote === "tried")) {
          // A post was started before and the answer was lost: look for our comment first (once is all there is).
          if (spend(2)) {
            let found = false;
            let login: string | undefined;
            for (const c of await storeFor(target).comments(number, CALL_TIMEOUT_MS)) {
              if (!isFixedComment(c)) continue;
              if (c.viewerDidAuthor === undefined && login === undefined) {
                if (!spend(1)) {
                  post = false; // cannot tell whose it is: wait
                  break;
                }
                login = await ghLogin(CALL_TIMEOUT_MS);
              }
              if (c.viewerDidAuthor === true || (c.viewerDidAuthor === undefined && c.author?.login === login)) {
                found = true;
                break;
              }
            }
            if (found) {
              written();
              post = false;
              calls -= 1; // the post was not needed
            }
          } else post = false;
        } else if (!spend(1)) post = false;
        if (post) {
          setNote("tried");
          commit(); // saved first: a lost answer must not mean a second comment
          if (go()) {
            await storeFor(target).comment(number, fixedComment(),CALL_TIMEOUT_MS);
            written();
            actions.push(`commented on bug story #${number}: not seen since the fix`);
          } else {
            setNote("due"); // switched off while saving: no comment
            commit();
          }
        }
      }

      // Quiet stories that were not in the newest 100: open and unsettled ones are read, as far as the budget goes.
      for (const f of quiet) {
        const m = mine(f);
        if (!m || m.lookedAt !== stamp || confirmed.has(f) || storyOf(f) !== undefined || (f === note && !unresolved.has(f))) continue;
        const state = fixState(m);
        if (!(open(f) || state === "waiting" || state === "watched")) continue;
        if (go() && spend(1)) {
          const issue = await storeFor(target).get(m.issue, CALL_TIMEOUT_MS);
          if (issue) apply(f, issue);
          else {
            f.tries = triesOf(f);
            delete f.report;
            touched = true;
          }
        } else {
          const { lookedAt: _now, ...kept } = m;
          const was = oldLooked.get(f);
          f.report = was ? { ...kept, lookedAt: was } : kept;
          touched = true;
        }
      }
      // Settled stories outside the newest 100 are not read one by one (that would cost calls for good): they were asked about as far as the list reaches.

      // Notes for what waits.
      const held = shut ? [] : queueOf().filter((f) => unsearched.has(f));
      if (held.length) {
        notes.push(`${plural(held.length)}: not every open story on GitHub could be searched for an earlier one.`);
        for (const f of held) skip(f, "lookup");
      }
      const rest = queueOf().filter((f) => !held.includes(f));
      const left = rest.length;
      if (left) {
        if (shut) {
          notes.push(shutNote(left));
          for (const f of rest) skip(f, shut.reason);
        } else if (made < allowed || budgetOut || unresolved.size) {
          notes.push(`${plural(left)}: they are made at the next check.`);
          // Held back by the budget of calls (or by a story that could not be read): logged like any other limit.
          for (const f of rest) skip(f, "check_limit");
        } else if (dayLeft <= per_check) {
          notes.push(dayNote(left));
          for (const f of rest) skip(f, dayLeft - made <= 0 ? "day_limit" : "check_limit");
        } else {
          notes.push(checkNote(left));
          for (const f of rest) skip(f, "check_limit");
        }
      }
    } catch (e) {
      this.d.log?.(`bug stories: ${errorLine((e as Error).message)}`);
      const rest = queueOf();
      const left = rest.length;
      for (const f of rest) skip(f, "github");
      notes.push(left ? `${plural(left)}: GitHub did not answer or refused the call.` : "GitHub did not answer or refused a call of the monitor.");
    }
    return done();
  }
}

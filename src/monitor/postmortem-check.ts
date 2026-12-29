// Writes the postmortem of each due incident to <data>/docs/postmortems/ and files it once as an issue.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validGithubName } from "../auth/repo-url.js";
import { liveRedactor, redactText } from "../credentials/redact.js";
import type { RunSummary } from "../engine/state.js";
import { safeSentence } from "../failure.js";
import { factoryHome } from "../flow/load.js";
import { repoVisibility, type RestIssue } from "../github.js";
import { inOrder } from "../queue/release-trigger.js";
import { storeFor } from "../stories/store.js";
import { blockedWords, cleanValues, safeWords, type Names } from "./clean.js";
import { failure, ownerRepo } from "./detectors.js";
import type { Finding } from "./findings.js";
import type { IncidentSources } from "./incident-check.js";
import { fileGaps } from "./gap-stories.js";
import { causeSigns, noCommonCause } from "./common-cause.js";
import { failuresByStep, gapFailureLines, MAX_GAP_FAILURES, type GapEvidence, type GapFailure } from "./gaps.js";
import { markLost } from "../reliability/record.js";
import { ownMarked, requiredLogin } from "./own-issues.js";
import { incidentsFile, readIncidents, saveIncidents, type Incident, type PostmortemRef } from "./incidents.js";
import {
  buildPostmortem, isPostmortemFileName, POSTMORTEM_LABEL, postmortemDue, postmortemFileName, postmortemHash,
  postmortemMarker, postmortemTitle, replaceSpans, safePostmortem, spansOf, withoutFrame, withoutMarkers, type PostmortemFacts, type ProductFaultFacts,
} from "./postmortem.js";
import { repairsSince, type RepairEntry } from "./repair-log.js";
import { storiesByMarker } from "./report.js";

const MAX_WRITE_TRIES = 10;
const MAX_WRITES = 3;
const MAX_REPAIRS = 10;
/** The most pages (100 issues each) a search for an existing issue reads. */
const MAX_PAGES = 64;
/** A search that reaches issues this much older than the file cannot miss its issue. */
const SEARCH_MARGIN_MS = 600_000;
const CALL_TIMEOUT_MS = 20_000;
/** How long the gap stories wait for a missing run record, from when it was first missed. */
const MISSING_RUN_WAIT_MS = 24 * 3_600_000;

export const postmortemsDir = (): string => join(process.env.FACTORY_HOME ?? factoryHome(), "docs", "postmortems");

export interface PostmortemCheck {
  now: Date;
  load: (dirName: string) => RunSummary | undefined;
  findings: Finding[];
  /** `monitor.report_to`: where the issue goes. */
  target?: string;
  /** `monitor.gap_epic`: the epic of the stories for gaps. */
  epic?: number;
  sources: IncidentSources;
  log: (line: string) => void;
  act: (msg: string) => void;
}

export interface Context extends PostmortemCheck {
  dir: string;
  names: (target: string) => Names;
  save: () => void;
}

const errorLine = (e: unknown): string => safeSentence(redactText(String((e as Error)?.message ?? e).split("\n")[0]!), 200);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const redact = (c: Context) => (t: string) => (c.sources.clean?.redactor ?? liveRedactor)().redact(t);
/** Records that give no safe file name, said once per process. */
const refused = new Set<string>();

/** Never tried first, then the least recently tried, then the oldest start. */
const fair = (tried: (i: Incident) => string | undefined) => (a: Incident, b: Incident) =>
  (Date.parse(tried(a) ?? "") || 0) - (Date.parse(tried(b) ?? "") || 0) || Date.parse(a.start) - Date.parse(b.start);

/**
 * One run record: undefined when it is absent; throws a fixed message (never the raw error, which can hold a local path)
 * when it cannot be read or looked up, so the step stays pending (#2029).
 */
function loadRecord(c: Context, dirName: string): RunSummary | undefined {
  try {
    return c.load(dirName);
  } catch {
    throw new Error("a run record of the incident cannot be read; it is read again at the next check");
  }
}

/** A removed record is left out; one that cannot be read throws, so the write, the issue and the gap listing stay pending. */
function runsOf(c: Context, i: Incident): { dirName: string; run: RunSummary }[] {
  return (i.evidence.runs ?? []).flatMap((dirName) => {
    const run = loadRecord(c, dirName);
    return run ? [{ dirName, run }] : [];
  });
}

/** The names of the install, plus the repositories of this incident. No target: every repository name goes. */
function namesFor(c: Context, i: Incident, runs: { run: RunSummary }[]): Names {
  const names = c.names("");
  const own = [i.repo, ...runs.map((r) => ownerRepo(r.run))].filter((r): r is string => !!r);
  return { ...names, target: "", repos: [...new Set([...names.repos, ...own])] };
}

/** The repair log entries that can be tied to this incident. */
function repairsOf(c: Context, i: Incident): RepairEntry[] {
  const to = Date.parse(i.end ?? c.now.toISOString());
  const commit = i.evidence.commit?.slice(0, 7);
  const tied = (e: RepairEntry): boolean => {
    if (i.kind === "watchdog-restart") return e.repair === "restart-wedged-server" && Date.parse(e.at) === Date.parse(i.start);
    if (i.kind === "self-update") return e.repair === "retry-load-sensitive-test" && !!commit && e.what.includes(commit);
    return !!i.repo && same(e.where, i.repo);
  };
  return repairsSince(Date.parse(i.start), { file: c.sources.repairsFile }).filter((e) => Date.parse(e.at) <= to && tied(e)).slice(0, MAX_REPAIRS);
}

/** The cleaned facts; undefined when nothing can be cleaned with certainty now. */
async function factsOf(c: Context, i: Incident): Promise<PostmortemFacts | undefined> {
  const runs = runsOf(c, i);
  const names = namesFor(c, i, runs);
  const raw: string[] = [];
  const want = (v: string | undefined): number => (v ? raw.push(v) - 1 : -1);
  const summary = want(i.summary);
  const branch = want(i.evidence.branch);
  const workflow = want(i.evidence.workflow);
  const commit = want(i.evidence.commit?.slice(0, 7));
  const steps = (i.evidence.steps ?? []).map(want);
  const runAt = runs.map(({ dirName, run }) => {
    const f = failure(run);
    return { at: run.finishedAt ?? run.startedAt, id: want(dirName), step: want(f.step), error: want(f.error) };
  });
  const findings = (i.evidence.findings ?? []).flatMap((print) => {
    const f = c.findings.find((x) => x.fingerprint === print);
    return f ? [{ at: f.firstSeen, detector: want(f.detector), summary: want(f.summary) }] : [];
  });
  const repairs = repairsOf(c, i).map((e) => ({ at: e.at, what: want(e.what), done: e.result === "done" }));
  // A product fault: the facts are read now, cut at the end of the incident, so a recurrence after it is not part of the postmortem.
  // A record that ended with a copy (#1921) is written from it; only one without a copy reads the live files.
  const pf = i.kind === "product-fault" ? (i.faultFacts ?? (i.evidence.fault ? c.sources.productFault?.(i.evidence.fault, i.end) : undefined)) : undefined;
  if (i.kind === "product-fault" && !pf) throw new Error("the product fault is not on record, or its files cannot be read");
  const fid = want(pf?.id.slice(0, 12));
  const ftitle = want(pf?.title);
  const fframe = want(pf?.frame);
  const fcause = want(pf?.cause);
  const ftag = want(pf?.release?.tag);
  const cleaned = await cleanValues(raw, names, c.sources.clean);
  if (!cleaned) return undefined;
  const get = (n: number): string | undefined => cleaned[n];
  const blocked = blockedWords(names);
  return {
    summary: get(summary), branch: get(branch), workflow: get(workflow), commit: get(commit), steps: steps.map(get),
    runs: runAt.map((r) => {
      const error = get(r.error);
      return { at: r.at, id: get(r.id), step: get(r.step), error: error === undefined ? undefined : safeWords(error, blocked) };
    }),
    findings: findings.map((f) => ({ at: f.at, detector: get(f.detector), summary: get(f.summary) })),
    repairs: repairs.map((r) => ({ at: r.at, what: get(r.what), done: r.done })),
    ...(pf ? { fault: faultFacts(i, pf, { id: get(fid), title: get(ftitle), frame: pf.frame ? get(fframe) : null, cause: pf.cause ? get(fcause) : null, tag: get(ftag) }) } : {}),
  };
}

/**
 * What the runs of an incident say for its gap stories: whether they failed for different causes, and the failed steps. Throws, so the
 * gaps stay pending, when a run record cannot be read, or when one is missing. A removed record never comes back, so after
 * MISSING_RUN_WAIT_MS of looking for it, its step is listed with the error left out.
 */
export async function gapEvidence(c: Context, i: Incident): Promise<GapEvidence> {
  const ref = i.postmortem;
  const wanted = i.evidence.runs ?? [];
  const runs = wanted.flatMap((dirName) => {
    const run = loadRecord(c, dirName); // throws when the record cannot be read now
    return run ? [{ dirName, run }] : [];
  });
  if (ref && runs.length === wanted.length && ref.runsMissingSince !== undefined) {
    delete ref.runsMissingSince;
    c.save();
  }
  if (ref && runs.length < wanted.length) {
    // Counted from the first look without the record, not from the postmortem: an old one waits just as long.
    if (ref.runsMissingSince === undefined) {
      ref.runsMissingSince = c.now.toISOString();
      c.save();
    }
    if (c.now.getTime() - Date.parse(ref.runsMissingSince) < MISSING_RUN_WAIT_MS) throw new Error("a run record of the incident is missing; it is looked for again");
  }
  const mixed = i.kind === "failed-runs" && noCommonCause(runs.map(({ run }) => causeSigns(run)));
  return { mixed, failures: () => gapFailures(c, i, runs) };
}

/** The failed steps, cleaned like the postmortem. Throws when that cannot be done with certainty. */
async function gapFailures(c: Context, i: Incident, runs: { run: RunSummary }[]): Promise<GapFailure[]> {
  const seen = failuresByStep(runs.map(({ run }) => {
    const f = failure(run);
    return { at: run.finishedAt ?? run.startedAt ?? "", step: f.step, error: f.error };
  }));
  const known = new Set(seen.map((f) => f.step));
  const missing = [...new Set((i.evidence.steps ?? []).map((s) => s.trim()))].filter((s) => s !== "" && !known.has(s));
  const entries: { step: string; error?: string }[] = [...seen, ...missing.map((step) => ({ step }))].slice(0, MAX_GAP_FAILURES);
  if (!entries.length) return [];
  const names = namesFor(c, i, runs);
  const values: string[] = [];
  const slots = entries.map((e) => {
    const step = values.push(e.step) - 1;
    const error = e.error === undefined ? undefined : values.push(e.error) - 1;
    return { step, error };
  });
  const cleaned = await cleanValues(values, names, c.sources.clean);
  if (!cleaned) throw new Error("the failed steps could not be cleaned with certainty");
  const blocked = blockedWords(names);
  const out = slots.map((s): GapFailure => {
    const error = s.error === undefined ? undefined : cleaned[s.error];
    return { step: cleaned[s.step], error: error === undefined ? undefined : safeWords(error, blocked) };
  });
  if (!safePostmortem(gapFailureLines(out).join("\n"), redact(c))) throw new Error("the failed steps did not pass the last check");
  return out;
}

/** The product fault part of the facts: the cleaned values, and the events up to the end of the incident. */
function faultFacts(i: Incident, pf: ProductFaultFacts, v: { id?: string; title?: string; frame?: string | null; cause?: string | null; tag?: string }): NonNullable<PostmortemFacts["fault"]> {
  const end = i.end ? Date.parse(i.end) : Number.POSITIVE_INFINITY;
  const events: NonNullable<PostmortemFacts["fault"]>["events"] = [];
  const add = (at: string | undefined, what: NonNullable<PostmortemFacts["fault"]>["events"][number]["what"]): void => {
    if (at !== undefined && Date.parse(at) <= end) events.push({ at, what });
  };
  if (pf.lastSeen !== pf.firstSeen) add(pf.lastSeen, "last");
  add(pf.urgentAt, "urgent");
  add(pf.story?.at, "story");
  add(pf.release?.at, "release");
  if (pf.check?.at !== undefined) add(pf.check.at, pf.check.state);
  return { ...v, count: pf.count, ...(i.evidence.story !== undefined ? { story: i.evidence.story } : {}), events };
}

/** Writes the file of one incident, or takes up the one that is there. True when a file was written. */
async function writeOne(c: Context, i: Incident, fileName: string): Promise<boolean> {
  const path = join(c.dir, fileName);
  if (existsSync(path)) {
    i.postmortem = { file: fileName, at: statSync(path).mtime.toISOString() };
    delete i.writeTriedAt;
    c.save();
    return false;
  }
  const facts = await factsOf(c, i);
  if (!facts) throw new Error("the values could not be cleaned with certainty");
  const doc = buildPostmortem(i, facts);
  if (!doc || !safePostmortem(withoutMarkers(doc.body), redact(c))) throw new Error("the text did not pass the last check");
  mkdirSync(c.dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, doc.body, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  i.postmortem = { file: fileName, at: c.now.toISOString() };
  delete i.writeTriedAt;
  c.save();
  c.act(`postmortem written: ${fileName}`);
  return true;
}

async function write(c: Context, incidents: Incident[]): Promise<void> {
  // A product fault whose facts are not copied yet is not written: its postmortem waits for the copy (#1921).
  const due = incidents.filter((i) => postmortemDue(i, c.now) && !i.factsPending).sort(fair((i) => i.writeTriedAt));
  let tries = 0;
  let written = 0;
  for (const i of due) {
    if (tries >= MAX_WRITE_TRIES || written >= MAX_WRITES) return;
    const fileName = postmortemFileName(i);
    if (!fileName) {
      const key = `${c.dir}|${i.id}|${i.start}`;
      if (!refused.has(key)) c.log("! postmortems: an incident has an id or a date that gives no safe file name; none is written");
      refused.add(key);
      continue;
    }
    tries++;
    try {
      if (await writeOne(c, i, fileName)) written++;
    } catch (e) {
      c.log(`! postmortems: ${fileName} was not written: ${errorLine(e)}`);
      i.writeTriedAt = c.now.toISOString();
      try {
        c.save();
      } catch (saveError) {
        c.log(`! postmortems: ${errorLine(saveError)}`);
      }
    }
  }
}

/** The issue text: the file, every value cleaned again with the names of now, guarded, with the marker. */
async function issueBody(c: Context, i: Incident, file: string, target: string): Promise<string> {
  let text = withoutMarkers(readFileSync(join(c.dir, file), "utf8"));
  // A product fault's first frame is a line of the product's code: only a private repository gets it. Unknown counts as public.
  if (i.kind === "product-fault") {
    const visibility = await (c.sources.visibility ?? ((r: string) => repoVisibility(r, { timeoutMs: c.sources.ghTimeoutMs ?? CALL_TIMEOUT_MS })))(target);
    if (visibility !== "private") text = withoutFrame(text);
  }
  const values = await cleanValues(spansOf(text), namesFor(c, i, runsOf(c, i)), c.sources.clean);
  if (!values) throw new Error("the values could not be cleaned with certainty");
  const body = replaceSpans(text, values);
  if (!safePostmortem(body, redact(c))) throw new Error("the text did not pass the last check");
  return `${body}\n\n${postmortemMarker(i.id)}\n`;
}

/** Searches the open and closed issues for the marker. `complete`: found, or no issue of this file can be further back. */
async function search(c: Context, i: Incident, ref: PostmortemRef, repo: string, pages: number): Promise<{ match?: RestIssue; complete: boolean }> {
  const r = await storeFor(repo).listAll({ pages, timeoutMs: c.sources.ghTimeoutMs ?? CALL_TIMEOUT_MS });
  // A product fault's issue is taken up only when the account of the sign-in wrote it: the marker can be copied by anyone (#1807).
  // The login saved with the attempt counts for this marker in the repository of the attempt only (#1921).
  const by = ref.attempt && same(ref.attempt.repo, repo) ? ref.attempt.by : undefined;
  const accepted = new Map<string, string>(by ? [[postmortemHash(i.id), by]] : []);
  const own = i.kind === "product-fault" ? await ownMarked(repo, r.issues, new Set([postmortemHash(i.id)]), c.sources.ghTimeoutMs ?? CALL_TIMEOUT_MS, accepted) : r.issues;
  const match = storiesByMarker(own).get(postmortemHash(i.id));
  const before = Date.parse(ref.at) - SEARCH_MARGIN_MS;
  return { match, complete: !!match || !r.cut || r.issues.some((x) => Date.parse(x.created_at) < before) };
}

function filed(c: Context, ref: PostmortemRef, repo: string, issue: RestIssue, how: string): void {
  ref.repo = repo;
  ref.issue = issue.number;
  ref.url = issue.html_url;
  delete ref.attempt;
  delete ref.triedAt;
  c.save();
  c.act(`postmortem issue #${issue.number} ${how} (${ref.file})`);
}

/**
 * Files the issue of one written postmortem, once. A repository where an issue may have been made is searched first, and
 * nothing is made while a search there is not complete. Throws when it stays pending.
 */
async function fileOne(c: Context, i: Incident, ref: PostmortemRef, target: string): Promise<void> {
  if (!isPostmortemFileName(ref.file)) throw new Error("the record does not name a postmortem file");
  const now = c.now.toISOString();
  const timeout = c.sources.ghTimeoutMs ?? CALL_TIMEOUT_MS;
  /** Searches one repository; a match is taken up. True when it has none for certain. */
  const clear = async (repo: string, pages: number): Promise<boolean> => {
    const r = await search(c, i, ref, repo, pages);
    if (r.match) {
      filed(c, ref, repo, r.match, "found and taken up");
      return false;
    }
    if (r.complete) return true;
    const by = ref.attempt && same(ref.attempt.repo, repo) ? ref.attempt.by : undefined;
    ref.attempt = { repo, at: ref.attempt?.at ?? now, pages: Math.min(MAX_PAGES, pages * 2), ...(by ? { by } : {}) };
    c.save();
    throw new Error(pages >= MAX_PAGES ? "the repository has too many issues to search; the issue stays pending" : "not every issue was searched yet");
  };
  const earlier = ref.attempt;
  if (earlier && !same(earlier.repo, target)) {
    if (!validGithubName(earlier.repo)) throw new Error("the record names no GitHub repository");
    if (!(await clear(earlier.repo, earlier.pages))) return;
    ref.attempt = { repo: target, at: now, pages: 1 };
    c.save();
  }
  const pages = ref.attempt?.pages ?? 1;
  if (!(await clear(target, pages))) return;
  const body = await issueBody(c, i, ref.file, target);
  // Saved before the call: a lost answer or save is found by the next search. Without this save nothing is made.
  // A product fault: the account is saved with the marker, so the issue is found again after a sign-in change and a copied marker is
  // never ours (#1921). The login is required: without a readable one nothing is made and the step stays pending (#2004).
  const by = i.kind === "product-fault" ? await requiredLogin(target, timeout) : undefined;
  ref.attempt = { repo: target, at: now, pages, ...(by ? { by } : {}) };
  c.save();
  const store = storeFor(target);
  await store.createLabelIfMissing(POSTMORTEM_LABEL, "5319e7", "A blameless postmortem of an incident", timeout);
  filed(c, ref, target, await store.create({ title: postmortemTitle(i), body, labels: [POSTMORTEM_LABEL] }, timeout), "filed");
}

/** Where the issue and the stories of an incident go: a product fault's own repository, else `monitor.report_to`. Undefined: no valid target. */
function targetOf(c: Context, i: Incident): string | undefined {
  const t = i.kind === "product-fault" ? i.repo : c.target;
  return t && validGithubName(t) ? t : undefined;
}

/** A product fault waits while stories wait (quiet time, circuit breaker). */
function waits(c: Context, i: Incident): boolean {
  return i.kind === "product-fault" && !!c.sources.storyGuard && !c.sources.storyGuard().go;
}

/** Runs the GitHub calls of an incident. A product fault uses its repository's own sign-in and never an ambient one. */
function runFor<T>(c: Context, i: Incident, fn: () => Promise<T>): Promise<T> {
  if (i.kind !== "product-fault") return c.sources.signIn ? c.sources.signIn(fn) : fn();
  if (!c.sources.repoSignIn || !i.repo) return Promise.reject(new Error("there is no eligible sign-in for the repository of the fault"));
  return c.sources.repoSignIn(i.repo, fn);
}

/** At most one issue candidate per check. */
async function publish(c: Context, incidents: Incident[]): Promise<void> {
  const i = incidents.filter((x) => x.postmortem && x.postmortem.issue === undefined && targetOf(c, x) !== undefined && !waits(c, x)).sort(fair((x) => x.postmortem!.triedAt))[0];
  if (!i) return;
  const target = targetOf(c, i)!;
  const ref = i.postmortem!;
  try {
    await runFor(c, i, () => fileOne(c, i, ref, target));
  } catch (e) {
    c.log(`! postmortems: an issue is pending (incident ${postmortemFileName(i) ?? "without a safe name"}): ${errorLine(e)}`);
    ref.triedAt = c.now.toISOString();
    c.save();
  }
}

/** At most one postmortem per check gets the stories for its gaps. */
async function gaps(c: Context, incidents: Incident[]): Promise<void> {
  const policy = c.sources.gapPolicy;
  if (!policy) return;
  const i = incidents.filter((x) => x.postmortem?.issue !== undefined && !x.postmortem.gapsListed && targetOf(c, x) !== undefined && !waits(c, x))
    .sort(fair((x) => x.postmortem!.gapsTriedAt))[0];
  if (!i) return;
  const target = targetOf(c, i)!;
  const ref = i.postmortem!;
  const run = () => fileGaps({
    now: c.now, dir: c.dir, target, ...(i.kind === "product-fault" ? {} : { epic: c.epic }), policy,
    timeoutMs: c.sources.ghTimeoutMs ?? CALL_TIMEOUT_MS, save: c.save, act: c.act, issueBody: (x, file) => issueBody(c, x, file, target),
    evidence: (x) => gapEvidence(c, x),
  }, i);
  try {
    await runFor(c, i, run);
  } catch (e) {
    c.log(`! postmortems: the gap stories of ${ref.file} are pending: ${errorLine(e)}`);
    ref.gapsTriedAt = c.now.toISOString();
    c.save();
  }
}

/** Never throws. Runs in the same order as the incident check, so neither writes over the other's record. */
export async function checkPostmortems(o: PostmortemCheck): Promise<void> {
  const names = o.sources.names;
  if (!names) return;
  const file = o.sources.file ?? incidentsFile();
  try {
    await inOrder(`incidents:${file}`, async () => {
      const read = readIncidents(file);
      if (read.broken) return;
      if (read.partial) markLost(file); // the records left out are lost at the next save
      const c: Context = { ...o, names, dir: o.sources.postmortemsDir ?? postmortemsDir(), save: () => saveIncidents(read.file, file) };
      await write(c, read.file.incidents);
      await publish(c, read.file.incidents);
      await gaps(c, read.file.incidents);
    });
  } catch (e) {
    o.log(`! postmortems: ${errorLine(e)}`);
  }
}

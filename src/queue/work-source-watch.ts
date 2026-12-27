import { join } from "node:path";
import { redactText } from "../credentials/redact.js";
import type { RunStatus, RunSummary } from "../engine/state.js";
import { errorLine } from "../errors.js";
import { factoryHome } from "../home.js";
import { MAX_COMMENTS, MAX_LIST, type WorkComment, type WorkItem, type WorkSourceHandle } from "../work-sources/contract.js";
import { JIRA_COMMENT_PART_MAX, JiraPostLog, ticketText } from "./jira-watch.js";
import type { Scheduler } from "./scheduler.js";
import { jobLabel, labelFor, type LabelNames } from "./status-labels.js";

/**
 * The work source watcher (#1967): the items of a plugin's work source (`api.workSource`) with the watcher's build label start
 * runs, the status labels follow the runs as they do on GitHub, questions are posted on the item and a person's reply comment is the
 * answer. Everything is read and written through the guarded work source handle. The decisions live here, without a scheduler.
 */

/** Open items one page of the list has: the most the contract allows. */
export const WORK_LIST_LIMIT = MAX_LIST;
/** Pages one check reads; a longer list goes on at the next check. */
export const WORK_PAGES_PER_CHECK = 3;
/** Runs one check looks after (labels, questions, answers); the others follow at the next checks. */
export const WORK_FOLLOW_PER_CHECK = 20;
/** A run whose item calls fail this many checks in a row is skipped for WORK_SKIP_CHECKS checks. */
export const WORK_FAIL_LIMIT = 5;
export const WORK_SKIP_CHECKS = 10;

const SOURCE_RE = /^watcher ([\w-]+) work ([a-z][a-z0-9-]{0,39}) #(\d+)$/;
const PLAN_LINES = /^(PLAN_STATUS|ROUTE):.*$/gm;

/** The source text of a run this watcher started for an item. */
export const workRunSource = (watcherId: string, source: string, itemId: number): string => `watcher ${watcherId} work ${source} #${itemId}`;
/** One run per item at a time, in any watcher of the repository. */
export const workLockKey = (repo: string, source: string, itemId: number): string => `${repo}#work:${source}:${itemId}`;
export const workQuestionMarker = (runId: string, source: string, itemId: number, resumes: number): string =>
  `<!-- claude-factory run=${runId} work=${source}#${itemId} post=question-${resumes} -->`;
export const workPostsFile = (watcherId: string): string => join(process.env.FACTORY_HOME ?? factoryHome(), "work-posts", `${encodeURIComponent(watcherId)}.json`);

/** The post log of a work source watcher: a file that cannot be read is never overwritten (see JiraPostLog, strict mode). */
export const openWorkPostLog = (file: string): JiraPostLog => new JiraPostLog(file, "work source post log", true);

/** One run of a work source watcher, from its stored brief or the queue. */
export interface WorkRunRef {
  runId: string;
  watcherId: string;
  source: string;
  itemId: number;
  status: RunStatus | "queued" | "active";
  archived: boolean;
  interrupted: boolean;
  startedAt?: string;
  updatedAt?: string;
}

/**
 * Every run of every work source watcher, stored, queued or active. `unreadable` counts run records that could not be read: while it
 * is not 0 the list cannot prove that an item has no run, so nothing new is started or answered.
 */
export function workRuns(s: Pick<Scheduler, "runsMatching" | "queue">): { runs: WorkRunRef[]; unreadable: number } {
  const { found, unreadable } = s.runsMatching((b) => SOURCE_RE.test(b.source ?? ""));
  const byId = new Map<string, WorkRunRef>();
  const ref = (source: string | undefined) => {
    const m = SOURCE_RE.exec(source ?? "");
    const itemId = Number.parseInt(m?.[3] ?? "", 10);
    return m && Number.isSafeInteger(itemId) ? { watcherId: m[1]!, source: m[2]!, itemId } : undefined;
  };
  for (const b of found) {
    const r = ref(b.source);
    if (!r) continue;
    byId.set(b.runId, { runId: b.runId, ...r, status: b.status, archived: b.archived === true, interrupted: b.interrupted === true, startedAt: b.startedAt, updatedAt: b.updatedAt });
  }
  const q = s.queue();
  for (const [list, status] of [[q.pending, "queued"], [q.active, "active"]] as const) {
    for (const j of list) {
      const r = ref(j.source);
      if (!r) continue;
      // a queued or active run is open, whatever its stored record says
      byId.set(j.runId, { ...(byId.get(j.runId) ?? { runId: j.runId, ...r, interrupted: false }), status, archived: false });
    }
  }
  return { runs: [...byId.values()], unreadable };
}

const time = (c: WorkComment): number => {
  const t = Date.parse(c.createdAt);
  return Number.isNaN(t) ? 0 : t;
};

/** A copy of the comments, oldest first: by `createdAt`, then by `id` (the contract promises no order). */
export function sortComments(comments: WorkComment[]): WorkComment[] {
  return [...comments].sort((a, b) => time(a) - time(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const part = (text: string): string => redactText(text).trim().slice(0, JIRA_COMMENT_PART_MAX);

/** The questions of a run that stopped at `ask_for_info` (redacted, without the status lines); undefined for any other run. */
export function questionsOf(run: RunSummary): string | undefined {
  const last = run.history.at(-1);
  if (run.status !== "stopped" || last?.id !== "ask_for_info") return undefined;
  return part(last.output.replace(PLAN_LINES, ""));
}

/**
 * The comments of people after the Foundry's last question comment (the one that holds `marker`), oldest first; none without such a
 * comment. `before`: the ids of the comments that were on the item before the question was posted. An id says nothing about time, so only
 * that record tells the two sides apart when a comment has the very time of the question. Without the record such a comment is not taken.
 */
export function answersAfter(comments: WorkComment[], marker: string, before?: ReadonlySet<string>): WorkComment[] {
  const asked = comments.filter((c) => c.mine && c.body.includes(marker)).map((c) => time(c));
  if (asked.length === 0) return [];
  const at = asked.reduce((a, b) => Math.max(a, b), 0);
  return sortComments(comments).filter((c) => !c.mine && (before ? !before.has(c.id) && time(c) >= at : time(c) > at));
}

/** The answer text of some comments (oldest first), whole: a text the run has no room for is refused, never cut. */
export const answerText = (answers: WorkComment[]): string => answers.map((c) => `Comment by ${c.author}:\n${c.body}`).join("\n\n");

/** Who answered, for people to read. Which comments are saved is kept apart from it (workCommentRef): an author can have any name. */
export const answerBy = (source: string, used: WorkComment[]): string =>
  `${[...new Set(used.map((c) => c.author))].join(", ").slice(0, 200)} (work source ${source})`;
/** One comment, as a saved answer names it (`RunAnswer.comments`). The source and the item number hold no ":", so two comments never share one. */
export const workCommentRef = (source: string, itemId: number, commentId: string): string => `${source}#${itemId}:${commentId}`;

/** Where the list of open items is read next. */
export interface WorkListPosition {
  offset: number;
  /** The ids of the first page, to see a source that ignores the offset. */
  first: ReadonlySet<number>;
}

export interface WorkFailure {
  /** Checks in a row in which this run's item calls failed. */
  n: number;
  /** Checks still to skip. */
  skip: number;
}

export interface WorkCheckDeps {
  source: WorkSourceHandle;
  watcherId: string;
  repo: string;
  /** The build label. */
  label: string;
  labels: LabelNames;
  excludeLabels: string[];
  removeOnDone: string[];
  maxPerTick: number;
  runs(): { runs: WorkRunRef[]; unreadable: number };
  getRun(runId: string): RunSummary | undefined;
  /** The queued or active job of a run. */
  job(runId: string): "active" | "queued" | undefined;
  isLocked(lockKey: string): boolean;
  /** Why no new run may start and no answer may be taken now (a budget, a refusal); undefined: none. */
  holdReason(): string | undefined;
  /** Queues the run (no await in it) and answers its id. */
  start(o: { itemId: number; task: string }): string;
  /** Saves the answer with the stopped run and queues its resume (Scheduler.answer). "too long": the run has no room for it and nothing was saved. */
  answer(o: { runId: string; itemId: number; text: string; by: string; comments: string[] }): "saved" | "too long";
  /** Queues the resume of a stopped run whose answer is saved already. */
  replay(runId: string): void;
  posts: JiraPostLog;
  /** What this process knows about the item of each live run (its label) or finished run (`final@<updatedAt>`). */
  labelSet: Map<string, string>;
  /** Where the next check starts in the list of runs (so the oldest runs do not starve the rest). */
  cursor: { value: number };
  listAt: WorkListPosition;
  failures: Map<string, WorkFailure>;
  act(message: string): void;
  actOnce(message: string): void;
  runLink(runId: string): string | undefined;
  /** False once this check was given up or the watcher was retired. */
  alive(): boolean;
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const failure = (e: unknown) => errorLine(e instanceof Error ? e.message : String(e));
const GONE = "the item cannot be read (it may be deleted)";

const statusNames = (L: LabelNames): string[] => [L.working, L.done, L.needsInfo, L.waiting, L.failed, L.queued];

/** Puts `want` on the item and takes every other status label of the watcher off (and `removeOnDone` on success). Calls the source only for a difference. */
async function setLabels(d: WorkCheckDeps, itemId: number, have: string[], want: string | undefined, success: boolean): Promise<void> {
  if (want && !have.some((s) => sameName(s, want))) {
    if (!d.alive()) return;
    await d.source.addStatus(itemId, want);
  }
  const own = statusNames(d.labels);
  const drop = have.filter((s) => (own.some((x) => sameName(x, s)) && !(want && sameName(want, s))) || (success && d.removeOnDone.some((x) => sameName(x, s))));
  for (const s of drop) {
    if (!d.alive()) return;
    await d.source.removeStatus(itemId, s);
  }
}

/** Looks after one run: its label, its question and its answers. Returns false when nothing needed a call. */
async function follow(d: WorkCheckDeps, ref: WorkRunRef, gate: AnswerGate): Promise<boolean> {
  const job = d.job(ref.runId);
  const finishedAt = ref.updatedAt !== undefined ? `final@${ref.updatedAt}` : undefined;
  if (!job && finishedAt !== undefined && d.labelSet.get(ref.runId) === finishedAt) return false;
  const run = job ? undefined : d.getRun(ref.runId);
  if (!job && !run) return false;
  const resumes = run?.resumes ?? 0;
  const want = job ? jobLabel(job, d.labels) : labelFor(run!, d.labels);
  const final = !job && (want === d.labels.done || want === d.labels.failed || want === undefined);
  if (final) {
    if (d.posts.has(ref.runId, `final-${resumes}`)) {
      if (finishedAt !== undefined) d.labelSet.set(ref.runId, finishedAt);
      return false;
    }
  }
  const asking = run !== undefined && want === d.labels.needsInfo ? questionsOf(run) : undefined;
  if (asking === undefined && !final && d.labelSet.get(ref.runId) === (want ?? "")) return false;

  const got = await d.source.read(ref.itemId);
  if (!d.alive()) return true;
  if (!got) throw new Error(GONE);
  let label = want;

  if (asking !== undefined && run) {
    const marker = workQuestionMarker(ref.runId, ref.source, ref.itemId, resumes);
    const key = `question-${resumes}`;
    const posted = got.comments.some((c) => c.mine && c.body.includes(marker));
    if (d.posts.blocked) {
      d.actOnce(`work source ${ref.source}: ${d.posts.problem ?? "the post log cannot be used"}; no questions are posted and no answers taken`);
    } else if (!posted && !d.posts.has(ref.runId, key)) {
      // the plugin hands over the oldest comments only: a marker beyond them cannot be seen, so a repost could be a second one
      if (got.comments.length >= MAX_COMMENTS) throw new Error("the item has too many comments to look for a marker safely");
      const link = d.runLink(ref.runId);
      const body = `🤖 Spaghetti Code Foundry needs more information before it can work on this item:\n\n${asking}\n\nAnswer in a comment on this item; the run goes on after your answer.${link ? `\n\nRun: ${link}` : ""}`;
      // What is on the item now is no answer: recorded before the post, so a crash after it loses nothing. The keys of earlier questions go.
      const there = got.comments.filter((c) => !c.mine).map((c) => `${beforeKey(resumes)}:${c.id}`);
      if (d.posts.replace(ref.runId, [beforeKey(resumes), ...there])) {
        await d.source.postComment(ref.itemId, `${body}\n\n${marker}`);
        d.act(`work source ${ref.source} #${ref.itemId}: posted the questions of run ${ref.runId}`);
        d.posts.add(ref.runId, key);
      } else {
        d.actOnce(`work source ${ref.source}: ${d.posts.problem ?? "the post log cannot be written"}; the questions wait`);
      }
    } else if (!d.posts.has(ref.runId, key)) {
      d.posts.add(ref.runId, key);
    }
    if (!d.posts.blocked) label = await answerQuestion(d, ref, run, got, marker, gate) ?? label;
  }

  if (!d.alive()) return true;
  // the item as it is now when an answer changed it; otherwise as it was read
  await setLabels(d, ref.itemId, got.item.statuses, label, final && want === d.labels.done);
  if (!d.alive()) return true;
  if (final) {
    d.posts.replace(ref.runId, [`final-${resumes}`]); // the keys of its questions are not needed any more
    if (finishedAt !== undefined) d.labelSet.set(ref.runId, finishedAt);
  } else {
    d.labelSet.set(ref.runId, label ?? "");
  }
  return true;
}

/** The post log key that says the comments before a question were recorded; one more key per comment follows it with ":<id>". */
const beforeKey = (resumes: number): string => `before-${resumes}`;

/** The ids of the comments that were there before the question; undefined when that was not recorded (a lost log). */
function commentsBefore(d: WorkCheckDeps, runId: string, resumes: number): ReadonlySet<string> | undefined {
  const key = beforeKey(resumes);
  if (!d.posts.has(runId, key)) return undefined;
  return new Set(d.posts.keys(runId).filter((k) => k.startsWith(`${key}:`)).map((k) => k.slice(key.length + 1)));
}

/** Tells the people on the item, once per question, that their answer does not fit in the run. */
async function sayTooLong(d: WorkCheckDeps, ref: WorkRunRef, comments: WorkComment[], resumes: number): Promise<void> {
  const key = `too-long-${resumes}`;
  d.actOnce(`work source ${ref.source} #${ref.itemId}: the answer is too long for run ${ref.runId}; it waits for a shorter one`);
  if (d.posts.has(ref.runId, key) || !d.alive()) return;
  const marker = `<!-- claude-factory run=${ref.runId} work=${ref.source}#${ref.itemId} post=${key} -->`;
  if (!comments.some((c) => c.mine && c.body.includes(marker))) {
    if (comments.length >= MAX_COMMENTS) return;
    await d.source.postComment(ref.itemId, `🤖 Spaghetti Code Foundry could not take the answer: the comments after the question are too long together. Nothing was used and the run still waits. Shorten or delete comments; the run goes on when they fit.\n\n${marker}`);
  }
  d.posts.add(ref.runId, key);
}

/** What one check may still answer, and whether it may at all. */
interface AnswerGate {
  answered: number;
  unreadable: number;
  hold: string | undefined | null;
}

/** The answers on a stopped run's item: saves them and queues the resume. Returns the label that then holds (queued), or undefined when nothing was taken. */
async function answerQuestion(
  d: WorkCheckDeps,
  ref: WorkRunRef,
  run: RunSummary,
  got: { item: { state: string; statuses: string[] }; comments: WorkComment[] },
  marker: string,
  gate: AnswerGate,
): Promise<string | undefined> {
  const resumes = run.resumes ?? 0;
  const after = answersAfter(got.comments, marker, commentsBefore(d, ref.runId, resumes));
  if (after.length === 0) return undefined;
  const saved = new Set((run.answers ?? []).flatMap((a) => a.comments ?? []));
  const refOf = (c: WorkComment) => workCommentRef(ref.source, ref.itemId, c.id);
  const used = after.filter((c) => !saved.has(refOf(c)));
  const lock = workLockKey(d.repo, ref.source, ref.itemId);
  const excluded = new Set(d.excludeLabels.map((l) => l.toLowerCase()));
  const open = got.item.state === "open" && got.item.statuses.some((s) => sameName(s, d.label)) && !got.item.statuses.some((s) => excluded.has(s.toLowerCase()));
  if (!open || gate.unreadable > 0 || d.isLocked(lock)) return undefined;
  if (gate.hold === null) gate.hold = d.holdReason();
  if (gate.hold) {
    d.actOnce(`no work source answers taken: ${gate.hold}`);
    return undefined;
  }
  if (gate.answered >= d.maxPerTick || !d.alive()) return undefined;

  // Restart at the answer boundary: every answer is saved, the resume is not queued; saving them again would repeat them.
  // (With a newer comment next to the saved ones, only that one is saved below, and the resume carries both.)
  if (used.length === 0) {
    d.replay(ref.runId);
    gate.answered++;
    d.act(`work source ${ref.source} #${ref.itemId}: resumed run ${ref.runId} with the answer saved before`);
    return d.labels.queued;
  }
  // The comments are recorded before the answer is saved. A crash after the save leaves an answer that names them (see above).
  const keys = d.posts.keys(ref.runId);
  if (!d.posts.replace(ref.runId, [...keys, ...used.map((c) => `answer-${c.id}`)])) {
    d.actOnce(`work source ${ref.source}: ${d.posts.problem ?? "the post log cannot be written"}; the answer waits`);
    return undefined;
  }
  let result: ReturnType<WorkCheckDeps["answer"]>;
  try {
    result = d.answer({ runId: ref.runId, itemId: ref.itemId, text: answerText(used), by: answerBy(ref.source, used), comments: used.map((c) => refOf(c)) });
  } catch (e) {
    d.posts.replace(ref.runId, keys);
    throw e;
  }
  if (result === "too long") {
    d.posts.replace(ref.runId, keys);
    await sayTooLong(d, ref, got.comments, resumes);
    return undefined;
  }
  gate.answered++; // only an answer that was taken counts: a refused one must not use the allowance of the other runs
  d.act(`work source ${ref.source} #${ref.itemId}: answer of ${used.length} comment${used.length === 1 ? "" : "s"} → run ${ref.runId} resumes`);
  return d.labels.queued;
}

/** Looks after the runs of this watcher (labels, questions, answers): at most WORK_FOLLOW_PER_CHECK, going on where the last check stopped. */
async function followPhase(d: WorkCheckDeps, unreadable: number, runs: WorkRunRef[]): Promise<void> {
  const own = runs
    .filter((r) => r.watcherId === d.watcherId && r.source === d.source.name && !r.archived)
    .sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
  if (own.length === 0) return;
  const gate: AnswerGate = { answered: 0, unreadable, hold: null };
  const start = d.cursor.value % own.length;
  let worked = 0;
  let visited = 0;
  for (; visited < own.length && worked < WORK_FOLLOW_PER_CHECK; visited++) {
    if (!d.alive()) return;
    // moved on before the visit: a check that is given up during it goes on with the next run, not with this one again
    d.cursor.value = (start + visited + 1) % own.length;
    const ref = own[(start + visited) % own.length]!;
    const f = d.failures.get(ref.runId);
    if (f && f.skip > 0) {
      f.skip--;
      continue;
    }
    try {
      if (await follow(d, ref, gate)) worked++;
      d.failures.delete(ref.runId);
    } catch (e) {
      if (!d.alive()) return;
      worked++;
      const n = (f?.n ?? 0) + 1;
      if (n >= WORK_FAIL_LIMIT) {
        d.failures.set(ref.runId, { n: 0, skip: WORK_SKIP_CHECKS });
        d.actOnce(`work source ${ref.source} #${ref.itemId}: run ${ref.runId} failed ${n} checks in a row and is skipped for ${WORK_SKIP_CHECKS} checks: ${failure(e)}`);
      } else {
        d.failures.set(ref.runId, { n, skip: 0 });
        d.actOnce(`work source ${ref.source} #${ref.itemId}: run ${ref.runId}: ${failure(e)}`);
      }
    }
  }
}

/** Forgets what is not needed any more: the oldest runs of a post log over its limit, and what this process knows of runs that are archived or gone. */
function cleanUp(d: WorkCheckDeps, runs: WorkRunRef[]): void {
  const own = runs.filter((r) => r.watcherId === d.watcherId && r.source === d.source.name && !r.archived);
  const done = (r: WorkRunRef) => ["succeeded", "failed", "cancelled"].includes(r.status) && d.posts.keys(r.runId).some((k) => k.startsWith("final-"));
  d.posts.prune(new Set(own.filter((r) => !done(r)).map((r) => r.runId)));
  const known = new Set(own.map((r) => r.runId));
  for (const map of [d.labelSet, d.failures]) {
    for (const id of [...map.keys()]) if (!known.has(id)) map.delete(id);
  }
}

/** One check of a work source watcher: first the runs it has (labels, questions, answers), then new runs. Rejects when an item could not be read or the listing failed. */
export async function checkWorkSource(d: WorkCheckDeps): Promise<void> {
  const first = d.runs();
  await followPhase(d, first.unreadable, first.runs);
  if (!d.alive()) return;
  // while a record cannot be read, a run that still needs its keys may be missing from the list
  if (first.unreadable === 0) cleanUp(d, first.runs);

  const errors: unknown[] = [];
  const at = d.listAt;
  const budget = { started: 0 };
  // Items keep the build label while they have a run, so a full page can hold only those: the next page follows, and a long list goes on
  // at the next check where this one stopped.
  for (let page = 0; page < WORK_PAGES_PER_CHECK; page++) {
    const offset = at.offset;
    let items: WorkItem[];
    try {
      items = await d.source.listOpen(d.label, WORK_LIST_LIMIT, offset);
    } catch (e) {
      if (d.alive()) at.offset = 0; // a page that cannot be read starts the list over; a check that was given up goes on with this page
      throw e;
    }
    if (!d.alive()) throw new Error("this check was given up");
    if (offset === 0) at.first = new Set(items.map((i) => i.id));
    else if (items.filter((i) => at.first.has(i.id)).length * 2 > items.length) {
      at.offset = 0;
      d.actOnce(`work source ${d.source.name}: only the first ${WORK_LIST_LIMIT} open items are read: the plugin's listOpen() ignores the offset. Take the label "${d.label}" off finished items`);
      break;
    }
    if (!(await startItems(d, items, budget, errors))) break; // the rest of this page is due at the next check
    const last = items.length < WORK_LIST_LIMIT;
    at.offset = last ? 0 : offset + WORK_LIST_LIMIT;
    if (last) break;
  }
  if (errors.length > 0) throw new Error(`${errors.length} work source item${errors.length === 1 ? "" : "s"} could not be read: ${failure(errors[0])}`);
}

/** Starts runs for the items of one page. False when it stopped before the end of the page (the start budget, a hold, unreadable records). */
async function startItems(d: WorkCheckDeps, items: WorkItem[], budget: { started: number }, errors: unknown[]): Promise<boolean> {
  const excluded = new Set(d.excludeLabels.map((l) => l.toLowerCase()));
  const hasRun = (runs: WorkRunRef[], source: string, id: number) => runs.some((r) => r.source === source && r.itemId === id && !r.archived);
  const name = d.source.name;
  const before = d.runs();
  if (before.unreadable > 0) {
    d.actOnce(`no new work source runs: some run records cannot be read`);
    return false;
  }
  for (const listed of items) {
    if (budget.started >= d.maxPerTick) return false;
    if (listed.state !== "open" || listed.statuses.some((s) => excluded.has(s.toLowerCase()))) continue;
    // items with a run do not use up the start budget
    if (hasRun(before.runs, name, listed.id) || d.isLocked(workLockKey(d.repo, name, listed.id))) continue;
    const hold = d.holdReason();
    if (hold) {
      d.actOnce(`no new work source runs: ${hold}`);
      return false;
    }
    let got: Awaited<ReturnType<WorkSourceHandle["read"]>>;
    try {
      got = await d.source.read(listed.id);
    } catch (e) {
      // one item that cannot be read must not hold back the others; it is tried again at the next check
      if (!d.alive()) throw new Error("this check was given up", { cause: e });
      errors.push(e);
      d.actOnce(`work source ${name} item ${listed.id} could not be read: ${failure(e)}`);
      continue;
    }
    if (!d.alive()) throw new Error("this check was given up");
    if (!got || got.item.state !== "open") continue;
    // the item as it is now: the build label may be gone, an excluded label may be there
    const now = got.item.statuses;
    if (!now.some((s) => sameName(s, d.label)) || now.some((s) => excluded.has(s.toLowerCase()))) continue;
    // Nothing awaits between this look at the runs and the start: a second check sees the queued run.
    const fresh = d.runs();
    if (fresh.unreadable > 0 || hasRun(fresh.runs, name, listed.id) || d.isLocked(workLockKey(d.repo, name, listed.id))) continue;
    const runId = d.start({ itemId: listed.id, task: ticketText(got) });
    budget.started++;
    d.act(`work source ${name} #${listed.id} → run ${runId}`);
    try {
      await setLabels(d, listed.id, now, d.labels.queued, false);
      d.labelSet.set(runId, d.labels.queued);
    } catch (e) {
      // the next check puts the label right from the job
      d.actOnce(`work source ${name} item ${listed.id}: the label could not be set: ${failure(e)}`);
    }
  }
  return true;
}

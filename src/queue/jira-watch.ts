import type { WatcherConfig } from "../config.js";
import { redactText } from "../credentials/redact.js";
import { answerWaitKey } from "../engine/runner.js";
import type { RunStatus, RunSummary } from "../engine/state.js";
import { errorLine } from "../errors.js";
import { MAX_COMMENTS, isAfterCursor, type WorkComment, type WorkCursor, type WorkItem, type WorkSourceHandle } from "../work-sources/contract.js";
import { join } from "node:path";
import { factoryHome } from "../home.js";
import { JIRA_POST_LOG_RUNS, JiraPostLog, jiraPostsFile } from "./jira-post-log.js";
import {
  JIRA_TRACKER, jiraAnswerBy, jiraAnswerText, pendingNotes, pendingRef, questionRound, rejectedOf, withRejected,
  repliesAfter, savedRefs, jiraLockKey, jiraMarker, ticketKeyOf, trackerCommentRef, trackerLockKey, trackerMarker,
  type IgnoredKind, type JiraPerson, type Tracker,
} from "./jira-replies.js";
import { approvalPhase, approvalPost, type JiraApprovalDeps } from "./jira-approvals.js";
import { JIRA_NOTE_PHASE_MS, drainNotes, noteBudget, noteIgnored, type NoteBudget, type NoteDeps, type NoteLock, type NoteLog } from "./jira-notes.js";
import type { Scheduler } from "./scheduler.js";

export { JIRA_POST_LOG_RUNS, JiraPostLog, jiraPostsFile, jiraLockKey, jiraMarker, ticketKeyOf };

/**
 * The Jira watcher (#1745): Jira tickets with the watcher's label (or assignee) start `jira-story` runs, and what the runs do
 * goes back to the ticket as comments (each once, each with a marker) and, when asked, as status changes.
 * Everything Jira is read and written through the guarded work source handle of the Jira plugin: this code holds no token.
 */

export const JIRA_SOURCE_NAME = "jira";
/** The most open tickets one check asks for (the oldest first; see the user guide). */
export const JIRA_LIST_LIMIT = 100;
/** When every ticket of a full list has a run already, the next list asks for twice as many, up to this many. */
export const JIRA_LIST_MAX = 800;
const listFull = (t: Tracker): string => `${t.label}: the oldest ${JIRA_LIST_MAX} open ${t.item}s of this watcher all have a run or cannot start; later ${t.item}s wait. Close finished ${t.item}s or remove their label`;
export const JIRA_RETRY_BASE_MS = 60_000;
export const JIRA_RETRY_MAX_MS = 3_600_000;
export const JIRA_POSTS_PER_CHECK = 20;
export const JIRA_POST_PHASE_MS = 180_000;
export const JIRA_TASK_MAX_BYTES = 90_000;
export const JIRA_COMMENT_PART_MAX = 30_000;
/** The time one check has for reading tickets before it starts runs (and never beyond the overall check deadline). */
export const JIRA_START_PHASE_MS = 180_000;
/** Once this many ticket reads failed in one check, tickets that failed in earlier checks wait for the next one. */
export const JIRA_READ_FAILS_PER_CHECK = 3;
/** The most tickets with a read backoff that are remembered. */
export const JIRA_READ_RETRY_MAX = 1000;
export const JIRA_CURSOR_IDS_MAX = 1000;
const readsTimedOut = (t: Tracker): string => `${t.label}: the time for reading ${t.item}s in this check is used up; the other ${t.item}s wait for the next check`;
const cursorTie = (t: Tracker): string => `${t.label}: more than ${JIRA_CURSOR_IDS_MAX} ${t.item}s share one creation time; discovery starts again at the oldest ${t.item}`;

const PR_URL_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/;

/** The source text of a run this watcher started for an item. */
export const trackerRunSource = (t: Tracker, watcherId: string, id: number): string => `watcher ${watcherId} ${t.name} #${id}`;
/** The source text of a run this watcher started for a ticket. */
export const jiraRunSource = (watcherId: string, ticketId: number): string => trackerRunSource(JIRA_TRACKER, watcherId, ticketId);
/** The status the watcher asks the work source for: the assignee (`assignee:<id>`) or the label. */
export function trackerTrigger(t: Tracker, cfg: Pick<WatcherConfig, "label" | "jira_assignee" | "linear_assignee">): string {
  const assignee = t.name === "linear" ? cfg.linear_assignee : cfg.jira_assignee;
  return assignee !== undefined ? `assignee:${assignee}` : cfg.label;
}
export function jiraTrigger(cfg: Pick<WatcherConfig, "label" | "jira_assignee">): string {
  return trackerTrigger(JIRA_TRACKER, cfg);
}

/** The post log file of a Linear watcher. */
export const linearPostsFile = (watcherId: string): string => join(process.env.FACTORY_HOME ?? factoryHome(), "linear-posts", `${encodeURIComponent(watcherId)}.json`);
/**
 * The post log of a watcher. Jira keeps its compacting log. Linear uses the strict log: its comment ids have no order, so each keeps an
 * exact key, and a file that cannot be read is never overwritten (the watcher stops and says so).
 */
export function openTrackerPostLog(t: Tracker, watcherId: string): JiraPostLog {
  return t.name === "linear" ? new JiraPostLog(linearPostsFile(watcherId), "Linear post log", true) : new JiraPostLog(jiraPostsFile(watcherId));
}

const CUT_NOTE = `(The ticket text was cut: it is longer than ${JIRA_TASK_MAX_BYTES} bytes.)`;

/** The longest prefix of `text` (never inside a surrogate pair) that is at most `bytes` bytes of UTF-8. */
function utf8Prefix(text: string, bytes: number): string {
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= bytes) lo = mid;
    else hi = mid - 1;
  }
  const last = text.charCodeAt(lo - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, lo - 1) : text.slice(0, lo);
}

/** The task of a run: the layout of blocks/jira-pull-ticket.yaml, without the status line and without the Foundry's own comments. */
export function ticketText(r: { item: WorkItem; comments: WorkComment[] }): string {
  const parts = [`# ${r.item.title}`, "", r.item.body, ...r.comments.filter((c) => !c.mine).map((c) => `\n--- comment by ${c.author}:\n${c.body}`)];
  const text = `${parts.join("\n")}\n`;
  if (Buffer.byteLength(text, "utf8") <= JIRA_TASK_MAX_BYTES) return text;
  const room = JIRA_TASK_MAX_BYTES - Buffer.byteLength(`\n${CUT_NOTE}`, "utf8");
  return `${utf8Prefix(text, room)}\n${CUT_NOTE}`;
}

/** One run of a Jira watcher, from its stored brief or the queue. */
export interface JiraRunRef {
  runId: string;
  watcherId: string;
  ticketId: number;
  status: RunStatus | "queued" | "active";
  archived: boolean;
  interrupted: boolean;
  startedAt?: string;
  updatedAt?: string;
  finishedAt?: string;
}

/**
 * Every run of every Jira watcher, stored, queued or active. `unreadable` counts run records that could not be read: while it
 * is not 0 the list cannot prove that a ticket has no run, so nothing new is started.
 */
export function jiraRuns(s: Pick<Scheduler, "runsMatching" | "queue">): { runs: JiraRunRef[]; unreadable: number } {
  return trackerRuns(JIRA_TRACKER, s);
}

/** The same for the runs of the watchers of one tracker. */
export function trackerRuns(t: Tracker, s: Pick<Scheduler, "runsMatching" | "queue">): { runs: JiraRunRef[]; unreadable: number } {
  const { found, unreadable } = s.runsMatching((b) => t.sourceRe.test(b.source ?? ""));
  const byId = new Map<string, JiraRunRef>();
  const ref = (source: string | undefined) => {
    const m = t.sourceRe.exec(source ?? "");
    const ticketId = Number.parseInt(m?.[2] ?? "", 10);
    return m && Number.isSafeInteger(ticketId) ? { watcherId: m[1]!, ticketId } : undefined;
  };
  for (const b of found) {
    const r = ref(b.source);
    if (!r) continue;
    byId.set(b.runId, {
      runId: b.runId, ...r, status: b.status, archived: b.archived === true, interrupted: b.interrupted === true,
      startedAt: b.startedAt, updatedAt: b.updatedAt, ...(b.finishedAt ? { finishedAt: b.finishedAt } : {}),
    });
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

export interface JiraPost {
  /** `started`, `plan-<visit>`, `needs_info-<resumes>`, `done` or `failed-<resumes>`. */
  key: string;
  body: string;
  /** Move the ticket (jira_transitions) after this comment. */
  transition?: "started" | "done";
}

const part = (text: string): string => redactText(text).trim().slice(0, JIRA_COMMENT_PART_MAX);
const PLAN_LINES = /^(PLAN_STATUS|ROUTE):.*$/gm;

/** What a run has to say to its ticket now, in the order it is posted. A cancelled run says nothing. */
export function postsWanted(ref: JiraRunRef, run: RunSummary | undefined, link?: string, t: Tracker = JIRA_TRACKER): JiraPost[] {
  if (ref.status === "cancelled" || run?.status === "cancelled") return [];
  const where = link ? `\n\nRun: ${link}` : "";
  const posts: JiraPost[] = [{ key: "started", body: `🤖 Spaghetti Code Foundry started work on this ${t.item}.${where}`, transition: "started" }];
  if (!run) return posts;
  const resumes = run.resumes ?? 0;
  const plan = [...run.history].reverse().find((r) => r.id === "plan" && r.ok && r.output);
  if (plan && !/^PLAN_STATUS: NEEDS_INFO/m.test(plan.output)) {
    posts.push({ key: `plan-${plan.visit}`, body: `🤖 Spaghetti Code Foundry plan:\n\n${part(plan.output.replace(PLAN_LINES, ""))}` });
  }
  const last = run.history.at(-1);
  if (run.status === "stopped" && last?.id === "ask_for_info") {
    posts.push({
      key: `needs_info-${resumes}`,
      body: `🤖 Spaghetti Code Foundry needs more information before it can work on this ${t.item}:\n\n${part(last.output)}\n\nAnswer in a comment on this ${t.item}; the run goes on at the next check. Only comments by people whose ${t.account} is mapped to a Foundry account count. You can also answer on the run page.${where}`,
    });
  }
  if (run.status === "succeeded") {
    const pr = run.outputs?.pull_request;
    const summary = [...run.history].reverse().find((r) => r.id === "implement" && r.ok && r.output);
    const lines = [`🤖 Spaghetti Code Foundry finished work on this ${t.item}.`];
    if (typeof pr === "string" && PR_URL_RE.test(pr.trim())) lines.push("", `Pull request: ${pr.trim()}`);
    if (summary) lines.push("", part(summary.output));
    posts.push({ key: "done", body: `${lines.join("\n")}${where}`, transition: "done" });
  }
  if (run.status === "failed" && !ref.interrupted) {
    posts.push({ key: `failed-${resumes}`, body: `🤖 Spaghetti Code Foundry could not finish this ${t.item}:${part(errorLine(run.reason)) || "the run failed"}${where}` });
  }
  return posts;
}

/** What a Jira watcher remembers between checks, in memory only (a restart starts again at the oldest ticket). */
export interface JiraDiscovery {
  /** Where the next check goes on listing, when the oldest tickets all have a run. */
  after?: WorkCursor;
}

export interface JiraCheckDeps {
  /** The tracker this watcher reads (Jira when missing): its name in markers, lock keys, refs and texts. */
  tracker?: Tracker;
  source: WorkSourceHandle;
  watcherId: string;
  repo: string;
  trigger: string;
  excludeLabels: string[];
  maxPerTick: number;
  transitions?: { started?: string; done?: string };
  runs(): { runs: JiraRunRef[]; unreadable: number };
  getRun(runId: string): RunSummary | undefined;
  isLocked(lockKey: string): boolean;
  /** Why no new run may start now (a budget, a refusal); undefined: none. */
  holdReason(): string | undefined;
  /** Queues the run (no await in it) and answers its id. */
  start(o: { ticketId: number; ticket: string; task: string }): string;
  posts: JiraPostLog;
  /** The `updatedAt` of each run whose posts were all delivered at that time. */
  seen: Map<string, string>;
  /** Runs whose delivery failed: how often, and not before when (a failing run must not use the allowance of the others). */
  retry: Map<string, { n: number; until: number }>;
  /** Tickets whose discovery read failed: how often, and not before when. Kept between checks. */
  readRetry: Map<number, { n: number; until: number }>;
  /** The cursor kept between checks. */
  discovery: JiraDiscovery;
  /** When the whole check is given up (a time of `now()`); discovery never starts a read after it. */
  deadline?: number;
  act(message: string): void;
  actOnce(message: string): void;
  runLink(runId: string): string | undefined;
  /** False once this check was given up or the watcher was retired. */
  alive(): boolean;
  now(): number;
  /** Replies as answers (#1948). Without it no reply is read. */
  replies?: JiraReplyDeps;
  /** Approvals on the ticket (#1949); needs `replies` too (the notes of ignored comments). */
  approvals?: JiraApprovalDeps;
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const failure = (e: unknown) => errorLine(e instanceof Error ? e.message : String(e));
/** The wait after the n-th failure in a row: 1 minute, doubling, up to 1 hour. */
const backoffMs = (n: number): number => Math.min(JIRA_RETRY_BASE_MS * 2 ** Math.min(n - 1, 10), JIRA_RETRY_MAX_MS);

/** Notes a failed read of a ticket: one more failure, and the wait counted from `now`. Keeps at most JIRA_READ_RETRY_MAX tickets (the oldest entry goes first). */
export function noteReadFailure(map: Map<number, { n: number; until: number }>, ticketId: number, now: number): void {
  const n = (map.get(ticketId)?.n ?? 0) + 1;
  map.delete(ticketId);
  if (map.size >= JIRA_READ_RETRY_MAX) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(ticketId, { n, until: now + backoffMs(n) });
}

const timeOf = (s: string | undefined): number => (s === undefined ? Number.NaN : Date.parse(s));

/** The cursor after these items: the latest time and the ids at that time (plus `prev`'s when it has the same time). Undefined when an item has no time. */
function cursorOf(items: WorkItem[], prev?: WorkCursor): WorkCursor | undefined {
  let max = Number.NEGATIVE_INFINITY;
  let at: string | undefined;
  for (const it of items) {
    const t = timeOf(it.createdAt);
    if (Number.isNaN(t)) return undefined;
    if (t > max) {
      max = t;
      at = it.createdAt;
    }
  }
  if (at === undefined) return prev;
  const ids = new Set(items.filter((it) => timeOf(it.createdAt) === max).map((it) => it.id));
  if (prev && timeOf(prev.createdAt) === max) for (const id of prev.ids) ids.add(id);
  return { createdAt: at, ids: [...ids] };
}

/** The later of two cursors; the ids are joined when the time is the same. */
function laterCursor(a: WorkCursor | undefined, b: WorkCursor): WorkCursor {
  if (!a) return b;
  const ta = timeOf(a.createdAt);
  const tb = timeOf(b.createdAt);
  if (ta > tb) return a;
  if (ta < tb) return b;
  return { createdAt: b.createdAt, ids: [...new Set([...a.ids, ...b.ids])] };
}

/** The status a post moves the ticket to, when jira_transitions names one. */
const targetOf = (d: JiraCheckDeps, p: JiraPost): string | undefined => (p.transition ? d.transitions?.[p.transition] : undefined);
/** How many of the comments and transitions are not delivered yet. */
const undelivered = (d: JiraCheckDeps, runId: string, wanted: JiraPost[]): number =>
  wanted.filter((p) => !d.posts.has(runId, p.key) || (targetOf(d, p) !== undefined && !d.posts.has(runId, `${p.key}:transition`))).length;

/** One run's posts and transitions. Returns true when every one is delivered. */
async function deliver(d: JiraCheckDeps, ref: JiraRunRef, wanted: JiraPost[]): Promise<boolean> {
  const t = d.tracker ?? JIRA_TRACKER;
  const first = await d.source.read(ref.ticketId);
  if (!d.alive()) return false;
  const target = (p: JiraPost) => targetOf(d, p);
  // Nothing is recorded for a ticket that cannot be read: it may be back at the next try, and then its result is still due.
  if (!first) throw new Error("the ticket cannot be read (it may be deleted)");
  const key = ticketKeyOf(first.item.title);
  if (!key) throw new Error("the ticket has no key in its title");
  // Only the last move counts: a lost log must not replay "started" on a ticket that is done.
  const latest = wanted.filter((p) => target(p) !== undefined).at(-1);
  for (const p of wanted) {
    if (!d.posts.has(ref.runId, p.key)) {
      const marker = trackerMarker(t, ref.runId, key, p.key);
      // our own comment with exactly this marker: posted before (a lost log, a lost answer)
      if (!first.comments.some((c) => c.mine && c.body.includes(marker))) {
        // the plugin hands over the oldest comments only: a marker beyond them cannot be seen, so a repost could be a second one
        if (first.comments.length >= MAX_COMMENTS) throw new Error("the ticket has too many comments to look for a marker safely");
        if (!d.alive()) return false;
        await d.source.postComment(ref.ticketId, `${p.body}\n\n${marker}`);
        d.act(`${t.label} ${key}: posted ${p.key}`);
      }
      d.posts.add(ref.runId, p.key);
    }
    const to = target(p);
    if (to && !d.posts.has(ref.runId, `${p.key}:transition`)) {
      if (p !== latest) {
        d.posts.add(ref.runId, `${p.key}:transition`); // a later move of this run replaces it
        continue;
      }
      // the state now, not the one read before the comments
      const current = await d.source.read(ref.ticketId);
      if (!current) throw new Error("the ticket cannot be read (it may be deleted)");
      if (current.item.statuses.some((s) => sameName(s, to))) {
        // A label that an earlier try left behind (its move was not verified) looks the same as a status: take it away and look again.
        if (!d.alive()) return false;
        await d.source.removeStatus(ref.ticketId, to);
        const again = await d.source.read(ref.ticketId);
        if (!again) throw new Error("the ticket cannot be read (it may be deleted)");
        if (again.item.statuses.some((s) => sameName(s, to))) {
          d.posts.add(ref.runId, `${p.key}:transition`); // already there
          continue;
        }
      }
      if (!d.alive()) return false;
      await d.source.addStatus(ref.ticketId, to);
      const moved = await d.source.read(ref.ticketId);
      if (!moved) throw new Error("the ticket cannot be read (it may be deleted)");
      if (moved.item.statuses.some((s) => sameName(s, to))) {
        // A name that is not a workflow status of the plugin only becomes a label. Taking the name away again removes such a label
        // and leaves a real status alone, so a second look tells the two apart.
        await d.source.removeStatus(ref.ticketId, to);
        const after = await d.source.read(ref.ticketId);
        if (!after) throw new Error("the ticket cannot be read (it may be deleted)");
        if (after.item.statuses.some((s) => sameName(s, to))) {
          d.posts.add(ref.runId, `${p.key}:transition`);
          continue;
        }
      }
      d.actOnce(`${t.label} ${key}: the ${t.item} did not move to "${to}"; use the plugin's status names in ${t.name}_transitions`);
    }
  }
  return undelivered(d, ref.runId, wanted) === 0;
}

/** Delivers the posts that are due for this watcher's runs. A failure is said and never stops the next run or the start phase. */
async function postPhase(d: JiraCheckDeps): Promise<void> {
  const t = d.tracker ?? JIRA_TRACKER;
  const deadline = d.now() + JIRA_POST_PHASE_MS;
  const keep = new Set<string>();
  let worked = 0;
  const own = d.runs().runs.filter((r) => r.watcherId === d.watcherId).sort(
    // runs without a failure first, then the ones that failed before (fewest failures first); the oldest first within a group
    (a, b) => (d.retry.get(a.runId)?.n ?? 0) - (d.retry.get(b.runId)?.n ?? 0) || (a.startedAt ?? "").localeCompare(b.startedAt ?? ""),
  );
  for (const ref of own) {
    if (!d.alive()) return;
    if (worked >= JIRA_POSTS_PER_CHECK || d.now() > deadline) {
      keep.add(ref.runId);
      continue;
    }
    const wait = d.retry.get(ref.runId);
    if (wait && wait.until > d.now()) {
      keep.add(ref.runId);
      continue;
    }
    const later = () => {
      const n = (wait?.n ?? 0) + 1;
      d.retry.set(ref.runId, { n, until: d.now() + backoffMs(n) });
    };
    try {
      if (ref.updatedAt !== undefined && ref.status !== "queued" && ref.status !== "active" && d.seen.get(ref.runId) === ref.updatedAt) continue;
      const run = d.getRun(ref.runId);
      const ask = d.approvals && run ? approvalPost(run, d.runLink(ref.runId), t) : undefined;
      const wanted = [...postsWanted(ref, run, d.runLink(ref.runId), t), ...(ask ? [ask] : [])];
      if (undelivered(d, ref.runId, wanted) === 0) {
        if (ref.updatedAt !== undefined) d.seen.set(ref.runId, ref.updatedAt);
        continue;
      }
      worked++;
      keep.add(ref.runId);
      if (await deliver(d, ref, wanted)) {
        keep.delete(ref.runId);
        d.retry.delete(ref.runId);
        if (ref.updatedAt !== undefined) d.seen.set(ref.runId, ref.updatedAt);
      } else if (d.alive()) later();
    } catch (e) {
      later();
      d.actOnce(`${t.label}: the posts of run ${ref.runId} could not be delivered: ${failure(e)}`);
    }
  }
  // the notes of ignored comments and the rejected replies of a run that still waits for an answer are needed at every check
  for (const x of own) {
    const keys = d.posts.keys(x.runId);
    const notes = keys.some((k) => k.startsWith("ignored:") || k.startsWith("rejected:") || k.startsWith("denied:") || k.startsWith("denial-due:"));
    // a note that is recorded and not yet cleared stays until its line is written, whatever the run does meanwhile
    if (pendingNotes(keys).length > 0 || (!x.archived && (x.status === "stopped" || x.status === "waiting") && notes)) keep.add(x.runId);
  }
  d.posts.prune(keep);
  if (d.posts.problem) d.actOnce(`${t.label}: ${d.posts.problem}`);
}

/** The most tickets one check reads for replies (the next check goes on after them). */
export const JIRA_REPLY_READS_PER_CHECK = 20;
/** The time one check has for reading replies. */
export const JIRA_REPLY_PHASE_MS = 180_000;

/** What the reply phase needs from the watcher: who a Jira account is, and how an answer is saved. Without it a check reads no replies. */
export interface JiraReplyDeps extends NoteLog {
  /** The Foundry account of a Jira account id; undefined: not mapped. Throws when the accounts cannot be read (then the answer waits). */
  person(accountId: string): JiraPerson | undefined;
  /** Saves the answer and queues the resume in one step, bound to the round the wait key names. */
  answer(o: { runId: string; ticketId: number; text: string; by: string; comments: string[]; waitKey: string }): "saved" | "too long" | { refused: string };
  /** Queues the resume of an answer that was saved before a crash, only while the run is still in that round. Returns "queued", or why not. */
  replay(o: { runId: string; ticketId: number; waitKey: string; ref: string }): string;
  /** Whether this Foundry account may answer this run (the run's owner, as on the run page). May wait (a Linear watcher checks the rights too). */
  mayAnswer(runId: string, userId: string): boolean | Promise<boolean>;
  /** Where the next check goes on (an index into the waiting runs, by run id). */
  cursor: { value: number };
  /** The run the note drain worked on last (in memory): the next check starts with the run after it. */
  noteCursor: { after?: string };
  /** Keeps two checks from working on a note at the same time (a check that was given up may still wait for its storage). */
  noteLock: NoteLock;
}

/** Takes the replies on the tickets of this watcher's stopped runs: a reply by a mapped person is the run's answer. A failure of one run never stops the next. */
async function replyPhase(d: JiraCheckDeps, r: JiraReplyDeps, nd: NoteDeps, budget: NoteBudget): Promise<void> {
  const t = d.tracker ?? JIRA_TRACKER;
  const own = d.runs();
  const waiting = own.runs
    .filter((x) => x.watcherId === d.watcherId && x.status === "stopped" && !x.archived)
    .sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
  if (waiting.length === 0) return;
  if (own.unreadable > 0) {
    d.actOnce(`no ${t.label} replies taken: some run records cannot be read`);
    return;
  }
  const end = Math.min(d.now() + JIRA_REPLY_PHASE_MS, d.deadline ?? Number.POSITIVE_INFINITY);
  const excluded = new Set(d.excludeLabels.map((l) => l.toLowerCase()));
  const start = r.cursor.value % waiting.length;
  let reads = 0;
  let answered = 0;
  for (let visited = 0; visited < waiting.length && reads < JIRA_REPLY_READS_PER_CHECK; visited++) {
    if (!d.alive() || d.now() >= end) return;
    // moved on before the visit: a check that is given up during it goes on with the next run
    r.cursor.value = (start + visited + 1) % waiting.length;
    const ref = waiting[(start + visited) % waiting.length]!;
    const run = d.getRun(ref.runId);
    const round = run ? questionRound(run) : undefined;
    if (!run || round === undefined) continue;
    const hold = d.holdReason();
    if (hold) {
      d.actOnce(`no ${t.label} replies taken: ${hold}`);
      return;
    }
    reads++;
    try {
      // the round is taken before the read: an answer saved after it is checked against this key under the run's lock
      const waitKey = answerWaitKey(run);
      const got = await d.source.read(ref.ticketId);
      if (!d.alive()) return;
      if (!got) throw new Error("the ticket cannot be read (it may be deleted)");
      const now = got.item.statuses;
      if (got.item.state !== "open" || !now.some((s) => sameName(s, d.trigger)) || now.some((s) => excluded.has(s.toLowerCase()))) continue;
      const key = ticketKeyOf(got.item.title);
      if (!key) throw new Error("the ticket has no key in its title");
      if (got.comments.length >= MAX_COMMENTS) throw new Error("the ticket has too many comments to read the replies safely");
      const saved = savedRefs(run);
      const rejected = rejectedOf(d.posts.keys(ref.runId));
      const fresh = repliesAfter(got.comments, trackerMarker(t, ref.runId, key, `needs_info-${round}`))
        .filter((c) => !saved.has(trackerCommentRef(t, ref.ticketId, c.id)) && !rejected(c.id));
      const used: { comment: WorkComment; person: JiraPerson }[] = [];
      const ignored: { comment: WorkComment; kind: IgnoredKind }[] = [];
      for (const c of fresh) {
        const person = c.authorId === undefined ? undefined : r.person(c.authorId); // throws: the answers wait, nothing is noted
        if (!person) ignored.push({ comment: c, kind: "unmapped" });
        else if (!(await r.mayAnswer(ref.runId, person.userId))) ignored.push({ comment: c, kind: "not-owner" });
        else used.push({ comment: c, person });
      }
      const noted = await noteIgnored(nd, r, ref.runId, ignored, budget);
      // after the wait for the notes: nothing is answered, replayed or rejected for a check that was given up or whose time is over
      if (!d.alive()) return;
      if (d.now() >= end) return;
      // an ignored comment has no record yet: once the run resumes, no later check looks at its ignored comments, so the answer waits.
      // A record that could not be written yet is "later" too. A delivery that failed with everything recorded, or a record that can never
      // fit ("failed"), is reported there and tried again by the drain: the answer goes ahead.
      if (noted === "later") continue;
      if (d.isLocked(trackerLockKey(t, d.repo, ref.ticketId))) continue;
      const pending = used.length === 0 ? pendingRef(run, ref.ticketId, t) : undefined;
      if (used.length === 0 && pending === undefined) continue;
      if (answered >= d.maxPerTick) continue;
      if (pending !== undefined) {
        // an answer was saved and its resume was not queued (a restart in between): only while the run is still in that round
        const result = r.replay({ runId: ref.runId, ticketId: ref.ticketId, waitKey, ref: pending });
        if (result === "queued") {
          answered++;
          d.act(`${t.label} ${key}: resumed run ${ref.runId} with the answer saved before`);
        } else {
          d.actOnce(`${t.label} ${key}: run ${ref.runId} was not resumed: ${result}`);
        }
        continue;
      }
      const result = r.answer({
        runId: ref.runId, ticketId: ref.ticketId, text: jiraAnswerText(used, t), by: jiraAnswerBy(used),
        comments: used.map((u) => trackerCommentRef(t, ref.ticketId, u.comment.id)), waitKey,
      });
      if (result === "saved") {
        answered++;
        d.act(`${t.label} ${key}: answer of ${used.length} comment${used.length === 1 ? "" : "s"} → run ${ref.runId} resumes`);
      } else if (result === "too long") {
        // these replies are superseded: a shorter reply is then answered alone, and they are not counted again
        if (d.posts.replace(ref.runId, withRejected(d.posts.keys(ref.runId), used.map((u) => u.comment.id), got.comments.map((c) => c.id)))) {
          d.actOnce(`${t.label} ${key}: the answer is too long for run ${ref.runId}; the comments are not used, a shorter reply is`);
        } else {
          d.actOnce(`${t.label} ${key}: ${d.posts.problem ?? `the ${t.label} post log cannot be written`}; the answer for run ${ref.runId} waits`);
        }
      } else {
        d.actOnce(`${t.label} ${key}: the answer for run ${ref.runId} was not taken: ${result.refused}`);
      }
    } catch (e) {
      if (!d.alive()) return;
      d.actOnce(`${t.label}: the replies of run ${ref.runId} could not be read: ${failure(e)}`);
    }
  }
}

/** One check of a Jira watcher: first the posts that are due, then the replies to questions, then new runs. Rejects when the Jira listing failed or the check was given up. */
export async function checkJira(d: JiraCheckDeps): Promise<void> {
  const t = d.tracker ?? JIRA_TRACKER;
  // A strict post log that cannot be read is never overwritten: without it no post, answer, approval or start can be made once only.
  const blocked = (): boolean => {
    if (!d.posts.blocked) return false;
    d.actOnce(`${t.label}: ${d.posts.problem ?? `the ${t.label} post log cannot be read`}; nothing is posted, answered, approved or started until it is fixed`);
    return true;
  };
  if (blocked()) return;
  await postPhase(d);
  if (!d.alive() || blocked()) return;
  if (d.replies) {
    // the pending notes of every run go first: a run that finished or was archived still gets its note
    // one budget for the drain and the reply phase: a check writes a bounded number of notes and goes on at the next check
    const budget = noteBudget(Math.min(d.now() + JIRA_NOTE_PHASE_MS, d.deadline ?? Number.POSITIVE_INFINITY));
    const nd: NoteDeps = { posts: d.posts, actOnce: d.actOnce, alive: d.alive, now: d.now, lock: d.replies.noteLock, tracker: t };
    await drainNotes(nd, d.replies, d.runs().runs.filter((x) => x.watcherId === d.watcherId).map((x) => x.runId), { budget, cursor: d.replies.noteCursor });
    if (!d.alive() || blocked()) return;
    await replyPhase(d, d.replies, nd, budget);
    if (!d.alive() || blocked()) return;
    if (d.approvals) {
      await approvalPhase(d, d.replies, d.approvals, nd, budget);
      if (!d.alive() || blocked()) return;
    }
  }

  const excluded = new Set(d.excludeLabels.map((l) => l.toLowerCase()));
  const hasRun = (runs: JiraRunRef[], id: number) => runs.some((r) => r.ticketId === id && !r.archived);
  const errors: unknown[] = [];
  let started = 0;
  let limit = JIRA_LIST_LIMIT;
  const tried = new Set<number>();
  // The reads of this check share one limit, and never run past the end of the whole check.
  const readsEnd = Math.min(d.now() + JIRA_START_PHASE_MS, d.deadline ?? Number.POSITIVE_INFINITY);
  let failedReads = 0;
  let outOfTime = false;
  /** Writes what is kept between checks; a check that was given up writes nothing. */
  const keepCursor = (c: WorkCursor | undefined) => {
    if (!d.alive()) throw new Error("this check was given up");
    if (c) d.discovery.after = c;
    else delete d.discovery.after;
  };
  let page: WorkCursor | undefined; // set while the list is a page after a cursor
  for (;;) {
    const items = await d.source.listOpen(d.trigger, limit, page);
    if (!d.alive()) throw new Error("this check was given up");
    const cursor = page;
    if (cursor && !items.every((it) => isAfterCursor(it, cursor))) {
      // the source ignored the cursor: only the oldest tickets can be reached, as before
      d.actOnce(listFull(t));
      keepCursor(undefined);
      break;
    }
    const before = d.runs();
    if (before.unreadable > 0) {
      d.actOnce(`no new ${t.label} runs: some run records cannot be read`);
      return;
    }
    for (const listed of items) {
      if (started >= d.maxPerTick) break;
      if (listed.state !== "open" || listed.statuses.some((s) => excluded.has(s.toLowerCase()))) continue;
      if (hasRun(before.runs, listed.id) || d.isLocked(trackerLockKey(t, d.repo, listed.id))) continue;
      if (tried.has(listed.id)) continue; // read already in this check
      const wait = d.readRetry.get(listed.id);
      // a ticket whose read failed waits; after enough failures in this check, so do the ones that failed in earlier checks
      if (wait && (wait.until > d.now() || failedReads >= JIRA_READ_FAILS_PER_CHECK)) continue;
      const hold = d.holdReason();
      if (hold) {
        d.actOnce(`no new ${t.label} runs: ${hold}`);
        return;
      }
      if (d.now() >= readsEnd) {
        outOfTime = true;
        d.actOnce(readsTimedOut(t));
        break;
      }
      tried.add(listed.id);
      let ticket: Awaited<ReturnType<WorkSourceHandle["read"]>>;
      try {
        ticket = await d.source.read(listed.id);
      } catch (e) {
        // one ticket that cannot be read must not hold back the others; it is tried again after its wait
        if (!d.alive()) throw new Error("this check was given up", { cause: e });
        failedReads++;
        noteReadFailure(d.readRetry, listed.id, d.now());
        errors.push(e);
        d.actOnce(`${t.label} ${t.item} ${listed.id} could not be read: ${failure(e)}`);
        continue;
      }
      if (!d.alive()) throw new Error("this check was given up");
      d.readRetry.delete(listed.id);
      if (!ticket || ticket.item.state !== "open") continue;
      // the ticket as it is now: the label or assignee may be gone, an excluded label may be there
      const now = ticket.item.statuses;
      if (!now.some((s) => sameName(s, d.trigger)) || now.some((s) => excluded.has(s.toLowerCase()))) continue;
      const key = ticketKeyOf(ticket.item.title);
      if (!key) {
        d.actOnce(`${t.label} ${t.item} ${listed.id} has no key in its title; it is skipped`);
        continue;
      }
      // Nothing awaits between this look at the runs and the start: a second check sees the queued run.
      const fresh = d.runs();
      if (fresh.unreadable > 0 || hasRun(fresh.runs, listed.id) || d.isLocked(trackerLockKey(t, d.repo, listed.id))) continue;
      const runId = d.start({ ticketId: listed.id, ticket: key, task: ticketText(ticket) });
      started++;
      d.act(`${t.label} ${key} → run ${runId}`);
    }
    // Out of time or runs: the cursor stays as it is, and the next check goes on from there.
    if (outOfTime || started >= d.maxPerTick) break;
    if (cursor) {
      // one page after the cursor per check: the page's last ticket is the new place; an empty page is the end of the list (start again at the oldest)
      const next = items.length === 0 ? undefined : cursorOf(items, cursor);
      if (next && next.ids.length > JIRA_CURSOR_IDS_MAX) d.actOnce(cursorTie(t));
      keepCursor(next && next.ids.length <= JIRA_CURSOR_IDS_MAX ? next : undefined);
      break;
    }
    if (items.length < limit) {
      keepCursor(undefined); // the whole list was seen
      break;
    }
    // A full list that did not fill this check may hide later tickets (they have a run, or cannot start): look further.
    if (limit < JIRA_LIST_MAX) {
      limit = Math.min(limit * 2, JIRA_LIST_MAX);
      continue;
    }
    // The deepest list is full: go on after its last ticket, or after the saved place when that is later.
    const reached = cursorOf(items);
    if (!reached) {
      d.actOnce(listFull(t)); // the source gives no creation times: later tickets cannot be reached
      break;
    }
    const base = laterCursor(d.discovery.after, reached);
    if (base.ids.length > JIRA_CURSOR_IDS_MAX) {
      d.actOnce(cursorTie(t));
      keepCursor(undefined);
      break;
    }
    page = base;
  }
  if (errors.length > 0) throw new Error(`${errors.length} ${t.label} ${t.item}${errors.length === 1 ? "" : "s"} could not be read: ${failure(errors[0])}`);
}

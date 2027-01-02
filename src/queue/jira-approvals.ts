import { redactText } from "../credentials/redact.js";
import { approvalWaitKey } from "../engine/runner.js";
import type { RunSummary } from "../engine/state.js";
import { errorLine } from "../errors.js";
import { parseDecision } from "../turn-actions.js";
import { MAX_COMMENTS, type WorkComment } from "../work-sources/contract.js";
import type { JiraCheckDeps, JiraPost, JiraReplyDeps } from "./jira-watch.js";
import { noteIgnored, type NoteBudget, type NoteDeps } from "./jira-notes.js";
import {
  JIRA_TRACKER, compareJiraIds, ignoredKey, ignoredWatermark, notableId, repliesAfter, ticketKeyOf, trackerLockKey, trackerMarker,
  type JiraApproveTarget, type JiraPerson, type Tracker,
} from "./jira-replies.js";

/**
 * Approvals on the ticket (#1949): a person whose Jira account is mapped to a Foundry account and who may approve the run decides a
 * waiting run with `/approve note` or `/reject note` in a comment written after the run's "waits for approval" comment. The phase
 * runs in every check of a Jira watcher (see jira-watch.ts), after the replies and before new runs.
 */

/** The most tickets one check reads for approvals, the time the phase has, the longest note, and the commands checked per run and check. */
export const JIRA_APPROVAL_READS_PER_CHECK = 20;
export const JIRA_APPROVAL_PHASE_MS = 180_000;
export const JIRA_APPROVAL_NOTE_MAX = 2000;
export const JIRA_APPROVAL_CHECKS_PER_RUN = 10;

/** The comment for a command by a mapped person who may not approve this run. It names neither the person nor the reason. */
export const JIRA_DENIED_TEXT = "🤖 Spaghetti Code Foundry did not use this /approve or /reject: its author may not approve this run. The run keeps waiting for a person who may.";

const DIGITS = /^\d{1,40}$/;
const SPENT = "denied:";
const DUE = "denial-due:";

/** The post log key of a command that was denied: the largest such id is part of the spent mark. */
export const spentKey = (id: string): string => `${SPENT}${id}`;
/** The post log key of a denial that is recorded and whose comment may not be posted yet. */
export const dueKey = (id: string): string => `${DUE}${id}`;

/** The approval wait of a run (its `resumes`); undefined for a run that does not wait for approval. */
export function waitOf(run: RunSummary): number | undefined {
  return run.status === "waiting" && run.waiting ? (run.resumes ?? 0) : undefined;
}

/** The comment a run that waits for approval says to its ticket; undefined for any other run. */
export function approvalPost(run: RunSummary, link?: string, t: Tracker = JIRA_TRACKER): JiraPost | undefined {
  const wait = waitOf(run);
  if (wait === undefined || !run.waiting) return undefined;
  const message = redactText(run.waiting.message).trim().slice(0, JIRA_APPROVAL_NOTE_MAX);
  const where = link ? `\n\nRun: ${link}` : "";
  return {
    key: `approval-${wait}`,
    body: `🤖 Spaghetti Code Foundry waits for approval: ${message}\n\nComment \`/approve\` (a note may follow) or \`/reject <why>\` on this ${t.item}; the run goes on at the next check. Only people whose ${t.account} is mapped to a Foundry account and who may approve this run count. You can also decide on the run page.${where}`,
  };
}

/** The largest numeric id of the commands that are used up: the denied ones and the ignored (unmapped) ones. */
export function spentMark(keys: readonly string[]): string | undefined {
  const ids = keys.filter((k) => k.startsWith(SPENT)).map((k) => k.slice(SPENT.length));
  const ignored = ignoredWatermark(keys);
  if (ignored !== undefined) ids.push(ignored);
  return ids.filter((id) => DIGITS.test(id)).sort(compareJiraIds).at(-1);
}

/**
 * Whether a command id is used up. Rising ids (Jira): at or below the spent mark. Ids without an order (Linear): an exact `denied:<id>`
 * or `ignored:<id>` key.
 */
export function spentOf(t: Tracker, keys: readonly string[]): (id: string) => boolean {
  if (t.risingIds) {
    const mark = spentMark(keys);
    return (id) => mark !== undefined && compareJiraIds(id, mark) <= 0;
  }
  const have = new Set(keys);
  return (id) => have.has(spentKey(id)) || have.has(ignoredKey(id));
}

export interface ApprovalCommand {
  comment: WorkComment;
  approved: boolean;
  note?: string;
  /** A "not allowed" comment for this command is on the ticket already: it is denied, whatever the post log says. */
  deniedOnTicket: boolean;
}

/**
 * The commands that may count for a wait: `/approve` and `/reject` comments after the approval comment (`marker`), by id. Foundry
 * comments, comments with a Foundry marker and `/overrule` are left out (repliesAfter), and so are ids that are not numbers and ids at
 * or below the spent mark. The note is cut and NUL is replaced.
 */
export function approvalCommands(
  comments: WorkComment[], marker: string, spent: string | undefined | ((id: string) => boolean), deniedMarker: (id: string) => string, t: Tracker = JIRA_TRACKER,
): ApprovalCommand[] {
  const out: ApprovalCommand[] = [];
  const isSpent = (id: string): boolean => (typeof spent === "function" ? spent(id) : spent !== undefined && compareJiraIds(id, spent) <= 0);
  for (const c of repliesAfter(comments, marker)) {
    if (!notableId(t, c.id) || isSpent(c.id)) continue;
    const decision = parseDecision(c.body);
    if (!decision) continue;
    const note = decision.note?.slice(0, JIRA_APPROVAL_NOTE_MAX).replaceAll("\u0000", "\uFFFD");
    const denied = deniedMarker(c.id);
    out.push({
      comment: c, approved: decision.approved, ...(note ? { note } : {}),
      deniedOnTicket: comments.some((x) => x.mine && x.body.includes(denied)),
    });
  }
  // ids without an order keep the order of repliesAfter (time, then id)
  return t.risingIds ? out.sort((a, b) => compareJiraIds(a.comment.id, b.comment.id)) : out;
}

/** What the approval phase needs from the watcher: the run's place, and how a decision is queued. */
export interface JiraApprovalDeps {
  /** The owner, workspace and repository of a run (what the right to approve depends on). Throws when the owner is not known. */
  target(runId: string): JiraApproveTarget;
  /** Queues the resume with this decision, bound to the wait. Answers "queued", or why not. Throws when the watcher was stopped. */
  decide(o: { runId: string; ticketId: number; decision: { approved: boolean; by: string; note?: string; wait: string } }): string;
  /** Where the next check goes on (an index into the waiting runs, by run id). */
  cursor: { value: number };
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const failure = (e: unknown): string => errorLine(e instanceof Error ? e.message : String(e));
const byRunId = (a: { runId: string }, b: { runId: string }): number => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0);

interface Denial {
  id: string;
  /** False when the comment is on the ticket already (only the record is written). */
  post: boolean;
}

interface Place {
  runId: string;
  ticketId: number;
  key: string;
  comments: WorkComment[];
}

/**
 * Records the new denials, posts the comments that are due, and clears each due key. The record (`denied:<largest id>` and one due key
 * per comment to post) is written before any post, so a crash cannot lose a denial; a due key whose comment is on the ticket is only removed.
 * "stop": the check was given up or its time is over. "failed": reported; the decision of this run waits for the next check.
 */
async function settleDenials(d: JiraCheckDeps, p: Place, denials: Denial[], end: number): Promise<"done" | "stop" | "failed"> {
  const t = d.tracker ?? JIRA_TRACKER;
  const halted = (): boolean => !d.alive() || d.now() >= end;
  const lost = (what: string): string => `${t.label} ${p.key}: ${d.posts.problem ?? `the ${t.label} post log cannot be written`}; ${what} of run ${p.runId} waits`;
  if (denials.length > 0) {
    const before = d.posts.keys(p.runId);
    let keep: string[];
    let spentKeys: string[];
    if (t.risingIds) {
      const oldest = before.filter((k) => k.startsWith(SPENT)).map((k) => k.slice(SPENT.length));
      const top = [...oldest, ...denials.map((x) => x.id)].filter((id) => DIGITS.test(id)).sort(compareJiraIds).at(-1);
      keep = before.filter((k) => !k.startsWith(SPENT));
      spentKeys = top === undefined ? [] : [spentKey(top)];
    } else {
      // ids without an order: every denial keeps its own key
      keep = [...before];
      spentKeys = denials.filter((x) => notableId(t, x.id)).map((x) => spentKey(x.id)).filter((k) => !before.includes(k));
    }
    const due = denials.filter((x) => x.post && notableId(t, x.id)).map((x) => dueKey(x.id)).filter((k) => !keep.includes(k));
    const saved = await d.posts.replaceAsync(p.runId, [...keep, ...due, ...spentKeys]);
    if (halted()) return "stop";
    if (saved !== "saved") {
      d.actOnce(lost("the decision"));
      return "failed";
    }
  }
  let count = p.comments.length;
  const waiting = d.posts.keys(p.runId).filter((k) => k.startsWith(DUE)).map((k) => k.slice(DUE.length)).filter((id) => notableId(t, id));
  if (t.risingIds) waiting.sort(compareJiraIds);
  for (const id of waiting) {
    const marker = trackerMarker(t, p.runId, p.key, `denied-${id}`);
    if (!p.comments.some((c) => c.mine && c.body.includes(marker))) {
      // the plugin hands over the oldest comments only: past them a marker cannot be seen
      if (count + 1 >= MAX_COMMENTS) {
        d.actOnce(`${t.label} ${p.key}: the ${t.item} has too many comments to post the "not allowed" comment for run ${p.runId} safely`);
        return "failed";
      }
      if (halted()) return "stop";
      await d.source.postComment(p.ticketId, `${JIRA_DENIED_TEXT}\n\n${marker}`);
      count++;
      d.act(`${t.label} ${p.key}: a /approve or /reject for run ${p.runId} was not used (comment ${id})`);
      if (halted()) return "stop";
    }
    const saved = await d.posts.replaceAsync(p.runId, d.posts.keys(p.runId).filter((k) => k !== dueKey(id)));
    if (halted()) return "stop";
    if (saved !== "saved") {
      d.actOnce(lost("the decision"));
      return "failed";
    }
  }
  return "done";
}

/**
 * Takes the approvals on the tickets of this watcher's waiting runs. The first command (by id) of a mapped person who may approve
 * decides the run, bound to the wait it was read for. A mapped person who may not gets one "not allowed" comment per command, and the
 * command never counts later. A command by an unmapped person is noted once in the run's log and never counts later either.
 * A failure of one run never stops the next.
 */
export async function approvalPhase(d: JiraCheckDeps, r: JiraReplyDeps, a: JiraApprovalDeps, nd: NoteDeps, budget: NoteBudget): Promise<void> {
  const t = d.tracker ?? JIRA_TRACKER;
  const own = d.runs();
  const waiting = own.runs.filter((x) => x.watcherId === d.watcherId && x.status === "waiting" && !x.archived).sort(byRunId);
  if (waiting.length === 0) return;
  if (own.unreadable > 0) {
    d.actOnce(`no ${t.label} approvals taken: some run records cannot be read`);
    return;
  }
  const end = Math.min(d.now() + JIRA_APPROVAL_PHASE_MS, d.deadline ?? Number.POSITIVE_INFINITY);
  const excluded = new Set(d.excludeLabels.map((l) => l.toLowerCase()));
  const start = a.cursor.value % waiting.length;
  let reads = 0;
  let decided = 0;
  outer: for (let visited = 0; visited < waiting.length && reads < JIRA_APPROVAL_READS_PER_CHECK; visited++) {
    if (!d.alive() || d.now() >= end) return;
    a.cursor.value = (start + visited + 1) % waiting.length;
    const ref = waiting[(start + visited) % waiting.length]!;
    const run = d.getRun(ref.runId);
    const wait = run ? waitOf(run) : undefined;
    const waitKey = run ? approvalWaitKey(run) : undefined;
    if (!run || wait === undefined || waitKey === undefined) continue;
    const hold = d.holdReason();
    if (hold) {
      d.actOnce(`no ${t.label} approvals taken: ${hold}`);
      return;
    }
    reads++;
    try {
      // the wait is taken before the read: a decision read for it is checked against this key under the run's lock
      const got = await d.source.read(ref.ticketId);
      if (!d.alive()) return;
      if (!got) throw new Error("the ticket cannot be read (it may be deleted)");
      const now = got.item.statuses;
      if (got.item.state !== "open" || !now.some((s) => sameName(s, d.trigger)) || now.some((s) => excluded.has(s.toLowerCase()))) continue;
      const key = ticketKeyOf(got.item.title);
      if (!key) throw new Error("the ticket has no key in its title");
      if (got.comments.length >= MAX_COMMENTS) throw new Error("the ticket has too many comments to read the approvals safely");
      const place: Place = { runId: ref.runId, ticketId: ref.ticketId, key, comments: got.comments };
      const marker = trackerMarker(t, ref.runId, key, `approval-${wait}`);
      const spent = t.risingIds ? spentMark(d.posts.keys(ref.runId)) : spentOf(t, d.posts.keys(ref.runId));
      const commands = approvalCommands(got.comments, marker, spent, (id) => trackerMarker(t, ref.runId, key, `denied-${id}`), t)
        .slice(0, JIRA_APPROVAL_CHECKS_PER_RUN);
      let chosen: { command: ApprovalCommand; person: JiraPerson } | undefined;
      let target: JiraApproveTarget | undefined;
      // the passed-over commands, in id order: each write below covers every id under it, so they are written in this order
      const passed: ({ kind: "unmapped"; comment: WorkComment } | { kind: "denial"; denial: Denial })[] = [];
      for (const command of commands) {
        const c = command.comment;
        if (command.deniedOnTicket) {
          passed.push({ kind: "denial", denial: { id: c.id, post: false } });
          continue;
        }
        const person = c.authorId === undefined ? undefined : r.person(c.authorId); // throws: nothing is noted, posted or decided
        if (!person) {
          passed.push({ kind: "unmapped", comment: c });
          continue;
        }
        target ??= a.target(ref.runId); // throws: the same
        const allowed = await person.mayApprove(target);
        if (!d.alive() || d.now() >= end) return;
        if (!allowed) {
          passed.push({ kind: "denial", denial: { id: c.id, post: true } });
          continue;
        }
        chosen = { command, person };
        break; // the commands after this one are looked at once the run has decided
      }
      // runs of one kind, in id order: a note of an unmapped id moves the watermark past the denials below it, and a denial moves the
      // spent mark past the unmapped ids below it, so neither may be written before the other's earlier ids are recorded
      let at = 0;
      while (at < passed.length) {
        const kind = passed[at]!.kind;
        let stop = at;
        while (stop < passed.length && passed[stop]!.kind === kind) stop++;
        const group = passed.slice(at, stop);
        at = stop;
        if (kind === "unmapped") {
          const ignored = group.flatMap((x) => (x.kind === "unmapped" ? [{ comment: x.comment, kind: "unmapped" as const }] : []));
          const noted = await noteIgnored(nd, r, ref.runId, ignored, budget);
          if (!d.alive() || d.now() >= end) return;
          if (noted === "later") continue outer; // a command without its record could count later: nothing is decided now
        } else {
          const settled = await settleDenials(d, place, group.flatMap((x) => (x.kind === "denial" ? [x.denial] : [])), end);
          if (settled === "stop") return;
          if (settled === "failed") continue outer;
        }
      }
      // always: a denial recorded by an earlier check (its comment not posted yet) is finished here, whatever this check passed over
      const finished = await settleDenials(d, place, [], end);
      if (finished === "stop") return;
      if (finished === "failed") continue;
      if (!chosen) continue;
      if (d.isLocked(trackerLockKey(t, d.repo, ref.ticketId))) continue;
      if (decided >= d.maxPerTick) continue;
      if (!d.alive() || d.now() >= end) return;
      const current = d.getRun(ref.runId);
      if (!current || approvalWaitKey(current) !== waitKey) {
        d.actOnce(`${t.label} ${key}: run ${ref.runId} moved on before its approval was used`);
        continue;
      }
      const { command, person } = chosen;
      const result = a.decide({
        runId: ref.runId, ticketId: ref.ticketId,
        decision: { approved: command.approved, by: person.userId, ...(command.note ? { note: command.note } : {}), wait: waitKey },
      });
      if (result === "queued") {
        decided++;
        d.act(`${t.label} ${key}: ${command.approved ? "approved" : "rejected"} by ${person.userId} → run ${ref.runId} resumes`);
      } else {
        d.actOnce(`${t.label} ${key}: run ${ref.runId} was not resumed: ${result}`);
      }
    } catch (e) {
      if (!d.alive()) return;
      d.actOnce(`${t.label}: the approvals of run ${ref.runId} could not be taken: ${failure(e)}`);
    }
  }
}

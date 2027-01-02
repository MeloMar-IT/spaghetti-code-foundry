import { AsyncLocalStorage } from "node:async_hooks";
import {
  ACCESS_DECIDER_TIMEOUT_MS,
  REASON_DECIDER_QUEUE_FULL,
  REASON_DECIDER_QUEUE_TIMEOUT,
  askAccessDecider,
  hasAccessDecider,
  reportAccessDeciderProblem,
  type AccessQuestion,
  type AccessVerdict,
} from "../auth/access-decider.js";
import { findReposNamed, getRepo } from "../auth/repos.js";
import { githubRepoOf } from "../auth/repo-url.js";
import type { GrantTarget, Permission } from "../auth/roles.js";
import type { User } from "../auth/users.js";
import { hostOfRepoName } from "../code-platforms/stored-host.js";
import { DEFAULT_WORKSPACE } from "../workspaces/index.js";
import { validWorkspaceId } from "../workspaces/list.js";

/**
 * The answers of the access decider (#1710) that one request (or one background job) has. Asking takes time, but many checks must
 * stay synchronous: list filters, and the checks of Ask Foundry that run under a lock or directly before a write. So the answers
 * are asked first and kept here, and the synchronous checks only look them up. An answer that is not here is never an allow.
 *
 * `settleAccess(check)` runs such a check, asks for every answer it missed, and runs it again until nothing is missing. Without a
 * decider nothing in this file asks, stores or refuses anything.
 */

type Who = Pick<User, "id" | "role"> & { kind?: User["kind"] };

interface Answers {
  verdicts: Map<string, { verdict: AccessVerdict; at: number }>;
  /** The places of a repository name, kept for a moment: a list looks up the same few names for thousands of runs. */
  names: Map<string, { places: GrantTarget[]; at: number }>;
}
interface Scope {
  answers: Answers;
  /** Set while a check is tried: the questions it had no answer for. */
  missing?: Map<string, AccessQuestion>;
  /** While a check is tried, an answer from before this moment is asked again. */
  freshAfter?: number;
}

const scopes = new AsyncLocalStorage<Scope>();
/** A check that is tried uses an answer of at most this age. */
const REUSE_MS = 5_000;
const NAMES_MS = 1_000;
/** Rounds of `settleAccess`: each asks what the round before could not see yet. */
const MAX_ROUNDS = 8;
/** Questions of lists and checks that wait at the same time: at most half of what the decider takes, so single calls keep room. */
const MAX_ASKING = 16;
const PER_CALLER = 4;
/** Questions that may wait for one of those turns (4 times the turns); one more is refused at once. */
const MAX_QUEUED = 64;

const newAnswers = (): Answers => ({ verdicts: new Map(), names: new Map() });

/** Runs `fn` with its own, empty set of answers: a request, a turn of Ask Foundry, one look of a timer. */
export function ownAccessScope<T>(fn: () => Promise<T>): Promise<T> {
  return hasAccessDecider() ? scopes.run({ answers: newAnswers() }, fn) : fn();
}

/** True inside `ownAccessScope`: answers that are asked are kept. */
export const hasAccessScope = (): boolean => scopes.getStore() !== undefined;

export function questionOf(who: Who, permission: Permission, place: GrantTarget): AccessQuestion {
  return {
    account: { id: who.id, kind: who.kind === "service" ? "service" : "person", role: who.role === "admin" ? "admin" : "user" },
    permission,
    place: { workspace: place.workspace, ...(place.repo !== undefined ? { repository: place.repo } : {}) },
  };
}

const keyOf = (q: AccessQuestion): string => JSON.stringify([q.account.id, q.account.role, q.permission, q.place.workspace, q.place.repository ?? null]);

/** Keeps an answer that was just given for the synchronous checks of the same request. */
export function keepVerdict(q: AccessQuestion, verdict: AccessVerdict): void {
  scopes.getStore()?.answers.verdicts.set(keyOf(q), { verdict, at: performance.now() });
}

/** The kept answer, or undefined when there is none (it is then noted as missing for `settleAccess`). */
export function verdictAt(who: Who, permission: Permission, place: GrantTarget): AccessVerdict | undefined {
  const scope = scopes.getStore();
  if (!scope) return undefined;
  const q = questionOf(who, permission, place);
  const key = keyOf(q);
  const have = scope.answers.verdicts.get(key);
  if (have && (scope.freshAfter === undefined || have.at >= scope.freshAfter)) return have.verdict;
  scope.missing?.set(key, q);
  return undefined;
}

let asking = 0;
interface Waiter {
  go: () => void;
}
const turns: Waiter[] = [];

/** Waits for a turn. "turn" when it was granted (the turn is then held), "aborted" or "timeout" when the waiter left the queue. */
function waitForTurn(deadline: number, signal?: AbortSignal): Promise<"turn" | "aborted" | "timeout"> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const leave = (): void => {
      const at = turns.indexOf(waiter);
      if (at >= 0) turns.splice(at, 1);
    };
    const finish = (how: "turn" | "aborted" | "timeout"): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (how !== "turn") leave();
      resolve(how);
    };
    const onAbort = (): void => finish("aborted");
    const waiter: Waiter = { go: () => finish("turn") };
    turns.push(waiter);
    timer = setTimeout(() => finish("timeout"), Math.max(0, deadline - performance.now()));
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Gives the turn to the next one that waits, or frees it. */
function passTurn(): void {
  const next = turns.shift();
  if (next) next.go();
  else asking--;
}

/** Asks one question when a turn is free. The 5 s limit starts here and includes the wait; an aborted question is not asked. */
async function inTurn(q: AccessQuestion, signal?: AbortSignal): Promise<AccessVerdict> {
  const deadline = performance.now() + ACCESS_DECIDER_TIMEOUT_MS;
  if (signal?.aborted) return "error";
  if (asking < MAX_ASKING) asking++;
  else {
    if (turns.length >= MAX_QUEUED) {
      reportAccessDeciderProblem(REASON_DECIDER_QUEUE_FULL);
      return "error";
    }
    const got = await waitForTurn(deadline, signal);
    if (got === "timeout") reportAccessDeciderProblem(REASON_DECIDER_QUEUE_TIMEOUT);
    // this question never held a turn: there is nothing to give back
    if (got !== "turn") return "error";
  }
  try {
    const left = deadline - performance.now();
    if (signal?.aborted) return "error";
    if (left <= 0) {
      reportAccessDeciderProblem(REASON_DECIDER_QUEUE_TIMEOUT);
      return "error";
    }
    return await askAccessDecider(q, signal ? { signal, timeoutMs: left } : { timeoutMs: left });
  } finally {
    passTurn();
  }
}

/** Asks and keeps the answers. After the first question without an answer the others are not asked: they count as not answered. */
async function askAll(answers: Answers, questions: readonly AccessQuestion[], signal?: AbortSignal): Promise<boolean> {
  let failed = false;
  let at = 0;
  const worker = async (): Promise<void> => {
    while (at < questions.length) {
      const q = questions[at++]!;
      const verdict = failed ? "error" : await inTurn(q, signal);
      if (verdict === "error") failed = true;
      answers.verdicts.set(keyOf(q), { verdict, at: performance.now() });
    }
  };
  await Promise.all(Array.from({ length: Math.min(PER_CALLER, questions.length) }, worker));
  return !failed;
}

/** Asks about one permission at many places. False when a question got no answer. */
export async function askPlaces(who: Who, permission: Permission, places: readonly GrantTarget[], signal?: AbortSignal): Promise<boolean> {
  const scope = scopes.getStore();
  if (!scope) return !hasAccessDecider();
  const questions = new Map(places.map((p) => questionOf(who, permission, p)).map((q) => [keyOf(q), q] as const));
  return askAll(scope.answers, [...questions.values()], signal);
}

/**
 * Runs `fn`, asks for the answers its checks missed, and runs it again, until nothing is missing. Only for a `fn` that changes
 * nothing. The result (or the error) is that of the last run. `fresh`: no older answer is used.
 */
export async function answered<T>(fn: () => T | Promise<T>, o?: { fresh?: boolean; onUnanswered?: () => void }): Promise<T> {
  if (!hasAccessDecider()) return fn();
  const answers = scopes.getStore()?.answers ?? newAnswers();
  const freshAfter = performance.now() - (o?.fresh ? 0 : REUSE_MS);
  for (let round = 1; ; round++) {
    const missing = new Map<string, AccessQuestion>();
    let done: { value: T } | { error: unknown };
    try {
      done = { value: await scopes.run({ answers, missing, freshAfter }, async () => fn()) };
    } catch (error) {
      done = { error };
    }
    if (missing.size === 0 || round >= MAX_ROUNDS) {
      if ("error" in done) throw done.error;
      return done.value;
    }
    if (!(await askAll(answers, [...missing.values()]))) o?.onUnanswered?.();
  }
}

/**
 * Makes sure that every answer `check` needs is there, so that the same check can run synchronously afterwards. What `check` gives
 * or throws is left to that later run. False when the decider did not answer a question.
 */
export async function settleAccess(check: () => unknown, o?: { fresh?: boolean }): Promise<boolean> {
  if (!hasAccessDecider()) return true;
  let all = true;
  try {
    await answered(check, { ...o, onUnanswered: () => { all = false; } });
  } catch {
    // the later run throws it again
  }
  return all;
}

// ---- places, and what an account may see --------------------------------------------------------------

const workspaceOr = (value: unknown): string => (validWorkspaceId(value) ? value : DEFAULT_WORKSPACE);

export const placeOfRecord = (rec: { id: string; workspace?: string }): GrantTarget => ({ workspace: workspaceOr(rec.workspace), repo: rec.id });

/**
 * The places of a repository name: the record of `owner`, else every record with that name (all of them must be allowed), else the
 * workspace. Throws when the records cannot be read.
 */
export function placesOfName(name: string | undefined, owner?: string, workspace?: string, host?: string): GrantTarget[] {
  if (name === undefined || name === "") return [{ workspace: workspaceOr(workspace) }];
  // a name mapped to a plugin platform host (#2008) counts only the records on that host, whoever asks: a github.com namesake
  // must not pick the target. The host comes from config.yaml when the caller passes none.
  const wanted = (host ?? hostOfRepoName(name))?.toLowerCase();
  const names = scopes.getStore()?.answers.names;
  const key = JSON.stringify([name.toLowerCase(), owner ?? null, workspace ?? null, wanted ?? null]);
  const have = names?.get(key);
  if (have && performance.now() - have.at < NAMES_MS) return have.places;
  const records = findReposNamed(name).filter((r) => wanted === undefined || githubRepoOf(r.url, [wanted])?.host === wanted);
  const own = owner === undefined ? undefined : records.find((r) => r.owner === owner);
  const places = own ? [placeOfRecord(own)] : records.length ? records.map(placeOfRecord) : [{ workspace: workspaceOr(workspace) }];
  names?.set(key, { places, at: performance.now() });
  return places;
}

export interface RunPlace { repoId?: string; githubRepo?: string; owner?: string; workspace?: unknown }

/** The places of a run: the repository it was started for, else the ones of its repository name, else its workspace. */
export function placesOfRun(b: RunPlace): GrantTarget[] {
  const rec = b.repoId !== undefined ? getRepo(b.repoId) : undefined;
  return rec ? [placeOfRecord(rec)] : placesOfName(b.githubRepo, b.owner, workspaceOr(b.workspace));
}

/** True when the account may use `permission` at every place. True without a decider; false when an answer or a place is not known. */
export function allowedAt(who: Who, permission: Permission, places: () => readonly GrantTarget[]): boolean {
  if (!hasAccessDecider()) return true;
  try {
    // every place is looked up, also after a refusal: a missing answer is then asked in one round
    return places().map((p) => verdictAt(who, permission, p) === "allow").every(Boolean);
  } catch {
    return false;
  }
}

/** The filters of the lists: may the account see work in this place? */
export const seesRun = (who: Who, b: RunPlace): boolean => allowedAt(who, "see-work", () => placesOfRun(b));
export const seesRecord = (who: Who, rec: { id: string; workspace?: string }): boolean => allowedAt(who, "see-work", () => [placeOfRecord(rec)]);
export const seesName = (who: Who, name: string | undefined, owner?: string): boolean => allowedAt(who, "see-work", () => placesOfName(name, owner));

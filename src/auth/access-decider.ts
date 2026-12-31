import { z } from "zod";
import type { Permission } from "./roles.js";

/**
 * The access decider (#1710): the slot for the one plugin that connects the Foundry to a company's RBAC or policy system, and
 * the strict check of its answer. For an API call that passed the Foundry's own checks it is asked "may this account use this
 * permission at this place?" and answers allow or deny. A deny always wins, and so does no answer (error, timeout, bad answer,
 * too many calls waiting). It knows nothing about HTTP or files and imports only zod and a type, so plugins/load.ts can use it
 * without an import cycle (the same rule as identity.ts). Nothing the decider says (an error, an answer) is passed on as text:
 * only the fixed reasons below.
 */

export const ACCESS_DECIDER_TIMEOUT_MS = 5_000;
export const MAX_DECIDING = 32;

/** What the decider is asked. A frozen copy: the account (id, kind, role), the permission and the place. No name, e-mail or token. */
export interface AccessQuestion {
  readonly account: { readonly id: string; readonly kind: "person" | "service"; readonly role: "admin" | "user" };
  readonly permission: Permission;
  readonly place: { readonly workspace: string; readonly repository?: string };
}
export interface AccessAnswer {
  decision: "allow" | "deny";
}
/** What a plugin gives `api.accessDecider`. `decide` may be synchronous or return a promise. */
export interface AccessDecider {
  decide(question: Readonly<AccessQuestion>, signal: AbortSignal): AccessAnswer | PromiseLike<AccessAnswer>;
}
export type AccessVerdict = "allow" | "deny" | "error";

export const REASON_DECIDER_THREW = "accessDecider decide() failed; the call is refused";
export const REASON_DECIDER_TIMEOUT = "accessDecider decide() did not answer within 5 s; the call is refused";
export const REASON_DECIDER_BAD = "accessDecider decide() gave an answer that is not valid; the call is refused";
export const REASON_DECIDER_BUSY = "accessDecider decide() has 32 calls waiting; the call is refused";
export const REASON_DECIDER_UNREADABLE = "accessDecider(decider): the decider could not be read";
// the queue of questions that wait for a turn lives in server/access-scope.ts; its reasons are kept here with the others
export const REASON_DECIDER_QUEUE_FULL = "accessDecider: 64 questions wait for a turn; the call is refused";
export const REASON_DECIDER_QUEUE_TIMEOUT = "accessDecider: a question waited 5 s for a turn; the call is refused";

interface Supplier {
  owner: string;
  plugin: string;
  decider: AccessDecider;
  report: (reason: string) => void;
}
interface Slot extends Supplier {
  reported: Set<string>;
  pending: number;
}
let slot: Slot | undefined;

/**
 * Reads `decide` of a decider once, inside a guarded step, and returns a copy that keeps the receiver. A getter that throws, a
 * non-object and a missing `decide()` are a problem with a fixed reason; the copy is what gets supplied.
 */
export function readAccessDecider(decider: unknown): { decider: AccessDecider } | { problem: string } {
  if (!decider || typeof decider !== "object") return { problem: "accessDecider(decider): the decider must be an object with a decide() function" };
  const source = decider as Record<string, unknown>;
  let decide: unknown;
  try {
    decide = source.decide;
  } catch {
    return { problem: REASON_DECIDER_UNREADABLE };
  }
  if (typeof decide !== "function") return { problem: "accessDecider(decider): the decider needs a decide() function" };
  const fn = decide as (...a: unknown[]) => unknown;
  const copy = { decide: (question: unknown, signal: unknown) => fn.call(source, question, signal) };
  return { decider: copy as unknown as AccessDecider };
}

/** Takes the one supplier slot. */
export function supplyAccessDecider(s: Supplier): "ok" | { taken: string } {
  if (slot) return { taken: slot.plugin };
  slot = { ...s, reported: new Set(), pending: 0 };
  return "ok";
}

export function disposeAccessDecider(owner: string): void {
  if (slot?.owner === owner) slot = undefined;
}

export const hasAccessDecider = (): boolean => slot !== undefined;

function problem(s: Slot, reason: string): void {
  if (s.reported.has(reason)) return;
  s.reported.add(reason);
  try {
    s.report(reason);
  } catch {
    /* a failing report must not reach the caller */
  }
}

/** Reports a problem of the queue for turns, once per reason. Fixed text only. */
export function reportAccessDeciderProblem(reason: typeof REASON_DECIDER_QUEUE_FULL | typeof REASON_DECIDER_QUEUE_TIMEOUT): void {
  if (slot) problem(slot, reason);
}

const AnswerSchema = z.object({ decision: z.enum(["allow", "deny"]) }).strict();

/** "allow" or "deny" for a valid answer (`{ decision }` and nothing else), undefined for anything else. Never throws. */
export function readAccessAnswer(value: unknown): "allow" | "deny" | undefined {
  try {
    const p = AnswerSchema.safeParse(value);
    return p.success ? p.data.decision : undefined;
  } catch {
    return undefined;
  }
}

function frozenQuestion(q: AccessQuestion): AccessQuestion {
  return Object.freeze({
    account: Object.freeze({ id: q.account.id, kind: q.account.kind, role: q.account.role }),
    permission: q.permission,
    place: Object.freeze({ workspace: q.place.workspace, ...(q.place.repository !== undefined ? { repository: q.place.repository } : {}) }),
  });
}

/**
 * Asks the decider. Never throws or rejects. No decider gives "error". The deadline starts before the call; a direct answer that
 * took longer is refused too. A call counts as waiting until it settles. The decider's signal is aborted at the deadline and when
 * the request's `signal` aborts.
 */
export async function askAccessDecider(question: AccessQuestion, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<AccessVerdict> {
  const o = options ?? {};
  const s = slot;
  if (!s) return "error";
  if (s.pending >= MAX_DECIDING) {
    problem(s, REASON_DECIDER_BUSY);
    return "error";
  }
  const timeoutMs = o.timeoutMs ?? ACCESS_DECIDER_TIMEOUT_MS;
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (o.signal?.aborted) controller.abort();
  else o.signal?.addEventListener("abort", onAbort, { once: true });
  s.pending++;
  let timer: NodeJS.Timeout | undefined;
  const started = performance.now();
  const limit = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, timeoutMs);
    timer.unref();
  });
  let call: Promise<unknown>;
  try {
    call = Promise.resolve(s.decider.decide(frozenQuestion(question), controller.signal));
  } catch (e) {
    call = Promise.reject(e);
  }
  // the call keeps counting as pending until it settles, even after the deadline; the handlers also mark a late rejection as handled
  void call.then(
    () => void s.pending--,
    () => void s.pending--,
  );
  try {
    const r = await Promise.race([call.then((v) => ({ v })), limit]);
    if (r === "timeout" || performance.now() - started > timeoutMs) {
      problem(s, REASON_DECIDER_TIMEOUT);
      return "error";
    }
    const a = readAccessAnswer(r.v);
    if (a === undefined) {
      problem(s, REASON_DECIDER_BAD);
      return "error";
    }
    return a;
  } catch {
    // a decider that stops because the request went away is not failing
    if (!o.signal?.aborted) problem(s, REASON_DECIDER_THREW);
    return "error";
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
  }
}

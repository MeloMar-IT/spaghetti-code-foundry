import { z } from "zod";
import { cleanReason } from "./checks.js";

/**
 * The outside gate contract (#1772, part 6 of #1644): a named system (a scanner, a change board) that answers check results or an
 * approval for an `approval` step with `outside:`. `ask(request, signal)` answers pending, passed or refused. Every call goes
 * through a guard: a checked request, a deadline, an abort, a cap of waiting calls and a checked answer. Nothing a plugin says
 * (an error text) is passed on: only the fixed reasons below. It imports only zod and ./checks.js, so load.ts and flow/schema.ts
 * can use it without an import cycle. A gate fails closed: the engine stops the run when it cannot get an answer.
 */

export const OUTSIDE_GATE_TIMEOUT_MS = 10_000;
export const MAX_WAITING_GATE_CALLS = 8;
export const MAX_CHECK_RESULTS = 50;
export const OUTSIDE_GATE_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
/** A flow field that names the gate by a setting: exactly `{{vars.<name>}}`, nothing around it. */
export const GATE_VAR_RE = /^\{\{vars\.[a-z][a-z0-9_]{0,63}\}\}$/;
export const OUTSIDE_WAITS =["approval", "checks"] as const;
export type OutsideWait = (typeof OUTSIDE_WAITS)[number];
type Answer<T> = T | PromiseLike<T>;

/** The commit of a change: lower-case hex, 40 (SHA-1) or 64 (SHA-256) characters. */
export const OUTSIDE_COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const OUTSIDE_CHANGE_GATES_MAX = 10;
const COUNT_MAX = 10_000_000;

/** One finding or state of the security gate for the change: a rule id, a level and a key. No path, code or message text. */
export interface OutsideChangeGate {
  name: string;
  state: "passed" | "off";
  accepted: number;
  rule?: string;
  severity?: string;
  key?: string;
}
/** The facts of the change an approval is about (#1722). `commit` is the commit a yes must name. */
export interface OutsideChange {
  commit: string;
  base: string;
  files: number;
  added: number;
  removed: number;
  gates: OutsideChangeGate[];
}

/** What a gate is asked. Ids and counts only: no task, issue text, prompt, output or path. */
export interface OutsideGateRequest {
  wait: OutsideWait;
  runId: string;
  flow: string;
  workspace: string;
  step: string;
  visit: number;
  /** 1 for the first ask of a wait, then 2, 3 ... */
  attempt: number;
  repository?: string;
  issue?: number;
  branch?: string;
  /** Only for a step with `exact_commit`: what the approval is about. */
  change?: OutsideChange;
}
/** One check result a gate reports. */
export interface OutsideCheckResult {
  name: string;
  state: "passed" | "failed" | "pending";
  summary?: string;
}
/** What a gate answers. */
export interface OutsideGateAnswer {
  state: "pending" | "passed" | "refused";
  reason?: string;
  checks?: OutsideCheckResult[];
  /** The commit a yes is for. With `request.change` a yes counts only when this is `change.commit`. */
  commit?: string;
}
/** What a plugin gives `api.outsideGate`. */
export interface OutsideGate {
  readonly name: string;
  /**
   * Called many times in one wait (`attempt` 1, 2, ...), so it must be safe to repeat: read only, no effects outside. A settled
   * answer (passed or refused) stays the same when asked again. Stop when `signal` aborts: at the deadline or when the run is cancelled.
   */
  ask(request: Readonly<OutsideGateRequest>, signal: AbortSignal): Answer<OutsideGateAnswer>;
}
/** What the Foundry calls: a checked request, a deadline, a checked answer. Rejects with OutsideGateError. */
export interface OutsideGateHandle {
  readonly name: string;
  readonly plugin: string;
  ask(request: OutsideGateRequest, signal?: AbortSignal): Promise<OutsideGateAnswer>;
}

export class OutsideGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutsideGateError";
  }
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_RAW_TEXT = 10_000;

/** Why `gate` is not an outside gate, in fixed words; undefined when it is one. */
export function outsideGateProblem(gate: unknown): string | undefined {
  if (!gate || typeof gate !== "object") return "the gate must be an object";
  const g = gate as Record<string, unknown>;
  const name = g.name;
  if (name === undefined || name === null || name === "") return "the gate needs a name";
  if (typeof name !== "string" || !OUTSIDE_GATE_NAME_RE.test(name)) return "the name must be 1 to 40 lower-case letters, digits or dashes, starting with a letter";
  if (g.ask === undefined) return "ask() is missing";
  if (typeof g.ask !== "function") return "ask must be a function";
  return undefined;
}

/** Reads each part of `gate` once and checks that copy; the copy is what gets supplied. A getter that throws is a problem too. */
export function readOutsideGate(gate: unknown): { gate: OutsideGate } | { problem: string } {
  if (!gate || typeof gate !== "object") return { problem: "the gate must be an object" };
  const g = gate as Record<string, unknown>;
  let copy: Record<string, unknown>;
  try {
    // each part is read once; `ask` keeps its receiver (`this`), so a class gate with its own fields works
    const name = g.name;
    const ask = g.ask;
    copy = {
      name,
      ask: typeof ask === "function" ? (request: unknown, signal: unknown) => (ask as (...a: unknown[]) => unknown).call(g, request, signal) : ask,
    };
  } catch {
    return { problem: "the gate could not be read" };
  }
  const problem = outsideGateProblem(copy);
  if (problem) return { problem };
  // outsideGateProblem has just checked the name and ask of this copy
  return { gate: copy as unknown as OutsideGate };
}

const label = (max: number) => z.string().min(1).max(max).refine((s) => !CONTROL.test(s), "has a control character");
const CheckSchema = z.object({
  name: label(100),
  state: z.enum(["passed", "failed", "pending"]),
  summary: z.string().max(MAX_RAW_TEXT).optional(),
});
const AnswerSchema = z.object({
  state: z.enum(["pending", "passed", "refused"]),
  reason: z.string().max(MAX_RAW_TEXT).optional(),
  checks: z.array(CheckSchema).max(MAX_CHECK_RESULTS).optional(),
  commit: z.string().regex(OUTSIDE_COMMIT_RE).optional(),
});

// a rule id, a level or a key: short, one token, no slash (so no path)
const token = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const count = z.number().int().min(0).max(COUNT_MAX);
const ChangeSchema = z
  .object({
    commit: z.string().regex(OUTSIDE_COMMIT_RE),
    base: z.string().regex(OUTSIDE_COMMIT_RE),
    files: count,
    added: count,
    removed: count,
    gates: z
      .array(
        z
          .object({
            name: z.string().regex(OUTSIDE_GATE_NAME_RE),
            state: z.enum(["passed", "off"]),
            accepted: count,
            rule: token.optional(),
            severity: token.optional(),
            key: token.optional(),
          })
          .strict(),
      )
      .max(OUTSIDE_CHANGE_GATES_MAX),
  })
  .strict();

/** A checked copy of the facts of a change; undefined when `value` is not valid. Never throws. */
export function parseOutsideChange(value: unknown): OutsideChange | undefined {
  try {
    const p = ChangeSchema.safeParse(value);
    if (!p.success) return undefined;
    const d = p.data;
    return {
      commit: d.commit,
      base: d.base,
      files: d.files,
      added: d.added,
      removed: d.removed,
      gates: d.gates.map((g) => ({
        name: g.name,
        state: g.state,
        accepted: g.accepted,
        ...(g.rule === undefined ? {} : { rule: g.rule }),
        ...(g.severity === undefined ? {} : { severity: g.severity }),
        ...(g.key === undefined ? {} : { key: g.key }),
      })),
    };
  } catch {
    return undefined;
  }
}

/** Why `value` is not a valid answer, as "<field>: <reason>"; undefined when it is valid. Never throws. */
export function outsideGateAnswerProblem(value: unknown): string | undefined {
  try {
    const p = AnswerSchema.safeParse(value);
    if (p.success) return undefined;
    const issue = p.error.issues[0];
    if (!issue) return "the value is not valid";
    const path = issue.path.map((k) => String(k)).join(".");
    return `${path === "" ? "the value" : path}: ${issue.message}`;
  } catch {
    return "the value is not valid";
  }
}

/** A cleaned copy of a valid answer (extra keys dropped, one-line reasons); undefined when `value` is not one. Never throws. */
export function parseOutsideGateAnswer(value: unknown): OutsideGateAnswer | undefined {
  try {
    const p = AnswerSchema.safeParse(value);
    if (!p.success) return undefined;
    const d = p.data;
    const out: OutsideGateAnswer = { state: d.state };
    if (d.reason !== undefined || d.state === "refused") out.reason = cleanReason(d.reason);
    if (d.commit !== undefined) out.commit = d.commit;
    if (d.checks) {
      out.checks = d.checks.map((c) => ({ name: c.name, state: c.state, ...(c.summary === undefined ? {} : { summary: cleanReason(c.summary) }) }));
    }
    return out;
  } catch {
    return undefined;
  }
}

// ---- the request check (TypeError, before the plugin is called) ----
const RequestSchema = z
  .object({
    wait: z.enum(OUTSIDE_WAITS),
    runId: label(200),
    flow: label(200),
    workspace: label(200),
    step: label(300),
    visit: z.number().int().min(1),
    attempt: z.number().int().min(1),
    repository: label(300).optional(),
    issue: z.number().int().positive().optional(),
    branch: label(300).optional(),
    change: ChangeSchema.optional(),
  })
  .strict();

function checkRequest(r: unknown): OutsideGateRequest {
  const p = RequestSchema.safeParse(r);
  if (!p.success) throw new TypeError("the request is not valid");
  const d = p.data;
  const change = d.change === undefined ? undefined : parseOutsideChange(d.change);
  return {
    wait: d.wait,
    runId: d.runId,
    flow: d.flow,
    workspace: d.workspace,
    step: d.step,
    visit: d.visit,
    attempt: d.attempt,
    ...(d.repository === undefined ? {} : { repository: d.repository }),
    ...(d.issue === undefined ? {} : { issue: d.issue }),
    ...(d.branch === undefined ? {} : { branch: d.branch }),
    ...(change === undefined ? {} : { change }),
  };
}

// ---- the registry ----
interface Registration {
  owner: string;
  plugin: string;
  name: string;
  ask: OutsideGate["ask"];
  report: (reason: string) => void;
  reported: Set<string>;
  waiting: number;
  disposed: boolean;
}
const registry = new Map<string, Registration>();

/** Takes the name. `outsideGateProblem` must have passed already. */
export function supplyOutsideGate(s: { owner: string; plugin: string; gate: OutsideGate; report: (reason: string) => void }): "ok" | { taken: string } {
  const name = s.gate.name;
  const held = registry.get(name);
  if (held) return { taken: held.plugin };
  // bound now: a plugin that changes its object later has no effect
  const gate = s.gate;
  registry.set(name, { owner: s.owner, plugin: s.plugin, name, ask: gate.ask.bind(gate), report: s.report, reported: new Set(), waiting: 0, disposed: false });
  return "ok";
}

/** Removes the gates of this owner; handles kept from before refuse every call. */
export function disposeOutsideGates(owner: string): void {
  for (const [name, r] of registry) {
    if (r.owner !== owner) continue;
    r.disposed = true;
    registry.delete(name);
  }
}

/** For tests. */
export function resetOutsideGates(): void {
  for (const r of registry.values()) r.disposed = true;
  registry.clear();
}

function limitText(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`;
}

function fail(reg: Registration, reason: string): OutsideGateError {
  const message = `outside gate "${reg.name}": ${reason}`;
  if (!reg.reported.has(reason)) {
    reg.reported.add(reason);
    try {
      reg.report(message);
    } catch {
      /* a failing report must not reach the caller */
    }
  }
  return new OutsideGateError(message);
}

/** The guarded call: a deadline with an abort, the caller's abort, a cap of waiting calls, a checked answer. */
async function guardedAsk(reg: Registration, request: OutsideGateRequest, timeoutMs: number, caller?: AbortSignal): Promise<OutsideGateAnswer> {
  if (reg.disposed) throw new OutsideGateError(`outside gate "${reg.name}" is no longer supplied`);
  if (caller?.aborted) throw new OutsideGateError(`outside gate "${reg.name}": the call was cancelled`);
  if (reg.waiting >= MAX_WAITING_GATE_CALLS) throw fail(reg, `${MAX_WAITING_GATE_CALLS} calls are waiting`);
  const controller = new AbortController();
  reg.waiting++;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const started = performance.now();
  const limit = new Promise<"timeout" | "cancelled">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, timeoutMs);
    timer.unref();
    if (caller) {
      onAbort = () => {
        controller.abort();
        resolve("cancelled");
      };
      caller.addEventListener("abort", onAbort, { once: true });
    }
  });
  let pending: Promise<unknown>;
  try {
    pending = Promise.resolve(reg.ask(Object.freeze(structuredClone(request)), controller.signal));
  } catch (e) {
    pending = Promise.reject(e);
  }
  // the call keeps counting as waiting until it settles, even after the deadline; the handlers also mark a late rejection as handled
  void pending.then(
    () => void reg.waiting--,
    () => void reg.waiting--,
  );
  let threw = false;
  let r: { v: unknown } | "timeout" | "cancelled" = "timeout";
  try {
    r = await Promise.race([pending.then((v) => ({ v })), limit]);
  } catch {
    threw = true;
  } finally {
    clearTimeout(timer);
    if (onAbort) caller?.removeEventListener("abort", onAbort);
  }
  if (r === "cancelled") throw new OutsideGateError(`outside gate "${reg.name}": the call was cancelled`);
  if (threw) throw fail(reg, "ask() failed");
  if (r === "timeout" || performance.now() - started > timeoutMs) {
    controller.abort();
    throw fail(reg, `ask() did not answer within ${limitText(timeoutMs)}`);
  }
  const out = parseOutsideGateAnswer(r.v);
  if (!out) throw fail(reg, "ask() gave an answer that is not valid");
  return out;
}

/** The handle of a supplied gate; undefined when no plugin supplies that name. */
export function suppliedOutsideGate(name: string, o?: { timeoutMs?: number }): OutsideGateHandle | undefined {
  const reg = registry.get(name);
  if (!reg) return undefined;
  const t = o?.timeoutMs ?? OUTSIDE_GATE_TIMEOUT_MS;
  return Object.freeze({
    name: reg.name,
    plugin: reg.plugin,
    async ask(request: OutsideGateRequest, signal?: AbortSignal): Promise<OutsideGateAnswer> {
      const checked = checkRequest(request);
      return guardedAsk(reg, checked, t, signal);
    },
  });
}

import { z } from "zod";

/**
 * The fault source contract (#1801, part 3 of #1638): a named source of product faults that a plugin supplies. The Foundry hands it
 * one signed webhook request; the plugin checks the vendor's own signature and maps the body to one fault report. The contract is
 * built like the alert source one: a strict check of the source, a registry with dispose, and a guarded call (a deadline with an
 * abort, a limit on waiting calls, the whole answer checked). Nothing a plugin says (an error text) is passed on: only the fixed
 * reasons below.
 */

export const FAULT_SOURCE_TIMEOUT_MS = 5_000;
export const MAX_WAITING_WEBHOOKS = 4;
/** The poll() of a source (#2038): a longer deadline, as it calls an outside API, and fewer calls waiting. */
export const FAULT_POLL_TIMEOUT_MS = 30_000;
export const MAX_POLL_REPORTS = 500;
export const MAX_POLL_CURSOR = 200;
export const MAX_WAITING_POLLS = 2;
export const MAX_SOURCE_BODY_BYTES = 262_144;
export const FAULT_SOURCE_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const MAX_REPORT_KEY = 200;
export const MAX_REPORT_TITLE = 2000;
export const MAX_REPORT_TEXT = 8000;
export const MAX_REPORT_FRAME = 1000;
export const MAX_REPORT_CULPRIT = 1000;
export const MAX_REPORT_LINK = 2000;

/** One fault a plugin reports. The same key is the same fault. The fields are the full values: the core redacts, then cuts. */
export interface FaultReport {
  key: string;
  title: string;
  text: string;
  frame?: string;
  culprit?: string;
  link?: string;
}

/**
 * The answer kinds this core accepts from webhook() (#1802). The core hands the list to every plugin in `request.answers`, so a newer
 * plugin on an older core can tell that a kind (`resolved`) is not accepted and answers `ignored` instead.
 */
export const FAULT_WEBHOOK_ANSWERS = Object.freeze(["refused", "ignored", "invalid", "settings", "fault", "resolved"] as const);
export type FaultWebhookAnswerKind = (typeof FAULT_WEBHOOK_ANSWERS)[number];

/**
 * What the plugin gets: a frozen request. `body` is a copy of the raw bytes, `secret` the stored signing secret. `answers` is the list
 * of answer kinds the core accepts; the core always sets it, and a missing list (an older core) means the part-3 kinds without `resolved`.
 */
export interface FaultWebhookRequest {
  readonly repo: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
  readonly secret: string;
  readonly settings: Readonly<Record<string, string>>;
  readonly answers?: readonly FaultWebhookAnswerKind[];
}

/** What the plugin answers. `resolved`: the source says the fault with this key is resolved; the core notes it (an unknown key is ignored). */
export type FaultWebhookAnswer =
  | { kind: "refused" }
  | { kind: "ignored" }
  | { kind: "invalid" }
  | { kind: "settings" }
  | { kind: "fault"; fault: FaultReport }
  | { kind: "resolved"; key: string };

/**
 * What a polling plugin gets (#2038): a frozen request. `token` is the stored credential named by `fault_source.credential`, in memory
 * only. `cursor` is what the plugin answered last time (undefined before the first answer); `started` is the time polling began for this
 * repository (the first poll reads from there); `now` is the current time. Both times are ISO times.
 */
export interface FaultPollRequest {
  readonly repo: string;
  readonly token: string;
  readonly settings: Readonly<Record<string, string>>;
  readonly cursor: string | undefined;
  readonly started: string;
  readonly now: string;
}

/**
 * What a poll answers. `reports` holds the faults oldest first and the cursor the core keeps once all of them are recorded; the core
 * does not read the cursor. `truncated`: more is left to read, so the core polls again soon.
 */
export type FaultPollAnswer = { kind: "refused" } | { kind: "settings" } | { kind: "reports"; faults: FaultReport[]; cursor: string; truncated?: true };

/** What a plugin gives `api.faultSource`. `webhook` may be synchronous or return a promise. `poll` is optional (plugin API 0.17). */
export interface FaultSource {
  readonly name: string;
  webhook(request: FaultWebhookRequest, signal: AbortSignal): FaultWebhookAnswer | PromiseLike<FaultWebhookAnswer>;
  poll?(request: FaultPollRequest, signal: AbortSignal): FaultPollAnswer | PromiseLike<FaultPollAnswer>;
}

/** What the Foundry calls. Rejects with FaultSourceError. */
export interface FaultSourceHandle {
  readonly name: string;
  readonly plugin: string;
  webhook(request: FaultWebhookRequest): Promise<FaultWebhookAnswer>;
  /** Undefined when the plugin does not poll. `signal`: the caller's stop (the shutdown); it aborts the plugin's own signal. */
  readonly poll: ((request: FaultPollRequest, signal?: AbortSignal) => Promise<FaultPollAnswer>) | undefined;
}

export class FaultSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FaultSourceError";
  }
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// a newline and a tab are allowed in the text
// eslint-disable-next-line no-control-regex
const TEXT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** Why `source` is not a fault source, in fixed words; undefined when it is one. */
export function faultSourceProblem(source: unknown): string | undefined {
  if (!source || typeof source !== "object") return "the source must be an object";
  const s = source as Record<string, unknown>;
  const name = s.name;
  if (name === undefined || name === null || name === "") return "the source needs a name";
  if (typeof name !== "string" || !FAULT_SOURCE_NAME_RE.test(name)) return "the name must be 1 to 40 lower-case letters, digits or dashes, starting with a letter";
  if (s.webhook === undefined) return "webhook() is missing";
  if (typeof s.webhook !== "function") return "webhook must be a function";
  if (s.poll !== undefined && typeof s.poll !== "function") return "poll must be a function";
  return undefined;
}

/** Reads each part of `source` once and checks that copy; the copy is what gets supplied (a getter cannot change it later). */
export function readFaultSource(source: unknown): { source: FaultSource } | { problem: string } {
  if (!source || typeof source !== "object") return { problem: "the source must be an object" };
  const s = source as Record<string, unknown>;
  let name: unknown;
  let webhook: unknown;
  let poll: unknown;
  try {
    name = s.name;
    webhook = s.webhook;
    poll = s.poll;
  } catch {
    return { problem: "the source could not be read" };
  }
  // webhook and poll are read once, then called on the plugin's own object: `this` and private fields of a class keep working
  const fn = webhook as FaultSource["webhook"] | undefined;
  const pollFn = poll as FaultSource["poll"];
  const copy = {
    name,
    webhook: typeof fn === "function" ? (request: FaultWebhookRequest, signal: AbortSignal) => fn.call(s, request, signal) : webhook,
    ...(poll === undefined ? {} : { poll: typeof pollFn === "function" ? (request: FaultPollRequest, signal: AbortSignal) => pollFn.call(s, request, signal) : poll }),
  };
  const problem = faultSourceProblem(copy);
  if (problem) return { problem };
  // faultSourceProblem has just checked the name, webhook and poll of this copy
  return { source: copy as unknown as FaultSource };
}

const noControl = (s: string): boolean => !CONTROL.test(s);
const KeySchema = z.string().min(1).max(MAX_REPORT_KEY).refine(noControl, "has a control character");
const ReportSchema = z.object({
  key: KeySchema,
  title: z.string().min(1).max(MAX_REPORT_TITLE).refine(noControl, "has a control character"),
  text: z.string().min(1).max(MAX_REPORT_TEXT).refine((s) => !TEXT_CONTROL.test(s), "has a control character"),
  frame: z.string().max(MAX_REPORT_FRAME).refine((s) => !TEXT_CONTROL.test(s), "has a control character").optional(),
  culprit: z.string().max(MAX_REPORT_CULPRIT).refine(noControl, "has a control character").optional(),
  link: z.string().max(MAX_REPORT_LINK).refine(noControl, "has a control character").optional(),
});
const AnswerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("refused") }),
  z.object({ kind: z.literal("ignored") }),
  z.object({ kind: z.literal("invalid") }),
  z.object({ kind: z.literal("settings") }),
  z.object({ kind: z.literal("fault"), fault: ReportSchema }),
  z.object({ kind: z.literal("resolved"), key: KeySchema }),
]);

/** A copy of a valid answer (extra fields dropped); undefined when `v` is not one. Never throws. */
export function checkFaultAnswer(v: unknown): FaultWebhookAnswer | undefined {
  try {
    const p = AnswerSchema.safeParse(v);
    if (!p.success) return undefined;
    const d = p.data;
    if (d.kind === "resolved") return { kind: "resolved", key: d.key };
    if (d.kind !== "fault") return { kind: d.kind };
    const f = d.fault;
    return {
      kind: "fault",
      fault: {
        key: f.key,
        title: f.title,
        text: f.text,
        ...(f.frame !== undefined ? { frame: f.frame } : {}),
        ...(f.culprit !== undefined ? { culprit: f.culprit } : {}),
        ...(f.link !== undefined ? { link: f.link } : {}),
      },
    };
  } catch {
    return undefined;
  }
}

const PollSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("refused") }),
  z.object({ kind: z.literal("settings") }),
  z.object({
    kind: z.literal("reports"),
    faults: z.array(ReportSchema).max(MAX_POLL_REPORTS),
    cursor: z.string().min(1).max(MAX_POLL_CURSOR).refine(noControl, "has a control character"),
    truncated: z.literal(true).optional(),
  }),
]);

/** A copy of a valid poll answer (extra fields dropped, keys unique); undefined when `v` is not one. Never throws. */
export function checkPollAnswer(v: unknown): FaultPollAnswer | undefined {
  try {
    const p = PollSchema.safeParse(v);
    if (!p.success) return undefined;
    const d = p.data;
    if (d.kind !== "reports") return { kind: d.kind };
    if (new Set(d.faults.map((f) => f.key)).size !== d.faults.length) return undefined;
    const faults = d.faults.map((f) => ({
      key: f.key,
      title: f.title,
      text: f.text,
      ...(f.frame !== undefined ? { frame: f.frame } : {}),
      ...(f.culprit !== undefined ? { culprit: f.culprit } : {}),
      ...(f.link !== undefined ? { link: f.link } : {}),
    }));
    return { kind: "reports", faults, cursor: d.cursor, ...(d.truncated ? { truncated: true as const } : {}) };
  } catch {
    return undefined;
  }
}

// ---- the registry ----
interface Registration {
  owner: string;
  plugin: string;
  name: string;
  webhook: FaultSource["webhook"];
  poll: FaultSource["poll"];
  report: (reason: string) => void;
  reported: Set<string>;
  waiting: number;
  pollsWaiting: number;
  disposed: boolean;
}
const registry = new Map<string, Registration>();

/** Takes the name. `faultSourceProblem` must have passed already. */
export function supplyFaultSource(s: { owner: string; plugin: string; source: FaultSource; report: (reason: string) => void }): "ok" | { taken: string } {
  const name = s.source.name;
  const held = registry.get(name);
  if (held) return { taken: held.plugin };
  // webhook is bound now: a plugin that changes its object later has no effect
  const webhook = s.source.webhook.bind(s.source);
  const poll = s.source.poll?.bind(s.source);
  registry.set(name, { owner: s.owner, plugin: s.plugin, name, webhook, poll, report: s.report, reported: new Set(), waiting: 0, pollsWaiting: 0, disposed: false });
  return "ok";
}

/** Removes the sources of this owner; handles kept from before refuse every call. */
export function disposeFaultSources(owner: string): void {
  for (const [name, r] of registry) {
    if (r.owner !== owner) continue;
    r.disposed = true;
    registry.delete(name);
  }
}

const limitText = (ms: number): string => (ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`);

function fail(reg: Registration, reason: string): FaultSourceError {
  const message = `fault source "${reg.name}": ${reason}`;
  if (!reg.reported.has(reason)) {
    reg.reported.add(reason);
    try {
      reg.report(message);
    } catch {
      /* a failing report must not reach the caller */
    }
  }
  return new FaultSourceError(message);
}

/** The request the plugin gets: frozen, with its own copy of the body bytes. */
function frozenRequest(r: FaultWebhookRequest): FaultWebhookRequest {
  return Object.freeze({
    repo: r.repo,
    headers: Object.freeze({ ...r.headers }),
    body: Buffer.from(r.body),
    secret: r.secret,
    settings: Object.freeze({ ...r.settings }),
    // always the core's own list, never the caller's
    answers: FAULT_WEBHOOK_ANSWERS,
  });
}

/** The request of a poll the plugin gets: frozen. The token is in memory only. */
function frozenPoll(r: FaultPollRequest): FaultPollRequest {
  return Object.freeze({ repo: r.repo, token: r.token, settings: Object.freeze({ ...r.settings }), cursor: r.cursor, started: r.started, now: r.now });
}

/** What one guarded call needs: which call it is, its limits, how to run it and how to check its answer. */
interface Guard<T> {
  what: "webhook()" | "poll()";
  timeoutMs: number;
  maxWaiting: number;
  counter: "waiting" | "pollsWaiting";
  /** The caller's stop: it aborts the plugin's signal. */
  caller?: AbortSignal | undefined;
  run: (signal: AbortSignal) => unknown;
  check: (v: unknown) => T | undefined;
}

/**
 * The deadline, the abort, the limit on waiting calls and the answer check, shared by webhook() and poll(). A call keeps counting as
 * waiting until it settles, even after the deadline. The timer and the listener on the caller's signal are removed on every path.
 */
async function guarded<T>(reg: Registration, g: Guard<T>): Promise<T> {
  if (reg.disposed) throw new FaultSourceError(`fault source "${reg.name}" is no longer supplied`);
  if (reg[g.counter] >= g.maxWaiting) throw fail(reg, `${g.what} is still running`);
  const controller = new AbortController();
  reg[g.counter]++;
  let timer: NodeJS.Timeout | undefined;
  let onStop: (() => void) | undefined;
  const started = performance.now();
  const limit = new Promise<"timeout" | "stopped">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, g.timeoutMs);
    timer.unref();
    const caller = g.caller;
    if (!caller) return;
    onStop = () => {
      controller.abort();
      resolve("stopped");
    };
    if (caller.aborted) onStop();
    else caller.addEventListener("abort", onStop, { once: true });
  });
  let pending: Promise<unknown>;
  try {
    pending = Promise.resolve(g.run(controller.signal));
  } catch (e) {
    pending = Promise.reject(e);
  }
  // the call keeps counting as waiting until it settles, even after the deadline; the handlers also mark a late rejection as handled
  void pending.then(
    () => void reg[g.counter]--,
    () => void reg[g.counter]--,
  );
  let threw = false;
  let r: { v: unknown } | "timeout" | "stopped" = "timeout";
  try {
    r = await Promise.race([pending.then((v) => ({ v })), limit]);
  } catch {
    threw = true;
  } finally {
    clearTimeout(timer);
    if (onStop) g.caller?.removeEventListener("abort", onStop);
  }
  if (r === "stopped") throw new FaultSourceError(`fault source "${reg.name}": ${g.what} was stopped`);
  if (threw) throw fail(reg, `${g.what} failed`);
  if (r === "timeout" || performance.now() - started > g.timeoutMs) {
    controller.abort();
    throw fail(reg, `${g.what} did not answer within ${limitText(g.timeoutMs)}`);
  }
  // the source may have been removed while the call ran
  if (reg.disposed) throw new FaultSourceError(`fault source "${reg.name}" is no longer supplied`);
  const checked = g.check(r.v);
  if (!checked) throw fail(reg, `${g.what} gave an answer that is not valid`);
  return checked;
}

/** The handle of a supplied source; undefined when none has this name. */
export function faultSourceFor(name: string, o?: { timeoutMs?: number; pollTimeoutMs?: number }): FaultSourceHandle | undefined {
  const reg = registry.get(name);
  if (!reg) return undefined;
  const t = o?.timeoutMs ?? FAULT_SOURCE_TIMEOUT_MS;
  const pt = o?.pollTimeoutMs ?? FAULT_POLL_TIMEOUT_MS;
  const poll = reg.poll;
  return Object.freeze({
    name: reg.name,
    plugin: reg.plugin,
    webhook: (request: FaultWebhookRequest) =>
      guarded(reg, { what: "webhook()", timeoutMs: t, maxWaiting: MAX_WAITING_WEBHOOKS, counter: "waiting", run: (signal) => reg.webhook(frozenRequest(request), signal), check: checkFaultAnswer }),
    poll: poll
      ? (request: FaultPollRequest, signal?: AbortSignal) =>
          guarded(reg, { what: "poll()", timeoutMs: pt, maxWaiting: MAX_WAITING_POLLS, counter: "pollsWaiting", caller: signal, run: (s) => poll(frozenPoll(request), s), check: checkPollAnswer })
      : undefined,
  });
}

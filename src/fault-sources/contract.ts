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

/** What the plugin gets: a frozen request. `body` is a copy of the raw bytes, `secret` the stored signing secret. */
export interface FaultWebhookRequest {
  readonly repo: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
  readonly secret: string;
  readonly settings: Readonly<Record<string, string>>;
}

/** What the plugin answers. */
export type FaultWebhookAnswer =
  | { kind: "refused" }
  | { kind: "ignored" }
  | { kind: "invalid" }
  | { kind: "settings" }
  | { kind: "fault"; fault: FaultReport };

/** What a plugin gives `api.faultSource`. `webhook` may be synchronous or return a promise. */
export interface FaultSource {
  readonly name: string;
  webhook(request: FaultWebhookRequest, signal: AbortSignal): FaultWebhookAnswer | PromiseLike<FaultWebhookAnswer>;
}

/** What the Foundry calls. Rejects with FaultSourceError. */
export interface FaultSourceHandle {
  readonly name: string;
  readonly plugin: string;
  webhook(request: FaultWebhookRequest): Promise<FaultWebhookAnswer>;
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
  return undefined;
}

/** Reads each part of `source` once and checks that copy; the copy is what gets supplied (a getter cannot change it later). */
export function readFaultSource(source: unknown): { source: FaultSource } | { problem: string } {
  if (!source || typeof source !== "object") return { problem: "the source must be an object" };
  const s = source as Record<string, unknown>;
  let name: unknown;
  let webhook: unknown;
  try {
    name = s.name;
    webhook = s.webhook;
  } catch {
    return { problem: "the source could not be read" };
  }
  // webhook is read once, then called on the plugin's own object: `this` and private fields of a class keep working
  const fn = webhook as FaultSource["webhook"] | undefined;
  const copy = { name, webhook: typeof fn === "function" ? (request: FaultWebhookRequest, signal: AbortSignal) => fn.call(s, request, signal) : webhook };
  const problem = faultSourceProblem(copy);
  if (problem) return { problem };
  // faultSourceProblem has just checked the name and webhook of this copy
  return { source: copy as unknown as FaultSource };
}

const noControl = (s: string): boolean => !CONTROL.test(s);
const ReportSchema = z.object({
  key: z.string().min(1).max(MAX_REPORT_KEY).refine(noControl, "has a control character"),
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
]);

/** A copy of a valid answer (extra fields dropped); undefined when `v` is not one. Never throws. */
export function checkFaultAnswer(v: unknown): FaultWebhookAnswer | undefined {
  try {
    const p = AnswerSchema.safeParse(v);
    if (!p.success) return undefined;
    const d = p.data;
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

// ---- the registry ----
interface Registration {
  owner: string;
  plugin: string;
  name: string;
  webhook: FaultSource["webhook"];
  report: (reason: string) => void;
  reported: Set<string>;
  waiting: number;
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
  registry.set(name, { owner: s.owner, plugin: s.plugin, name, webhook, report: s.report, reported: new Set(), waiting: 0, disposed: false });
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
  });
}

async function callGuarded(reg: Registration, request: FaultWebhookRequest, timeoutMs: number): Promise<FaultWebhookAnswer> {
  if (reg.disposed) throw new FaultSourceError(`fault source "${reg.name}" is no longer supplied`);
  if (reg.waiting >= MAX_WAITING_WEBHOOKS) throw fail(reg, "webhook() is still running");
  const controller = new AbortController();
  reg.waiting++;
  let timer: NodeJS.Timeout | undefined;
  const started = performance.now();
  const limit = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, timeoutMs);
    timer.unref();
  });
  let pending: Promise<unknown>;
  try {
    pending = Promise.resolve(reg.webhook(frozenRequest(request), controller.signal));
  } catch (e) {
    pending = Promise.reject(e);
  }
  // the call keeps counting as waiting until it settles, even after the deadline; the handlers also mark a late rejection as handled
  void pending.then(
    () => void reg.waiting--,
    () => void reg.waiting--,
  );
  let threw = false;
  let r: { v: unknown } | "timeout" = "timeout";
  try {
    r = await Promise.race([pending.then((v) => ({ v })), limit]);
  } catch {
    threw = true;
  } finally {
    clearTimeout(timer);
  }
  if (threw) throw fail(reg, "webhook() failed");
  if (r === "timeout" || performance.now() - started > timeoutMs) {
    controller.abort();
    throw fail(reg, `webhook() did not answer within ${limitText(timeoutMs)}`);
  }
  // the source may have been removed while the call ran
  if (reg.disposed) throw new FaultSourceError(`fault source "${reg.name}" is no longer supplied`);
  const checked = checkFaultAnswer(r.v);
  if (!checked) throw fail(reg, "webhook() gave an answer that is not valid");
  return checked;
}

/** The handle of a supplied source; undefined when none has this name. */
export function faultSourceFor(name: string, o?: { timeoutMs?: number }): FaultSourceHandle | undefined {
  const reg = registry.get(name);
  if (!reg) return undefined;
  const t = o?.timeoutMs ?? FAULT_SOURCE_TIMEOUT_MS;
  return Object.freeze({
    name: reg.name,
    plugin: reg.plugin,
    webhook: (request: FaultWebhookRequest) => callGuarded(reg, request, t),
  });
}

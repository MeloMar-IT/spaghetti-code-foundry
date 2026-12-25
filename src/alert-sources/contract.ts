import { z } from "zod";
import type { Alert } from "../reliability/alerts.js";

/**
 * The alert source contract (#1774, part 8 of #1644): a named source that the Foundry polls for alerts, the strict check of what a
 * plugin answers, and the guarded poll (a deadline with an abort, no overlapping polls, the whole answer checked). The answers
 * become ordinary alerts (`toAlert`), so everything after it is the existing alert delivery. Nothing a plugin says (an error
 * text) is passed on: only the fixed reasons below. A type-only import of Alert keeps plugins/load.ts free of an import cycle.
 */

export const ALERT_SOURCE_TIMEOUT_MS = 10_000;
export const MAX_ALERTS_PER_POLL = 20;
export const MAX_WAITING_POLLS = 1;
export const ALERT_SOURCE_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const RESERVED_ALERT_SOURCE = "foundry";
export const MAX_ALERT_KEY = 200;
export const MAX_ALERT_TITLE = 200;
export const MAX_ALERT_TEXT = 2000;

/** One alert a plugin answers. The same key is the same alert: it is sent once, however often the source answers it. */
export interface PluginAlert {
  key: string;
  title: string;
  text: string;
}
/** What a plugin gives `api.alertSource`. `poll` may be synchronous or return a promise. */
export interface AlertSource {
  readonly name: string;
  poll(signal: AbortSignal): PluginAlert[] | PromiseLike<PluginAlert[]>;
}
/** What the Foundry calls: a deadline, a checked answer, already mapped to core alerts. Rejects with AlertSourceError. */
export interface AlertSourceHandle {
  readonly name: string;
  readonly plugin: string;
  poll(): Promise<Alert[]>;
}

export class AlertSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlertSourceError";
  }
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// a newline is allowed in the text
// eslint-disable-next-line no-control-regex
const TEXT_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

/** Why `source` is not an alert source, in fixed words; undefined when it is one. */
export function alertSourceProblem(source: unknown): string | undefined {
  if (!source || typeof source !== "object") return "the source must be an object";
  const s = source as Record<string, unknown>;
  const name = s.name;
  if (name === undefined || name === null || name === "") return "the source needs a name";
  if (typeof name !== "string" || !ALERT_SOURCE_NAME_RE.test(name)) return "the name must be 1 to 40 lower-case letters, digits or dashes, starting with a letter";
  if (name === RESERVED_ALERT_SOURCE) return `the name "${RESERVED_ALERT_SOURCE}" is reserved for the Foundry's own alerts`;
  if (s.poll === undefined) return "poll() is missing";
  if (typeof s.poll !== "function") return "poll must be a function";
  return undefined;
}

/** Reads each part of `source` once and checks that copy; the copy is what gets supplied (a getter cannot change it later). */
export function readAlertSource(source: unknown): { source: AlertSource } | { problem: string } {
  if (!source || typeof source !== "object") return { problem: "the source must be an object" };
  const s = source as Record<string, unknown>;
  let name: unknown;
  let poll: unknown;
  try {
    name = s.name;
    poll = s.poll;
  } catch {
    return { problem: "the source could not be read" };
  }
  // poll is read once, then called on the plugin's own object: `this` and private fields of a class keep working
  const fn = poll as AlertSource["poll"] | undefined;
  const copy = { name, poll: typeof fn === "function" ? (signal: AbortSignal) => fn.call(s, signal) : poll };
  const problem = alertSourceProblem(copy);
  if (problem) return { problem };
  // alertSourceProblem has just checked the name and poll of this copy
  return { source: copy as unknown as AlertSource };
}

const AlertSchema = z.object({
  key: z.string().min(1).max(MAX_ALERT_KEY).refine((s) => !CONTROL.test(s), "has a control character"),
  title: z.string().min(1).max(MAX_ALERT_TITLE).refine((s) => !CONTROL.test(s), "has a control character"),
  text: z.string().min(1).max(MAX_ALERT_TEXT).refine((s) => !TEXT_CONTROL.test(s), "has a control character"),
});

/** Why `value` is not a valid alert, as "<field>: <reason>"; undefined when it is valid. Never throws. */
export function pluginAlertProblem(value: unknown): string | undefined {
  try {
    const p = AlertSchema.safeParse(value);
    if (p.success) return undefined;
    const issue = p.error.issues[0];
    if (!issue) return "the value is not valid";
    const path = issue.path.map((k) => String(k)).join(".");
    return `${path === "" ? "the value" : path}: ${issue.message}`;
  } catch {
    return "the value is not valid";
  }
}

/** A copy of a valid alert (extra fields dropped); undefined when `value` is not one. Never throws. */
export function parsePluginAlert(value: unknown): PluginAlert | undefined {
  try {
    const p = AlertSchema.safeParse(value);
    return p.success ? { key: p.data.key, title: p.data.title, text: p.data.text } : undefined;
  } catch {
    return undefined;
  }
}

/** The core alert for what a source answered: its own key group, the kind "plugin", and the source name in the title. */
export function toAlert(source: string, a: PluginAlert): Alert {
  return { key: `plugin|${source}|${a.key}`, kind: "plugin", title: `${source} · ${a.title}`, text: a.text };
}

// ---- the registry ----
interface Registration {
  owner: string;
  plugin: string;
  name: string;
  poll: AlertSource["poll"];
  report: (reason: string) => void;
  reported: Set<string>;
  waiting: number;
  disposed: boolean;
}
const registry = new Map<string, Registration>();

/** Takes the name. `alertSourceProblem` must have passed already. */
export function supplyAlertSource(s: { owner: string; plugin: string; source: AlertSource; report: (reason: string) => void }): "ok" | { taken: string } {
  const name = s.source.name;
  const held = registry.get(name);
  if (held) return { taken: held.plugin };
  // poll is bound now: a plugin that changes its object later has no effect
  const poll = s.source.poll.bind(s.source);
  registry.set(name, { owner: s.owner, plugin: s.plugin, name, poll, report: s.report, reported: new Set(), waiting: 0, disposed: false });
  return "ok";
}

/** Removes the sources of this owner; handles kept from before refuse every poll. */
export function disposeAlertSources(owner: string): void {
  for (const [name, r] of registry) {
    if (r.owner !== owner) continue;
    r.disposed = true;
    registry.delete(name);
  }
}

const limitText = (ms: number): string => (ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`);

function fail(reg: Registration, reason: string): AlertSourceError {
  const message = `alert source "${reg.name}": ${reason}`;
  if (!reg.reported.has(reason)) {
    reg.reported.add(reason);
    try {
      reg.report(message);
    } catch {
      /* a failing report must not reach the caller */
    }
  }
  return new AlertSourceError(message);
}

/** The whole answer or nothing: a list of at most 20 valid alerts with no key twice. A reason, or the alerts. */
function checkAnswer(v: unknown): PluginAlert[] | string {
  if (!Array.isArray(v)) return "poll() gave an answer that is not valid";
  if (v.length > MAX_ALERTS_PER_POLL) return `poll() gave more than ${MAX_ALERTS_PER_POLL} alerts`;
  const out: PluginAlert[] = [];
  const seen = new Set<string>();
  for (const x of v) {
    const a = parsePluginAlert(x);
    if (!a || seen.has(a.key)) return "poll() gave an answer that is not valid";
    seen.add(a.key);
    out.push(a);
  }
  return out;
}

async function pollGuarded(reg: Registration, timeoutMs: number): Promise<Alert[]> {
  if (reg.disposed) throw new AlertSourceError(`alert source "${reg.name}" is no longer supplied`);
  if (reg.waiting >= MAX_WAITING_POLLS) throw fail(reg, "poll() is still running");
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
    pending = Promise.resolve(reg.poll(controller.signal));
  } catch (e) {
    pending = Promise.reject(e);
  }
  // the poll keeps counting as waiting until it settles, even after the deadline; the handlers also mark a late rejection as handled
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
  if (threw) throw fail(reg, "poll() failed");
  if (r === "timeout" || performance.now() - started > timeoutMs) {
    controller.abort();
    throw fail(reg, `poll() did not answer within ${limitText(timeoutMs)}`);
  }
  const checked = checkAnswer(r.v);
  if (typeof checked === "string") throw fail(reg, checked);
  return checked.map((a) => toAlert(reg.name, a));
}

/** The handles of the supplied sources, in registration order. */
export function suppliedAlertSources(o?: { timeoutMs?: number }): AlertSourceHandle[] {
  const t = o?.timeoutMs ?? ALERT_SOURCE_TIMEOUT_MS;
  return [...registry.values()].map((reg) =>
    Object.freeze({
      name: reg.name,
      plugin: reg.plugin,
      poll: () => pollGuarded(reg, t),
    }),
  );
}

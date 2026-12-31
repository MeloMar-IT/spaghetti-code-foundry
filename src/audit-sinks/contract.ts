import type { RemovedLine } from "./cursor.js";
import { AUDIT_SINK_ANSWERS, AuditDelivery, type AuditSinkAnswer, type AuditSinkLimits } from "./delivery.js";

export { AUDIT_SINK_ANSWERS, type AuditSinkAnswer };

/**
 * The audit sink contract (#1713, part 12 of #1631): a named sink that gets each line of `audit.jsonl` after it is written, in
 * file order, in batches, and answers true (delivered) or false. A plugin adds one with `api.auditSink`; the server starts the
 * delivery (`startAuditDelivery`), so a command that only loads the plugins sends nothing. This module imports nothing from
 * auth/audit.ts or plugins/, so there is no import cycle. Nothing a plugin says (an error text) is passed on: only fixed reasons.
 */

export const AUDIT_SINK_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** What a plugin gives `api.auditSink`. `lines` are the exact JSON texts of the audit lines. */
export interface AuditSink {
  readonly name: string;
  /** May answer "refused" (a wrong token or address) only when `answers` lists it; an older core passes none. */
  send(lines: readonly string[], signal: AbortSignal, answers?: readonly "refused"[]): AuditSinkAnswer | PromiseLike<AuditSinkAnswer>;
}

/** Why `sink` is not an audit sink (the shape only), in fixed words; undefined when it is one. */
export function auditSinkProblem(sink: unknown): string | undefined {
  if (!sink || typeof sink !== "object") return "the sink must be an object";
  const s = sink as Record<string, unknown>;
  const name = s.name;
  if (name === undefined || name === null || name === "") return "the sink needs a name";
  if (typeof name !== "string" || !AUDIT_SINK_NAME_RE.test(name)) return "the name must be 1 to 40 lower-case letters, digits or dashes, starting with a letter";
  if (s.send === undefined) return "send() is missing";
  if (typeof s.send !== "function") return "send must be a function";
  return undefined;
}

/** Reads each part once and checks that copy; `send` is called on the plugin's own object. */
export function readAuditSink(sink: unknown): { sink: AuditSink } | { problem: string } {
  if (!sink || typeof sink !== "object") return { problem: "the sink must be an object" };
  const s = sink as Record<string, unknown>;
  let name: unknown;
  let send: unknown;
  try {
    name = s.name;
    send = s.send;
  } catch {
    return { problem: "the sink could not be read" };
  }
  const problem = auditSinkProblem({ name, send });
  if (problem) return { problem };
  // auditSinkProblem has just checked the name and send of this copy
  const fn = send as AuditSink["send"];
  return { sink: Object.freeze({ name: name as string, send: (l: readonly string[], sig: AbortSignal, a?: readonly "refused"[]) => fn.call(sink, l, sig, a) }) };
}

interface Registration {
  owner: string;
  plugin: string;
  name: string;
  delivery: AuditDelivery;
}
const registry = new Map<string, Registration>();

/** Takes the name. Nothing is read or sent until `startAuditDelivery`. `readAuditSink` must have passed already. */
export function supplyAuditSink(s: { owner: string; plugin: string; sink: AuditSink; log: (message: string) => void }): "ok" | { taken: string } {
  const name = s.sink.name;
  const held = registry.get(name);
  if (held) return { taken: held.plugin };
  registry.set(name, { owner: s.owner, plugin: s.plugin, name, delivery: new AuditDelivery({ name, send: s.sink.send, log: s.log }) });
  return "ok";
}

/** Starts the delivery to every sink that is not started yet. Only the server calls it, when it may write to the data folder. */
export function startAuditDelivery(o: { off?: () => boolean; limits?: Partial<AuditSinkLimits> } = {}): void {
  for (const r of registry.values()) r.delivery.start(o.off ?? (() => false), o.limits);
}

/** Removes the sinks of this owner and aborts their sends. */
export function disposeAuditSinks(owner: string): void {
  for (const [name, r] of registry) {
    if (r.owner !== owner) continue;
    registry.delete(name);
    r.delivery.dispose();
  }
}

/** The hook of the audit writer: the deliveries look at the log soon. Never throws, waits, logs or sends. */
export function auditLineWritten(): void {
  for (const r of registry.values()) r.delivery.wake();
}

/**
 * The hook of the audit clean-up, under the lock, before the cleaned-up log `tmp` replaces the old one: each sink saves where it
 * goes on. The answer is called after the replacement. Throws when a place cannot be saved, so no line is removed then.
 */
export function auditCleanUp(removed: readonly RemovedLine[], tmp: string): () => void {
  const done = [...registry.values()].map((r) => r.delivery.beforeCleanUp(removed, tmp));
  return () => {
    for (const d of done) d?.();
  };
}

export interface AuditSinkStats {
  name: string;
  plugin: string;
  sent: number;
  dropped: number;
  failures: number;
}

export function auditSinkStats(): AuditSinkStats[] {
  return [...registry.values()].map((r) => ({ name: r.name, plugin: r.plugin, ...r.delivery.stats() }));
}

/** What is wrong with the sinks now: lines that are not delivered (until they are), and the lines that were dropped. */
export function auditSinkProblems(): { plugin: string; reason: string }[] {
  return [...registry.values()].flatMap((r) => r.delivery.problems().map((p) => ({ plugin: r.plugin, reason: `audit sink "${r.name}": ${p}` })));
}

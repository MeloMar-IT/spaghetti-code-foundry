import { limitText } from "../work-sources/contract.js";

/**
 * The notice channel contract (#1773, part 7 of #1644): a named channel that sends one notice (title, message, an optional
 * link) and answers true (delivered) or false. Desktop and Slack are the built-in channels (see notify.ts); a plugin can add
 * one with `api.noticeChannel`. This module has no runtime import from notify.ts or plugins/, so there is no import cycle.
 * Nothing a plugin says (an error text) is passed on: only the fixed reasons below.
 */

export const NOTICE_CHANNEL_TIMEOUT_MS = 10_000;
export const MAX_WAITING_SENDS = 8;
export const NOTICE_CHANNEL_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const BUILT_IN_CHANNEL_NAMES = ["desktop", "slack", "mail", "command"] as const;
const MAX_URL = 2000;

/** What a channel gets: a frozen copy of the notice. */
export interface ChannelNotice {
  readonly title: string;
  readonly message: string;
  /** Opened by a click; http or https only. */
  readonly url?: string;
}

/** What a plugin gives `api.noticeChannel`. `send` answers true (delivered) or false, directly or as a promise. */
export interface NoticeChannel {
  readonly name: string;
  send(notice: ChannelNotice, signal: AbortSignal): boolean | PromiseLike<boolean>;
}

/** What the Foundry calls: a deadline, a cap of waiting sends, a checked answer. */
export interface NoticeChannelHandle {
  readonly name: string;
  readonly plugin: string;
  /** Never rejects: false when the notice was not delivered. */
  send(notice: ChannelNotice): Promise<boolean>;
}

/** Why `channel` is not a notice channel (the shape only), in fixed words; undefined when it is one. */
export function noticeChannelProblem(channel: unknown): string | undefined {
  if (!channel || typeof channel !== "object") return "the channel must be an object";
  const c = channel as Record<string, unknown>;
  const name = c.name;
  if (name === undefined || name === null || name === "") return "the channel needs a name";
  if (typeof name !== "string" || !NOTICE_CHANNEL_NAME_RE.test(name)) return "the name must be 1 to 40 lower-case letters, digits or dashes, starting with a letter";
  if (c.send === undefined) return "send() is missing";
  if (typeof c.send !== "function") return "send must be a function";
  return undefined;
}

/**
 * Reads each part of `channel` once and checks that copy; the copy is what gets supplied. `send` is bound to the original
 * object, so a channel that keeps state in its fields works. A name of a built-in channel is refused here (not in the shape
 * check, so the built-in channels pass the contract suite). A getter that throws is a problem too.
 */
export function readNoticeChannel(channel: unknown): { channel: NoticeChannel } | { problem: string } {
  if (!channel || typeof channel !== "object") return { problem: "the channel must be an object" };
  const c = channel as Record<string, unknown>;
  let name: unknown;
  let send: unknown;
  try {
    name = c.name;
    send = c.send;
  } catch {
    return { problem: "the channel could not be read" };
  }
  const problem = noticeChannelProblem({ name, send });
  if (problem) return { problem };
  if ((BUILT_IN_CHANNEL_NAMES as readonly unknown[]).includes(name)) return { problem: `the name "${String(name)}" is a built-in channel` };
  // noticeChannelProblem has just checked the name and send of this copy
  const fn = send as (n: ChannelNotice, s: AbortSignal) => boolean | PromiseLike<boolean>;
  return { channel: Object.freeze({ name: name as string, send: (n: ChannelNotice, s: AbortSignal) => fn.call(channel, n, s) }) };
}

/** A frozen copy of a notice. The link is kept only when it is http(s) without spaces. */
export function noticeCopy(n: { title: string; message: string; url?: string }): ChannelNotice {
  const url = typeof n.url === "string" && n.url.length <= MAX_URL && /^https?:\/\/\S+$/.test(n.url) ? n.url : undefined;
  return Object.freeze({ title: String(n.title), message: String(n.message), ...(url !== undefined ? { url } : {}) });
}

interface Registration {
  owner: string;
  plugin: string;
  name: string;
  send: NoticeChannel["send"];
  report: (reason: string) => void;
  reported: Set<string>;
  waiting: number;
  disposed: boolean;
  controllers: Set<AbortController>;
}
const registry = new Map<string, Registration>();

/** Takes the name. `readNoticeChannel` must have passed already. */
export function supplyNoticeChannel(s: { owner: string; plugin: string; channel: NoticeChannel; report: (reason: string) => void }): "ok" | { taken: string } {
  const name = s.channel.name;
  const held = registry.get(name);
  if (held) return { taken: held.plugin };
  const send = s.channel.send.bind(s.channel);
  registry.set(name, { owner: s.owner, plugin: s.plugin, name, send, report: s.report, reported: new Set(), waiting: 0, disposed: false, controllers: new Set() });
  return "ok";
}

/** Removes the channels of this owner and aborts their pending sends; handles kept from before answer false. */
export function disposeNoticeChannels(owner: string): void {
  for (const [name, r] of registry) {
    if (r.owner !== owner) continue;
    r.disposed = true;
    for (const c of r.controllers) c.abort();
    r.controllers.clear();
    registry.delete(name);
  }
}

function fail(reg: Registration, reason: string): false {
  if (!reg.reported.has(reason)) {
    reg.reported.add(reason);
    try {
      reg.report(`notice channel "${reg.name}": ${reason}`);
    } catch {
      /* a failing report must not reach the caller */
    }
  }
  return false;
}

async function guardedSend(reg: Registration, timeoutMs: number, notice: ChannelNotice): Promise<boolean> {
  if (reg.disposed) return false;
  if (reg.waiting >= MAX_WAITING_SENDS) return fail(reg, `send() has ${MAX_WAITING_SENDS} sends waiting`);
  let copy: ChannelNotice;
  try {
    copy = noticeCopy(notice);
  } catch {
    return false;
  }
  const controller = new AbortController();
  reg.controllers.add(controller);
  reg.waiting++;
  let timer: NodeJS.Timeout | undefined;
  const started = performance.now();
  const limit = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      resolve("timeout"); // before the abort, so the abort below does not win the race
      controller.abort();
    }, timeoutMs);
    timer.unref();
  });
  const pending = new Promise<unknown>((resolve) => resolve(reg.send(copy, controller.signal)));
  // it counts as waiting until it settles, even after the deadline; the handlers also mark a late rejection as handled
  const settled = () => void reg.waiting--;
  pending.then(settled, settled);
  // disposal aborts the send: the wait ends at once, and no report is made for it
  const aborted = new Promise<"aborted">((resolve) => controller.signal.addEventListener("abort", () => resolve("aborted"), { once: true }));
  let threw = false;
  let r: { v: unknown } | "timeout" | "aborted" = "timeout";
  try {
    r = await Promise.race([pending.then((v) => ({ v })), limit, aborted]);
  } catch {
    threw = true;
  } finally {
    clearTimeout(timer);
    reg.controllers.delete(controller);
  }
  if (reg.disposed || r === "aborted") return false;
  if (threw) return fail(reg, "send() failed");
  if (r === "timeout" || performance.now() - started > timeoutMs) {
    controller.abort();
    return fail(reg, `send() did not answer within ${limitText(timeoutMs)}`);
  }
  if (r.v === true) return true;
  if (r.v === false) return false; // not delivered, and not a problem (like a failing webhook)
  return fail(reg, "send() gave an answer that is not valid");
}

/** One guarded handle for each supplied channel, in the order they were supplied. */
export function suppliedNoticeChannels(o?: { timeoutMs?: number }): NoticeChannelHandle[] {
  const t = o?.timeoutMs ?? NOTICE_CHANNEL_TIMEOUT_MS;
  return [...registry.values()].map((reg) =>
    Object.freeze({
      name: reg.name,
      plugin: reg.plugin,
      send: (notice: ChannelNotice): Promise<boolean> => guardedSend(reg, t, notice).catch(() => false),
    }),
  );
}

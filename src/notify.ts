import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { withScfAliases } from "./engine/template.js";
import type { Config } from "./config.js";
import { isPausedForUpdate, isTimeLimitStop, type RunSummary } from "./engine/state.js";
import { releaseAtFor, runNextStep, trackingWatcher, type NextStep } from "./next-step.js";
import { runIssueState } from "./issue-states.js";
import { labelNames } from "./queue/watcher.js";
import { runOrigin } from "./your-turn.js";
import { partLevel } from "./platform/setup.js";
import { suppliedNoticeChannels, type NoticeChannel } from "./notice-channels/contract.js";

export function runMessage(config: Config, s: RunSummary): string {
  const what = s.vars.issue ? `${s.vars.github_repo}#${s.vars.issue}` : s.task.split("\n")[0] || s.flow;
  const w = trackingWatcher(config.watchers, s);
  const next = runNextStep(s, { watched: !!w, autoDefaults: w?.auto_defaults, failedLabel: w && labelNames(w).failed, releaseAt: releaseAtFor(config.watchers, s) });
  return fit(what, next);
}

const MAX_MESSAGE = 300;
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const cut = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`);

/** "<what> — <why> — <what to do>." in at most 300 characters; only what and why are shortened, never the action. */
export function fit(what: string, next: NextStep): string {
  const tail = next.text.slice(next.why.length).replace(/\s+/g, " "); // " — <what to do>."
  const room = MAX_MESSAGE - tail.length - 3; // 3: the " — " after what
  if (room < 0) return flat(next.text).slice(0, MAX_MESSAGE);
  const w = flat(what);
  const why = flat(next.why);
  const whyLen = Math.min(why.length, Math.max(0, room - Math.min(w.length, 20)));
  return `${cut(w, room - whyLen)} — ${cut(why, whyLen)}${tail}`.slice(0, MAX_MESSAGE);
}

export interface Notice {
  title: string;
  message: string;
  /** Opened by a click (http or https only). */
  url?: string;
}

/** One line of a notice: the name of the thing, its full text and where it lives. */
export interface NoticeItem {
  what: string;
  text: string;
  url?: string;
}

type Quiet = { from: string; to: string } | undefined;

/** Minutes since midnight and the date ("YYYY-MM-DD") on the clock of `timeZone` (default: this machine's). */
export function minutesNow(timeZone: string | undefined, now: Date): { minutes: number; day: string } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return { minutes: Number(p.hour) * 60 + Number(p.minute), day: `${p.year}-${p.month}-${p.day}` };
}

export const clockMinutes = (t: string): number => {
  const [h, m] = t.split(":");
  return Number(h) * 60 + Number(m);
};

/** Is `now` inside the quiet hours? The window may cross midnight; from === to is never quiet. */
export function inQuietHours(q: Quiet, now: Date, timeZone?: string): boolean {
  if (!q) return false;
  const from = clockMinutes(q.from), to = clockMinutes(q.to);
  if (from === to) return false;
  const m = minutesNow(timeZone, now).minutes;
  return from < to ? m >= from && m < to : m >= from || m < to;
}

const names = (list: NoticeItem[]): string => {
  const first = list.slice(0, 3).map((i) => cut(flat(i.what), 60)).join("; ");
  return list.length > 3 ? `${first} and ${list.length - 3} more` : first;
};

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** One grouped notice for what waits for the user and (when switched on) what succeeded. Undefined when both are empty. */
export function composeNotice(turn: NoticeItem[], done: NoticeItem[], pages: { turn: string; runs: string }): Notice | undefined {
  if (!turn.length && !done.length) return undefined;
  const fin = (n: Notice): Notice => ({ ...n, message: cut(n.message, MAX_MESSAGE) });
  if (turn.length === 1 && !done.length) return fin({ title: "Foundry · your turn", message: turn[0]!.text, url: turn[0]!.url ?? pages.turn });
  if (!turn.length && done.length === 1) return fin({ title: "Foundry · run succeeded", message: done[0]!.text, url: done[0]!.url ?? pages.runs });
  if (!turn.length) return fin({ title: `Foundry · ${done.length} runs succeeded`, message: names(done), url: pages.runs });
  const also = done.length ? ` Also: ${done.length} ${plural(done.length, "run", "runs")} succeeded.` : "";
  const message = cut(names(turn), MAX_MESSAGE - also.length) + also;
  return {
    title: turn.length === 1 ? "Foundry · 1 thing needs you" : `Foundry · ${turn.length} things need you`,
    message,
    url: turn.length === 1 ? (turn[0]!.url ?? pages.turn) : pages.turn,
  };
}

export interface SummaryFacts {
  stories: number;
  otherRuns: number;
  waiting: number;
  building: number;
  releaseAt?: string;
}

/** The daily summary: done since yesterday, waiting for you, expected today. Undefined when there is nothing to say. */
export function summaryNotice(f: SummaryFacts, pageUrl: string): Notice | undefined {
  if (!f.stories && !f.otherRuns && !f.waiting && !f.building && !f.releaseAt) return undefined;
  const done: string[] = [];
  if (f.stories) done.push(`${f.stories} ${plural(f.stories, "story", "stories")}`);
  if (f.otherRuns) done.push(f.stories ? `${f.otherRuns} other ${plural(f.otherRuns, "run", "runs")}` : `${f.otherRuns} ${plural(f.otherRuns, "run", "runs")}`);
  const expected: string[] = [];
  if (f.building) expected.push(`${f.building} ${plural(f.building, "story", "stories")} being built`);
  if (f.releaseAt) expected.push(`release pull request around ${f.releaseAt}`);
  return {
    title: "Foundry · daily summary",
    message: `Done since yesterday: ${done.join(", ") || "nothing"}. Waiting for you: ${f.waiting || "nothing"}. Expected today: ${expected.join(", ") || "nothing yet"}.`,
    url: pageUrl,
  };
}

const q = (t: string) => `"${t.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const isHttp = (u: string | undefined): u is string => !!u && /^https?:\/\//.test(u);

/** Is there a desktop session to show a notice in? On Linux: a display (X11 or Wayland) in the environment. Without one `notify-send` only fails. */
export function hasDesktopSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/** Can a desktop notice be shown here: macOS always, Linux when there is a desktop session, no other system. */
export function desktopPossible(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  return platform === "linux" ? hasDesktopSession(env) : partLevel(platform, "notifications") === "full";
}

/** The programs to try, in order, to show a desktop notification. On Linux: `notify-send` (libnotify). */
export function desktopCommands(n: Notice, platform: NodeJS.Platform = process.platform): { cmd: string; args: string[] }[] {
  if (platform === "linux") {
    const body = isHttp(n.url) ? `${n.message}\n${n.url}` : n.message;
    return [{ cmd: "notify-send", args: ["-a", "Spaghetti Code Foundry", "--", n.title, body] }];
  }
  const message = /^[[(<-]/.test(n.message) ? `\\${n.message}` : n.message;
  const tn = ["-title", n.title, "-message", message];
  if (isHttp(n.url)) tn.push("-open", n.url);
  return [
    { cmd: "terminal-notifier", args: tn },
    { cmd: "osascript", args: ["-e", `display notification ${q(n.message)} with title ${q(n.title)}`] },
  ];
}

export type Runner = (cmd: string, args: string[]) => Promise<"ok" | "failed">;

const defaultRunner: Runner = (cmd, args) =>
  new Promise((r) => execFile(cmd, args, { timeout: 10_000 }, (err) => r(err ? "failed" : "ok")));

/** Shows a desktop notification; goes on to the next program when one fails. False (never an error) when there is no desktop to show it in. */
export async function sendDesktop(n: Notice, run: Runner = defaultRunner, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (platform === "linux" && !hasDesktopSession(env)) return false;
  for (const c of desktopCommands(n, platform)) if ((await run(c.cmd, c.args)) === "ok") return true;
  return false;
}

/** Is `terminal-notifier` on the PATH (so a click can open the item)? */
export function clickThrough(): boolean {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, "terminal-notifier"), constants.X_OK);
      return true;
    } catch {
      // not here
    }
  }
  return false;
}

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Posts to Slack; true when Slack answered with success. Never throws. The request stops at 10 s or when `signal` (if given)
 * is aborted, whichever comes first.
 */
export async function sendSlack(webhook: string, n: Notice, signal?: AbortSignal): Promise<boolean> {
  const link = n.url && /^https?:\/\/[^\s<>|]+$/.test(n.url) ? `\n<${n.url}|Open>` : "";
  const limit = AbortSignal.timeout(10_000);
  try {
    const res = await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `*${esc(n.title)}*\n${esc(n.message)}${link}` }),
      signal: signal ? AbortSignal.any([limit, signal]) : limit,
    });
    return res.ok;
  } catch {
    return false; // a failing webhook must not stop anything
  }
}

type NotifyConfig = Config["notify"];

/** Slack as a notice channel (#1773): the unchanged `sendSlack` behind the contract. */
export function slackChannel(webhook: string): NoticeChannel {
  return { name: "slack", send: (n, signal) => sendSlack(webhook, n, signal) };
}

/** The desktop notice as a notice channel (#1773): the unchanged `sendDesktop` behind the contract. */
export function desktopChannel(): NoticeChannel {
  return { name: "desktop", send: (n) => sendDesktop(n).catch(() => false) };
}

/** The built-in channels that are switched on here and can be used. */
export function builtInChannels(cfg: NotifyConfig): NoticeChannel[] {
  const out: NoticeChannel[] = [];
  if (cfg.macos && desktopPossible()) out.push(desktopChannel());
  if (cfg.slack_webhook) out.push(slackChannel(cfg.slack_webhook));
  return out;
}

/** Is a channel for notices (desktop, Slack or one a plugin supplies) switched on here? */
export function hasChannel(n: NotifyConfig): boolean {
  return (n.macos && desktopPossible()) || !!n.slack_webhook || suppliedNoticeChannels().length > 0;
}

/** Sends a notice through the built-in channels and the plugin channels. True when at least one channel got it. Never throws. */
export async function deliver(n: Notice, cfg: NotifyConfig): Promise<boolean> {
  const signal = new AbortController().signal; // the built-in channels have their own limits
  const jobs: Promise<boolean>[] = builtInChannels(cfg).map((c) =>
    Promise.resolve()
      .then(() => c.send(n, signal))
      .then(
        (v) => v === true,
        () => false,
      ),
  );
  for (const h of suppliedNoticeChannels()) jobs.push(h.send(n));
  return (await Promise.all(jobs)).some(Boolean);
}

/** The notify command of an urgent alert is killed after this long, so a hung command does not pile up (#1774). */
export const ALERT_COMMAND_TIMEOUT_MS = 20_000;

/** Runs the notify command for an urgent alert (#1035): `FACTORY_EVENT=reliability.alert`, the alert in `FACTORY_MESSAGE`. Killed after `timeoutMs`. `FACTORY_ALERT_ID` is the same for every attempt at the same alert, so a command can drop a repeat (a crash can make one send twice). True when the shell ended with exit code 0. Never throws. */
export async function notifyAlertCommand(command: string, message: string, timeoutMs = ALERT_COMMAND_TIMEOUT_MS, signal?: AbortSignal, alertId?: string): Promise<boolean> {
  // cancelled before it started: nothing is launched
  if (signal?.aborted) return false;
  return new Promise<boolean>((r) => {
    // its own process group: a timeout or a cancel kills the shell and everything it started, not only the shell
    const child = spawn("/bin/sh", ["-c", command], { stdio: "ignore", detached: true, env: withScfAliases({ ...process.env, FACTORY_EVENT: "reliability.alert", FACTORY_MESSAGE: message, ...(alertId ? { FACTORY_ALERT_ID: alertId } : {}) }) });
    const kill = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(kill, timeoutMs);
    timer.unref();
    signal?.addEventListener("abort", kill, { once: true });
    // true while something of the process group still runs (a background job the shell left behind)
    const groupAlive = (): boolean => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 0);
        return child.pid !== undefined;
      } catch {
        return false;
      }
    };
    let settled = false;
    const done = (v: unknown) => {
      if (settled) return;
      // The delivery is over only when the whole group is gone: a background job keeps it open until it ends or the kill timer
      // fires, so the caller's one-delivery-at-a-time guard holds until the cleanup is complete.
      const finish = () => {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", kill);
        // `close` gives the exit code (null when killed), `error` gives an Error
        r(v === 0);
      };
      if (!groupAlive()) return finish();
      const watch = setInterval(() => {
        if (groupAlive()) return;
        clearInterval(watch);
        finish();
      }, 50);
    };
    child.on("close", done);
    child.on("error", done);
    // a cancel that came while the process was starting
    if (signal?.aborted) kill();
  });
}

/** Runs the notify command for a finished run. macOS and Slack are sent by the server (see TurnNotifier). Never throws. */
export async function notifyRun(config: Config, s: RunSummary): Promise<void> {
  if (process.env.FACTORY_NO_NOTIFY === "1") return;
  const n = config.notify;
  if (s.status === "running" || !n.command || !n.on.includes(s.status)) return;
  if (runOrigin(s.source) === "refinement") return; // an architect read: its session shows how it went
  if (s.status === "stopped" && isTimeLimitStop(s.reason)) return; // the Foundry tries again by itself: nothing for a person to do
  if (s.status === "cancelled" && isPausedForUpdate(s)) return; // paused for an update: it goes on by itself
  // The issue is known closed: nothing is left to do, so nothing is said. An unknown state still tells.
  if (runIssueState(s) === "closed") return;
  const msg = runMessage(config, s);
  await new Promise((r) => {
    const child = spawn("/bin/sh", ["-c", n.command!], {
      stdio: "ignore",
      env: withScfAliases({
        ...process.env,
        FACTORY_EVENT: "run.finished",
        FACTORY_RUN_ID: s.runId,
        FACTORY_FLOW: s.flow,
        FACTORY_STATUS: s.status,
        FACTORY_MESSAGE: msg,
      }),
    });
    child.on("close", r);
    child.on("error", r);
  });
}

/** One line of a notification e-mail (#1375): the run's title (already redacted), a fixed state phrase and the link. */
export interface MailItem {
  title: string;
  state: string;
  url: string;
}

/** "needs me": the Your turn kinds that wait for the owner. A failed run is not one of them (its finish is mailed by "finished"). */
const NEEDS_STATES: Record<string, string> = {
  questions: "has questions for you",
  planner_questions: "has questions for you",
  approve_plan: "waits for your approval",
  approve_split: "waits for your approval",
  approval: "waits for your approval",
  owner_action: "waits for you to do something",
};

/** "finished": the run statuses that are mailed. */
const DONE_STATES: Record<string, string> = { succeeded: "succeeded", failed: "failed" };

/** The fixed phrase for a Your turn kind that waits for the owner; undefined for any other kind. */
export const needsState = (kind: string): string | undefined => (Object.hasOwn(NEEDS_STATES, kind) ? NEEDS_STATES[kind] : undefined);

/** The fixed phrase for a finished run status; undefined for any other status (stopped, cancelled, running). */
export const doneState = (status: string): string | undefined => (Object.hasOwn(DONE_STATES, status) ? DONE_STATES[status] : undefined);

const MAIL_TITLE_MAX = 150;
/** One line without control, format or line-separator characters, cut to a fixed length. */
const mailTitle = (s: string): string => cut(s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim(), MAIL_TITLE_MAX) || "a run";

/** The e-mail for one person: title, state and link of each item, nothing else. Undefined without items. */
export function composeMail(items: MailItem[]): { subject: string; text: string } | undefined {
  if (!items.length) return undefined;
  const subject = items.length === 1 ? `Foundry · ${mailTitle(items[0]!.title)} ${items[0]!.state}` : `Foundry · ${items.length} updates on your runs`;
  const blocks = items.map((i) => `${mailTitle(i.title)} — ${i.state}\n${i.url}\n`);
  return { subject, text: `${blocks.join("\n")}\nYou get this e-mail because you switched on e-mail notifications in the Foundry.\n` };
}

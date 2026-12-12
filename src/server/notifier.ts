import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../config.js";
import { appBase } from "../public-url.js";
import { factoryHome } from "../home.js";
import { mailRecipients, type MailRecipient } from "../auth/mail-notify.js";
import { BLOCKED, liveRedactor } from "../credentials/redact.js";
import { ticketTitleOf } from "../engine/state.js";
import { mailReady, sendNoticeMail, type NoticeMailResult } from "../mail/settings.js";
import { clockMinutes, composeMail, composeNotice, deliver, doneState, fit, hasChannel, inQuietHours, minutesNow, needsState, runMessage, summaryNotice, type MailItem, type Notice, type NoticeItem } from "../notify.js";
import { refOf, type RaisedNotice } from "../notices.js";
import { runOrigin } from "../your-turn.js";
import { opaqueKey } from "./turn-actions.js";
import type { ApiContext } from "./server.js";
import { succeededRuns } from "./notices.js";
import { evalRunIds, turnFor } from "./your-turn.js";

const DAY = 86_400_000;
/** Runs that never make a notification: evaluation runs, and the architect's reads (their session shows them). */
const isQuiet = (source?: string) => ["eval", "refinement"].includes(runOrigin(source));
/** Successes older than this are never told. */
const DONE_WINDOW_MS = 7 * DAY;
/** What was told about something that is gone is kept this long (longer than the window above). */
const KEEP_MS = 30 * DAY;

export interface NotifierDeps {
  /** The local address (http://localhost:<port>), used when server.public_url is not set. */
  baseUrl: string;
  /** Resolves false when no channel got the notice (it is then tried again at the next check). */
  send?: (n: Notice, cfg: Config["notify"]) => Promise<boolean | void>;
  /** Saves one notice per item for programs (#871). True when they are on disk; false: nothing is marked as told, the next check tries again. */
  record?: (n: RaisedNotice[]) => boolean;
  /** Sends one notification e-mail (#1375). `uncertain`: the server may have taken it, so it is not sent again. Never rejects. */
  mail?: (to: string, m: { subject: string; text: string }) => Promise<NoticeMailResult>;
  /** The accounts to mail and their switches (default: users.json). */
  recipients?: () => MailRecipient[];
  log?: (m: string) => void;
  /** Tests only; default: this machine's. */
  timeZone?: string;
}

interface State {
  notified: Record<string, { stamp: string; at: string }>;
  lastSentAt?: string;
  doneSince?: string;
  successesOn?: boolean;
  lastSummaryDay?: string;
  lastSummaryAt?: string;
}

/** What was e-mailed, by `<account>|<item key>` (#1375). Kept in the same file as `notified`, written only by the mail pass. */
type Mailed = Record<string, { stamp: string; at: string }>;

const stateFile = () => join(process.env.FACTORY_HOME ?? factoryHome(), "notifications.json");

const isStr = (v: unknown): v is string => typeof v === "string";

/** The whole file as read; {} when it is missing, broken or not an object. */
function readRaw(): Record<string, unknown> {
  try {
    const d = JSON.parse(readFileSync(stateFile(), "utf8")) as unknown;
    return d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The `mailed` map; {} when it is missing or broken. It is read on its own, so a broken map never costs `notified`. */
function readMailed(raw: Record<string, unknown> = readRaw()): Mailed {
  const m = raw.mailed;
  if (!m || typeof m !== "object" || Array.isArray(m)) return {};
  return Object.values(m).every((e) => !!e && isStr((e as { stamp?: unknown }).stamp) && isStr((e as { at?: unknown }).at)) ? (m as Mailed) : {};
}

/** A missing, broken or oddly shaped file reads as empty. */
function readState(): State {
  try {
    const d = readRaw();
    const n = d.notified;
    if (!n || typeof n !== "object" || Array.isArray(n)) return { notified: {} };
    for (const e of Object.values(n)) {
      const x = e as { stamp?: unknown; at?: unknown } | null;
      if (!x || !isStr(x.stamp) || !isStr(x.at)) return { notified: {} };
    }
    return {
      notified: n as State["notified"],
      lastSentAt: isStr(d.lastSentAt) ? d.lastSentAt : undefined,
      doneSince: isStr(d.doneSince) ? d.doneSince : undefined,
      successesOn: typeof d.successesOn === "boolean" ? d.successesOn : undefined,
      lastSummaryDay: isStr(d.lastSummaryDay) ? d.lastSummaryDay : undefined,
      lastSummaryAt: isStr(d.lastSummaryAt) ? d.lastSummaryAt : undefined,
    };
  } catch {
    return { notified: {} };
  }
}

/** Writes the whole file. Every write reads what is on disk first, so the two passes never write each other's part back stale. */
function writeFileState(obj: Record<string, unknown>) {
  const file = stateFile();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, file);
}

/** The desktop and Slack part of the state; the `mailed` map stays as the mail pass last wrote it. */
function writeState(s: State) {
  writeFileState({ ...s, mailed: readMailed() });
}

/** The `mailed` map only; the rest of the file stays as it is. Called by the mail pass alone. */
function writeMailed(mailed: Mailed) {
  writeFileState({ ...readRaw(), mailed });
}

/** A bit more than two checks. */
const SWITCH_GRACE_MS = 90_000;

/** The day ("YYYY-MM-DD") of the most recent time the clock showed `at`: today once it has passed, else yesterday. */
function occurrenceDay(tz: string | undefined, now: Date, at: string): string {
  const m = minutesNow(tz, now);
  return m.minutes >= clockMinutes(at) ? m.day : minutesNow(tz, new Date(now.getTime() - DAY)).day;
}

const time = (iso: string | undefined): number => (iso ? Date.parse(iso) : Number.NaN);

/** Tells the owner (macOS, Slack) when something lands in Your turn: grouped, throttled, with quiet hours and an optional daily summary. */
export class TurnNotifier {
  private timer?: NodeJS.Timeout;
  private busy = false;
  /** The e-mail pass in progress. It has its own lifecycle: checks never wait for it. */
  private mailing?: Promise<void>;

  constructor(private ctx: ApiContext, private d: NotifierDeps) {}

  start(everyMs = 30_000) {
    if (this.timer) return;
    try {
      this.baseline(new Date()); // successes that finish before the first check still count
    } catch (e) {
      this.d.log?.(`notification failed: ${(e as Error).message}`);
    }
    this.timer = setInterval(() => void this.check(), everyMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  get running(): boolean {
    return !!this.timer;
  }

  /** Resolves when the e-mail pass in progress, if any, has ended. The checks do not wait for it; tests use it. */
  mailIdle(): Promise<void> {
    return this.mailing ?? Promise.resolve();
  }

  /**
   * Successes older than the moment they were switched on are never told. While they are off, the
   * baseline follows the clock, so a success that finishes between "switched on" and the next check counts.
   */
  private baseline(now: Date, state = readState()): State {
    const cfg = this.ctx.config().notify;
    if (!hasChannel(cfg) && !this.d.record) return state;
    const nowIso = now.toISOString();
    const age = now.getTime() - time(state.doneSince);
    if (!cfg.successes) {
      state.doneSince = nowIso;
      state.successesOn = false;
      writeState(state);
    } else if (!state.doneSince || state.successesOn !== true) {
      // Just switched on: keep the baseline of the last check, unless there was none lately (e.g. the server was down).
      if (state.successesOn !== false || !(age <= SWITCH_GRACE_MS)) state.doneSince = nowIso;
      state.successesOn = true;
      writeState(state);
    }
    // A summary time that is already past when it is first configured is not owed.
    if (cfg.daily_summary_at && !state.lastSummaryDay) {
      const m = minutesNow(this.d.timeZone, now);
      if (m.minutes < clockMinutes(cfg.daily_summary_at)) {
        state.lastSummaryDay = occurrenceDay(this.d.timeZone, now, cfg.daily_summary_at);
        writeState(state);
      }
    }
    return state;
  }

  async check(now = new Date()): Promise<void> {
    // The e-mail pass starts on its own and is never awaited here: a slow mail server holds neither the next check nor the desktop path.
    this.kickMail(now);
    if (this.busy) return;
    this.busy = true;
    try {
      await this.desktop(now);
    } catch (e) {
      this.d.log?.(`notification failed: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  private kickMail(now: Date) {
    if (this.mailing) return;
    this.mailing = this.mailOwners(now)
      .catch((e: unknown) => this.d.log?.(`notification failed: ${(e as Error).message}`))
      .finally(() => {
        this.mailing = undefined;
      });
  }

  /** E-mails each account about its own runs (#1375): what needs it, and (when asked) what finished. Sends one after another. */
  private async mailOwners(now: Date) {
    const { ctx, d } = this;
    const cfg = ctx.config();
    const base = appBase(cfg.server.public_url);
    if (!base || !mailReady(cfg) || inQuietHours(cfg.notify.quiet_hours, now, d.timeZone)) return;
    const recipients = (d.recipients ?? (() => mailRecipients(d.log)))();
    if (!recipients.length) return;
    const redactor = liveRedactor();
    if (redactor === BLOCKED) {
      d.log?.("e-mail notification not sent: the redactor cannot be read");
      return;
    }
    const send = d.mail ?? ((to, m) => sendNoticeMail(ctx.config(), to, m, d.log));
    const turn = turnFor(ctx, now);
    const shownKeys = new Set(turn.data.groups.flatMap((g) => g.items).map((i) => i.key));
    const shown = turn.all.filter((i) => shownKeys.has(i.key));
    const briefs = ctx.scheduler.briefs();
    const byRun = new Map(briefs.map((b) => [b.runId, b]));
    let evalIds: Set<string> | undefined;
    const quiet = (runId: string, source: string | undefined) => isQuiet(source) || (runOrigin(source) === "unknown" && (evalIds ??= evalRunIds()).has(runId));
    /** The title from the whole text: the first line of the task and the issue title, redacted before anything is cut (the briefs keep only 200 characters). */
    const titleOf = (runId: string): string | undefined => {
      const run = ctx.scheduler.get(runId);
      if (!run) return undefined;
      const line = run.vars?.github_repo && run.vars.issue ? `${run.vars.github_repo}#${run.vars.issue}` : run.task.split("\n")[0] || run.flow;
      const ticket = ticketTitleOf(run.state?.steps?.pull_ticket?.output);
      return redactor.redact(ticket ? `${line} ${ticket}` : line);
    };

    const mailed = readMailed();
    const nowIso = now.toISOString();
    for (const r of recipients) {
      const items: (MailItem & { key: string; stamp: string })[] = [];
      if (r.needs) {
        for (const i of shown) {
          const runId = i.next.runId;
          const st = needsState(i.next.kind);
          const key = `${r.id}|${i.key}`;
          if (i.owner !== r.id || !runId || !st || mailed[key]?.stamp === i.stamp) continue;
          if (quiet(runId, byRun.get(runId)?.source)) continue;
          items.push({ key, stamp: i.stamp, title: titleOf(runId) ?? redactor.redact(i.what), state: st, url: `${base}/#/runs/${runId}` });
        }
      }
      if (r.done) {
        const since = time(r.doneSince);
        for (const b of briefs) {
          const st = doneState(b.status);
          const key = `${r.id}|done|${b.runId}`;
          if (!st || b.owner !== r.id || !b.finishedAt || !(time(b.finishedAt) > since) || mailed[key] || quiet(b.runId, b.source)) continue;
          const title = titleOf(b.runId);
          if (title === undefined) continue; // no run to read the title from: nothing is sent (fail closed)
          items.push({ key, stamp: b.finishedAt, title, state: st, url: `${base}/#/runs/${b.runId}` });
        }
      }
      const msg = composeMail(items);
      if (!msg) continue;
      // No time cap of our own: the SMTP layer bounds every wait and alone knows whether the handover was confirmed.
      // A time-out here would have to guess, and a guess of "uncertain" would stop the retry of a send that never reached the server.
      let result: NoticeMailResult = "failed";
      try {
        result = await send(r.email, msg);
      } catch {
        d.log?.(`e-mail notification: the sender failed for account ${r.id}`); // the sender never rejects; if it does, nothing was confirmed
      }
      if (result === "failed") {
        d.log?.(`e-mail notification not sent to account ${r.id}; tried again at the next check`);
        continue;
      }
      for (const it of items) mailed[it.key] = { stamp: it.stamp, at: nowIso };
      writeMailed(mailed); // after each account, so one account's progress is kept
    }
    // What was told about something that is gone is forgotten after a while. A finished run stays known while its brief exists.
    const known = new Set(briefs.map((b) => b.runId));
    const current = new Set(turn.all.map((i) => i.key));
    let pruned = false;
    for (const [k, e] of Object.entries(mailed)) {
      const parts = k.split("|");
      const live = parts[1] === "done" ? known.has(parts.slice(2).join("|")) : current.has(parts.slice(1).join("|"));
      if (!live && now.getTime() - time(e.at) > KEEP_MS) {
        delete mailed[k];
        pruned = true;
      }
    }
    if (pruned) writeMailed(mailed);
  }

  private async desktop(now: Date) {
    const { ctx, d } = this;
    const cfg = ctx.config().notify;
    // With no channel the notices for programs are still recorded (when a log is wired in).
    const channel = hasChannel(cfg);
    if (!channel && !d.record) return;
    const base = appBase(ctx.config().server.public_url) ?? d.baseUrl;
    const tz = d.timeZone;
    const send = d.send ?? deliver;
    const state = this.baseline(now);
    const nowIso = now.toISOString();
    if (inQuietHours(cfg.quiet_hours, now, tz)) return;

    const turn = turnFor(ctx, now);
    const shownKeys = new Set(turn.data.groups.flatMap((g) => g.items).map((i) => i.key));
    const shown = turn.all.filter((i) => shownKeys.has(i.key));
    const briefs = ctx.scheduler.briefs();
    // A hold of a run that succeeded is out of date (a watcher's cached failure may outlive the success): never told again.
    const succeeded = succeededRuns(briefs);
    const fresh = shown.filter((i) => state.notified[i.key]?.stamp !== i.stamp && !(i.next.runId && succeeded.has(i.next.runId)));

    const doneRuns: { runId: string; finishedAt: string; item: NoticeItem; title: string }[] = [];
    if (cfg.successes) {
      const after = Math.max(time(state.doneSince), now.getTime() - DONE_WINDOW_MS);
      for (const b of briefs) {
        if (b.status !== "succeeded" || !b.finishedAt || time(b.finishedAt) <= after) continue;
        if (isQuiet(b.source) || state.notified[`done|${b.runId}`]) continue;
        const run = ctx.scheduler.get(b.runId);
        if (!run) continue;
        const what = run.vars?.issue ? `${run.vars.github_repo}#${run.vars.issue}` : run.task.split("\n")[0] || run.flow;
        doneRuns.push({ runId: b.runId, finishedAt: b.finishedAt, title: "Foundry · run succeeded", item: { what, text: runMessage(ctx.config(), run), url: `${base}/#/runs/${b.runId}` } });
      }
    }

    if (state.lastSentAt && now.getTime() - time(state.lastSentAt) < cfg.throttle_minutes * 60_000) return;

    if (fresh.length || doneRuns.length) {
      const items: NoticeItem[] = fresh.map((i) => {
        const what = i.next.issue !== undefined ? `${i.repo}#${i.next.issue} ${i.what}` : i.what;
        const u = i.next.where.url;
        const url = u && /^https?:\/\//.test(u) ? u : u?.startsWith("#/") ? `${base}/${u}` : undefined;
        return { what, text: fit(what, i.next), url };
      });
      const notice = channel ? composeNotice(items, doneRuns.map((r) => r.item), { turn: `${base}/#/your-turn`, runs: `${base}/#/runs` }) : undefined;
      if (notice || !channel) {
        if (d.record) {
          // One notice per item, with the text the Mac shows for that single item. Saved before anything is marked as told.
          const raised: RaisedNotice[] = [
            ...fresh.map((i, n): RaisedNotice => ({
              kind: "turn", title: "Foundry · your turn", text: items[n]!.text, key: opaqueKey(i.key),
              ...(i.next.runId ? { runId: i.next.runId } : {}),
              link: items[n]!.url ?? `${base}/#/your-turn`,
              ref: refOf(`turn|${i.key}|${i.stamp}`),
            })),
            ...doneRuns.map((r): RaisedNotice => ({
              kind: "done", title: r.title, text: r.item.text, runId: r.runId, link: r.item.url, ref: refOf(`done|${r.runId}`),
            })),
          ];
          if (!d.record(raised)) {
            d.log?.("notices not saved; they are tried again at the next check");
            return; // nothing is marked: the next check tries again
          }
        }
        if (notice && (await send(notice, cfg)) === false) {
          d.log?.(`notification not delivered: ${notice.title}`);
          return; // nothing is marked: the next check tries again
        }
        for (const i of fresh) state.notified[i.key] = { stamp: i.stamp, at: nowIso };
        for (const r of doneRuns) state.notified[`done|${r.runId}`] = { stamp: r.finishedAt, at: nowIso };
        const current = new Set([...turn.all.map((i) => i.key), ...doneRuns.map((r) => `done|${r.runId}`)]);
        for (const [k, e] of Object.entries(state.notified)) {
          if (!current.has(k) && now.getTime() - time(e.at) > KEEP_MS) delete state.notified[k];
        }
        state.lastSentAt = nowIso;
        writeState(state);
        if (notice) d.log?.(`notification: ${notice.title}`);
        return;
      }
    }

    const at = cfg.daily_summary_at;
    const clock = minutesNow(tz, now);
    if (!at) return;
    // The most recent scheduled time; one that fell into quiet hours or the throttle is still owed.
    const owed = occurrenceDay(tz, now, at);
    if (state.lastSummaryDay === owed) return;
    const last = time(state.lastSummaryAt);
    const since = !Number.isNaN(last) && now.getTime() - last < DONE_WINDOW_MS ? last : now.getTime() - DAY;
    const stories = new Set<string>();
    let otherRuns = 0;
    for (const b of briefs) {
      if (b.status !== "succeeded" || !b.finishedAt || time(b.finishedAt) <= since || isQuiet(b.source)) continue;
      const run = ctx.scheduler.get(b.runId);
      if (!run) continue;
      if (run.vars?.github_repo && run.vars.issue) stories.add(`${run.vars.github_repo}#${run.vars.issue}`);
      else otherRuns++;
    }
    const release = turn.release && clock.minutes + turn.release.inMinutes < 1440 ? turn.release.at : undefined;
    const notice = summaryNotice(
      { stories: stories.size, otherRuns, waiting: turn.data.count, building: turn.building, releaseAt: release },
      `${base}/#/your-turn`,
    );
    if (notice) {
      if (d.record && !d.record([{ kind: "summary", title: notice.title, text: notice.message, link: notice.url ?? `${base}/#/your-turn`, ref: refOf(`summary|${owed}`) }])) {
        d.log?.("notices not saved; the summary is tried again at the next check");
        return;
      }
      if (channel && (await send(notice, cfg)) === false) {
        d.log?.(`notification not delivered: ${notice.title}`);
        return; // the summary is tried again at the next check
      }
      state.lastSentAt = nowIso;
      if (channel) d.log?.(`notification: ${notice.title}`);
    }
    state.lastSummaryDay = owed;
    state.lastSummaryAt = nowIso;
    writeState(state);
  }
}

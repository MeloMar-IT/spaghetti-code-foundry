// Open pull requests of dependency-update bots on a watched repository: closed, kept or asked about, by the repository's
// `bot_prs` setting. The state is part of the repository's entry in ci-watch.json (see ci-watch.ts, whose order key it shares).
import { botPrsOf, type BotPrsSetting } from "./auth/repo-settings.js";
import { githubKey, validGithubName } from "./auth/repo-url.js";
import { getRepo } from "./auth/repos.js";
import { ciRepos, ciWatchKey, cleanName, isDue, readCi, writeCi } from "./ci-watch.js";
import { redactText } from "./credentials/redact.js";
import { safeSentence } from "./failure.js";
import { closePullAndBranch, openPullsRaw, pullRaw } from "./github.js";
import { botPrClosed, recordRepair } from "./monitor/repair-log.js";
import { inOrder } from "./queue/release-trigger.js";

/** Only these accounts count, never "any bot". */
export const BOT_LOGINS: readonly string[] = ["dependabot[bot]", "dependabot-preview[bot]", "renovate[bot]", "depfu[bot]", "pyup-bot", "snyk-bot"];
export const MAX_CLOSE_PER_CHECK = 10;
export const MAX_CLOSED_KEPT = 10;
export const MAX_TITLES = 5;
export const MAX_PENDING = 20;
export const BOT_PR_COMMENT = "Closed by the Spaghetti Code Foundry: the `bot_prs` setting of this repository is `close`, so pull requests of dependency-update bots are not kept here. An admin can change this in the repository's Run settings.";

export interface BotPr { number: number; title: string }
export interface BotPrClosed extends BotPr { at: string }
/** A close that was sent and is not yet on file in the repair log. `closed`: GitHub is known to have closed it. */
export interface BotPrPending extends BotPrClosed { closed?: true; unconfirmed?: true }
export interface BotPrsState {
  setting: BotPrsSetting; checkedAt: string; readAt?: string; open: number; titles: string[];
  /** Since when there are open bot pull requests. */
  since?: string;
  closed: BotPrClosed[]; pending?: BotPrPending[]; error?: string;
}
export interface BotPrsAsk { repo: string; open: number; titles: string[]; since: string }
export interface BotPrsView { setting: BotPrsSetting; open: number; closed: BotPrClosed[]; readAt?: string; error?: string }
export interface BotPrsGh {
  openPulls(repo: string): Promise<unknown>;
  pull(repo: string, number: number): Promise<unknown>;
  close(repo: string, number: number): Promise<void>;
}
export interface BotPrsCheck {
  repo: string; file: string; setting: BotPrsSetting; gh?: BotPrsGh;
  alive: () => void; log: (m: string) => void; now?: () => Date;
  /** For tests: the longest wait for any one call. */
  limitMs?: number;
  /** For tests: the repair log. */
  repairFile?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** The open pull requests of a listed bot with a branch in the repository itself. Throws on an answer that is no list. */
export function dependencyBotPrs(json: unknown, repo: string): BotPr[] {
  if (!Array.isArray(json)) throw new Error("GitHub gave no list of pull requests");
  const want = githubKey(repo);
  const out: BotPr[] = [];
  for (const p of json as unknown[]) {
    if (!isObject(p) || !isNumber(p.number) || !isObject(p.user) || !isObject(p.head)) continue;
    const { type, login } = p.user;
    if (type !== "Bot" || typeof login !== "string" || !BOT_LOGINS.includes(login.toLowerCase())) continue;
    const from = isObject(p.head.repo) ? p.head.repo.full_name : undefined;
    if (typeof from !== "string" || githubKey(from) !== want) continue; // a fork, or a repository that is gone
    out.push({ number: p.number, title: cleanName(typeof p.title === "string" ? p.title : "") });
  }
  return out;
}

/** The setting of the watcher's stored repository, looked up now. Without one: "ask". */
export function botPrsSettingOf(cfg: { repoId?: string }): BotPrsSetting {
  try {
    return botPrsOf(cfg.repoId ? getRepo(cfg.repoId)?.settings : undefined);
  } catch {
    return "ask";
  }
}

export function ghBotPrs(): BotPrsGh {
  const named = (repo: string) => {
    if (!validGithubName(repo)) throw new Error("not a GitHub repository name");
    return repo;
  };
  const checked = (n: number) => {
    if (!isNumber(n)) throw new Error("not a pull request number");
    return n;
  };
  return {
    openPulls: async (repo) => openPullsRaw(named(repo), 20_000),
    pull: async (repo, n) => pullRaw(named(repo), checked(n), 20_000),
    close: async (repo, n) => closePullAndBranch(named(repo), checked(n), BOT_PR_COMMENT, 30_000),
  };
}

const errorLine = (e: unknown): string => safeSentence(redactText(String((e as Error)?.message ?? e).split("\n")[0]!), 200);

const entries = <T extends BotPrClosed>(v: unknown): T[] =>
  (Array.isArray(v) ? (v as unknown[]) : []).filter((e): e is T => isObject(e) && isNumber(e.number) && typeof e.title === "string" && typeof e.at === "string");

/** The stored state with every field in shape, or undefined when it is none. */
export function usableBotPrs(s: unknown): BotPrsState | undefined {
  if (!isObject(s) || typeof s.checkedAt !== "string" || (s.setting !== "close" && s.setting !== "keep" && s.setting !== "ask")) return undefined;
  const pending = entries<BotPrPending>(s.pending);
  return {
    setting: s.setting,
    checkedAt: s.checkedAt,
    ...(typeof s.readAt === "string" ? { readAt: s.readAt } : {}),
    open: typeof s.open === "number" && s.open >= 0 ? s.open : 0,
    titles: Array.isArray(s.titles) ? (s.titles as unknown[]).filter((t): t is string => typeof t === "string") : [],
    ...(typeof s.since === "string" ? { since: s.since } : {}),
    closed: entries<BotPrClosed>(s.closed),
    ...(pending.length ? { pending } : {}),
    ...(typeof s.error === "string" ? { error: s.error } : {}),
  };
}

/**
 * One check of one repository; reads GitHub at most every 15 minutes, or at once after the setting changed. It never fails,
 * except when the check was given up (`alive` throws). Without a CI entry there is nothing to add to yet.
 */
export function watchBotPrs(o: BotPrsCheck): Promise<void> {
  return inOrder(ciWatchKey(o.repo), async () => {
    try {
      await check(o);
    } catch (e) {
      o.alive();
      o.log(`! Bot pull requests: ${errorLine(e)}`);
    }
  });
}

async function check(o: BotPrsCheck): Promise<void> {
  const clock = o.now ?? (() => new Date());
  const now = clock();
  o.alive();
  const entry = readCi(o.file, o.repo);
  if (!entry) return;
  const cur = usableBotPrs(entry.botPrs);
  if (cur && cur.setting === o.setting && !isDue(cur, now)) return;
  const at = now.toISOString();
  // The last read's error stays until a read succeeds, so a read in flight never counts as "none open".
  const state: BotPrsState = { ...(cur ?? { open: 0, titles: [], closed: [] }), setting: o.setting, checkedAt: at };
  let pending: BotPrPending[] = state.pending ?? [];
  /** Read, merge, write in one block: the rest of the entry belongs to the CI check. */
  const save = () => {
    o.alive();
    const fresh = readCi(o.file, o.repo);
    if (!fresh) throw new Error("the repository's entry in ci-watch.json is gone");
    if (pending.length) state.pending = pending;
    else delete state.pending;
    writeCi(o.file, o.repo, { ...fresh, botPrs: state });
  };
  save();
  const api = o.gh ?? ghBotPrs();
  /** A bounded wait; a check that was given up stops here, before it writes anything more. */
  const call = async <T>(fn: () => Promise<T>, ms: number): Promise<T> => {
    o.alive();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), o.limitMs ?? ms); });
    try {
      return await Promise.race([fn(), late]);
    } finally {
      clearTimeout(timer);
      o.alive();
    }
  };
  let open: BotPr[];
  try {
    open = dependencyBotPrs(await call(() => api.openPulls(o.repo), 25_000), o.repo);
  } catch (e) {
    o.alive();
    state.error = `The pull requests could not be read: ${errorLine(e)}`;
    save();
    o.log(`! Bot pull requests: ${state.error}`);
    return;
  }
  delete state.error;

  const remember = (p: BotPrClosed) => {
    state.closed = [{ number: p.number, title: p.title, at: p.at }, ...state.closed.filter((c) => c.number !== p.number)].slice(0, MAX_CLOSED_KEPT);
  };
  const forget = (n: number) => { pending = pending.filter((p) => p.number !== n); };
  /** The pending entry goes only once the repair line is on file (written now, or there already). */
  const logRepair = (p: BotPrPending) => {
    let failed: string | undefined;
    const wrote = recordRepair(botPrClosed({ repo: o.repo, number: p.number, title: p.title, unconfirmed: p.unconfirmed }), { file: o.repairFile, onError: (m) => { failed = m; } });
    // false without an error: the line is there already
    if (!wrote && failed !== undefined) {
      o.log(`! Bot pull requests: the repair line of #${p.number} is not written yet: ${failed}`);
      return;
    }
    forget(p.number);
    save();
  };

  // Closes that were sent earlier are settled first, whatever the setting is now.
  for (const p of [...pending]) {
    if (!p.closed) {
      if (open.some((x) => x.number === p.number)) { forget(p.number); continue; } // the close did not happen
      try {
        const got = await call(() => api.pull(o.repo, p.number), 25_000);
        if (!isObject(got) || got.state !== "closed") continue;
        if (got.merged === true || typeof got.merged_at === "string") { forget(p.number); continue; }
      } catch (e) {
        o.alive();
        o.log(`! Bot pull requests: #${p.number} could not be read: ${errorLine(e)}`);
        continue;
      }
      p.closed = true;
      p.unconfirmed = true;
      remember(p);
      save();
    }
    logRepair(p);
  }

  const done = new Set<number>();
  if (o.setting === "close") {
    for (const pr of open.slice(0, MAX_CLOSE_PER_CHECK)) {
      if (pending.length >= MAX_PENDING) break;
      // A reopened pull request whose line is still owed keeps that entry until it is written.
      if (pending.some((p) => p.number === pr.number)) continue;
      const p: BotPrPending = { number: pr.number, title: pr.title, at: clock().toISOString() };
      pending = [...pending, p];
      save(); // before the close is sent: a failed save sends nothing
      try {
        await call(() => api.close(o.repo, pr.number), 35_000);
      } catch (e) {
        o.alive();
        state.error = `Pull request #${pr.number} could not be closed: ${errorLine(e)}`;
        o.log(`! Bot pull requests: ${state.error}`);
        continue;
      }
      done.add(pr.number);
      p.closed = true;
      remember(p);
      save();
      o.log(`closed the bot pull request #${pr.number}`);
      logRepair(p);
    }
  }

  const left = open.filter((p) => !done.has(p.number));
  state.open = left.length;
  state.titles = left.slice(0, MAX_TITLES).map((p) => p.title);
  if (left.length) state.since ??= at;
  else delete state.since;
  state.readAt = at;
  save();
}

// ---- what the monitor and the app read (never throws)

const stored = (file: string) => ciRepos(file).flatMap((r) => {
  const s = usableBotPrs(r.botPrs);
  return s ? [{ repo: r.repo, s }] : [];
});

/** The repositories to ask about. */
export const botPrAsks = (file: string): BotPrsAsk[] =>
  stored(file).flatMap(({ repo, s }) => (s.setting === "ask" && s.open > 0 && s.since ? [{ repo, open: s.open, titles: s.titles.slice(0, MAX_TITLES), since: s.since }] : []));

/** The findings that are over: the setting is no longer "ask", or a good read found none. A failed read says nothing. */
export const botPrsResolved = (file: string): string[] =>
  stored(file).filter(({ s }) => s.setting !== "ask" || (!!s.readAt && s.open === 0 && !s.error)).map(({ repo }) => `bot-prs|${repo.toLowerCase()}`);

/** For the repository's page. `setting` is the one stored with the repository now. */
export function botPrsView(raw: unknown, setting: BotPrsSetting): BotPrsView {
  const s = usableBotPrs(raw);
  return {
    setting,
    open: s?.open ?? 0,
    closed: (s?.closed ?? []).slice(0, MAX_CLOSED_KEPT).map((c) => ({ number: c.number, title: c.title, at: c.at })),
    ...(s?.readAt ? { readAt: s.readAt } : {}),
    ...(s?.error ? { error: s.error } : {}),
  };
}

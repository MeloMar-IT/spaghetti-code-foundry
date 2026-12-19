import { writeAudit } from "../auth/audit.js";
import type { User } from "../auth/users.js";
import type { WatcherConfig } from "../config.js";
import { isShippedFlow } from "../engine/guards.js";
import type { RunSummary } from "../engine/state.js";
import { loadFlow } from "../flow/load.js";
import { asksFor, ownWords, reserveAlone, type AloneAction } from "../help/alone.js";
import { ACTIONS, type About, type RunAbout, type StoryAbout } from "../help/contract.js";
import { grantsOf } from "../help/grants.js";
import { getConversation, sayAlone, type Message } from "../help/store.js";
import type { Asker } from "../help/turn.js";
import { recordRepair } from "../monitor/repair-log.js";
import { watcherFlowName } from "../queue/watcher.js";
import { asAsker, auditOf, type ActionDeps } from "./help-actions.js";
import { currentAccount } from "./help-context.js";
import { confirmAnyAction, lookAtStory, prepareAnyAction, storyNames } from "./help-story-actions.js";
import type { ApiContext } from "./server.js";

/**
 * "Act alone, then say so" (epic #955, `help.act_alone`, off by default). After an answer is stored, at most one of its
 * actions is carried out without a press, through the same preview and confirmation as a press, so every check of the
 * button applies. On top of those, all of this must hold:
 *
 * - the action has the repair class `auto` (#915): resume a run, restart a story, watch a run;
 * - the person's own question is a plain order for it, and points at that run or story (the id they wrote, or else the
 *   page it was asked on). Neither the model nor anything it read can choose that;
 * - for a restart, the watcher would load an unchanged built-in story flow now;
 * - the run failed (never stopped, waiting or cancelled: those wait for a person), runs an unchanged built-in story
 *   flow, holds no content for approval, was not refused, and Hotfixes are off (no way to `main`);
 * - the run or story was not acted on twice already.
 */

/** The built-in flows whose runs are story work: none of them releases. Another or a changed flow keeps the button. */
export const ALONE_FLOWS: readonly string[] = ["issue-gitflow", "issue-code-daily", "issue-plan", "daily-pr", "repo-review"];

/** Whether a failed run is one that may be started again without a press. */
export function runMayGoAlone(run: RunSummary | undefined, config: { hotfix_to_main?: boolean }, flows: (run: RunSummary) => boolean = storyFlow): boolean {
  if (!run || run.status !== "failed" || run.waiting || run.heldContent || run.refused) return false;
  return config.hotfix_to_main !== true && flows(run);
}

const storyFlow = (run: RunSummary): boolean => !!run.flowDef && ALONE_FLOWS.includes(run.flowDef.name) && isShippedFlow(run.flowDef);

const RUN_PAGE = /^#\/runs\/([\w-]{1,128})(?:\/changes)?$/;
/** A page of one thing: "#/repos/abc". What follows the second slash says which. */
const ONE_THING_PAGE = /^#\/([\w-]+)\/([^/]+)/;
// a name starts where a run of name characters starts, or right after another story's number: each text is read once
const STORY_NAMED = /((?:local:)?(?:(?<![\w./-])|(?<=#\d{1,20}))[\w./-]*)#(\d+)/g;
/** "it", "this" or "that" on its own, not "that run" or "this story". */
const PRONOUN = /\b(?:it|this|that)\b(?! (?:failed )?(?:run|story)\b)/;

type Watched = Pick<WatcherConfig, "id" | "github_repo" | "repoId" | "source">;

/** The repository of a page of one thing that is not a run: "" when it cannot be told, nothing for any other page. */
function repositoriesOfPage(page: string, watchers: () => readonly Watched[]): string[] {
  const m = ONE_THING_PAGE.exec(page);
  if (!m || m[1] === "runs") return [];
  const [, kind, id] = m;
  const known = kind === "repos" || kind === "board" || kind === "watchers";
  const found = known ? watchers().find((w) => (kind === "watchers" ? w.id === id : w.repoId === id)) : undefined;
  return [found?.github_repo.toLowerCase() ?? ""];
}

/**
 * Whether the question points at this run or story. A run or story named in the person's own words is the only thing that
 * counts; the page counts only when the words name none. A bare #12 belongs to the page's repository, or to the only
 * watched one. Anything that could mean two things is no.
 */
export function pointsAt(question: Pick<Message, "text" | "context">, about: About, run: (id: string) => RunSummary | undefined, watchers: () => readonly Watched[] = () => []): boolean {
  if (about.kind !== "run" && about.kind !== "story") return false;
  const c = question.context;
  const things = [...(c?.kind !== undefined && c.id !== undefined ? [{ kind: c.kind, id: c.id }] : []), ...(c?.entities ?? [])];
  const page = c ? RUN_PAGE.exec(c.page)?.[1] : undefined;
  const pageRuns = [...new Set([...things.filter((t) => t.kind === "run").map((t) => t.id), ...(page ? [page] : [])])];
  const pageStories = things.filter((t) => t.kind === "issue").map((t) => t.id.toLowerCase());
  const storyOfRun = (id: string): string | undefined => {
    const vars = run(id)?.vars;
    return vars?.github_repo && vars.issue ? `${vars.github_repo}#${vars.issue}`.toLowerCase() : undefined;
  };

  const words = ownWords(question.text);
  const stories = [...words.matchAll(STORY_NAMED)].map((m) => ({ repo: m[1]!, issue: m[2]! }));
  // a word with a digit and a hyphen names a run, also one that does not exist: a wrong id must not fall back to the page
  const runs = (words.replace(STORY_NAMED, " ").match(/[\w-]+/g) ?? []).filter((w) => /\d/.test(w) && w.includes("-"));
  const named = runs.length > 0 || stories.length > 0;
  // "resume it and watch run-2" on the page of run-1: "it" may mean the page's own, so the words mean two things
  if (named && PRONOUN.test(words)) {
    const mine = about.kind === "run" ? about.id : `${about.repo}#${about.issue}`.toLowerCase();
    const here = about.kind === "run" ? pageRuns : [...pageStories, ...pageRuns.map((id) => storyOfRun(id) ?? "")];
    if (here.some((t) => t !== mine)) return false;
  }

  if (about.kind === "run") {
    if (named) return !stories.length && runs.every((r) => r === about.id.toLowerCase());
    return pageRuns.length === 1 && pageRuns[0] === about.id;
  }

  const name = `${about.repo}#${about.issue}`.toLowerCase();
  const repo = about.repo.toLowerCase();
  if (!named) {
    const onPage = [...pageStories, ...pageRuns.map((id) => storyOfRun(id) ?? "")];
    return onPage.length > 0 && onPage.every((s) => s === name);
  }
  if (!runs.every((r) => storyOfRun(r) === name)) return false;
  const bare = (): boolean => {
    const repositories = things.filter((t) => t.kind === "repository").map((t) => watchers().find((w) => w.repoId === t.id)?.github_repo.toLowerCase() ?? "");
    const onPage = [...pageStories.map((s) => s.slice(0, s.lastIndexOf("#"))), ...pageRuns.map((id) => storyOfRun(id)?.split("#")[0] ?? ""), ...repositories, ...(c ? repositoriesOfPage(c.page, watchers) : [])];
    const known = onPage.length ? onPage : watchers().filter((w) => w.source === "issues").map((w) => w.github_repo.toLowerCase());
    return known.length > 0 && known.every((r) => r === repo);
  };
  return stories.every((s) => s.issue === String(about.issue) && (s.repo ? s.repo === repo : bare()));
}

/** Whether every watcher that builds this repository's stories would now load an unchanged built-in story flow. */
export function watchersRunStoryFlows(watchers: readonly WatcherConfig[], repo: string, root: string): boolean {
  const here = watchers.filter((w) => w.enabled && w.source === "issues" && w.github_repo.toLowerCase() === repo.toLowerCase());
  try {
    return here.length > 0 && here.every((w) => {
      const { flow } = loadFlow(watcherFlowName(w), root);
      return ALONE_FLOWS.includes(flow.name) && isShippedFlow(flow);
    });
  } catch {
    return false;
  }
}

export interface AloneDeps extends ActionDeps {
  /** Which runs are story work; tests replace it. */
  flows?: (run: RunSummary) => boolean;
}

const read = (ctx: ApiContext, id: string): RunSummary | undefined => {
  try {
    return ctx.scheduler.get(id);
  } catch {
    return undefined;
  }
};

const runKey = (id: string): string => `run:${id}`;
const storyKey = (repo: string, issue: string | number): string => `story:${repo.toLowerCase()}#${issue}`;

/** What a change to a run counts against without a press: the run and, for a story run, its story. */
export function aloneKeys(run: Pick<RunSummary, "runId" | "vars">): string[] {
  const { github_repo: repo, issue } = run.vars ?? {};
  return [runKey(run.runId), ...(repo && issue ? [storyKey(repo, issue)] : [])];
}

/** What the action counts against when it may be done without a press; undefined when it keeps the button. A watch changes nothing and counts against nothing. */
export async function countsFor(ctx: ApiContext, account: User, action: AloneAction, about: About, deps: AloneDeps): Promise<string[] | undefined> {
  if (action === "watch-run") return [];
  const config = ctx.config();
  if (action === "resume-run") {
    const run = read(ctx, (about as RunAbout).id);
    if (!runMayGoAlone(run, config, deps.flows)) return undefined;
    return aloneKeys(run!);
  }
  const story = about as StoryAbout;
  const { cfg, facts } = await lookAtStory(ctx, account, story);
  const has = (label: string) => facts.labels.some((l) => l.toLowerCase() === label.toLowerCase());
  const { remove } = storyNames("restart-story", cfg);
  const [failed, needsInfo] = [remove[0]!, remove[1]!];
  // a story that waits for an answer waits for a person; one without the build label was never given the go
  if (facts.state !== "open" || facts.epic || facts.pull || !has(failed) || has(needsInfo) || !has(storyNames("go-story", cfg).add!)) return undefined;
  const runId = ctx.watchers.tracked().find((t) => t.watcher.id === cfg.id)?.issues?.find((i) => i.issue === story.issue)?.runId;
  const run = runId ? read(ctx, runId) : undefined;
  if (!runMayGoAlone(run, config, deps.flows)) return undefined;
  // the restart is a new run of the flow the watcher loads now (overrides included), not of the failed run's flow
  if (!watchersRunStoryFlows(config.watchers, story.repo, ctx.opts.repo)) return undefined;
  const owner = ctx.scheduler.ownerOf(run!.runId);
  if (owner ? owner !== account.id : account.role !== "admin") return undefined;
  return [storyKey(story.repo, story.issue), runKey(run!.runId)];
}

/** Carries out, without a press, what the answer proposes and the rules above allow. Never throws. */
export async function actAlone(ctx: ApiContext, done: { asker: Asker; conversation: string; message: string }, deps: AloneDeps): Promise<void> {
  try {
    await act(ctx, done, deps);
  } catch (e) {
    ctx.diagLog?.(`help: acting without a press was not possible (${e instanceof Error ? e.name : "error"})`);
  }
}

async function act(ctx: ApiContext, done: { asker: Asker; conversation: string; message: string }, deps: AloneDeps): Promise<void> {
  const on = (): boolean => {
    const help = ctx.config().help;
    return help.enabled && help.paused !== true && help.actions === true && help.act_alone === true;
  };
  if (!on()) return;
  const account = currentAccount(done.asker);
  if (!account) return;
  const { conversation, message } = done;
  const messages = getConversation(account.id, conversation).messages;
  const reply = messages.find((m) => m.id === message);
  const question = messages.find((m) => m.id === reply?.replyTo);
  // one per question: an answer that has a result already is left alone
  if (!reply?.reply || !question || reply.outcomes?.length) return;
  const index = reply.reply.actions.findIndex(
    (a) => ACTIONS.some((d) => d.id === a.id && d.repair === "auto") && asksFor(a.id as AloneAction, question.text) && pointsAt(question, a.about, (id) => read(ctx, id), () => ctx.config().watchers),
  );
  if (index < 0) return;
  const { id, about } = reply.reply.actions[index]!;
  const action = id as AloneAction;
  const prepared = await prepareAnyAction(ctx, account, conversation, { message, index }, deps);
  const { token } = prepared;
  if (!token) return;
  let confirmed = false;
  try {
    const keys = await countsFor(ctx, account, action, about, deps);
    // read again: the checks above take time, and switching it off meanwhile stops it
    if (!keys || !on() || (keys.length > 0 && !reserveAlone(keys, deps.now?.()))) return;
    const subject = about.kind === "run" ? `run ${about.id}` : about.kind === "story" ? `story ${about.repo}#${about.issue}` : "repository";
    const write = deps.audit ?? ((by: string, e: Parameters<NonNullable<ActionDeps["audit"]>>[1]) => writeAudit(by, e, 0));
    // no change without a record that nobody pressed for it
    if (!auditOf(ctx, account, conversation, deps)("ok", `${action}; ${subject}; alone: started without a press`)) return;
    confirmed = true;
    let result: string | undefined;
    try {
      const { outcome } = await confirmAnyAction(ctx, account, conversation, async () => ({ token, message, index }), {
        ...deps,
        // asked again after each wait of the confirmation, so switching it off still stops the change
        allow: (a) => (on() ? deps.allow(a) : "not-allowed"),
        audit: (by, e) => write(by, { ...e, detail: `${e.detail}; alone` }),
      });
      result = outcome.result;
      sayAlone(asAsker(account).id, conversation, message, action);
    } finally {
      // the repair log of #915: the daily digest lists it, and one that keeps failing is asked about
      if (keys.length) recordRepair({ repair: "ask-foundry-action", what: action === "resume-run" ? "Ask Foundry resumed a failed run" : "Ask Foundry restarted a failed story", where: subject, result: result === "done" || result === "queued" ? "done" : "failed", key: `${message}:${action}`, subject: keys[0]! });
    }
  } finally {
    if (!confirmed) (deps.grants ?? grantsOf(ctx)).cancel(token, account.id, conversation);
  }
}

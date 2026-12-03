import { createHash } from "node:crypto";
import type { User } from "../auth/users.js";
import type { WatcherConfig } from "../config.js";
import { withGhEnv, type GhSession } from "../github.js";
import { aboutOf, sameAbout, type ActionDef, type StoryAbout } from "../help/contract.js";
import { grantsOf, sameBinding, textDigest, type Grant, type GrantBinding } from "../help/grants.js";
import { OutcomeSchema, type Outcome, type OutcomeResult, type Seen } from "../help/outcome.js";
import { HelpError, addOutcome } from "../help/store.js";
import type { Asker } from "../help/turn.js";
import { isTrackingEpic } from "../queue/issue-list.js";
import { labelNames } from "../queue/watcher.js";
import { CLOSED_MESSAGE, gateRun } from "../run-gate.js";
import type { LocalStore, LocalStoryFacts } from "../stories/local-store.js";
import { isLocalRepoName, storeFor } from "../stories/store.js";
import { ActionRefused, ConfirmBody, OUTCOME_WORDS, PrepareBody, asAsker, auditOf, bad, checkRole, checkSwitches, confirmAction, defOf, prepareAction, refusalOf, replyAction, type ActionDeps, type Preview, type StoryDetail } from "./help-actions.js";
import { currentAccount } from "./help-context.js";
import { confirmFileStory, prepareFileStory } from "./help-file-story.js";
import { checkHint, claimStory, decideHint, hintPreviewOf, hintRefusal, hintWords, writeHint, type HintWrite } from "./help-story-hint.js";
import { HttpError } from "./http.js";
import { authorize, findRule } from "./permissions.js";
import type { ApiContext } from "./server.js";
import { ownsWatcher } from "./turn-actions.js";

/**
 * The actions of Ask Foundry about a story (a repository and an issue number): the counterpart of `help-actions.ts`,
 * with the same rules. Which watcher a story belongs to and who may act on it is the rule of "Your turn"; GitHub is
 * reached with that watcher's own sign-in only. Later story actions build on the binding and the checks here.
 *
 * The look-ups import this file and it imports them back through `help-actions.ts`: use imports inside functions only.
 */

/** Every call to GitHub from here gives up after this long. */
export const GH_TIMEOUT_MS = 15_000;
/** The watcher checks this soon after an action. */
const KICK_MS = 1000;
const LABEL_MAX = 50;

export const STORY_WHO = "Only someone who may act on this story in Your turn: the owner of its watcher, or an administrator.";

type StoryAction = "restart-story" | "go-story" | "retry-hint";

export interface StoryFacts {
  state: "open" | "closed";
  labels: string[];
  epic: boolean;
  pull: boolean;
}

/** The labels an action adds and removes, by the watcher's own names. */
export interface StoryNames {
  add?: string;
  remove: string[];
}

const notFound = () => new ActionRefused("not-owner", 404, "story not found");
const subjectOf = (a: StoryAbout): string => `${a.repo}#${a.issue}`;

// ---- whose story -----------------------------------------------------------------------------------

/** The issue watchers a story can belong to: those that track or hold it, otherwise all of its repository (also disabled ones). */
export function storyWatchers(ctx: ApiContext, repo: string, issue: number): WatcherConfig[] {
  const name = repo.toLowerCase();
  const all = (ctx.config().watchers ?? []).filter((w) => w.source === "issues" && w.github_repo.toLowerCase() === name);
  const holding = new Set(
    ctx.watchers
      .tracked()
      .filter((t) => t.issues?.some((i) => i.issue === issue) || t.status?.holds?.some((h) => h.issue === issue))
      .map((t) => t.watcher.id),
  );
  const named = all.filter((w) => holding.has(w.id));
  return named.length ? named : all;
}

/** The one watcher of the story, when the account may act on every candidate. Another watcher is never put in its place. */
export function storyWatcherFor(ctx: ApiContext, account: User, about: StoryAbout): WatcherConfig {
  const seg = ["your-turn", "act"];
  const rule = findRule("POST", seg);
  try {
    if (!rule) throw new Error("no rule");
    authorize(ctx, account, rule, seg);
  } catch {
    throw notFound();
  }
  const found = storyWatchers(ctx, about.repo, about.issue);
  const admin = account.role === "admin";
  if (!found.length || !found.every((w) => ownsWatcher(ctx, w, account, admin))) throw notFound();
  if (found.length > 1) throw new ActionRefused("not-applies", 409, "more than one watcher looks after this story, so Ask Foundry does not change it");
  if (!found[0]!.enabled) throw new ActionRefused("not-applies", 409, "the watcher of this story is switched off");
  return found[0]!;
}

/** The story a source is about, for the asker as the account is now; undefined when there is none they may act on. */
export function storyAboutOf(ctx: ApiContext, asker: Asker, of: { repo: unknown; issue: unknown }): StoryAbout | undefined {
  try {
    const issue = typeof of.issue === "string" && /^\d{1,10}$/.test(of.issue) ? Number(of.issue) : of.issue;
    const about = aboutOf({ kind: "story", repo: of.repo, issue });
    if (about?.kind !== "story") return undefined;
    const now = currentAccount(asker);
    if (!now) return undefined;
    // the lower of the two roles
    const account = asker.role === "admin" ? now : { ...now, role: "user" as const };
    const cfg = storyWatcherFor(ctx, account, about);
    return { kind: "story", repo: cfg.github_repo, issue: about.issue };
  } catch {
    return undefined;
  }
}

// ---- the story -------------------------------------------------------------------------------------

/** The watcher's own sign-in. The host login is never used in place of a stored watcher's. */
export async function signIn(ctx: ApiContext, cfg: WatcherConfig, admin: boolean): Promise<GhSession | undefined> {
  if (isLocalRepoName(cfg.github_repo) || cfg.repoId === undefined) return undefined; // config.yaml: the host's sign-in is its own
  const refused = () => new ActionRefused("not-applies", 409, "the GitHub sign-in of this repository does not work; check it under My repositories");
  let session: GhSession | undefined;
  try {
    session = await ctx.watchers.identityOf(cfg)?.prepare();
  } catch {
    throw refused();
  }
  // a session without its own env is the server's login: only an administrator's watcher may be set to that
  if (!session || (!admin && !session.env)) throw refused();
  return session;
}

const factsOf = (issue: number, s: LocalStoryFacts): StoryFacts => ({
  state: s.state === "closed" ? "closed" : "open",
  labels: s.labels,
  epic: s.kind === "epic" || isTrackingEpic({ number: issue, body: s.body, labels: s.labels }),
  pull: false,
});

/** The story as it is now; undefined when there is none. Rejects when it cannot be read. */
async function readStory(about: StoryAbout): Promise<StoryFacts | undefined> {
  if (isLocalRepoName(about.repo)) {
    const found = await (storeFor(about.repo) as LocalStore).storyOf(about.issue);
    return found && factsOf(about.issue, found);
  }
  const got = await storeFor(about.repo).get(about.issue, GH_TIMEOUT_MS);
  if (!got) return undefined;
  if (typeof got.state !== "string" || !Array.isArray(got.labels)) throw new Error("not an issue");
  const labels = got.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean);
  return {
    state: got.state.toLowerCase() === "closed" ? "closed" : "open",
    labels,
    epic: isTrackingEpic({ number: about.issue, body: got.body, labels }),
    pull: !!(got as { pull_request?: unknown }).pull_request,
  };
}

async function readForAction(about: StoryAbout, session: GhSession | undefined): Promise<StoryFacts> {
  let facts: StoryFacts | undefined;
  try {
    facts = await withGhEnv(session, () => readStory(about));
  } catch {
    throw new ActionRefused("error", 502, "could not read the story");
  }
  if (!facts) throw notFound();
  return facts;
}

export function storyNames(action: StoryAction, cfg: WatcherConfig): StoryNames {
  if (action === "go-story") return { add: isLocalRepoName(cfg.github_repo) ? "go" : cfg.label, remove: [] };
  const names = labelNames(cfg);
  return { remove: action === "retry-hint" ? [names.failed] : [names.failed, names.needsInfo] };
}

export function storyVersion(cfg: WatcherConfig, f: StoryFacts): string {
  const v = [cfg.id, cfg.label, labelNames(cfg), f.state, f.labels.map((l) => l.toLowerCase()).sort(), f.epic, f.pull];
  return createHash("sha256").update(JSON.stringify(v)).digest("hex");
}

const has = (f: StoryFacts, label: string): boolean => f.labels.some((l) => l.toLowerCase() === label.toLowerCase());

/** Why the action does not fit the story, in fixed words; undefined when it fits. */
export function storyRefusal(action: StoryAction, names: StoryNames, f: StoryFacts): string | undefined {
  if (action === "retry-hint") return hintRefusal(f, names.remove[0]!);
  if (f.pull) return "this is a pull request, not a story";
  if (action === "go-story" && f.epic) return "this is an epic: an epic is not built; give its stories the go";
  if (f.state === "closed") return "the story is closed";
  if (action === "go-story") return has(f, names.add!) ? "the story has the build label already" : undefined;
  return names.remove.some((l) => has(f, l)) ? undefined : "the story has no label that stopped it, so there is nothing to restart";
}

// only the watcher's own label names go into the words
const quoted = (labels: readonly string[]): string => labels.map((l) => `"${l.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").slice(0, LABEL_MAX)}"`).join(" and ");

export function storyPreviewOf(def: ActionDef, names: StoryNames, about: StoryAbout, f: StoryFacts, text?: string): Preview {
  if (def.id === "retry-hint") return hintPreviewOf(def, about, f, quoted(names.remove), STORY_WHO, text);
  const go = def.id === "go-story";
  const labels = go ? [names.add!] : names.remove.filter((l) => has(f, l));
  const word = labels.length === 1 ? "label" : "labels";
  return {
    action: def.id,
    title: def.title,
    about: { ...about },
    now: `The story ${subjectOf(about)} is ${f.state}. ${go ? `It does not have the label ${quoted(labels)}.` : `It has the ${word} ${quoted(labels)}.`}`,
    changes: go ? `The label ${quoted(labels)} is added to the story.` : `The ${word} ${quoted(labels)} ${labels.length === 1 ? "is" : "are"} removed from the story.`,
    impact: def.effect,
    impactLevel: def.impact,
    undo: go ? "You can remove the label again. Work that has started is not taken back." : "You can add the labels to the story again.",
    undoable: def.undoable,
    who: STORY_WHO,
  };
}

/** The result, from the story before the change and the fresh read after it. */
export function decideStory(action: StoryAction, names: StoryNames, before: StoryFacts, after: StoryFacts): { result: OutcomeResult; changed: string[]; left: string[] } {
  const go = action === "go-story";
  const wanted = go ? [names.add!] : names.remove.filter((l) => has(before, l));
  const changed = wanted.filter((l) => has(after, l) === go);
  const left = wanted.filter((l) => !changed.includes(l));
  return { result: !left.length ? "done" : changed.length ? "partly" : "not-done", changed, left };
}

// ---- preview and confirm ---------------------------------------------------------------------------

export async function prepareStoryAction(ctx: ApiContext, user: User, conversation: string, body: unknown, deps: ActionDeps): Promise<{ token?: string; expiresAt?: string; preview: Preview }> {
  const grants = deps.grants ?? grantsOf(ctx);
  const fresh = checkSwitches(ctx, asAsker(user), deps);
  const parsed = PrepareBody.safeParse(body);
  if (!parsed.success || parsed.data.step !== undefined) throw bad();
  const { message, index, text } = parsed.data;
  const proposed = replyAction(user.id, conversation, message, index);
  const def = defOf(proposed.id);
  const about = proposed.about;
  if (about.kind !== "story" || def.about !== "story") throw new ActionRefused("not-found", 404, "no such action in this answer");
  checkRole(def, fresh);
  const action = def.id as StoryAction;
  const hint = action === "retry-hint";
  if (!hint && text !== undefined) throw bad();
  const cfg = storyWatcherFor(ctx, fresh, about);
  const facts = await readForAction(about, await signIn(ctx, cfg, fresh.role === "admin"));
  // again: the read took a while
  const now = checkSwitches(ctx, asAsker(user), deps);
  const watcher = storyWatcherFor(ctx, now, about);
  const names = storyNames(action, watcher);
  const no = storyRefusal(action, names, facts);
  if (no) throw new ActionRefused("not-applies", 409, no);
  const preview = storyPreviewOf(def, names, about, facts, text);
  if (hint) {
    if (text === undefined) return { preview };
    checkHint(text, now.name);
  }
  const { token, expiresAt } = grants.issue({ owner: user.id, conversation, message, index, action, about: { ...about }, version: storyVersion(watcher, facts), ...(text === undefined ? {} : { textDigest: textDigest(text) }) });
  return { token, expiresAt: new Date(expiresAt).toISOString(), preview };
}

const usedToken = () => new ActionRefused("token", 409, "this confirmation does not work: it was used, has expired or was dropped; ask for a new preview");
const wrongToken = () => new ActionRefused("token", 409, "this confirmation does not fit this action; ask for a new preview");

export async function confirmStoryAction(ctx: ApiContext, user: User, conversation: string, readBody: () => Promise<unknown>, deps: ActionDeps): Promise<{ outcome: Outcome; stored: boolean }> {
  const grants = deps.grants ?? grantsOf(ctx);
  const auditLine = auditOf(ctx, user, conversation, deps);
  let known: string | undefined;
  const refuse = (e: unknown): never => {
    const refused = e instanceof ActionRefused ? e : e instanceof HelpError ? refusalOf(e) : undefined;
    auditLine("failed", `${known ? `${known}; ` : ""}refused: ${refused?.code ?? "error"}`);
    throw refused ?? e;
  };

  /** Everything that must hold now, for the account as it is now. Synchronous: it also runs under the lock of a local story. */
  const check = (grant: Grant, about: StoryAbout, facts: StoryFacts) => {
    const fresh = checkSwitches(ctx, asAsker(user), deps);
    const def = defOf(grant.action);
    checkRole(def, fresh);
    const cfg = storyWatcherFor(ctx, fresh, about);
    if (storyVersion(cfg, facts) !== grant.version) throw new ActionRefused("stale", 409, "The story changed since the preview. Ask for a new preview.");
    const names = storyNames(def.id as StoryAction, cfg);
    const no = storyRefusal(def.id as StoryAction, names, facts);
    if (no) throw new ActionRefused("not-applies", 409, no);
    return { cfg, names };
  };

  let grant: Grant;
  let about: StoryAbout;
  let before: StoryFacts;
  let session: GhSession | undefined;
  let cfg: WatcherConfig;
  let names: StoryNames;
  let hintBody = "";
  let release: (() => void) | undefined;

  /** The write of the actions that only change labels, and the read after it. */
  const changeLabels = async (action: StoryAction): Promise<{ locked?: ActionRefused; after: { ok: boolean; facts?: StoryFacts } }> => {
    const remove = names.remove.filter((l) => has(before, l));
    /** A refusal of the re-check under the lock: nothing was changed. */
    let locked: ActionRefused | undefined;
    let after: { ok: boolean; facts?: StoryFacts } = { ok: false };
    await withGhEnv(session, async () => {
      try {
        if (isLocalRepoName(about.repo)) {
          await (storeFor(about.repo) as LocalStore).setLabels(about.issue, names.add, remove, GH_TIMEOUT_MS, (story) => {
            try {
              check(grant, about, factsOf(about.issue, story));
            } catch (e) {
              if (e instanceof ActionRefused) locked = e;
              throw e;
            }
          });
        } else await storeFor(about.repo).setLabels(about.issue, names.add, remove, GH_TIMEOUT_MS);
      } catch {
        // what happened is read back below: a write can fail after the change was saved
        if (!locked) ctx.diagLog?.(`help: action ${action} did not end cleanly`);
      }
      if (locked) return;
      try {
        after = { ok: true, facts: await readStory(about) };
      } catch {
        after = { ok: false };
      }
    });
    return { ...(locked ? { locked } : {}), after };
  };

  try {
    checkSwitches(ctx, asAsker(user), deps);
    let raw: unknown;
    try {
      raw = await readBody();
    } catch (e) {
      if (e instanceof HttpError) throw new ActionRefused("bad-request", e.status, e.message);
      throw e;
    }
    const parsed = ConfirmBody.safeParse(raw);
    if (!parsed.success) throw bad();
    const { token, message, index, step, text } = parsed.data;
    const bind: GrantBinding = { owner: user.id, conversation, message, index, ...(step === undefined ? {} : { step }), ...(text === undefined ? {} : { textDigest: textDigest(text) }) };
    const peeked = grants.peek(token);
    if (!peeked) throw usedToken();
    if (!sameBinding(peeked, bind)) {
      grants.take(token, bind); // burns it
      throw wrongToken();
    }
    if (peeked.about.kind !== "story") throw wrongToken();
    about = peeked.about;
    known = `${peeked.action}; story ${subjectOf(about)}`;
    const account = checkSwitches(ctx, asAsker(user), deps);
    const admin = account.role === "admin";
    const watcher = storyWatcherFor(ctx, account, about);
    session = await signIn(ctx, watcher, admin);
    if (peeked.action === "retry-hint") {
      hintBody = checkHint(text, account.name);
      // claimed before the gate and the read, so a second confirm cannot act on facts from before this one's writes
      release = claimStory(ctx, about);
      if (!release) throw new ActionRefused("not-applies", 409, "this change is being changed right now — look again in a moment");
      await checkGate(ctx, watcher, about, session, deps);
    }
    before = await readForAction(about, session);
    // ---- from here to the write there is no await ----
    const taken = grants.take(token, bind);
    if (!taken.ok) throw usedToken();
    grant = taken.grant;
    const proposed = replyAction(user.id, conversation, message, index);
    if (proposed.id !== grant.action || !sameAbout(proposed.about, grant.about)) throw wrongToken();
    ({ cfg, names } = check(grant, about, before));
  } catch (e) {
    release?.();
    return refuse(e);
  }

  try {
    const action = grant.action as StoryAction;
    const story = `the story ${subjectOf(about)}`;
    const seenOf = (read: { ok: boolean; facts?: StoryFacts }): Seen => read.facts?.state ?? (read.ok ? "missing" : "unknown");
    let result: OutcomeResult;
    let seen: Seen;
    let said: { words: string; recovery: string };
    if (action === "retry-hint") {
      let written: HintWrite;
      try {
        written = await writeHint({ session, about, failed: names.remove[0]!, body: hintBody, check: (s) => void check(grant, about, factsOf(about.issue, s)), read: () => readStory(about), diag: ctx.diagLog });
      } catch (e) {
        return refuse(e);
      }
      result = decideHint(written, names.remove[0]!);
      seen = seenOf(written.read);
      said = hintWords(result, written, story, quoted(names.remove));
    } else {
      const { locked, after } = await changeLabels(action);
      if (locked) return refuse(locked);
      const decided = after.facts ? decideStory(action, names, before, after.facts) : undefined;
      result = decided?.result ?? (after.ok ? "missing" : "unconfirmed");
      seen = seenOf(after);
      const detail: StoryDetail = { story, changed: quoted(decided?.changed ?? []), left: quoted(decided?.left ?? []) };
      const w = OUTCOME_WORDS[action][result]!;
      said = { words: w.words(seen, undefined, undefined, detail), recovery: w.recovery };
    }
    const outcome: Outcome = OutcomeSchema.parse({ action, about: { ...about }, result, ...said, seen, at: (deps.now ?? (() => new Date()))().toISOString() });
    let stored = true;
    try {
      addOutcome(user.id, conversation, grant.message, outcome);
    } catch {
      stored = false;
      ctx.diagLog?.("help: an outcome could not be stored");
    }
    if (!auditLine("ok", `${action}; story ${subjectOf(about)}; ${result}`)) stored = false;
    if (result === "done" || result === "partly") ctx.watchers.kickRepo(cfg.github_repo, KICK_MS);
    return { outcome, stored };
  } finally {
    release?.();
  }
}

/** The check of Your turn before a retry: a closed issue is not retried (see run-gate.ts). */
async function checkGate(ctx: ApiContext, cfg: WatcherConfig, about: StoryAbout, session: GhSession | undefined, deps: ActionDeps): Promise<void> {
  const { repo, issue } = about;
  if (isLocalRepoName(repo)) {
    let state;
    try {
      state = await storeFor(repo).state(issue, { timeoutMs: GH_TIMEOUT_MS });
    } catch {
      throw new ActionRefused("error", 502, "could not read the story");
    }
    if (state === "closed") throw new ActionRefused("gate", 409, CLOSED_MESSAGE);
  }
  const runId = ctx.watchers.tracked().find((t) => t.watcher.id === cfg.id)?.issues?.find((i) => i.issue === issue)?.runId;
  const found = runId ? ctx.scheduler.get(runId) : undefined;
  const run = { flow: "", source: undefined, owner: undefined, ...found, vars: { ...found?.vars, github_repo: repo, issue: String(issue) } };
  const gate = await withGhEnv(session, () => (deps.gate ?? gateRun)(run, ctx.config(), { timeoutMs: GH_TIMEOUT_MS }));
  if (!gate.ok) throw new ActionRefused("gate", 409, gate.message);
}

// ---- run or story ----------------------------------------------------------------------------------

const switchedOn = (ctx: ApiContext): boolean => {
  const help = ctx.config().help;
  return help.enabled && help.paused !== true && help.actions === true;
};

/** The preview of the proposed action, about a run, a story or a repository. Anything else is the run's to answer. */
export async function prepareAnyAction(ctx: ApiContext, user: User, conversation: string, body: unknown, deps: ActionDeps): Promise<{ token?: string; expiresAt?: string; preview: Preview }> {
  const parsed = PrepareBody.safeParse(body);
  if (switchedOn(ctx) && parsed.success) {
    let kind: string | undefined;
    try {
      kind = replyAction(user.id, conversation, parsed.data.message, parsed.data.index).about.kind;
    } catch {
      kind = undefined; // refused with the same words below
    }
    if (kind === "story") return prepareStoryAction(ctx, user, conversation, body, deps);
    if (kind === "repo") return prepareFileStory(ctx, user, conversation, body, deps);
  }
  return prepareAction(ctx, user, conversation, body, deps);
}

/** The confirmation, by what its token is for. The body is read once. */
export async function confirmAnyAction(ctx: ApiContext, user: User, conversation: string, readBody: () => Promise<unknown>, deps: ActionDeps): Promise<{ outcome: Outcome; stored: boolean }> {
  if (!switchedOn(ctx)) return confirmAction(ctx, user, conversation, readBody, deps);
  let body: Promise<unknown> | undefined;
  const once = () => (body ??= readBody());
  let kind: string | undefined;
  try {
    const parsed = ConfirmBody.safeParse(await once());
    kind = parsed.success ? (deps.grants ?? grantsOf(ctx)).peek(parsed.data.token)?.about.kind : undefined;
  } catch {
    kind = undefined; // the same rejection is met again below
  }
  if (kind === "repo") return confirmFileStory(ctx, user, conversation, once, deps);
  return kind === "story" ? confirmStoryAction(ctx, user, conversation, once, deps) : confirmAction(ctx, user, conversation, once, deps);
}

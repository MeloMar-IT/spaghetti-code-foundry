import { createHash } from "node:crypto";
import type { User } from "../auth/users.js";
import type { WatcherConfig } from "../config.js";
import { withGhEnv, type GhSession } from "../github.js";
import { DraftSchema, TEXT_MAX, sameAbout, type RepoAbout } from "../help/contract.js";
import { grantsOf, sameBinding, textDigest, type Grant, type GrantBinding } from "../help/grants.js";
import { scrub, type GuardOptions } from "../help/guard.js";
import { OutcomeSchema, type Outcome, type OutcomeResult, type Seen } from "../help/outcome.js";
import { HelpError } from "../help/store.js";
import { issueUrl } from "../refinement/publish.js";
import { StoryCommitError } from "../stories/story-commit.js";
import { storyFileName } from "../stories/story-file.js";
import { isLocalRepoName, storeFor } from "../stories/store.js";
import { ActionRefused, ConfirmBody, PrepareBody, asAsker, auditOf, bad, checkRole, checkSwitches, defOf, proposalsOf, refusalOf, type ActionDeps, type Preview } from "./help-actions.js";
import { GH_TIMEOUT_MS, signIn } from "./help-story-actions.js";
import { HttpError } from "./http.js";
import { authorize, findRule } from "./permissions.js";
import { placesOfWatcher } from "./access-check.js";
import { placesOfName } from "./access-scope.js";
import type { ApiContext } from "./server.js";
import { ownsWatcher } from "./turn-actions.js";

/**
 * The action `file-story` of Ask Foundry: a draft of a reply becomes a new story of a repository, after the person saw
 * its title and text in full. The text is built here from the stored draft, never taken from the request. A draft is
 * reserved in `help.json` before the story is created, and the create is never repeated: a story is filed at most once,
 * also after a failure, a timeout or a restart.
 *
 * `help-story-actions.ts` imports this file and this file imports it back: use imports inside functions only.
 */

export const FILE_FOOTER = "Drafted with Ask Foundry and filed after approval.";
export const FILE_WHO = "Only someone who may act on the changes of this repository in Your turn: the owner of its watcher, or an administrator.";
const FILED_ALREADY = "this draft was filed already";

export interface FiledText {
  title: string;
  body: string;
}

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
/** Closed or not: nothing hidden and no marker of the Foundry is filed. */
const COMMENT = /<!--[\s\S]*?(?:-->|$)/g;

function checked(text: string, max: number, guard: GuardOptions): string {
  let out = text.replace(/\r\n?/g, "\n").replace(CONTROL, "");
  // again until none is left: taking one out can put another together
  for (let before = ""; before !== out; ) {
    before = out;
    out = out.replace(COMMENT, "");
  }
  // a cut must not leave half a character
  return scrub(out, guard).text.trim().slice(0, max).replace(/[\ud800-\udbff]$/, "").trim();
}

/** What would be filed from a draft; undefined when its title or text is empty after the checks. Throws when it cannot be checked for secrets. */
export function filedText(draft: { title: string; text: string }, guard: GuardOptions, footer = FILE_FOOTER): FiledText | undefined {
  const title = checked(draft.title.replace(/\s+/g, " "), TEXT_MAX.label, guard);
  const text = checked(draft.text, TEXT_MAX.draft, guard);
  return title && text ? { title, body: `${text}\n\n${footer}` } : undefined;
}

const notFound = () => new ActionRefused("not-owner", 404, "repository not found");

/**
 * The one watcher a new story of the repository goes through, when the account may act on every issue watcher of it
 * (the rule of "Your turn"). A new story has no watcher that tracks it yet, so with two of them nothing is picked.
 */
export function repoWatcherFor(ctx: ApiContext, account: User, repo: string): WatcherConfig {
  const seg = ["your-turn", "act"];
  const rule = findRule("POST", seg);
  const name = repo.toLowerCase();
  const found = (ctx.config().watchers ?? []).filter((w) => w.source === "issues" && w.github_repo.toLowerCase() === name);
  try {
    if (!rule) throw new Error("no rule");
    // the access decider (#1710) is asked about the repository itself, which the rule cannot name
    authorize(ctx, account, rule, seg, () => (found.length ? found.flatMap(placesOfWatcher) : placesOfName(repo)));
  } catch {
    throw notFound();
  }
  const admin = account.role === "admin";
  if (!found.length || !found.every((w) => ownsWatcher(ctx, w, account, admin))) throw notFound();
  if (found.length > 1) throw new ActionRefused("not-applies", 409, "more than one watcher looks after this repository, so Ask Foundry does not file a story in it");
  if (!found[0]!.enabled) throw new ActionRefused("not-applies", 409, "the watcher of this repository is switched off");
  return found[0]!;
}

/** The draft a proposed action points at, with the text that would be filed from it. */
function textOf(ctx: ApiContext, deps: ActionDeps, owner: string, conversation: string, message: string, draft: number | undefined): { draft: number; text: FiledText } {
  const source = proposalsOf(deps);
  const stored = DraftSchema.safeParse(draft === undefined ? undefined : source.draft(owner, conversation, message, draft));
  if (draft === undefined || !stored.success) throw new ActionRefused("not-found", 404, "no such action in this answer");
  let text: FiledText | undefined;
  try {
    text = filedText(stored.data, { patterns: ctx.config().help.sensitive_patterns ?? [] }, source.footer);
  } catch {
    throw new ActionRefused("error", 502, "the draft could not be checked for secrets, so nothing is filed");
  }
  if (!text) throw new ActionRefused("not-applies", 409, "the draft has no title or no text left to file");
  return { draft, text };
}

function fileVersion(cfg: WatcherConfig, session: GhSession | undefined, text: FiledText): string {
  const v = [cfg.id, cfg.github_repo, cfg.repoId ?? null, cfg.ownerId ?? null, cfg.enabled, session?.stamp ?? null, text.title, text.body];
  return createHash("sha256").update(JSON.stringify(v)).digest("hex");
}

export async function prepareFileStory(ctx: ApiContext, user: User, conversation: string, body: unknown, deps: ActionDeps): Promise<{ token: string; expiresAt: string; preview: Preview }> {
  const grants = deps.grants ?? grantsOf(ctx);
  const fresh = checkSwitches(ctx, asAsker(user), deps);
  const parsed = PrepareBody.safeParse(body);
  // a filing takes no step and no text of the asker
  if (!parsed.success || parsed.data.step !== undefined || parsed.data.text !== undefined) throw bad();
  const { message, index } = parsed.data;
  const proposed = proposalsOf(deps).action(user.id, conversation, message, index);
  const def = defOf(proposed.id);
  const about = proposed.about;
  if (about.kind !== "repo" || def.about !== "repo") throw new ActionRefused("not-found", 404, "no such action in this answer");
  checkRole(def, fresh);
  const cfg = repoWatcherFor(ctx, fresh, about.repo);
  if (proposed.draft !== undefined && proposalsOf(deps).isFiled(user.id, conversation, message, proposed.draft)) throw new ActionRefused("not-applies", 409, FILED_ALREADY);
  const session = await signIn(ctx, cfg, fresh.role === "admin");
  // again: the sign-in can take a while
  const watcher = repoWatcherFor(ctx, checkSwitches(ctx, asAsker(user), deps), about.repo);
  const { text } = textOf(ctx, deps, user.id, conversation, message, proposed.draft);
  const repo = watcher.github_repo;
  const preview: Preview = {
    action: def.id,
    title: def.title,
    about: { ...about },
    now: `Nothing was filed from this draft. No story exists for it in ${repo}.`,
    changes: `A new story is created in ${repo} with the title and text shown here. It gets no labels.`,
    impact: def.effect,
    impactLevel: def.impact,
    undo: "You can close the story. It cannot be deleted from here.",
    undoable: def.undoable,
    who: FILE_WHO,
    filed: { repo, ...text },
  };
  const { token, expiresAt } = grants.issue({ owner: user.id, conversation, message, index, action: def.id, about: { ...about }, version: fileVersion(watcher, session, text) });
  return { token, expiresAt: new Date(expiresAt).toISOString(), preview };
}

interface Made {
  result: OutcomeResult;
  seen: Seen;
  /** The new story's number; without it, it is not known whether there is one. */
  issue?: number;
  words: string;
  recovery: string;
}

const UNKNOWN_RECOVERY = "Check the stories of the repository before you ask for it again. This draft cannot be filed a second time.";

/** The words of an outcome whose story has a number: fixed ones, with the number and the address or file. */
function madeStory(repo: string, issue: number, title: string, reported: unknown, result: "done" | "missing" | "unconfirmed", seen: Seen): Made {
  const local = isLocalRepoName(repo);
  const where = local ? `Its file is .scf/stories/${storyFileName(issue, title)} .` : `Its address is ${issueUrl(repo, issue, reported)} .`;
  const name = `${repo}#${issue}`;
  const words = result === "done" ? `The new story ${name} was filed. The server read it back.` : result === "missing" ? `The new story ${name} was created, but Ask Foundry did not find it when it read it back.` : `The new story ${name} was created, but Ask Foundry could not read it back.`;
  const recovery = local ? "To take it back, set the state to closed in the story file." : "To take it back, open the link and close the issue.";
  return { result, seen, issue, words: `${words} ${where}`, recovery };
}

/** Creates the story, once, and reads it back. `guard` runs under the lock of a local project; what it throws as a refusal wrote nothing. */
async function create(repo: string, text: FiledText, ms: number, guard: () => void): Promise<Made> {
  let issue: number;
  try {
    issue = (await storeFor(repo).create({ ...text, labels: [] }, ms, guard)).number;
  } catch (e) {
    if (e instanceof ActionRefused) throw e;
    if (e instanceof StoryCommitError) {
      const file = e.files.at(-1) ?? ".scf/stories";
      return { result: "partly", seen: "open", issue: e.story, words: `The new story ${repo}#${e.story} is saved in ${file} , but it was not committed with git.`, recovery: "Commit the file. To take the story back, set the state to closed in the file and commit it." };
    }
    return { result: "unconfirmed", seen: "unknown", words: `Ask Foundry could not confirm whether a story was created in ${repo}.`, recovery: UNKNOWN_RECOVERY };
  }
  try {
    const got = await storeFor(repo).get(issue, ms);
    if (!got) return madeStory(repo, issue, text.title, undefined, "missing", "missing");
    return madeStory(repo, issue, text.title, got.html_url, "done", String(got.state).toLowerCase() === "closed" ? "closed" : "open");
  } catch {
    return madeStory(repo, issue, text.title, undefined, "unconfirmed", "unknown");
  }
}

const usedToken = () => new ActionRefused("token", 409, "this confirmation does not work: it was used, has expired or was dropped; ask for a new preview");
const wrongToken = () => new ActionRefused("token", 409, "this confirmation does not fit this action; ask for a new preview");

export async function confirmFileStory(ctx: ApiContext, user: User, conversation: string, readBody: () => Promise<unknown>, deps: ActionDeps): Promise<{ outcome: Outcome; stored: boolean }> {
  const grants = deps.grants ?? grantsOf(ctx);
  const auditLine = auditOf(ctx, user, conversation, deps);
  let known: string | undefined;
  const refuse = (e: unknown): never => {
    const refused = e instanceof ActionRefused ? e : e instanceof HelpError ? refusalOf(e) : undefined;
    auditLine("failed", `${known ? `${known}; ` : ""}refused: ${refused?.code ?? "error"}`);
    throw refused ?? e;
  };

  /** Everything that must hold now, for the account as it is now. Synchronous: it also runs under the lock of a local project. */
  const check = (grant: Grant, about: RepoAbout, session: GhSession | undefined) => {
    const fresh = checkSwitches(ctx, asAsker(user), deps);
    checkRole(defOf(grant.action), fresh);
    const cfg = repoWatcherFor(ctx, fresh, about.repo);
    const proposed = proposalsOf(deps).action(user.id, conversation, grant.message, grant.index);
    if (proposed.id !== grant.action || !sameAbout(proposed.about, grant.about)) throw wrongToken();
    const { draft, text } = textOf(ctx, deps, user.id, conversation, grant.message, proposed.draft);
    if (fileVersion(cfg, session, text) !== grant.version) throw new ActionRefused("stale", 409, "The repository or the draft changed since the preview. Ask for a new preview.");
    return { cfg, draft, text };
  };

  let grant: Grant;
  let about: RepoAbout;
  let session: GhSession | undefined;
  let ready: ReturnType<typeof check>;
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
    // a filing takes no text: one makes the token not fit
    const bind: GrantBinding = { owner: user.id, conversation, message, index, ...(step === undefined ? {} : { step }), ...(text === undefined ? {} : { textDigest: textDigest(text) }) };
    const peeked = grants.peek(token);
    if (!peeked) throw usedToken();
    if (!sameBinding(peeked, bind)) {
      grants.take(token, bind); // burns it
      throw wrongToken();
    }
    if (peeked.about.kind !== "repo") throw wrongToken();
    about = peeked.about;
    known = `${peeked.action}; repo ${about.repo}`;
    const account = checkSwitches(ctx, asAsker(user), deps);
    session = await signIn(ctx, repoWatcherFor(ctx, account, about.repo), account.role === "admin");
    // ---- from here to the create there is no await ----
    const taken = grants.take(token, bind);
    if (!taken.ok) throw usedToken();
    grant = taken.grant;
    ready = check(grant, about, session);
    let reserved: boolean;
    try {
      reserved = proposalsOf(deps).reserveFiling(user.id, conversation, grant.message, ready.draft);
    } catch (e) {
      if (e instanceof HelpError) throw e;
      throw new ActionRefused("error", 500, "Ask Foundry could not record the filing, so nothing was created");
    }
    if (!reserved) throw new ActionRefused("not-applies", 409, FILED_ALREADY);
  } catch (e) {
    return refuse(e);
  }

  const repo = ready.cfg.github_repo;
  let made: Made;
  try {
    made = await withGhEnv(session, () => create(repo, ready.text, deps.ghTimeoutMs ?? GH_TIMEOUT_MS, () => void check(grant, about, session)));
  } catch (e) {
    // the check under the lock refused: nothing was written, so the draft is free again
    try {
      proposalsOf(deps).releaseFiling(user.id, conversation, grant.message, ready.draft);
    } catch {
      ctx.diagLog?.("help: the reservation of a draft could not be taken back");
    }
    return refuse(e);
  }
  if (made.result !== "done") ctx.diagLog?.(`help: action ${grant.action} did not end cleanly`);

  const outcome: Outcome = OutcomeSchema.parse({
    action: grant.action,
    about: made.issue === undefined ? { ...about } : { kind: "story", repo, issue: made.issue },
    result: made.result,
    words: made.words,
    recovery: made.recovery,
    seen: made.seen,
    at: (deps.now ?? (() => new Date()))().toISOString(),
  });
  let stored = true;
  try {
    proposalsOf(deps).addOutcome(user.id, conversation, grant.message, outcome);
  } catch {
    stored = false;
    ctx.diagLog?.("help: an outcome could not be stored");
  }
  if (!auditLine("ok", `${grant.action}; repo ${about.repo}; ${made.result}`)) stored = false;
  return { outcome, stored };
}

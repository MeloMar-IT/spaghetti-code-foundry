import type { User } from "../auth/users.js";
import { sameAbout, type StoryAbout } from "../help/contract.js";
import { grantsOf, type Grant, type GrantBinding } from "../help/grants.js";
import { OutcomeSchema, type Outcome } from "../help/outcome.js";
import { HelpError, addOutcome } from "../help/store.js";
import { ActionRefused, ConfirmBody, PrepareBody, asAsker, auditOf, bad, checkRole, checkSwitches, defOf, refusalOf, replyAction, type ActionDeps, type Preview } from "./help-actions.js";
import { STORY_WHO, signIn, storyWatcherFor } from "./help-story-actions.js";
import { NOT_YOURS, mayPush, runChange, viewChange, type ChangeRequest } from "./repo-change.js";
import type { ApiContext } from "./server.js";

/**
 * The action `repo-change` of Ask Foundry (#952): the preview shows the commands the story's question names, the branch
 * and the files they change; "Run it" runs exactly that. The commands come from the question on the story, never from
 * the model. The work is in `repo-change.ts`.
 */

const usedToken = () => new ActionRefused("token", 409, "this confirmation does not work: it was used, has expired or was dropped; ask for a new preview");
const wrongToken = () => new ActionRefused("token", 409, "this confirmation does not fit this action; ask for a new preview");

/** The account and the watcher as they are now, with every switch and rule of a story action. */
function checker(ctx: ApiContext, user: User, about: StoryAbout, deps: ActionDeps): ChangeRequest["check"] {
  return () => {
    const fresh = checkSwitches(ctx, asAsker(user), deps);
    checkRole(defOf("repo-change"), fresh);
    return { user: fresh, cfg: storyWatcherFor(ctx, fresh, about) };
  };
}

async function requestOf(ctx: ApiContext, user: User, about: StoryAbout, deps: ActionDeps): Promise<ChangeRequest> {
  const check = checker(ctx, user, about, deps);
  const { user: fresh, cfg } = check();
  // before the sign-in is made: it is not made for someone who may not push
  if (!mayPush(cfg, fresh)) throw new ActionRefused("not-applies", 403, NOT_YOURS);
  return { ctx, about, check, session: await signIn(ctx, cfg, fresh.role === "admin") };
}

export async function prepareRepoChange(ctx: ApiContext, user: User, conversation: string, body: unknown, deps: ActionDeps): Promise<{ token: string; expiresAt: string; preview: Preview }> {
  const grants = deps.grants ?? grantsOf(ctx);
  checkSwitches(ctx, asAsker(user), deps);
  const parsed = PrepareBody.safeParse(body);
  if (!parsed.success || parsed.data.step !== undefined || parsed.data.text !== undefined || parsed.data.shown !== undefined) throw bad();
  const { message, index } = parsed.data;
  const proposed = replyAction(user.id, conversation, message, index);
  const about = proposed.about;
  if (proposed.id !== "repo-change" || about.kind !== "story") throw new ActionRefused("not-found", 404, "no such action in this answer");
  const def = defOf(proposed.id);
  const { shown, ...view } = await viewChange(await requestOf(ctx, user, about, deps));
  const { token, expiresAt } = grants.issue({ owner: user.id, conversation, message, index, action: def.id, about: { ...about }, version: shown });
  const preview: Preview = {
    action: def.id,
    title: def.title,
    about: { ...about },
    now: `The story ${about.repo}#${about.issue} waits for you to change the repository.`,
    changes: `The commands run in a fresh clone, and one commit is pushed to ${view.branch} of ${view.repo}. Then the question is answered with the commit and the story starts again.`,
    impact: def.effect,
    impactLevel: def.impact,
    undo: "Ask Foundry cannot undo a push. You can revert the commit in the repository.",
    undoable: def.undoable,
    who: STORY_WHO,
    change: view,
  };
  return { token, expiresAt: new Date(expiresAt).toISOString(), preview };
}

export async function confirmRepoChange(ctx: ApiContext, user: User, conversation: string, readBody: () => Promise<unknown>, deps: ActionDeps): Promise<{ outcome: Outcome; stored: boolean }> {
  const grants = deps.grants ?? grantsOf(ctx);
  const auditLine = auditOf(ctx, user, conversation, deps);
  let known: string | undefined;
  let grant: Grant;
  let ran: Awaited<ReturnType<typeof runChange>>;
  try {
    checkSwitches(ctx, asAsker(user), deps);
    const parsed = ConfirmBody.safeParse(await readBody());
    if (!parsed.success || parsed.data.text !== undefined || parsed.data.step !== undefined) throw bad();
    const { token, message, index } = parsed.data;
    const bind: GrantBinding = { owner: user.id, conversation, message, index };
    const taken = grants.take(token, bind); // one press, one try
    if (!taken.ok) throw taken.reason === "mismatch" ? wrongToken() : usedToken();
    grant = taken.grant;
    if (grant.about.kind !== "story") throw wrongToken();
    const about = grant.about;
    known = `${grant.action}; story ${about.repo}#${about.issue}`;
    const proposed = replyAction(user.id, conversation, message, index);
    if (proposed.id !== grant.action || !sameAbout(proposed.about, about)) throw wrongToken();
    ran = await runChange({
      ...(await requestOf(ctx, user, about, deps)),
      shown: grant.version,
      approve: (view) => auditLine("ok", `${known}; branch ${view.branch}; shown ${view.shown}; approved`),
    });
  } catch (e) {
    const refused = e instanceof ActionRefused ? e : e instanceof HelpError ? refusalOf(e) : undefined;
    auditLine("failed", `${known ? `${known}; ` : ""}refused: ${refused?.code ?? "error"}`);
    throw refused ?? e;
  }
  const outcome: Outcome = OutcomeSchema.parse({ action: grant.action, about: { ...grant.about }, result: ran.result, words: ran.words, recovery: ran.recovery, seen: "open", at: (deps.now ?? (() => new Date()))().toISOString() });
  let stored = true;
  try {
    addOutcome(user.id, conversation, grant.message, outcome);
  } catch {
    stored = false;
    ctx.diagLog?.("help: an outcome could not be stored");
  }
  if (!auditLine("ok", `${known}; ${ran.result}${ran.commit ? `; commit ${ran.commit}` : ""}`)) stored = false;
  return { outcome, stored };
}

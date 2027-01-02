import { randomUUID } from "node:crypto";
import { MONITOR_ACTOR, writeAudit } from "../auth/audit.js";
import type { User } from "../auth/users.js";
import type { RunSummary } from "../engine/state.js";
import { reserveAlone } from "../help/alone.js";
import { ACTIONS, type About } from "../help/contract.js";
import { grantsOf } from "../help/grants.js";
import type { Outcome } from "../help/outcome.js";
import { FILED_BY_HEAL, healStoryDraft, hintComment, holdsPath, type CleanAnswer, type HealAction } from "../help/self-heal-answer.js";
import { UNCONFIRMED_NOTE, dropAct, finishAct, intendAct } from "../help/self-heal-acts.js";
import { healActOn, stillFailsAt } from "../help/self-heal-runs.js";
import type { Asker } from "../help/turn.js";
import { ActionRefused, stepsBefore, type ActionDeps, type ProposalSource, type ProposedAction } from "./help-actions.js";
import { aloneKeys, countsFor, runMayGoAlone, watchersRunStoryFlows } from "./help-alone.js";
import { currentAccount } from "./help-context.js";
import { filedText } from "./help-file-story.js";
import { confirmAnyAction, lookAtStory, prepareAnyAction } from "./help-story-actions.js";
import type { ApiContext } from "./server.js";
import { hidePaths } from "./user-view.js";

/**
 * Self-healing acts alone on what it found (#1603): resume the run, retry its story with a hint, correct the story's
 * status label, or file a story. Each goes through the same preview and confirmation as a person's press, with an
 * administrator's account and a proposal kept in memory in place of a conversation. The intent is saved and audited
 * before the change; the outcome is never guessed.
 */

// `healActOn` lives in `help/self-heal-runs.ts` (the record builder needs it); it is still exported from here.
export { healActOn };

/** The name a hint is signed with. */
const SIGNER = "Self-healing";

export interface HealActDeps {
  now?: () => Date;
  /** Which runs are story work; tests replace it. */
  flows?: (run: RunSummary) => boolean;
  audit?: typeof writeAudit;
  /** Parts of the action checks tests replace (the gate, the grants, the wait for the read-back). */
  actions?: Partial<ActionDeps>;
}

export interface HealAttempt {
  run: RunSummary;
  /** The key of the failure in the record of self-healing. */
  key: string;
  /** The failed step and the kind of the failure (`rule`: a fixed rule explains it); without them the key gives the step. */
  step?: string;
  kind?: "rule";
  answer: CleanAnswer;
  account: Asker;
}

export interface HealActed {
  /** "refused": nothing was written. Else what came of the action. */
  result: string;
  /** Stores what came of it in the record of actions; throws when it cannot, and may be called again. */
  settle: () => void;
}

const PHRASE: Record<HealAction, string> = {
  "resume-run": "resume the run",
  "resume-from-step": "resume the run from an earlier step",
  "retry-hint": "retry the story with a hint",
  "correct-label": "correct the status label of the story",
  "file-story": "file a story about the failure",
};

/** The words for an action; the step is one the server itself listed. */
const phraseOf = (name: HealAction, step?: string): string => (name === "resume-from-step" && step ? `resume the run from step "${step}"` : PHRASE[name]);

/** The step of the failure a key stands for. */
const failedStepOf = (run: RunSummary, key: string): string => key.slice(run.runId.length + 1);

/** What came of a change. */
interface Done {
  result: string;
  /** The words of the outcome and what to do about it; for a success, what was done. */
  words: string;
}

interface Prepared {
  /** The checks of acting without a press that need the story or the run; asked after the preview. */
  check: () => Promise<boolean>;
  /** The change. An `ActionRefused` means nothing was written. */
  run: () => Promise<Done>;
  /** Drops an unused confirmation token. */
  drop: () => void;
}

const SUCCESS: readonly string[] = ["done", "queued"];
const REFUSED: HealActed = { result: "refused", settle: () => {} };

/** Carries out the repair of an answer when acting alone is on. Undefined: not tried. Never throws. */
export async function actOnHeal(ctx: ApiContext, attempt: HealAttempt, deps: HealActDeps = {}): Promise<HealActed | undefined> {
  const { answer, run, key } = attempt;
  const name = answer.action;
  // an answer that also proposes a change, kept or not, is for a person
  if (!name || answer.change || answer.dropped || !healActOn(ctx.config())) return undefined;
  let prepared: Prepared | undefined;
  try {
    const account = currentAccount(attempt.account);
    if (!account || account.role !== "admin") return REFUSED;
    prepared = await prepare(ctx, attempt, account, name, deps);
    if (!prepared || !(await prepared.check())) return REFUSED;
    const now = deps.now?.() ?? new Date();
    const keys = aloneKeys(run);
    // read again: the checks above take time, and switching it off meanwhile stops it
    if (!healActOn(ctx.config()) || !reserveAlone(keys, now)) return REFUSED;
    const { github_repo: repo, issue } = run.vars ?? {};
    const story = repo && issue ? `${repo}#${issue}` : undefined;
    const entry = {
      key,
      run: run.runId,
      ...(story ? { story: story.toLowerCase() } : {}),
      name,
      at: now.toISOString(),
      // a cause with a path stays out of the status comment
      cause: holdsPath(answer.cause) ? "" : answer.cause,
      confirmed: answer.confirmed,
      result: "started",
      // a step stays in the record even if the server stops before the outcome
      note: name === "resume-from-step" ? `It started to ${phraseOf(name, answer.step)}.` : "",
      repair: { what: `self-healing: ${phraseOf(name, answer.step)}`, where: story ?? `run ${run.runId}`, subject: keys[0]! },
      logged: false,
    };
    // no change without a saved intent and a record that nobody pressed for it
    if (!intendAct(entry, now)) return REFUSED;
    if (!audited(ctx, run, deps, "ok", `${name}${name === "resume-from-step" ? `; step ${answer.step}` : ""}; run ${run.runId}; alone, self-heal: started without a press; as ${account.id}`)) {
      return { result: "refused", settle: () => dropAct(key) };
    }
    let done: Done;
    try {
      done = await prepared.run();
    } catch (e) {
      if (e instanceof ActionRefused) return { result: "refused", settle: () => dropAct(key) };
      ctx.diagLog?.("help: an action of self-healing did not end cleanly");
      done = { result: "unconfirmed", words: UNCONFIRMED_NOTE };
    }
    const note = (SUCCESS.includes(done.result) ? done.words : `It tried to ${phraseOf(name, answer.step)}. ${done.words}`).slice(0, 600);
    return { result: done.result, settle: () => finishAct(key, { result: done.result, note }) };
  } catch (e) {
    // only the steps before the change can get here
    if (!(e instanceof ActionRefused)) ctx.diagLog?.("help: self-healing could not act by itself");
    return REFUSED;
  } finally {
    prepared?.drop();
  }
}

/** One audit line by the monitor, about the run; false when it could not be written. */
function audited(ctx: ApiContext, run: RunSummary, deps: HealActDeps, result: "ok" | "failed", detail: string): boolean {
  try {
    (deps.audit ?? writeAudit)(MONITOR_ACTOR, { action: "help-action", result, target: `run ${run.runId}`, detail }, 0);
    return true;
  } catch {
    ctx.diagLog?.("help: audit.jsonl not written (help-action)");
    return false;
  }
}

async function prepare(ctx: ApiContext, attempt: HealAttempt, account: User, name: HealAction, deps: HealActDeps): Promise<Prepared | undefined> {
  const { run, answer } = attempt;
  const { github_repo: repo, issue } = run.vars ?? {};
  const story = repo && issue && Number.isInteger(Number(issue)) ? { kind: "story" as const, repo, issue: Number(issue) } : undefined;
  const current = (): RunSummary | undefined => {
    try {
      return ctx.scheduler.get(run.runId);
    } catch {
      return undefined;
    }
  };

  const failed = attempt.step ?? failedStepOf(run, attempt.key);
  /** Whether the step is still one before the failed step, and the run still failed at the step that was looked into. */
  const stepHolds = (now: RunSummary | undefined): boolean =>
    !!answer.step && !!now && stepsBefore(now, failed).includes(answer.step) && stillFailsAt(now, failed, attempt.kind);

  /** Whether the action may still be done: asked after every wait and before each write. Synchronous. */
  const may = (): boolean => {
    const config = ctx.config();
    if (!healActOn(config) || currentAccount(attempt.account)?.role !== "admin") return false;
    if (name !== "resume-run" && name !== "resume-from-step" && name !== "retry-hint") return true;
    const now = current();
    if (!runMayGoAlone(now, config, deps.flows)) return false;
    const owner = ctx.scheduler.ownerOf(run.runId);
    if (owner && owner !== account.id) return false;
    if (name === "resume-from-step" && !stepHolds(now)) return false;
    return name !== "retry-hint" || (!!repo && watchersRunStoryFlows(config.watchers, repo, ctx.opts.repo));
  };

  if (name === "correct-label") return story ? prepareLabel(ctx, account, story, run.runId, may) : undefined;

  const def = ACTIONS.find((a) => a.id === name)!;
  let about: About;
  let draft: { title: string; text: string } | undefined;
  if (name === "resume-run") about = { kind: "run", id: run.runId };
  else if (name === "resume-from-step") {
    // the failure the step rests on must still be the current one, before any preview
    if (!stepHolds(current())) return undefined;
    about = { kind: "run", id: run.runId };
  } else if (name === "retry-hint") {
    if (!story || answer.hint === undefined) return undefined;
    about = story;
  } else {
    if (!repo || answer.redacted) return undefined;
    about = { kind: "repo", repo };
    draft = healStoryDraft({ run: run.runId, ...(story ? { story: `${repo}#${issue}` } : {}), flow: run.flow, step: failed, cause: answer.cause, confirmed: answer.confirmed, ...(attempt.kind ? { rule: true } : {}) });
    // filed only as written: no path, and nothing for the check for secrets to take out
    const filed = filedText(draft, { patterns: ctx.config().help.sensitive_patterns ?? [] }, FILED_BY_HEAL);
    if (!filed || filed.title !== draft.title || filed.body !== `${draft.text}\n\n${FILED_BY_HEAL}`) return undefined;
    if ([draft.title, draft.text].some((t) => holdsPath(t) || hidePaths(t, run) !== t)) return undefined;
  }

  const proposed: ProposedAction = { id: def.id, title: def.title, impact: def.effect, source: "self-heal", about, ...(draft ? { draft: 0 } : {}) };
  // the one proposal, in memory: the claim of the failure already allows one try
  let filing = false;
  const proposals: ProposalSource = {
    action: () => proposed,
    draft: () => draft,
    addOutcome: () => {},
    isFiled: () => filing,
    reserveFiling: () => !filing && (filing = true),
    releaseFiling: () => void (filing = false),
    footer: FILED_BY_HEAL,
  };
  const grants = deps.actions?.grants ?? grantsOf(ctx);
  const actionDeps: ActionDeps = {
    ...deps.actions,
    grants,
    proposals,
    signer: SIGNER,
    // the resume is the Foundry's own, not the owner's: it does not count as help (#2173)
    healer: "rule",
    // no question of a person is counted: only whether this may still be done
    allow: () => (may() ? undefined : "not-allowed"),
    beforeWrite: () => {
      if (!may()) throw new ActionRefused("not-allowed", 403, "self-healing may not do this any more");
    },
    audit: (_by, e) => void audited(ctx, run, deps, e.result, `${e.detail ?? ""}; alone, self-heal; as ${account.id}`),
  };

  const conversation = randomUUID();
  const message = randomUUID();
  const text = name === "retry-hint" ? { text: hintComment(answer.hint!) } : name === "resume-from-step" ? { step: answer.step } : {};
  const { token } = await prepareAnyAction(ctx, account, conversation, { message, index: 0, ...text }, actionDeps);
  if (!token) return undefined;

  return {
    check: async () => {
      if (name === "file-story") return may();
      const keys = await countsFor(ctx, account, name === "resume-run" || name === "resume-from-step" ? "resume-run" : "restart-story", about, { ...actionDeps, ...(deps.flows ? { flows: deps.flows } : {}) });
      // the story's restart must be the one of this very run
      return !!keys && keys.includes(`run:${run.runId}`) && may();
    },
    run: async () => {
      const { outcome } = await confirmAnyAction(ctx, account, conversation, async () => ({ token, message, index: 0, ...text }), actionDeps);
      return { result: outcome.result, words: wordsOf(name, outcome, answer.step) };
    },
    drop: () => void grants.cancel(token, account.id, conversation),
  };
}

function wordsOf(name: HealAction, outcome: Outcome, step?: string): string {
  if (!SUCCESS.includes(outcome.result)) return `${outcome.words} ${outcome.recovery}`;
  if (name === "resume-from-step") return `It resumed the run from step "${step}".${outcome.result === "queued" ? " The run waits for a free slot." : ""}`;
  if (name === "resume-run") return outcome.result === "queued" ? "It resumed the run. The run waits for a free slot." : "It resumed the run.";
  if (name === "retry-hint") return "It posted a hint on the story and removed the failed label, so the story is tried again.";
  return outcome.about.kind === "story" ? `It filed the story ${outcome.about.repo}#${outcome.about.issue} about the failure.` : "It filed a story about the failure.";
}

/** The label correction has no button: the story's watcher makes it, for an account that may act on the story. */
async function prepareLabel(ctx: ApiContext, account: User, story: { kind: "story"; repo: string; issue: number }, runId: string, may: () => boolean): Promise<Prepared | undefined> {
  const { cfg } = await lookAtStory(ctx, account, story);
  const correct = (dryRun: boolean) => ctx.watchers.correctStatusLabel(cfg.id, story.issue, runId, { may, dryRun });
  return {
    check: async () => (await correct(true)) === "possible",
    run: async () => {
      const result = await correct(false);
      if (result === "done") return { result, words: "It corrected the status label of the story: it now says that the run failed." };
      if (result === "refused" || result === "not-needed") throw new ActionRefused("not-applies", 409, "there is no label to correct any more");
      return { result, words: "The label could not be confirmed as changed. Open the story and check its labels." };
    },
    drop: () => {},
  };
}

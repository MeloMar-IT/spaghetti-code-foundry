import { createHash } from "node:crypto";
import type { User } from "../auth/users.js";
import { getRepo } from "../auth/repos.js";
import type { WatcherConfig } from "../config.js";
import { commitIdentity } from "../engine/isolation.js";
import { RepoChangeError, changeAccess, prepareChange, type PreparedChange } from "../engine/repo-change.js";
import { isBot, withGhEnv, type GhSession } from "../github.js";
import { autonomyRefusal, autonomyRefuses } from "../governance/autonomy.js";
import { raiseCommand, runAutonomyAtStart } from "../governance/run-autonomy.js";
import type { StoryAbout } from "../help/contract.js";
import { labelNames } from "../queue/watcher.js";
import { branchRefusal, proposedChange, type ProposedChange } from "../queue/owner-change.js";
import { isLocalRepoName, storeFor } from "../stories/store.js";
import { composeComment } from "../turn-actions.js";
import { approvalRefusal, storyStarter } from "./four-eyes.js";
import { ActionRefused } from "./help-actions.js";
import { questionHold, readQuestion } from "./help-story-answer.js";
import type { ApiContext } from "./server.js";
import { claimRetry, retryWrites, signerOf } from "./story-retry.js";

/**
 * A one-off repository change that an `owner_action` question of a story names (#952), for "Your turn" and Ask Foundry.
 * First the change is shown: the commands, the repository, the branch and the files they change in a fresh clone, with
 * `shown`, one hash of all of it. "Run it" sends that hash back; everything is made again in a new clone and checked
 * again, and only the same change is committed and pushed. Then the question is answered with the commit and the label
 * that stops the story is removed. Who may act is checked by the caller (`check`) and by `mayPush`.
 */

const GH_TIMEOUT_MS = 15_000;
const KICK_MS = 1000;

export const NOT_YOURS = "Only the owner of this repository's watcher can run a change in the repository.";

/** A push uses the repository's own sign-in, so only its owner may start it: an admin gets no exception. A watcher of config.yaml pushes as the server, which is an admin's. */
export function mayPush(cfg: Pick<WatcherConfig, "repoId" | "ownerId">, user: Pick<User, "id" | "role">): boolean {
  return cfg.repoId === undefined ? user.role === "admin" : cfg.ownerId === user.id;
}

export interface ChangeView {
  repo: string;
  branch: string;
  commands: string[];
  /** `<letter> <path>`, as the commands change them in a fresh clone. */
  files: string[];
  message: string;
  /** Sent back with "Run it": only this change is run. */
  shown: string;
}

export interface ChangeRequest {
  ctx: ApiContext;
  about: StoryAbout;
  /** The account and the watcher as they are now; throws an `ActionRefused` when the account may not act. Called again before the push. */
  check: () => { user: User; cfg: WatcherConfig };
  session: GhSession | undefined;
  /** The digest of the question comment the person saw, when the caller has it. */
  digest?: string;
}

const no = (message: string, status = 409) => new ActionRefused("not-applies", status, message);
const stale = () => new ActionRefused("stale", 409, "The question or the files changed since you saw the change. Look at it again.");

interface Planned {
  view: ChangeView;
  question: string;
  change: ProposedChange;
  runId?: string;
  who: { name: string; email: string };
  prepared: PreparedChange;
  dispose(): void;
}

function checkAutonomy(repo: string, flow: string, vars: Record<string, string>): void {
  const { level } = runAutonomyAtStart({ githubRepo: repo, flow }).autonomy;
  if (!autonomyRefuses(level, "push")) return;
  const raise = raiseCommand({ flow, vars: { ...vars, github_repo: repo } });
  throw no(`${autonomyRefusal(level, "push")}. A move up needs the approval of someone other than the one who asks${raise ? ` (\`${raise}\`)` : ""}. Or run the commands yourself.`);
}

function checkBranch(ctx: ApiContext, cfg: WatcherConfig, branch: string, vars: Record<string, string>) {
  const settings = cfg.repoId === undefined ? undefined : getRepo(cfg.repoId)?.settings;
  const rules = {
    develop: vars.develop_branch || settings?.developBranch || cfg.vars.develop_branch || "develop",
    featurePrefix: vars.feature_prefix || cfg.vars.feature_prefix || "feature/",
    main: [vars.main_branch, settings?.mainBranch, cfg.vars.main_branch].filter((b): b is string => !!b),
    protected: [...ctx.config().protected_branches, ...(settings?.protectedBranches ?? [])],
  };
  const refused = branchRefusal(branch, rules);
  if (refused) throw no(`The Foundry does not do this: ${refused}.`);
  return rules;
}

/** The story still waits for this question: open, labelled, not answered. */
async function openQuestion(r: ChangeRequest, cfg: WatcherConfig) {
  const { repo, issue } = r.about;
  const question = await readQuestion(r.ctx, cfg, r.about, r.session);
  if (question.answered) throw no("the question was answered already");
  if (r.digest !== undefined && r.digest !== question.digest) throw stale();
  const label = labelNames(cfg).needsInfo.toLowerCase();
  let story;
  try {
    story = await withGhEnv(r.session, () => storeFor(repo).get(issue, GH_TIMEOUT_MS));
  } catch {
    throw new ActionRefused("error", 502, "could not read the story");
  }
  const labels = (story?.labels ?? []).map((l) => (typeof l === "string" ? l : (l.name ?? "")).toLowerCase());
  if (!story || String(story.state).toLowerCase() === "closed" || !labels.includes(label)) throw no("the story does not wait for this any more");
  return question;
}

/** Four-eyes (#1703): running a change is an approval. 403 before anything is cloned, committed or pushed. */
function fourEyes(ctx: ApiContext, user: Pick<User, "id" | "kind">, cfg: WatcherConfig, issue: number): void {
  const why = approvalRefusal(ctx.config(), user, storyStarter(ctx, cfg, questionHold(ctx, cfg, issue)?.runId));
  if (why) throw new ActionRefused("not-allowed", 403, `${why} Run the commands yourself, then answer.`);
}

async function plan(r: ChangeRequest): Promise<Planned> {
  const { ctx, about } = r;
  const { user, cfg } = r.check();
  if (isLocalRepoName(about.repo)) throw no("This project is on this computer: run the commands in its folder.");
  if (!mayPush(cfg, user)) throw no(NOT_YOURS, 403);
  fourEyes(ctx, user, cfg, about.issue);
  const question = await openQuestion(r, cfg);
  const change = proposedChange(question.body);
  if (!change) throw no("the question does not name commands to run");
  if (change.refused || !change.argv || !change.branch) throw no(`The Foundry does not do this: ${change.refused ?? "the commands cannot be run"}.`);
  const runId = questionHold(ctx, cfg, about.issue)?.runId;
  const run = runId ? ctx.scheduler.get(runId) : undefined;
  const vars: Record<string, string> = { ...cfg.vars, ...run?.vars };
  const rules = checkBranch(ctx, cfg, change.branch, vars);
  checkAutonomy(about.repo, run?.flow ?? "issue-gitflow", vars);
  const who = commitIdentity(ctx.config(), user.id);
  if (!who) throw no("there is no name and e-mail address to commit as; set them in Settings");
  let access;
  let prepared: PreparedChange;
  try {
    access = await changeAccess(ctx.config(), about.repo, cfg.repoId === undefined ? undefined : cfg.ownerId);
    prepared = await prepareChange({ access, branch: change.branch, argv: change.argv });
  } catch (e) {
    access?.dispose();
    if (e instanceof RepoChangeError) throw no(`The change cannot be made: ${e.message}.`);
    throw e;
  }
  const dispose = () => {
    prepared.dispose();
    access.dispose();
  };
  if (prepared.defaultBranch === change.branch && change.branch !== rules.develop) {
    dispose();
    throw no(`The Foundry does not do this: \`${change.branch}\` is the default branch of the repository.`);
  }
  const message = [`Repository change for #${about.issue}`, "", "A one-off change the story asked its owner for, approved in Spaghetti Code Foundry.", "", ...change.lines.map((l) => `$ ${l}`)].join("\n");
  const files = prepared.files.map((f) => `${f.status} ${f.path}`);
  const shown = createHash("sha256")
    .update(JSON.stringify([about.repo, about.issue, change.branch, question.digest, change.lines, prepared.files.map((f) => [f.status, f.path, f.mode, f.oid]), message]))
    .digest("hex");
  return { view: { repo: about.repo, branch: change.branch, commands: change.lines, files, message, shown }, question: question.digest, change, ...(runId ? { runId } : {}), who, prepared, dispose };
}

/** What the change would do. Nothing leaves the computer. */
export async function viewChange(r: ChangeRequest): Promise<ChangeView> {
  const p = await plan(r);
  p.dispose();
  return p.view;
}

export interface ChangeOutcome {
  result: "done" | "partly" | "not-done" | "unconfirmed";
  words: string;
  recovery: string;
  branch: string;
  commit?: string;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Runs exactly the change that was shown. `approve` writes the approval to the audit log (false: nothing is pushed);
 * every refusal before the push is an `ActionRefused`.
 */
export async function runChange(r: ChangeRequest & { shown: string; approve: (view: ChangeView) => boolean }): Promise<ChangeOutcome> {
  const { ctx, about } = r;
  const { repo, issue } = about;
  const release = claimRetry(ctx, repo, issue);
  if (!release) throw no("this story is being changed right now — look again in a moment");
  try {
    const p = await plan(r);
    try {
      if (p.view.shown !== r.shown) throw stale();
      // again: the clone took a while
      const { user, cfg } = r.check();
      if (!mayPush(cfg, user)) throw no(NOT_YOURS, 403);
      fourEyes(ctx, user, cfg, issue);
      if ((await openQuestion(r, cfg)).digest !== p.question) throw stale();
      const run = p.runId ? ctx.scheduler.get(p.runId) : undefined;
      checkAutonomy(repo, run?.flow ?? "issue-gitflow", { ...cfg.vars, ...run?.vars });
      const name = signerOf(user.name);
      if (isBot({ body: name })) throw new ActionRefused("bad-request", 400, "the account name holds a Foundry marker");
      const { branch } = p.view;
      let sha: string;
      try {
        sha = await p.prepared.commit(p.view.message, p.who);
      } catch (e) {
        if (e instanceof RepoChangeError) throw no(`The change cannot be made: ${e.message}.`);
        throw e;
      }
      if (!r.approve(p.view)) throw new ActionRefused("error", 503, "the approval could not be written to the audit log, so nothing was pushed");
      const pushed = await p.prepared.push(sha);
      if (!pushed.ok) {
        return pushed.unknown
          ? { result: "unconfirmed", branch, commit: sha, words: clip(`The push to \`${branch}\` did not answer, so it is not sure whether commit ${sha.slice(0, 12)} arrived.`, 500), recovery: "Look at the branch in the repository before you try again." }
          : { result: "not-done", branch, words: clip(`The repository refused the push to \`${branch}\`, so nothing was changed. It said: ${pushed.refused}`, 500), recovery: "A ruleset or a branch protection may stop it, or the branch moved. Change that or run the commands yourself, then look at the change again." };
      }
      const answer = `Done. These commands ran and were pushed to \`${branch}\` as commit ${sha}:\n${p.view.commands.map((c) => `- \`${c}\``).join("\n")}`;
      const body = composeComment("answer", { name, answers: [{ n: p.change.n, text: answer }] });
      let answered = false;
      try {
        const done = await withGhEnv(r.session, () => retryWrites({ repo, issue, failed: labelNames(cfg).needsInfo, body, posted: false, timeoutMs: GH_TIMEOUT_MS }));
        answered = !done.labelError;
      } catch {
        ctx.diagLog?.("repository change: the answer could not be posted");
      }
      ctx.watchers.kickRepo(repo, KICK_MS);
      return answered
        ? { result: "done", branch, commit: sha, words: `Pushed to \`${branch}\` as commit ${sha.slice(0, 12)}. The question of ${repo}#${issue} is answered with it, so the story starts again.`, recovery: "To undo it, revert that commit in the repository." }
        : { result: "partly", branch, commit: sha, words: `Pushed to \`${branch}\` as commit ${sha.slice(0, 12)}, but the question of ${repo}#${issue} was not fully answered.`, recovery: "Open the story: say there that it is done, with that commit, and remove the label that says it needs more information." };
    } finally {
      p.dispose();
    }
  } finally {
    release();
  }
}

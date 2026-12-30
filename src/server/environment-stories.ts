import { setImmediate as yieldLoop } from "node:timers/promises";
import type { RepoRecord } from "../auth/repos.js";
import type { RunBrief, StepRecord } from "../engine/state.js";
import {
  checkBudget, developCommitOf, OUT_OF_TIME, sharedAncestryChecks, whereDeployed,
  type AncestryChecks, type CheckBudget, type DeployedWhere,
} from "../environments/deployed.js";
import type { PreviewView } from "../environments/preview-store.js";
import type { SmokeView } from "../environments/smoke-store.js";
import type { EnvironmentsAnswer, EnvironmentState } from "../environments/read.js";
import { runOrigin } from "../your-turn.js";
import { projectRun } from "./api-preview.js";
import { MAX_SAFE_RUNS } from "./api-safe-points.js";
import { HttpError } from "./http.js";
import { inWorkspaces } from "./workspace-scope.js";

/**
 * Where is the newest merged change of each story deployed (#1815)? `GET /api/repos/:id/environments?issues=1,2` joins the
 * environments of the repository with the commit of each story's newest merged run. One time limit covers the whole request:
 * the environments read, the wait for the run index, the scan and the checks. Reasons are fixed sentences: nothing from git,
 * GitHub or the query goes back.
 */

export const MAX_STORY_ISSUES = 50;
/** One time limit for a whole request. */
export const STORIES_MS = 20_000;
const BATCH = 50;
const ISSUE = /^[1-9]\d{0,8}$/;
const BAD_LIST = "issues: a comma-separated list of issue numbers";
const TOO_MANY = `issues: at most ${MAX_STORY_ISSUES} issue numbers`;
const LATE: unique symbol = Symbol("late");

export interface StoryDeployed {
  issue: number;
  commit: string | null;
  environments: DeployedWhere[];
  /** The preview of the story's branch (#1791), when the repository names a preview environment and one was started. */
  preview?: PreviewView;
  /** The check of that preview (#1934). */
  previewCheck?: SmokeView;
}

export type CheckOf = (githubEnvironment: string, commit: string) => SmokeView | undefined;

/** Adds `check` to each environment that is deployed (`deployed === true`); the others are left as they are. */
export function withChecks(list: DeployedWhere[], commit: string, checkOf?: CheckOf): DeployedWhere[] {
  if (!checkOf) return list;
  return list.map((e) => {
    if (e.deployed !== true) return e;
    const check = checkOf(e.github_environment, commit);
    return check ? { ...e, check } : e;
  });
}

export interface StoriesAnswer {
  stories: StoryDeployed[];
  /** False when the time limit ran out, or the scan stopped at MAX_SAFE_RUNS with runs unread: an older merged run may exist. */
  storiesComplete: boolean;
}

export interface StoryRunSource {
  whenIndexReady(): Promise<void>;
  briefs(): RunBrief[];
  slimOf(dirName: string): { history: Pick<StepRecord, "id" | "ok" | "output">[] } | undefined;
}

/** The numbers of `?issues=`, in request order without duplicates; undefined when there is no `issues` value. Throws 400. */
export function issuesParam(q: URLSearchParams): number[] | undefined {
  const values = q.getAll("issues");
  if (values.length === 0) return undefined;
  const tokens = values.join(",").split(",");
  // the limit counts what was sent, before duplicates are dropped
  if (tokens.length > MAX_STORY_ISSUES) throw new HttpError(400, tokens.every((t) => ISSUE.test(t)) ? TOO_MANY : BAD_LIST);
  const out: number[] = [];
  for (const t of tokens) {
    if (!ISSUE.test(t)) throw new HttpError(400, BAD_LIST);
    const n = Number.parseInt(t, 10);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/** The value of `p`, or LATE when the request's time limit ends first. Never rejects through the limit. */
async function within<T>(p: Promise<T>, budget: CheckBudget): Promise<T | typeof LATE> {
  return Promise.race<T | typeof LATE>([p, budget.late.then((): typeof LATE => LATE)]);
}

const timeOf = (b: RunBrief): number => Date.parse(b.finishedAt ?? b.startedAt) || 0;

/** The newest merged commit of each requested issue. `complete` is false when the limit or the cap stopped the scan first. */
async function scan(
  o: {
    runs: StoryRunSource;
    rec: Pick<RepoRecord, "id" | "url" | "method">;
    workspaces: ReadonlySet<string> | undefined;
    issues: readonly number[];
  },
  budget: CheckBudget,
): Promise<{ commits: Map<number, string>; complete: boolean }> {
  if ((await within(o.runs.whenIndexReady(), budget)) === LATE) return { commits: new Map(), complete: false };
  const wanted = new Set(o.issues.map(String));
  const briefs = o.runs.briefs().filter((b) =>
    b.status === "succeeded" && !b.localTest && b.githubRepo !== undefined && projectRun(o.rec, { vars: { github_repo: b.githubRepo } })
    && !["eval", "refinement"].includes(runOrigin(b.source)) && inWorkspaces(o.workspaces, b.workspace)
    && b.issue !== undefined && ISSUE.test(b.issue) && wanted.has(b.issue))
    .sort((a, b) => timeOf(b) - timeOf(a) || (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0));
  const commits = new Map<number, string>();
  let cut = false;
  let i = 0;
  for (; i < briefs.length && i < MAX_SAFE_RUNS && commits.size < wanted.size; i++) {
    if (budget.passed()) {
      cut = true;
      break;
    }
    if (i > 0 && i % BATCH === 0) await yieldLoop();
    const b = briefs[i]!;
    const n = Number.parseInt(b.issue!, 10);
    if (commits.has(n)) continue;
    let run: ReturnType<StoryRunSource["slimOf"]>;
    try {
      run = o.runs.slimOf(b.dirName);
    } catch {
      run = undefined;
    }
    const commit = run ? developCommitOf(run) : undefined;
    if (commit) commits.set(n, commit);
  }
  return { commits, complete: commits.size >= wanted.size || (i >= briefs.length && !cut) };
}

/** The answer when the read did not finish in time: every environment is unknown, with the time limit's reason. */
const lateRead = (list: EnvironmentsAnswer["list"]): EnvironmentsAnswer => ({
  environments: list.map((e): EnvironmentState => ({ name: e.name, github_environment: e.github_environment, production: e.production === true, deployed: { state: "unknown", reason: OUT_OF_TIME } })),
  list,
});

export async function storyEnvironments(o: {
  runs: StoryRunSource;
  rec: Pick<RepoRecord, "id" | "url" | "method">;
  workspaces: ReadonlySet<string> | undefined;
  issues: readonly number[];
  /** Reads the environments (the route's `repoEnvironments`). */
  read: () => Promise<EnvironmentsAnswer>;
  /** The environments of the record, named in the answer when the read does not finish in time. */
  list: EnvironmentsAnswer["list"];
  gitDir: () => string | undefined;
  checker?: Pick<AncestryChecks, "check">;
  budgetMs?: number;
  /** The preview of an issue (#1791); never throws. Applied to every story, with or without a commit. */
  previewOf?: (issue: number) => PreviewView | undefined;
  /** The check of a deployed environment for a commit (#1934); never throws. Asked only for `deployed: true`. */
  checkOf?: CheckOf;
  /** The check of a story's preview (#1934); never throws. Asked only for a story with a preview. */
  previewCheckOf?: (issue: number, preview: PreviewView) => SmokeView | undefined;
}):Promise<StoriesAnswer & { answer: EnvironmentsAnswer }> {
  const budget = checkBudget(o.budgetMs ?? STORIES_MS);
  try {
    const read = await within(o.read(), budget);
    const answer = read === LATE ? lateRead(o.list) : read;
    const { commits, complete } = await scan(o, budget);
    let asked = false;
    let dir: string | undefined;
    const gitDir = () => {
      if (!asked) {
        asked = true;
        dir = o.gitDir();
      }
      return dir;
    };
    const checker = o.checker ?? sharedAncestryChecks();
    const stories: StoryDeployed[] = [];
    for (const issue of o.issues) {
      const commit = commits.get(issue);
      const preview = o.previewOf?.(issue);
      const previewCheck = preview ? o.previewCheckOf?.(issue, preview) : undefined;
      const shown = { ...(preview ? { preview } : {}), ...(previewCheck ? { previewCheck } : {}) };
      if (!commit) {
        stories.push({ issue, commit: null, environments: [], ...shown });
        continue;
      }
      const r = await whereDeployed(commit, answer, gitDir, checker, budget);
      stories.push({ issue, commit, environments: withChecks(r.environments, commit, o.checkOf), ...shown });
    }
    return { stories, storiesComplete: complete && read !== LATE, answer };
  } finally {
    budget.stop();
  }
}

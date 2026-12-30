import { validGithubName } from "../auth/repo-url.js";
import { validBranchName } from "../auth/repo-settings.js";
import { gh, compareState } from "../github.js";

/**
 * The GitHub calls of a deploy (#1790), behind an interface. The token goes only into the environment of the one `gh` child
 * (like `copilotEnv`), never into `process.env`. What `gh` says is never passed on: an error is only sorted into a kind.
 */

export const DEPLOY_CALL_MS = 10_000;
const API_VERSION = "X-GitHub-Api-Version: 2022-11-28";
const MAX_URL = 500;
const WORKFLOW_RE = /^[A-Za-z0-9_][\w.-]*$/;
export const FIND_PAGE = 20;
/** How far before the start of a deploy a run may be created (the clock of GitHub against this server). */
export const FIND_SKEW_MS = 30_000;

/** The environment of a deploy call: the token as `GH_TOKEN`, and no other sign-in of this host. An `undefined` value removes a variable. */
export function deployEnv(token: string): NodeJS.ProcessEnv {
  return { GH_TOKEN: token, GITHUB_TOKEN: token, GH_ENTERPRISE_TOKEN: undefined, GITHUB_ENTERPRISE_TOKEN: undefined, GH_HOST: undefined };
}

/** What went wrong with a call: it did not answer in time, the answer is not clear (a 5xx, a lost connection), or GitHub refused. */
export class GitHubFailed extends Error {
  constructor(readonly kind: "timeout" | "unclear" | "failed") {
    super(kind);
  }
}

export interface DispatchBody {
  ref: string;
  inputs: { ref: string; environment: string };
  return_run_details: true;
}

export interface DeployGitHub {
  /** The commit a branch points at, or "gone" when the branch does not exist. */
  branchCommit(repo: string, branch: string): Promise<string | "gone">;
  /** Is the commit on the branch (`identical` or `behind`)? "gone" when GitHub does not know one of them. */
  contains(repo: string, branch: string, sha: string): Promise<boolean | "gone">;
  dispatch(repo: string, workflow: string, body: DispatchBody): Promise<{ runId?: number; url?: string }>;
  run(repo: string, runId: number): Promise<unknown>;
  /** The newest `FIND_PAGE` workflow_dispatch runs of a workflow on a branch */
  listRuns(repo: string, workflow: string, branch: string): Promise<unknown>;
}

export type DeployGitHubFactory = (token: string) => DeployGitHub;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function kindOf(e: unknown): "gone" | GitHubFailed["kind"] {
  if (isObject(e) && e.killed === true) return "timeout";
  const text = `${String((e as { stderr?: unknown }).stderr ?? "")} ${e instanceof Error ? e.message : ""}`;
  if (/HTTP 404|not found/i.test(text)) return "gone";
  if (/HTTP (?:5\d\d|499)|timeout|timed out|connection|ECONNRESET|EOF/i.test(text)) return "unclear";
  return "failed";
}

const refPath = (branch: string): string => branch.split("/").map(encodeURIComponent).join("/");

function checkNames(repo: string, branch?: string): void {
  if (!validGithubName(repo)) throw new GitHubFailed("failed");
  if (branch !== undefined && !validBranchName(branch)) throw new GitHubFailed("failed");
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GitHubFailed("unclear");
  }
}

/** The calls over `gh` for one token. */
export const ghDeployGitHub: DeployGitHubFactory = (token) => {
  const call = async (args: string[], input?: string): Promise<string> => {
    try {
      return await gh(args, deployEnv(token), DEPLOY_CALL_MS, input);
    } catch (e) {
      const kind = kindOf(e);
      throw new GitHubFailed(kind === "gone" ? "failed" : kind);
    }
  };
  const callOrGone = async (args: string[]): Promise<string | "gone"> => {
    try {
      return await gh(args, deployEnv(token), DEPLOY_CALL_MS);
    } catch (e) {
      const kind = kindOf(e);
      if (kind === "gone") return "gone";
      throw new GitHubFailed(kind);
    }
  };
  return {
    async branchCommit(repo, branch) {
      checkNames(repo, branch);
      const out = await callOrGone(["api", `repos/${repo}/git/ref/heads/${refPath(branch)}`, "--method", "GET"]);
      if (out === "gone") return "gone";
      const json = parse(out);
      const sha = isObject(json) && isObject(json.object) ? json.object.sha : undefined;
      if (typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha)) throw new GitHubFailed("unclear");
      return sha.toLowerCase();
    },
    async contains(repo, branch, sha) {
      checkNames(repo, branch);
      if (!/^[0-9a-f]{40}$/i.test(sha)) throw new GitHubFailed("failed");
      const out = await callOrGone(["api", `repos/${repo}/compare/${refPath(branch)}...${sha}?per_page=1`, "--method", "GET"]);
      if (out === "gone") return "gone";
      const state = compareState(parse(out));
      if (state === "unknown") throw new GitHubFailed("unclear");
      return state === "merged";
    },
    async dispatch(repo, workflow, body) {
      checkNames(repo, body.ref);
      if (!WORKFLOW_RE.test(workflow) || workflow.length > 100) throw new GitHubFailed("failed");
      const out = (await call(["api", `repos/${repo}/actions/workflows/${workflow}/dispatches`, "-X", "POST", "-H", API_VERSION, "--input", "-"], JSON.stringify(body))).trim();
      if (out === "") return {};
      return dispatchAnswer(parse(out), repo) ?? {};
    },
    async run(repo, runId) {
      checkNames(repo);
      if (!Number.isSafeInteger(runId) || runId < 1) throw new GitHubFailed("failed");
      return parse(await call(["api", `repos/${repo}/actions/runs/${runId}`, "--method", "GET"]));
    },
    async listRuns(repo, workflow, branch) {
      checkNames(repo, branch);
      if (!WORKFLOW_RE.test(workflow) || workflow.length > 100) throw new GitHubFailed("failed");
      const query = `event=workflow_dispatch&branch=${encodeURIComponent(branch)}&per_page=${FIND_PAGE}`;
      return parse(await call(["api", `repos/${repo}/actions/workflows/${workflow}/runs?${query}`, "--method", "GET"]));
    },
  };
};

export interface RunState {
  state: "queued" | "running" | "succeeded" | "failed";
  runId: number;
  /** Always a link to the run on github.com: the one GitHub gave when it is one, else the one built from the repository and the id. */
  url: string;
}

const runUrl = (repo: string, runId: number): string => `https://github.com/${repo}/actions/runs/${runId}`;

function goodUrl(v: unknown, repo: string, runId: number): string {
  const prefix = `https://github.com/${repo}/actions/runs/`;
  return typeof v === "string" && v.length <= MAX_URL && v.startsWith(prefix) && /^\d+$/.test(v.slice(prefix.length)) ? v : runUrl(repo, runId);
}

/** The state of a run answer. `undefined` when it does not look like that run. */
export function runState(json: unknown, o: { repo: string; runId: number }): RunState | undefined {
  if (!isObject(json)) return undefined;
  if (json.id !== undefined && json.id !== o.runId) return undefined;
  const { status, conclusion } = json;
  const url = goodUrl(json.html_url, o.repo, o.runId);
  if (status === "queued" || status === "waiting" || status === "pending" || status === "requested") return { state: "queued", runId: o.runId, url };
  if (status === "in_progress") return { state: "running", runId: o.runId, url };
  if (status === "completed") return { state: conclusion === "success" ? "succeeded" : "failed", runId: o.runId, url };
  return undefined;
}

/**
 * The run of a deploy whose dispatch gave no run id, from a listing of the workflow's runs. `taken` are the ids other environments hold;
 * `from` and `to` (ms) bound `created_at`. One candidate gives its state, none `undefined`, several (or a full page that may hide older
 * ones) "many".
 */
export function pickRun(
  json: unknown,
  o: { repo: string; branch: string; from: number; to: number; taken: ReadonlySet<number>; head: string | undefined },
): RunState | "many" | undefined {
  if (!isObject(json) || !Array.isArray(json.workflow_runs)) return undefined;
  const runs: unknown[] = json.workflow_runs;
  const last = runs[runs.length - 1];
  if (runs.length >= FIND_PAGE && !(isObject(last) && typeof last.created_at === "string" && Date.parse(last.created_at) < o.from)) return "many";
  const found: Array<Record<string, unknown> & { id: number }> = [];
  for (const r of runs) {
    if (!isObject(r) || r.event !== "workflow_dispatch" || r.head_branch !== o.branch) continue;
    // a branch deploy is the run at the commit it resolved (`head`); a run of the same branch at another commit is not this deploy
    if (o.head !== undefined && r.head_sha !== o.head) continue;
    const id = r.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || o.taken.has(id)) continue;
    const at = typeof r.created_at === "string" ? Date.parse(r.created_at) : Number.NaN;
    if (!Number.isFinite(at) || at < o.from || at > o.to) continue;
    found.push({ ...r, id });
  }
  const one = found[0];
  if (found.length > 1) return "many";
  return one ? runState(one, { repo: o.repo, runId: one.id }) : undefined;
}

/** The run id and link of a dispatch answer (`return_run_details`). `undefined` when it has no run id. */
export function dispatchAnswer(json: unknown, repo: string): { runId: number; url: string } | undefined {
  if (!isObject(json)) return undefined;
  const id = json.workflow_run_id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return undefined;
  return { runId: id, url: goodUrl(json.html_url, repo, id) };
}

// ---- the artifacts of a run (#1933) ----

export interface RunArtifact {
  id: number;
  name: string;
  bytes: number;
  url: string;
}

export const MAX_RUN_ARTIFACTS = 20;
const ARTIFACT_NAME_RE = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;

/** The artifacts of a run (the first page of 100), as GitHub answers them. The token goes only into this one `gh` child. */
export async function ghRunArtifacts(token: string, repo: string, runId: number): Promise<unknown> {
  checkNames(repo);
  if (!Number.isSafeInteger(runId) || runId < 1) throw new GitHubFailed("failed");
  let out: string;
  try {
    out = await gh(["api", `repos/${repo}/actions/runs/${runId}/artifacts?per_page=100`, "--method", "GET"], deployEnv(token), DEPLOY_CALL_MS);
  } catch (e) {
    const kind = kindOf(e);
    throw new GitHubFailed(kind === "gone" ? "failed" : kind);
  }
  return parse(out);
}

/**
 * Up to 20 artifacts of an answer: expired ones are skipped, a name that is not printable text becomes `(unnamed)`, and the link is
 * always built from the repository, the run and the artifact, never copied. `left` is how many GitHub reports beyond those shown.
 * `undefined` when the answer has no `artifacts` list.
 */
export function artifactList(json: unknown, o: { repo: string; runId: number }): { artifacts: RunArtifact[]; left: number } | undefined {
  if (!isObject(json) || !Array.isArray(json.artifacts)) return undefined;
  const list: unknown[] = json.artifacts;
  const artifacts: RunArtifact[] = [];
  for (const a of list) {
    if (artifacts.length >= MAX_RUN_ARTIFACTS) break;
    if (!isObject(a) || a.expired === true) continue;
    const id = a.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) continue;
    const name = typeof a.name === "string" && a.name.length >= 1 && a.name.length <= 200 && ARTIFACT_NAME_RE.test(a.name) ? a.name : "(unnamed)";
    const size = a.size_in_bytes;
    const bytes = typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : 0;
    artifacts.push({ id, name, bytes, url: `https://github.com/${o.repo}/actions/runs/${o.runId}/artifacts/${id}` });
  }
  const total = typeof json.total_count === "number" && Number.isSafeInteger(json.total_count) ? json.total_count : list.length;
  return { artifacts, left: Math.max(0, total - artifacts.length) };
}

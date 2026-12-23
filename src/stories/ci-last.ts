// The newest completed GitHub Actions run of every workflow on one branch. Pure and dependency-free: tools/story loads it
// through github-store.ts, also in a container that has no node_modules.
export interface CiRunFact { workflow: string; conclusion: string; sha: string; url?: string; at: string }
export interface CiLast {
  /** `red`: a newest run failed. `none`: no completed run (no CI). */
  state: "green" | "red" | "none";
  /** The newest completed run of each workflow. */
  runs: CiRunFact[];
  /** GitHub has more completed runs than were read, so a workflow may be missing. */
  partial?: true;
}

export const CI_RED = ["failure", "timed_out", "startup_failure"];
const RUN_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+/;
const PR_EVENT_PREFIX = "pull_request";
const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);

/** What the runs list of the GitHub API says, reduced to the newest completed run per workflow. Runs of `pull_request*` events are skipped. Throws on an answer that is not a runs list. */
export function lastCiOf(raw: unknown): CiLast {
  const list = (raw as { workflow_runs?: unknown } | null)?.workflow_runs;
  if (!Array.isArray(list)) throw new Error("GitHub gave an answer that is not a list of workflow runs");
  const newest = new Map<string, CiRunFact & { t: number }>();
  for (const r of list as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || r.status !== "completed" || typeof r.conclusion !== "string") continue;
    // A run a pull request started checks the pull request, not the branch.
    if (typeof r.event === "string" && r.event.startsWith(PR_EVENT_PREFIX)) continue;
    const t = typeof r.created_at === "string" ? Date.parse(r.created_at) : Number.NaN;
    const sha = typeof r.head_sha === "string" ? r.head_sha.toLowerCase() : "";
    if (Number.isNaN(t) || !/^[0-9a-f]{40}$/.test(sha)) continue;
    const name = clean(typeof r.name === "string" && r.name ? r.name : "workflow");
    const key = String(typeof r.workflow_id === "number" ? r.workflow_id : name);
    const have = newest.get(key);
    if (have && have.t >= t) continue;
    const url = typeof r.html_url === "string" && RUN_URL.test(r.html_url) ? r.html_url.split(/[\s?#]/)[0] : undefined;
    newest.set(key, { workflow: name, conclusion: clean(r.conclusion), sha, ...(url ? { url } : {}), at: new Date(t).toISOString(), t });
  }
  const runs = [...newest.values()].map(({ t: _t, ...r }) => r);
  const total = (raw as { total_count?: unknown }).total_count;
  const partial = typeof total === "number" && total > list.length;
  return { state: !runs.length ? "none" : runs.some((r) => CI_RED.includes(r.conclusion)) ? "red" : "green", runs, ...(partial ? { partial: true as const } : {}) };
}

/** The id of the first run of a GitHub runs list (the newest failed run of a branch). undefined for an empty list. Throws on any other answer. */
export function failedRunId(text: string): number | undefined {
  const bad = new Error("the CI answer could not be read");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw bad;
  }
  const runs = (data as { workflow_runs?: unknown } | null)?.workflow_runs;
  if (!Array.isArray(runs)) throw bad;
  if (runs.length === 0) return undefined;
  const id = (runs[0] as { id?: unknown } | null)?.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw bad;
  return id;
}

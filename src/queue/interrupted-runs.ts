import type { RunSummary } from "../engine/state.js";
import { WORK_SOURCE_NAME_RE } from "../work-sources/contract.js";
import { LINEAR_TRACKER, trackerLockKey } from "./jira-replies.js";
import { releaseBuildLock } from "./release-trigger.js";
import { workLockKey } from "./work-source-watch.js";

/**
 * The lock key a watcher queued this run with, for the runs the watcher resumes itself after an interruption.
 * Undefined: not a run of this watcher, or an issue run (the check of the issue labels resumes those).
 */
export function interruptedLockKey(watcherId: string, repo: string, run: Pick<RunSummary, "source" | "vars">): string | undefined {
  const prefix = `watcher ${watcherId} `;
  if (!run.source?.startsWith(prefix)) return undefined;
  const vars = run.vars ?? {};
  switch (run.source.slice(prefix.length).split(" ")[0]) {
    case "schedule": return `${repo}#chore:${watcherId}`;
    case "precheck": return `${repo}#precheck:${watcherId}`;
    case "ci": return vars.ci_workflow ? `${repo}#ci:${vars.ci_workflow}` : undefined;
    case "pr-fix": return vars.pr ? `${repo}#${vars.pr}` : undefined;
    case "pr": return vars.pr ? `${repo}#${vars.pr}` : undefined;
    case "release-build": return vars.ref ? releaseBuildLock(repo, vars.ref) : undefined;
    case "jira": return /^\d+$/.test(vars.jira_issue ?? "") ? `${repo}#jira:${vars.jira_issue}` : undefined;
    case "linear": return /^\d+$/.test(vars.linear_issue ?? "") ? trackerLockKey(LINEAR_TRACKER, repo, Number.parseInt(vars.linear_issue ?? "", 10)) : undefined;
    case "work": {
      const name = vars.work_source ?? "";
      const item = vars.work_item ?? "";
      return WORK_SOURCE_NAME_RE.test(name) && /^[1-9]\d*$/.test(item) ? workLockKey(repo, name, Number.parseInt(item, 10)) : undefined;
    }
    default: return undefined;
  }
}

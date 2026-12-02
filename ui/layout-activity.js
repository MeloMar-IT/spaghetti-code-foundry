// One row per repository, for the layouts' tables.
import { timeAgo } from "./dom.js";
import { sameRepo } from "./filters.js";

const STATE_WORDS = { queued: "Waiting in the queue", running: "Running", waiting: "Waiting for approval", succeeded: "Succeeded", failed: "Failed", stopped: "Stopped", cancelled: "Cancelled" };

/** One row per repository with its newest run. State and time come from that run; nothing is guessed. */
export function repoActivity(repos, runs, ago = timeAgo) {
  const all = Array.isArray(runs) ? runs : [];
  return (Array.isArray(repos) ? repos : []).map((repo) => {
    const names = [repo.github, repo.localName].filter(Boolean);
    const mine = all.filter((r) => String(r.vars?.repo_id ?? "") === String(repo.id) || names.some((n) => sameRepo(r.vars?.github_repo, n)));
    const last = mine.reduce((a, b) => (!a || String(b.startedAt ?? "") > String(a.startedAt ?? "") ? b : a), null);
    return {
      name: repo.github ?? repo.localName ?? repo.url,
      state: last ? STATE_WORDS[last.status] ?? last.status : "No runs yet",
      lastRun: last?.startedAt ? ago(last.startedAt) : "—",
      owner: repo.account?.name ?? "Unknown account",
    };
  });
}

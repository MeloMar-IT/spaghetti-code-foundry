// The GitLab code platform (REST API v4): repo = project path, change id = merge request iid, checks = pipeline jobs,
// reviews = approvals, comments = merge request notes.

import { badAnswer, clean, isoDate, projectPath, validProject } from "./gitlab-client.js";

const MAX_JOBS = 500;
const MAX_APPROVALS = 1000;
const MR_STATES = ["opened", "closed", "locked", "merged"];
const SHA = /^[0-9a-f]{7,64}$/;
const HEAD_SHA = /^[0-9a-f]{40,64}$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const safeId = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

function httpUrl(v) {
  if (typeof v !== "string" || v.length > 2000) return undefined;
  try {
    const u = new URL(v);
    return (u.protocol === "https:" || u.protocol === "http:") && !/\s/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The check state of a GitLab job. An unknown state is pending, never success. */
export function jobState(job) {
  const allowed = job.allow_failure === true;
  switch (job.status) {
    case "success":
      return "success";
    case "failed":
      return allowed ? "neutral" : "failure";
    case "canceled":
    case "canceling":
      return "cancelled";
    case "skipped":
      return "skipped";
    case "manual":
      return allowed ? "skipped" : "pending";
    default:
      return "pending";
  }
}

/** `client`: from createGitlabClient. Returns the six functions of the code platform contract, named "gitlab". */
export function createGitlabPlatform(client) {
  const repoPath = (repo) => {
    if (!validProject(repo)) throw new Error("the repository is not a GitLab project path");
    return projectPath(repo);
  };
  const mrPath = (repo, id) => {
    if (!safeId(id)) throw new Error("the change id is not valid");
    return `${repoPath(repo)}/merge_requests/${id}`;
  };

  async function openChange(change, signal) {
    const api = client.begin(signal);
    const r = await api.write("POST", `${repoPath(change.repo)}/merge_requests`, {
      source_branch: change.head,
      target_branch: change.base,
      title: change.draft ? `Draft: ${change.title}` : change.title,
      description: change.body,
    });
    const url = httpUrl(r?.web_url);
    if (!safeId(r?.iid) || !url) throw badAnswer();
    return { id: r.iid, url };
  }

  async function updateChange(repo, id, edit, signal) {
    const body = {};
    if (edit.title !== undefined) body.title = edit.title;
    if (edit.body !== undefined) body.description = edit.body;
    if (edit.base !== undefined) body.target_branch = edit.base;
    if (edit.state !== undefined) body.state_event = edit.state === "closed" ? "close" : "reopen";
    await client.begin(signal).write("PUT", mrPath(repo, id), body);
  }

  async function mergeChange(repo, id, options, signal) {
    // GitLab rebases asynchronously, so the result could not be told
    if (options.method === "rebase") throw new Error("GitLab does not support the rebase merge method here");
    const api = client.begin(signal);
    const mr = await api.read(mrPath(repo, id));
    if (!mr || typeof mr !== "object" || !MR_STATES.includes(mr.state) || typeof mr.sha !== "string" || !HEAD_SHA.test(mr.sha)) throw badAnswer();
    if (mr.state !== "opened") return { merged: false };
    if (options.expectedHead !== undefined && !mr.sha.startsWith(options.expectedHead)) return { merged: false };
    let done;
    try {
      done = await api.write("PUT", `${mrPath(repo, id)}/merge`, { squash: options.method === "squash", sha: mr.sha });
    } catch (e) {
      // not mergeable (405, 406), the head moved (409) or the request cannot be done (422): the platform did not merge
      if ([405, 406, 409, 422].includes(e?.status)) return { merged: false };
      throw e;
    }
    if (!done || typeof done !== "object" || !MR_STATES.includes(done.state)) throw badAnswer();
    if (done.state !== "merged") return { merged: false };
    const sha = [done.merge_commit_sha, done.squash_commit_sha, done.sha].find((s) => typeof s === "string" && SHA.test(s));
    return sha ? { merged: true, sha } : { merged: true };
  }

  async function checks(repo, ref, signal) {
    const api = client.begin(signal);
    const key = FULL_SHA.test(ref) ? "sha" : "ref";
    const found = await api.read(`${repoPath(repo)}/pipelines?${key}=${encodeURIComponent(ref)}&order_by=id&sort=desc&per_page=1`);
    if (!Array.isArray(found)) throw badAnswer();
    if (found.length === 0) return [];
    if (!safeId(found[0]?.id)) throw badAnswer();
    const { list } = await api.pages(`${repoPath(repo)}/pipelines/${found[0].id}/jobs`, MAX_JOBS + 1);
    if (list.length > MAX_JOBS) throw new Error("GitLab has too many jobs in the pipeline");
    return list.map((job) => {
      if (!job || typeof job !== "object" || typeof job.name !== "string" || typeof job.status !== "string") throw badAnswer();
      const url = httpUrl(job.web_url);
      return { name: clean(job.name, 200) || "job", state: jobState(job), ...(url ? { url } : {}) };
    });
  }

  async function reviews(repo, id, signal) {
    const got = await client.begin(signal).read(`${mrPath(repo, id)}/approvals`);
    if (!Array.isArray(got?.approved_by)) throw badAnswer();
    const seen = new Set();
    const out = [];
    for (const a of got.approved_by) {
      const u = a?.user;
      if (!u || typeof u !== "object" || !safeId(u.id)) throw badAnswer();
      if (seen.has(u.id)) continue;
      seen.add(u.id);
      const when = isoDate(a.approved_at);
      out.push({ id: `approval-${u.id}`, author: clean(u.username, 100) || clean(u.name, 100) || "unknown", state: "approved", body: "", ...(when ? { submittedAt: when } : {}) });
    }
    return out.slice(0, MAX_APPROVALS);
  }

  async function comment(repo, id, body, signal) {
    const r = await client.begin(signal).write("POST", `${mrPath(repo, id)}/notes`, { body });
    if (!safeId(r?.id)) throw badAnswer();
    return { id: String(r.id) };
  }

  return { name: "gitlab", openChange, updateChange, mergeChange, checks, reviews, comment };
}

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { reviewRulesPath } from "../src/auth/review-rules.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// test-budget: every case runs the whole flow (a real clone and fake agents, about 3-4 s each), so the file is over 20 s by design.
// The pr-review flow end to end, with the fake claude and the fake gh. One fake GitHub and one pull request serve the four cases;
// each case resets the reviews and what it reads. The decisions of single steps are in pr-review-steps.test.ts.
const STEPS = ["read_pr", "clone", "review", "check_review", "verify", "check_verify", "post_review"];
const TITLE = "Secret pull request title";
const AGENT_ENV = ["FAKE_PR_REVIEW", "FAKE_PR_VERIFY", "FAKE_PR_VERIFY_FIX", "FAKE_PR_REVIEW_CAPTURE", "FAKE_GH_FAIL_API"];

let gh: ReturnType<typeof fakeGithub>;
let head = "";
let base = 0;

beforeAll(() => {
  gh = fakeGithub();
  head = openPr();
});
afterAll(() => gh.restore());
beforeEach(() => {
  for (const k of AGENT_ENV) delete process.env[k];
  gh.setPrReviews([]);
  base = gh.postedReviews().length;
});

const run = () =>
  runFlow(loadFlow("pr-review", gh.tmp).flow, { runsDir: join(gh.tmp, "runs"), claudeBin, task: "", repo: gh.tmp, vars: { github_repo: "acme/app", pr: "7" } });
const ids = (s: { history: { id: string }[] }) => s.history.map((h) => h.id);
/** The reviews posted by the case that is running. */
const posted = () => gh.postedReviews().slice(base);

/** A pull request on the fake remote: refs/pull/7/head is main plus one new file, and the fake gh knows it. */
function openPr(): string {
  const work = mkdtempSync(join(gh.tmp, "w-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: work, stdio: "pipe", encoding: "utf8" });
  git("clone", "-q", gh.remote, ".");
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "src", "app.js"), "const a = 1;\nconst b = a / 0;\nexport { b };\n");
  git("add", ".");
  git("commit", "-qm", "add app");
  git("push", "-q", "-f", "origin", "HEAD:refs/pull/7/head");
  const sha = git("rev-parse", "HEAD").trim();
  gh.setPrView({ number: 7, state: "OPEN", title: TITLE, body: "Please review", baseRefName: "main", headRefOid: sha });
  return sha;
}
const finding = (id: string, o: Record<string, unknown> = {}) => ({ id, category: "correctness", severity: "high", title: `Finding ${id}`, detail: "d", refs: ["src/app.js:2"], ...o });

describe("pr-review flow", { timeout: 60_000 }, () => {
  it("posts one review: a line comment for a finding on an added line, the rest in the text, nothing for a dropped finding", async () => {
    process.env.FAKE_PR_REVIEW = JSON.stringify({ findings: [finding("F1"), finding("F2", { refs: ["README.md:1"], title: "Off the diff" }), finding("F3", { title: "Dropped finding" })] });
    process.env.FAKE_PR_VERIFY = JSON.stringify({ confirmed: [{ finding: "F1", reason: "r" }, { finding: "F2", reason: "r" }], dropped: [{ finding: "F3", reason: "r" }] });
    process.env.FAKE_PR_REVIEW_CAPTURE = join(gh.tmp, "prompt.txt");
    const before = gh.remoteGit("for-each-ref");
    const logBefore = gh.ghLog().length;
    const s = await run();
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(STEPS);
    const [one, ...more] = posted();
    expect(more).toEqual([]);
    expect(one!.commit_id).toBe(head);
    expect(one!.comments).toEqual([{ path: "src/app.js", line: 2, side: "RIGHT", body: "**high** Finding F1\n\nd\n\n<!-- claude-factory pr-review kind=correctness -->" }]);
    expect(one!.body).toContain("Off the diff");
    expect(one!.body).not.toContain("Dropped finding");
    expect(one!.body).toContain(`pr-review head=${head} -->`);
    // no way back to the remote, and the remote did not change
    expect(execFileSync("git", ["-C", join(s.workdir!, "repo"), "remote"], { encoding: "utf8" }).trim()).toBe("");
    expect(gh.remoteGit("for-each-ref")).toBe(before);
    // the agent has no token and never sees the text of the pull request
    const prompt = readFileSync(process.env.FAKE_PR_REVIEW_CAPTURE, "utf8");
    expect(prompt).toContain("gh_token=none");
    expect(prompt).not.toContain(TITLE);
    expect(readFileSync(join(s.workdir!, "pr.md"), "utf8")).toContain(TITLE);
    // the only write to GitHub in this run is the review
    // (the paginated GraphQL read of the review threads has "comments" in its query: it is a read)
    const writes = gh.ghLog().slice(logBefore).split("\n").filter((l) => l.startsWith("gh ") && !l.includes("--paginate") && /-X POST|comment|create|edit|merge|close/.test(l));
    expect(writes).toEqual(["gh api -X POST repos/acme/app/pulls/7/reviews --input -"]);
  });

  it("posts one short review that says there is no confirmed finding", async () => {
    const s = await run();
    expect(s.status).toBe("succeeded");
    expect(posted()).toHaveLength(1);
    expect(posted()[0]!.body).toContain("no confirmed findings");
    expect(posted()[0]!.comments).toEqual([]);
  });

  it("ends at read_pr for a head that has a review already, and posts nothing more", async () => {
    expect((await run()).status).toBe("succeeded");
    expect(posted()).toHaveLength(1);
    const again = await run();
    expect(again.status).toBe("succeeded");
    expect(ids(again)).toEqual(["read_pr"]);
    expect(posted()).toHaveLength(1);
    expect(existsSync(join(again.workdir!, "repo"))).toBe(false);
  });

  it("stops at the clone step when a review rule cannot be read, and a resume of the same run after the repair clones again (#1733, #1894)", async () => {
    try {
      writeFileSync(reviewRulesPath(), "{ not json");
      const failed = await run();
      expect(failed.status).toBe("failed");
      // the failing clone step leads to status_error (the commit status), which ends the run as failed; nothing is reviewed or posted
      expect(ids(failed)).toEqual(["read_pr", "clone", "status_error"]);
      expect(posted()).toHaveLength(0);
      expect(existsSync(join(failed.workdir!, "rules.md"))).toBe(false);
      const workdir = failed.workdir;
      if (!workdir) throw new Error("the failed run has no workdir");
      // the checkout the failed try left behind is what used to block a retry
      expect(existsSync(join(workdir, "repo", ".git"))).toBe(true);
      writeFileSync(join(workdir, "repo", "leftover.txt"), "stray");
      writeFileSync(reviewRulesPath(), JSON.stringify({ version: 1, repos: {} }));
      const again = await resumeRun({ runId: failed.runId, runsDir: join(gh.tmp, "runs"), claudeBin, from: "clone" });
      expect(again.status).toBe("succeeded");
      expect(again.runId).toBe(failed.runId);
      expect(existsSync(join(workdir, "repo", "leftover.txt"))).toBe(false);
      expect(execFileSync("git", ["-C", join(workdir, "repo"), "remote"], { encoding: "utf8" }).trim()).toBe("");
      expect(readFileSync(join(workdir, "rules.md"), "utf8")).toContain("# Review rules");
      expect(posted()).toHaveLength(1);
    } finally {
      rmSync(reviewRulesPath(), { force: true });
    }
  });

  it("sends a wrong verify answer back to the verify agent once, then posts", async () => {
    process.env.FAKE_PR_REVIEW = JSON.stringify({ findings: [finding("F1")] });
    process.env.FAKE_PR_VERIFY = JSON.stringify({ confirmed: [], dropped: [] });
    process.env.FAKE_PR_VERIFY_FIX = JSON.stringify({ confirmed: [{ finding: "F1", reason: "r" }], dropped: [] });
    const s = await run();
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual([...STEPS.slice(0, 6), "fix_verify", "check_verify", "post_review"]);
    expect(posted()).toHaveLength(1);
    expect(posted()[0]!.comments).toHaveLength(1);
  });
});

describe("pr-review flow with the merge check on", { timeout: 60_000 }, () => {
  const runOn = () =>
    runFlow(loadFlow("pr-review", gh.tmp).flow, { runsDir: join(gh.tmp, "runs"), claudeBin, task: "", repo: gh.tmp, vars: { github_repo: "acme/app", pr: "7", review_status: "high" } });
  const statuses = (from: number) => gh.commitStatuses().slice(from);

  it("sets pending, then failure for a confirmed high finding, with the review as the link", async () => {
    process.env.FAKE_PR_REVIEW = JSON.stringify({ findings: [finding("F1")] });
    process.env.FAKE_PR_VERIFY = JSON.stringify({ confirmed: [{ finding: "F1", reason: "r" }], dropped: [] });
    const from = gh.commitStatuses().length;
    const s = await runOn();
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(STEPS);
    expect(statuses(from).map((x) => [x.sha, x.state])).toEqual([[head, "pending"], [head, "failure"]]);
    expect(statuses(from)[1]!.target_url).toMatch(/^https:\/\//);
    expect(posted()).toHaveLength(1);
  });

  it("sets pending, then error when a step fails, and the run ends failed", async () => {
    process.env.FAKE_PR_REVIEW = "this is not json";
    const from = gh.commitStatuses().length;
    const s = await runOn();
    expect(s.status).toBe("failed");
    expect(ids(s)).toContain("status_error");
    expect(statuses(from).map((x) => x.state)).toEqual(["pending", "error"]);
    expect(posted()).toHaveLength(0);
  });

  it("ends at error, not at the step limit, when the verify answer stays wrong", async () => {
    process.env.FAKE_PR_REVIEW = JSON.stringify({ findings: [finding("F1")] });
    process.env.FAKE_PR_VERIFY = JSON.stringify({ confirmed: [], dropped: [] });
    process.env.FAKE_PR_VERIFY_FIX = JSON.stringify({ confirmed: [], dropped: [] });
    const from = gh.commitStatuses().length;
    const s = await runOn();
    expect(s.status).toBe("failed");
    expect(ids(s).filter((x) => x === "fix_verify")).toHaveLength(2);
    expect(ids(s).at(-1)).toBe("status_error");
    expect(statuses(from).map((x) => x.state)).toEqual(["pending", "error"]);
    expect(posted()).toHaveLength(0);
  });
});

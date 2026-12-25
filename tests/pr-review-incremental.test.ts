import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import { reviewMarker } from "../src/review/pull-request.js";
import { claudeBin, fakeGithub, fakeThread } from "./helpers/fake-github.js";

// The pr-review flow end to end for a second head: the review since the last reviewed commit, the resolving of fixed comments of the
// Foundry, and the full review after a force push. The fake claude and the fake gh stand in for the services; the decisions of single
// steps are in pr-review-steps.test.ts. One fake GitHub serves the file; each case makes its own pull request.
const AGENT_ENV = ["FAKE_PR_REVIEW", "FAKE_PR_VERIFY", "FAKE_PR_VERIFY_FIX", "FAKE_GH_FAIL_API"];
const APP = "const a = 1;\nconst b = a / 0;\nexport { b };\n";

let gh: ReturnType<typeof fakeGithub>;
let base = 0;

beforeAll(() => {
  gh = fakeGithub();
});
afterAll(() => gh.restore());
beforeEach(() => {
  for (const k of AGENT_ENV) delete process.env[k];
  gh.setPrReviews([]);
  gh.setPrThreads([]);
  base = gh.postedReviews().length;
});

const run = () => runFlow(loadFlow("pr-review", gh.tmp).flow, { runsDir: join(gh.tmp, "runs"), claudeBin, task: "", repo: gh.tmp, vars: { github_repo: "acme/app", pr: "7" } });
const posted = () => gh.postedReviews().slice(base);
const finding = (id: string, ref: string) => ({ id, category: "correctness", severity: "high", title: `Finding ${id}`, detail: "d", refs: [ref] });

/** A pull request on the fake remote: refs/pull/7/head is main plus src/app.js. `push` adds a commit (or replaces the history) and moves the pull request. */
function openPr() {
  const work = mkdtempSync(join(gh.tmp, "w-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: work, stdio: "pipe", encoding: "utf8" });
  git("clone", "-q", gh.remote, ".");
  mkdirSync(join(work, "src"), { recursive: true });
  const setView = (sha: string) => gh.setPrView({ number: 7, state: "OPEN", title: "Add app", body: "Please review", baseRefName: "main", headRefOid: sha });
  const publish = (message: string) => {
    git("add", "-A");
    git("commit", "-qm", message);
    git("push", "-q", "-f", "origin", "HEAD:refs/pull/7/head");
    const sha = git("rev-parse", "HEAD").trim();
    setView(sha);
    return sha;
  };
  writeFileSync(join(work, "src", "app.js"), APP);
  const first = publish("add app");
  return {
    first,
    /** A normal push on top of the pull request. */
    pushOnTop: (change: (write: (name: string, text: string) => void) => void) => {
      change((name, text) => writeFileSync(join(work, name), text));
      return publish("more");
    },
    /** A force push: the pull request is now one new commit on top of main, and the old commits are not in its history. */
    forcePush: () => {
      git("checkout", "-q", "--detach", "origin/main");
      mkdirSync(join(work, "src"), { recursive: true });
      writeFileSync(join(work, "src", "other.js"), "export const other = 1;\n");
      return publish("rewritten");
    },
  };
}

describe("pr-review for a second head", { timeout: 60_000 }, () => {
  it("reviews only what changed since the last reviewed commit, with line comments only on lines both add", async () => {
    const pr = openPr();
    expect((await run()).status).toBe("succeeded");
    expect(posted()).toHaveLength(1);
    expect(posted()[0]!.body).not.toContain("since commit");
    const head = pr.pushOnTop((write) => {
      write("src/app.js", `${APP}export const c = 3;\n`);
      write("src/b.js", "export const b2 = 2;\n");
    });
    process.env.FAKE_PR_REVIEW = JSON.stringify({ findings: [finding("F1", "src/app.js:2"), finding("F2", "src/app.js:4"), finding("F3", "src/b.js:1")] });
    process.env.FAKE_PR_VERIFY = JSON.stringify({ confirmed: ["F1", "F2", "F3"].map((f) => ({ finding: f, reason: "r" })), dropped: [] });
    const s = await run();
    expect(s.status).toBe("succeeded");
    const diff = readFileSync(join(s.workdir!, "pr.diff"), "utf8");
    expect(diff).toContain("+export const c = 3;");
    expect(diff).toContain("b.js");
    expect(diff).not.toContain("+const a = 1;");
    expect(readFileSync(join(s.workdir!, "pr-full.diff"), "utf8")).toContain("+const a = 1;");
    expect(readFileSync(join(s.workdir!, "scope.md"), "utf8")).toContain(`since the commit ${pr.first.slice(0, 12)}`);
    const second = posted()[1]!;
    expect(second.commit_id).toBe(head);
    expect(second.body).toContain(`(commit ${head.slice(0, 12)}, the changes since commit ${pr.first.slice(0, 12)})`);
    expect(second.body).toContain(`pr-review head=${head} -->`);
    // F1 is a line of the first push: no comment on it, it goes into the text
    expect(second.comments.map((c) => `${c.path}:${c.line}`).sort((a, b) => a.localeCompare(b))).toEqual(["src/app.js:4", "src/b.js:1"]);
    expect(second.body).toContain("Finding F1");
  });

  it("resolves the earlier comment of the Foundry that both agents call fixed, and no thread of a person or with a reply", async () => {
    const pr = openPr();
    gh.setPrReviews([{ body: reviewMarker("r-0", pr.first), commitId: pr.first, login: "foundry-owner", id: 1 }]);
    gh.setPrThreads([
      fakeThread("T1", { reviewId: 1 }),
      fakeThread("T2", { reviewId: 1, author: "alice", body: "A person wrote this" }),
      fakeThread("T3", { reviewId: 1, comments: 2 }),
    ]);
    const before = gh.resolvedThreads().length;
    pr.pushOnTop((write) => write("src/app.js", "const a = 1;\nconst b = a / 1;\nexport { b };\n"));
    process.env.FAKE_PR_REVIEW = JSON.stringify({ findings: [], fixed: [{ comment: "C1", reason: "the division is gone" }] });
    process.env.FAKE_PR_VERIFY = JSON.stringify({ confirmed: [], dropped: [], fixed: [{ comment: "C1", reason: "checked" }] });
    const s = await run();
    expect(s.status).toBe("succeeded");
    expect(posted()).toHaveLength(1);
    expect(gh.resolvedThreads().slice(before)).toEqual(["T1"]);
    expect(gh.prThreads().map((t) => [t.id, t.isResolved])).toEqual([["T1", true], ["T2", false], ["T3", false]]);
    expect(readFileSync(join(s.workdir!, "open-comments.md"), "utf8")).not.toContain("A person wrote this");
  });

  it("reviews the whole pull request after a force push that leaves no reviewed commit in its history", async () => {
    const pr = openPr();
    expect((await run()).status).toBe("succeeded");
    pr.forcePush();
    const s = await run();
    expect(s.status).toBe("succeeded");
    expect(posted()).toHaveLength(2);
    expect(posted()[1]!.body).not.toContain("since commit");
    const scope = readFileSync(join(s.workdir!, "scope.md"), "utf8");
    expect(scope).toContain("full review");
    expect(scope).toContain("No earlier reviewed commit could be used");
    expect(readFileSync(join(s.workdir!, "pr.diff"), "utf8")).toBe(readFileSync(join(s.workdir!, "pr-full.diff"), "utf8"));
    expect(readFileSync(join(s.workdir!, "pr.diff"), "utf8")).toContain("+export const other = 1;");
  });
});

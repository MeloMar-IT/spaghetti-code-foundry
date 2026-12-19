import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { fakeGithub } from "./helpers/fake-github.js";

// Shell steps of issue-gitflow (and the handoff of release-daily) alone, through the step harness: a local bare remote
// and the fake gh, no flow run.
const flowOf = (name: string) => parseFlow(readFileSync(resolve(`flows/${name}.yaml`), "utf8"));
const gitflow = flowOf("issue-gitflow");
const BRANCH = "hotfix/5-x";

let gh: ReturnType<typeof fakeGithub>;
let work: string, runDir: string;

const git = (...a: string[]) => execFileSync("git", a, { cwd: work, encoding: "utf8", stdio: "pipe" }).trim();
const commit = (file: string) => {
  writeFileSync(join(work, file), `${file}\n`);
  git("add", file);
  git("commit", "-qm", file);
  return git("rev-parse", "HEAD");
};
const runFile = (name: string, text: string) => writeFileSync(join(runDir, name), `${text}\n`);
const step = (stepId: string, o: { vars?: Record<string, string>; outputs?: Array<[string, string]> } = {}) =>
  runShellStepAlone({
    flow: gitflow, stepId, workspace: work, runDir, runId: "r1", lockDir: join(gh.tmp, "locks"), outputs: o.outputs,
    vars: { github_repo: "acme/app", issue: "5", ...o.vars },
  });

beforeEach(() => {
  gh = fakeGithub();
  work = join(gh.tmp, "work");
  runDir = join(gh.tmp, "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  execFileSync("git", ["clone", "-q", gh.remote, work], { stdio: "pipe" });
  git("config", "user.name", "t");
  git("config", "user.email", "t@t");
});
afterEach(() => gh.restore()); // also clears FAKE_GH_FAIL

describe("fetch_main", () => {
  it("fails with the reason when main cannot be fetched", async () => {
    renameSync(gh.remote, `${gh.remote}.gone`);
    const r = await step("fetch_main");
    renameSync(`${gh.remote}.gone`, gh.remote);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("cannot fetch from GitHub");
  });
});

/** A hotfix that is on main and merged into develop; the branch is still on the remote. */
function mergedHotfix(): { before: string; sha: string } {
  const before = git("rev-parse", "HEAD");
  git("checkout", "-q", "-b", BRANCH);
  const sha = commit("fix.txt");
  git("push", "-q", "origin", BRANCH, `${sha}:refs/heads/main`, `${sha}:refs/heads/develop`);
  runFile("hotfix-branch", BRANCH);
  runFile("main-sha", sha);
  runFile("main-before", before);
  runFile("last-tests.txt", "result: PASSED");
  return { before, sha };
}
const hotfixBranch = () => gh.remoteGit("branch", "--list", BRANCH).trim();

describe("hotfix_done", () => {
  beforeEach(() => void mergedHotfix());

  it("keeps the merged branch when asked to", async () => {
    const r = await step("hotfix_done", { vars: { delete_merged_branches: "no" } });
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("DEVELOP: merged");
    expect(hotfixBranch()).not.toBe("");
  });

  it("deletes the merged branch", async () => {
    const r = await step("hotfix_done");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain(`deleted the merged branch ${BRANCH}`);
    expect(hotfixBranch()).toBe("");
  });

  it("says a delete that failed, and does not fail", async () => {
    const hook = join(gh.remote, "hooks", "pre-receive");
    writeFileSync(hook, `#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/hotfix/*) [ "$new" = ${"0".repeat(40)} ] && { echo "no deleting" >&2; exit 1; } ;; esac; done; exit 0\n`);
    chmodSync(hook, 0o755);
    const r = await step("hotfix_done");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain(`BRANCH: kept — ${BRANCH} could not be deleted`);
    expect(hotfixBranch()).not.toBe("");
  });

  it("does not delete commits added to the branch after the merge", async () => {
    commit("late.txt");
    git("push", "-q", "origin", BRANCH);
    const r = await step("hotfix_done");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain(`BRANCH: kept — unmerged commits on ${BRANCH}`);
    expect(gh.remoteGit("log", "-1", "--format=%s", BRANCH).trim()).toBe("late.txt");
  });
});

describe("tag_hotfix", () => {
  const DAY = /^release-\d{4}-\d{2}-\d{2}$/;
  let sha: string, before: string;
  beforeEach(() => void ({ sha, before } = mergedHotfix()));
  const remoteTags = () => gh.remoteGit("tag", "--list").split("\n").filter(Boolean);
  const refuseTags = () => {
    const hook = join(gh.remote, "hooks", "pre-receive");
    writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/tags/*) echo "tags are not allowed" >&2; exit 1 ;; esac; done; exit 0\n');
    chmodSync(hook, 0o755);
  };

  it("tags the fix with an annotated tag and keeps the name in the run folder", async () => {
    const r = await step("tag_hotfix");
    expect(r.exitCode, r.output).toBe(0);
    const [name] = remoteTags();
    expect(name).toMatch(DAY);
    expect(r.output).toContain(`TAG: ${name}`);
    expect(gh.remoteGit("rev-list", "-n", "1", name!).trim()).toBe(sha);
    expect(gh.remoteGit("cat-file", "-t", `refs/tags/${name}`).trim()).toBe("tag");
    expect(readFileSync(join(runDir, "main-tag"), "utf8").trim()).toBe(name);
  });

  it("makes no second tag when it runs again, and says the tag is already there", async () => {
    await step("tag_hotfix");
    const r = await step("tag_hotfix");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toMatch(/TAG: release-\d{4}-\d{2}-\d{2} \(already there\)/);
    expect(remoteTags()).toHaveLength(1);
  });

  it("uses the next name when the name of the day is taken by another commit, and never moves the old tag", async () => {
    // the name of the day is taken by another commit: this hotfix gets -2 and the old tag stays
    const first = await step("tag_hotfix");
    const [name] = remoteTags();
    expect(first.exitCode).toBe(0);
    gh.remoteGit("tag", "-d", name!);
    gh.remoteGit("tag", name!, before);
    execFileSync("git", ["tag", "-d", name!], { cwd: work, stdio: "pipe" });
    rmSync(join(runDir, "main-tag"), { force: true });
    const r = await step("tag_hotfix");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain(`TAG: ${name}-2`);
    expect(gh.remoteGit("rev-list", "-n", "1", name!).trim()).toBe(before);
    expect(gh.remoteGit("rev-list", "-n", "1", `${name}-2`).trim()).toBe(sha);
  });

  it("makes a draft GitHub release that names the hotfix issue, and does it once", async () => {
    const r = await step("tag_hotfix");
    const [name] = remoteTags();
    expect(r.output).toMatch(/RELEASE: release-\d{4}-\d{2}-\d{2} \(draft\)/);
    const rel = JSON.parse(readFileSync(`${process.env.FAKE_GH_LOG}.releases.json`, "utf8")) as { tag_name: string; draft: boolean; body: string }[];
    expect(rel).toEqual([expect.objectContaining({ tag_name: name, draft: true, body: expect.stringContaining("Hotfix for issue #5") })]);
    await step("tag_hotfix"); // the tag is there already: no second release
    expect(JSON.parse(readFileSync(`${process.env.FAKE_GH_LOG}.releases.json`, "utf8"))).toHaveLength(1);
  });

  it("a release that cannot be made is only reported: the tag stays and the step succeeds", async () => {
    process.env.FAKE_GH_FAIL_API = "release-list";
    process.env.FAKE_GH_FAIL_TEXT = "gh: Resource not accessible (HTTP 403)";
    const r = await step("tag_hotfix");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("TAG: release-");
    expect(r.output).toMatch(/RELEASE_FAILED: .*Resource not accessible/);
    expect(remoteTags()).toHaveLength(1);
  });

  it("a refused push is only reported: exit 0, TAG_FAILED, no tag here or on the remote", async () => {
    refuseTags();
    const r = await step("tag_hotfix");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toMatch(/TAG_FAILED: GitHub refused the tag release-\d{4}-\d{2}-\d{2}: .*tags are not allowed/);
    expect(remoteTags()).toEqual([]);
    expect(git("tag", "--list")).toBe("");
  });

  it("replaces a local tag of an earlier visit that never reached the remote", async () => {
    runFile("main-tag", "release-2000-01-01");
    git("tag", "release-2000-01-01", sha);
    const r = await step("tag_hotfix");
    expect(r.exitCode, r.output).toBe(0);
    const tags = remoteTags();
    expect(tags).toHaveLength(1);
    expect(tags[0]).toMatch(DAY);
    expect(tags[0]).not.toBe("release-2000-01-01");
  });

  it("ignores a matching local-only tag when the remote does not have it", async () => {
    git("tag", "release-2001-02-03", sha); // not in main-tag, never pushed
    const r = await step("tag_hotfix");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).not.toContain("already there");
    expect(remoteTags()).toHaveLength(1);
    expect(remoteTags()[0]).toMatch(DAY);
  });

  it("does not tag a commit that already has a tag of another kind", async () => {
    git("tag", "v1.0", sha);
    git("push", "-q", "origin", "v1.0");
    const r = await step("tag_hotfix");
    expect(r.output).toMatch(/TAG: release-/);
    expect(remoteTags().sort()).toHaveLength(2);
  });

  it("says so and exits 0 when the fix commit is not known", async () => {
    rmSync(join(runDir, "main-sha"));
    const r = await step("tag_hotfix");
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("TAG_FAILED: the fix commit on main is not known");
  });
});

describe("report of a hotfix", () => {
  beforeEach(() => void mergedHotfix());
  const report = (done: string, pushed = "PUSHED: main abc\nclosed #5") =>
    step("report", { outputs: [["push_main", pushed], ["hotfix_done", done]] });
  const comment = () => gh.comments().filter((c) => c.issue === 5).at(-1)?.body ?? "";

  it("says that the branch could not be deleted", async () => {
    const r = await report(`DEVELOP: merged\nBRANCH: kept — ${BRANCH} could not be deleted`);
    expect(r.exitCode, r.output).toBe(0);
    expect(comment()).toContain(`The branch \`${BRANCH}\` could not be deleted — delete it by hand.`);
  });

  it("says that the branch has commits that are not in develop", async () => {
    const r = await report(`DEVELOP: merged\nBRANCH: kept — unmerged commits on ${BRANCH}`);
    expect(r.exitCode, r.output).toBe(0);
    expect(comment()).toContain("was not deleted: it has commits that are not in `develop`");
  });

  it("says an issue that cannot be closed, and does not fail", async () => {
    process.env.FAKE_GH_FAIL = "issue close";
    const r = await report("DEVELOP: merged", "PUSHED: main abc");
    expect(r.exitCode, r.output).toBe(0);
    expect(comment()).toContain("could not be closed — close it by hand");
    expect(r.output).not.toContain("closed #5");
  });

  it("names the release tag", async () => {
    const r = await step("report", { outputs: [["push_main", "PUSHED: main abc\nclosed #5"], ["hotfix_done", "DEVELOP: merged"], ["tag_hotfix", "TAG: release-2026-12-04"]] });
    expect(r.exitCode, r.output).toBe(0);
    expect(comment()).toContain("It is tagged `release-2026-12-04`.");
    expect(comment()).not.toContain("no release tag");
  });

  it("warns when the fix has no release tag, and does not fail", async () => {
    const t = "TAG_FAILED: GitHub refused the tag release-2026-12-04: tags are not allowed";
    const r = await step("report", { outputs: [["push_main", "PUSHED: main abc\nclosed #5"], ["hotfix_done", "DEVELOP: merged"], ["tag_hotfix", t]] });
    expect(r.exitCode, r.output).toBe(0);
    expect(comment()).toContain("has no release tag");
    expect(comment()).toContain("tags are not allowed");
    expect(comment()).not.toContain("It is tagged");
  });

  it("warns when the tag has no GitHub release, and says the tag is fine", async () => {
    const t = "TAG: release-2026-12-04\nRELEASE_FAILED: Resource not accessible";
    const r = await step("report", { outputs: [["push_main", "PUSHED: main abc\nclosed #5"], ["hotfix_done", "DEVELOP: merged"], ["tag_hotfix", t]] });
    expect(r.exitCode, r.output).toBe(0);
    expect(comment()).toContain("It is tagged `release-2026-12-04`.");
    expect(comment()).toContain("has no GitHub release: Resource not accessible");
  });

  it("says nothing about a tag when tag_hotfix has no output (an older run)", async () => {
    const r = await report("DEVELOP: merged");
    expect(r.exitCode, r.output).toBe(0);
    expect(comment()).not.toMatch(/tagged|release tag/);
  });

  it("fails when the report cannot be posted, and posts it when run again", async () => {
    process.env.FAKE_GH_FAIL = "issue comment";
    const failed = await report("DEVELOP: merged");
    expect(failed.exitCode).toBe(1);
    expect(failed.output).toContain("the fix is on main, but the report could not be posted");
    delete process.env.FAKE_GH_FAIL;
    const again = await report("DEVELOP: merged");
    expect(again.exitCode, again.output).toBe(0);
    expect(comment()).toContain("### What was done");
  });
});

describe("report of a feature", () => {
  it("says an issue that cannot be closed after the merge, and does not fail", async () => {
    runFile("feature-branch", "feature/5-x");
    runFile("develop-before", git("rev-parse", "HEAD"));
    runFile("last-tests.txt", "result: PASSED");
    commit("feature.txt");
    process.env.FAKE_GH_FAIL = "issue close";
    const r = await step("report");
    expect(r.exitCode, r.output).toBe(0);
    const body = gh.comments().find((c) => c.issue === 5 && c.body.includes("merged it into"))?.body;
    expect(body).toContain("⚠ This issue could not be closed — close it by hand.");
    expect(r.output).not.toContain("closed #5");
  });
});

describe("handoff of release-daily", () => {
  const handoff = (checks: "yes" | "no") =>
    runShellStepAlone({
      flow: flowOf("release-daily"), stepId: "handoff", workspace: work, runDir, runId: "r1",
      vars: { github_repo: "acme/app" },
      outputs: [["verify", `CHECKS: ${checks}`], ["release_pr", "PR: 99\nTITLE: Release"]],
    });

  it("fails when gh cannot mark the pull request ready; a failed switch to a draft is only reported", async () => {
    process.env.FAKE_GH_FAIL_ON = "pr ready";
    const green = await handoff("yes");
    expect(green.exitCode).toBe(1);
    expect(green.output).toContain("PR #99 could not be marked ready");
    expect(green.output).not.toContain("ready to merge");
    const red = await handoff("no");
    expect(red.exitCode, red.output).toBe(0);
    expect(red.output).toContain("checks failed — could not mark PR #99 as a draft");
  });

  // A held release (#1536), with the real tools/story against the fake gh: the open, ready pull request must become a draft.
  const held = () => {
    writeFileSync(`${process.env.FAKE_GH_LOG}.prs.json`, JSON.stringify([{ number: 99, headRefName: "develop", state: "OPEN", isDraft: false }]));
    return runShellStepAlone({
      flow: flowOf("release-daily"), stepId: "handoff", workspace: work, runDir, runId: "r1",
      vars: { github_repo: "acme/app", release_pr_waits: "0 0" },
      outputs: [["verify", "CHECKS: yes"], ["release_pr", "PR: 99\nTITLE: Release"], ["sonar_draft", "SONAR HOLD: held — 1 new Blocker or High findings"]],
    });
  };
  const isDraft = () => (JSON.parse(readFileSync(`${process.env.FAKE_GH_LOG}.prs.json`, "utf8")) as Array<{ isDraft: boolean }>)[0].isDraft;

  it("tries the switch of a held release to a draft again after a short failure", async () => {
    process.env.FAKE_GH_PR_READY_FAILS = "2";
    const r = await held();
    delete process.env.FAKE_GH_PR_READY_FAILS;
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("PR #99 is a draft");
    expect(isDraft()).toBe(true);
  });

  it("fails when a held release cannot be made a draft, so it is not reported as done", async () => {
    process.env.FAKE_GH_FAIL_ON = "pr ready";
    const r = await held();
    expect(r.exitCode, r.output).toBe(1);
    expect(r.output).toContain("PR #99 could not be made a draft");
    expect(isDraft()).toBe(false);
  });
});

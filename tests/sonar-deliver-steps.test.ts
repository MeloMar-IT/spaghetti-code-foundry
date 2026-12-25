import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { Flow, Step } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// The delivery of the kept SonarQube fixes to develop (#1406): the shape of the shipped steps, and sonar_deliver_end run alone on a
// small git checkout. The whole delivery through the engine needs a remote and is not repeated here.
const DELIVER = ["sonar_deliver_merge", "sonar_deliver_risky", "sonar_deliver_scan", "sonar_deliver_tests", "sonar_deliver_push", "sonar_deliver_end"];
let root: string, release: Flow, story: Flow;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "scf-sonar-deliver-"));
  release = loadFlow("release-daily", root).flow;
  story = loadFlow("issue-gitflow", root).flow;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const stepOf = (flow: Flow, id: string): Step => {
  const s = flow.steps.find((x) => x.id === id);
  if (!s) throw new Error(`no step ${id}`);
  return s;
};
const runOf = (flow: Flow, id: string): string => {
  const s = stepOf(flow, id);
  return s.type === "shell" ? s.run : "";
};

describe("the delivery steps in the flow", () => {
  it("sonar_fix is on by default, and the loop hands over to the delivery", () => {
    expect(release.vars?.sonar_fix).toBe("yes");
    const end = stepOf(release, "sonar_fix_end");
    expect(end.on_success).toBe("sonar_deliver_merge");
    expect(end.routes).toEqual([{ if: "^SONAR FIX: nothing to deliver", goto: "sonar_deliver_end" }]);
    expect(end.on_failure).toBeUndefined();
  });

  it("six delivery steps sit before contracts, and every jump stays inside the flow", () => {
    const ids = release.steps.map((s) => s.id);
    const first = ids.indexOf("sonar_deliver_merge");
    expect(ids.slice(first, first + 6)).toEqual(DELIVER);
    expect(ids[first + 6]).toBe("contracts");
    for (const id of DELIVER) {
      const s = stepOf(release, id);
      expect(s.jump_only).toBe(true);
      for (const target of [s.on_success, s.on_failure, ...(s.routes ?? []).map((r) => r.goto)]) {
        if (target !== undefined) expect(ids).toContain(target);
      }
    }
    expect(stepOf(release, "sonar_deliver_end").on_success).toBe("contracts");
    expect(stepOf(release, "sonar_deliver_end").on_failure).toBeUndefined();
  });

  it("the test and push steps are the story's, with only the message and one line changed", () => {
    const untested = /echo "(Resume this run at merge_develop[^"]*)"/.exec(runOf(story, "test_develop"))?.[1] ?? "";
    expect(untested).not.toBe("");
    const back = (id: string) => runOf(release, id).replace(/The SonarQube fixes are not delivered[^"]*/, untested);
    // the one more change: the batch rescan (#1720) belongs to the story's gate steps, the delivery has its own sonar_deliver_scan
    const storyTests = runOf(story, "test_develop");
    const rescan = /\n# Isolating a failing batch moved HEAD[^\n]*\n(?:[^\n]*\n)*?[^\n]*MERGE_RESCAN[^\n]*/.exec(storyTests)?.[0] ?? "";
    expect(rescan).not.toBe("");
    expect(back("sonar_deliver_tests")).toBe(storyTests.replace(rescan, ""));
    const push = back("sonar_deliver_push");
    expect(push.startsWith("FACTORY_VAR_DELETE_MERGED_BRANCHES=no\n")).toBe(true);
    expect(push.slice("FACTORY_VAR_DELETE_MERGED_BRANCHES=no\n".length)).toBe(runOf(story, "push_develop"));
  });

  it("every way out of the delivery ends in sonar_deliver_end", () => {
    expect(stepOf(release, "sonar_deliver_scan").on_failure).toBe("sonar_deliver_end");
    expect(stepOf(release, "sonar_deliver_scan").on_success).toBe("sonar_deliver_tests");
    expect(stepOf(release, "sonar_deliver_tests").on_failure).toBe("sonar_deliver_end");
    expect(stepOf(release, "sonar_deliver_push").on_success).toBe("sonar_deliver_end");
    expect(stepOf(release, "sonar_deliver_push").on_failure).toBe("sonar_deliver_end");
    expect(stepOf(release, "sonar_deliver_merge").on_failure).toBe("sonar_deliver_end");
    expect(stepOf(release, "sonar_deliver_risky").routes?.map((r) => r.goto)).toEqual(["sonar_deliver_end"]);
  });

  it("a delivery sends the run back to verify, so the release checks run on the delivered commit, and the remote can be asked", () => {
    const end = stepOf(release, "sonar_deliver_end");
    expect(end.routes).toEqual([{ if: "^SONAR DELIVER: delivered", goto: "verify" }]);
    expect(end.on_success).toBe("contracts");
    expect(end.type === "shell" && end.repo_access).toBe(true);
    // verify, rehearsal, the scan and the start of the loop are the steps that run again: each may be visited twice
    for (const id of ["verify", "rehearsal", "sonar_scan", "sonar_fix_start"]) expect(stepOf(release, id).max_visits ?? 5).toBeGreaterThanOrEqual(2);
    const ids = release.steps.map((s) => s.id);
    expect(ids.indexOf("verify")).toBeLessThan(ids.indexOf("rehearsal"));
    expect(ids.indexOf("rehearsal")).toBeLessThan(ids.indexOf("sonar_scan"));
  });
});

describe("sonar_deliver_end", () => {
  let work: string, runDir: string, base: string, good: string, branch: string, tmpDir: string;
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: work, encoding: "utf8" }).trim();
  const SCAN = "### SonarQube on `develop`\n\n**1** open finding\n";
  const counts = (n: number) => ({ Blocker: n, High: 0, Medium: 0, Low: 0 });
  const mdPath = () => join(runDir, "sonar.md");

  beforeEach(() => {
    tmpDir = mkdtempSync(join(root, "case-"));
    work = join(tmpDir, "work");
    runDir = join(tmpDir, "run");
    mkdirSync(work);
    mkdirSync(runDir);
    git("init", "-q", "-b", "develop");
    writeFileSync(join(work, "a.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "first");
    base = git("rev-parse", "HEAD");
    branch = "sonar-fix/2026-01-01";
    git("checkout", "-q", "-b", branch);
    writeFileSync(join(work, "a.ts"), "export const a = 2;\n");
    git("commit", "-q", "-am", "fix");
    good = git("rev-parse", "HEAD");
    git("checkout", "-q", "develop");
    writeFileSync(mdPath(), SCAN);
    const open = { key: "O1", severity: "High", rule: "ts:S1", path: "z`.ts", line: 2, message: "bad <b>@user", why: "" };
    writeFileSync(join(runDir, "sonar-fix.json"), JSON.stringify({ version: 1, branch, base, head: good, rounds: 1, ended: "done", counts: { fixed: counts(1), dropped: counts(0), open: { ...counts(0), High: 1 }, excepted: counts(0) }, fixed: [{ key: "F1", severity: "Blocker", rule: "ts:S1", path: "a.ts", line: 1, message: "bad" }], dropped: [], excepted: [], open: [open] }));
  });

  const end = (outputs: [string, string][], failed: Record<string, string> = {}) =>
    runShellStepAlone({
      flow: release,
      stepId: "sonar_deliver_end",
      workspace: work,
      runDir,
      runId: "r1",
      outputs: [["verify", `CHECKS: yes\nTESTED: ${base}`], ["sonar_fix_start", `BRANCH: ${branch}\nBASE: ${base}`], ["sonar_fix_verdict", `GOOD: ${good} ${branch}`], ["sonar_fix_end", `SONAR FIX: deliver ${branch} ${good}`], ...outputs],
      vars: { github_repo: "acme/app" },
      env: failed,
      timeoutMs: 30_000,
    });
  const refAt = () => git("rev-parse", "refs/remotes/origin/develop");

  it("not delivered: develop and the tracking ref go back to the tested commit, and sonar.md says why, once", async () => {
    // a merge that went wrong left develop on another commit
    writeFileSync(join(work, "b.ts"), "b\n");
    git("add", "-A");
    git("commit", "-q", "-m", "newer develop");
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
    const outputs: [string, string][] = [["sonar_deliver_merge", "SONAR DELIVER: not delivered — conflicts"]];
    const r = await end(outputs);
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("SONAR DELIVER: not delivered — the fixes conflict with the newest develop");
    expect([git("rev-parse", "HEAD"), refAt(), git("symbolic-ref", "--short", "HEAD")]).toEqual([base, base, "develop"]);
    const md = readFileSync(mdPath(), "utf8");
    expect(md.startsWith(SCAN)).toBe(true);
    expect(md).toContain("not delivered: the fixes conflict with the newest develop");
    expect(md).toContain("fixes kept local, not delivered");
    expect(md).not.toMatch(/<b>|@user/);
    expect((await end(outputs)).exitCode).toBe(0);
    expect(readFileSync(mdPath(), "utf8")).toBe(md);
  });

  it("delivered: the checkout and the tracking ref are at the pushed merge, and sonar.md says so", async () => {
    git("merge", "-q", "--no-ff", "-m", "Merge SonarQube fixes", branch);
    const merged = git("rev-parse", "HEAD");
    git("checkout", "-q", "-B", "develop", base);
    const r = await end([
      ["sonar_deliver_merge", "MERGED"],
      ["sonar_deliver_risky", ""],
      ["sonar_deliver_tests", "tests passed"],
      ["sonar_deliver_push", `PUSHED: develop\nCOMMIT: ${merged}`],
    ]);
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain(`SONAR DELIVER: delivered ${merged.slice(0, 7)}`);
    expect([git("rev-parse", "HEAD"), refAt()]).toEqual([merged, merged]);
    const md = readFileSync(mdPath(), "utf8");
    expect(md).toContain("delivered to `develop`");
    expect(md).toContain("fixes delivered");
    // the mark that keeps the scan and the fix loop from starting again when the checks run again
    expect(readFileSync(join(runDir, "sonar-delivered"), "utf8").trim()).toBe(merged);
  });

  describe("a push that ended without a clear answer", () => {
    let merged: string, remote: string;
    const pushed = (sha: string) => git("push", "-q", "origin", `${sha}:refs/heads/develop`);
    const outputs = (): [string, string][] => [
      ["sonar_deliver_merge", "MERGED"],
      ["sonar_deliver_risky", ""],
      ["sonar_deliver_tests", "tests passed"],
      ["sonar_deliver_push", "error: the remote end hung up unexpectedly"],
    ];
    beforeEach(() => {
      git("merge", "-q", "--no-ff", "-m", "Merge SonarQube fixes", branch);
      merged = git("rev-parse", "HEAD");
      remote = join(tmpDir, "remote.git");
      execFileSync("git", ["init", "-q", "--bare", remote]);
      git("remote", "add", "origin", remote);
    });

    it("is delivered when the remote holds the tested merge", async () => {
      pushed(merged);
      const r = await end(outputs(), { FACTORY_FAILED_SONAR_DELIVER_PUSH: "1" });
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain(`SONAR DELIVER: delivered ${merged.slice(0, 7)}`);
      expect([git("rev-parse", "HEAD"), refAt()]).toEqual([merged, merged]);
      expect(readFileSync(join(runDir, "sonar-delivered"), "utf8").trim()).toBe(merged);
    });

    // the push arrived but lost its answer; its retry was refused (MOVED), and the merge that followed ended the delivery
    const retried = (mergeEnd: string): [string, string][] => [
      ["sonar_deliver_merge", "MERGED"],
      ["sonar_deliver_risky", ""],
      ["sonar_deliver_tests", "tests passed"],
      ["sonar_deliver_push", "develop moved meanwhile — merging again\nMOVED"],
      ["sonar_deliver_merge", mergeEnd],
    ];

    it("is delivered when an earlier push arrived and the delivery then ended in a new merge, even after another writer moved develop on", async () => {
      pushed(merged);
      // another writer's commit on top of the delivered merge
      writeFileSync(join(work, "other.ts"), "o\n");
      git("add", "-A");
      git("commit", "-q", "-m", "other writer");
      const newest = git("rev-parse", "HEAD");
      pushed(newest);
      git("checkout", "-q", "-B", "develop", merged);
      const r = await end(retried("SONAR DELIVER: not delivered — conflicts"));
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain(`SONAR DELIVER: delivered ${newest.slice(0, 7)}`);
      expect([git("rev-parse", "HEAD"), refAt()]).toEqual([newest, newest]);
      expect(readFileSync(join(runDir, "sonar-delivered"), "utf8").trim()).toBe(newest);
      expect(readFileSync(mdPath(), "utf8")).toContain("delivered to `develop`");
    });

    it("is not delivered when the remote never took the push and the new merge failed", async () => {
      pushed(base);
      const r = await end(retried("SONAR DELIVER: not delivered — moved"));
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain("SONAR DELIVER: not delivered — develop kept moving");
      expect([git("rev-parse", "HEAD"), refAt()]).toEqual([base, base]);
      expect(existsSync(join(runDir, "sonar-delivered"))).toBe(false);
    });

    it("is not delivered when the remote does not hold it: develop goes back, and there is no mark", async () => {
      pushed(base);
      const r = await end(outputs(), { FACTORY_FAILED_SONAR_DELIVER_PUSH: "1" });
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain("SONAR DELIVER: not delivered — the push to develop failed");
      expect([git("rev-parse", "HEAD"), refAt()]).toEqual([base, base]);
      expect(existsSync(join(runDir, "sonar-delivered"))).toBe(false);
    });

    it("stops the run when the remote cannot be asked, and leaves the checkout alone", async () => {
      git("remote", "set-url", "origin", join(tmpDir, "gone.git"));
      const r = await end(outputs(), { FACTORY_FAILED_SONAR_DELIVER_PUSH: "1" });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("could not be asked");
      expect(git("rev-parse", "HEAD")).toBe(merged);
      expect(existsSync(join(runDir, "sonar-delivered"))).toBe(false);
    });

    it("asks the remote also after a refusal by a rule: an earlier try may have arrived", async () => {
      git("remote", "set-url", "origin", join(tmpDir, "gone.git"));
      const refused: [string, string][] = [...outputs().slice(0, 3), ["sonar_deliver_push", "remote: error: GH013: Repository rule violations found"]];
      const r = await end(refused, { FACTORY_FAILED_SONAR_DELIVER_PUSH: "1" });
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("could not be asked");
    });
  });

  it("after a delivery the scan and the start of the fix loop do nothing, so the checks run again without a second loop", async () => {
    writeFileSync(join(runDir, "sonar-delivered"), `${good}\n`);
    const run = (stepId: string) => runShellStepAlone({ flow: release, stepId, workspace: work, runDir, runId: "r1", outputs: [], vars: { github_repo: "acme/app", sonar_fix: "yes" }, timeoutMs: 30_000 });
    const scan = await run("sonar_scan");
    expect(scan.exitCode).toBe(0);
    expect(scan.output).toContain("develop is not scanned again");
    expect(readFileSync(mdPath(), "utf8")).toBe(SCAN);
    const start = await run("sonar_fix_start");
    expect(start.output).toMatch(/^SONAR FIX: skip — the fixes of this run are delivered/);
    expect(stepOf(release, "sonar_fix_start").routes).toEqual([{ if: "^SONAR FIX: skip", goto: "contracts" }]);
  });

  it("stops the run when the pushed commit does not hold the fixes", async () => {
    const r = await end([
      ["sonar_deliver_merge", "MERGED"],
      ["sonar_deliver_risky", ""],
      ["sonar_deliver_tests", "tests passed"],
      ["sonar_deliver_push", `COMMIT: ${base}`],
    ]);
    expect(r.exitCode).toBe(1);
    expect(existsSync(mdPath()) && readFileSync(mdPath(), "utf8")).toBe(SCAN);
  });

  it("nothing to deliver: the checkout is left alone and a loop that never ran adds no text", async () => {
    writeFileSync(join(runDir, "sonar-fix.json"), JSON.stringify({ version: 1, branch: "", base, head: base, rounds: 0, ended: "x", counts: { fixed: counts(0), dropped: counts(0), open: counts(0), excepted: counts(0) }, fixed: [], dropped: [], excepted: [], open: [] }));
    const r = await runShellStepAlone({
      flow: release,
      stepId: "sonar_deliver_end",
      workspace: work,
      runDir,
      runId: "r1",
      outputs: [["verify", `TESTED: ${base}`], ["sonar_fix_end", "SONAR FIX: nothing to deliver"]],
      vars: { github_repo: "acme/app" },
      timeoutMs: 30_000,
    });
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("SONAR DELIVER: nothing to deliver");
    expect(readFileSync(mdPath(), "utf8")).toBe(SCAN);
  });
});

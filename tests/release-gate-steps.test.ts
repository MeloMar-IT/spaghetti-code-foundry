import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow, parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { repairFile } from "../src/monitor/repair-log.js";
import { redFile, writeRed } from "../src/red-base.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// The release gate of release-daily: its two shell steps alone (the step harness), and one run of the flow for the engine's part
// (the red-base record reaching the step, the jump over verify and release_pr, the repair log).
const flow = parseFlow(readFileSync(resolve("flows/release-daily.yaml"), "utf8"));
const REPO = "acme/app";
const LABEL = "Factory_go";

let gh: ReturnType<typeof fakeGithub>;
let work: string, runDir: string, head: string;
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const rec = (over = {}) => ({ branch: "develop", commit: head, failing: ["a.B.c"], assertions: [], since: "2026-01-01T00:00:00Z", held: true, ...over });
const ciRuns = (over = {}) => JSON.stringify({
  total_count: 1,
  workflow_runs: [{ id: 9, workflow_id: 7, name: "CI", status: "completed", conclusion: "failure", head_sha: head, created_at: "2026-01-02T00:00:00Z", html_url: `https://github.com/${REPO}/actions/runs/9`, ...over }],
});
const gate = (vars: Record<string, string> = {}) =>
  runShellStepAlone({ flow, stepId: "release_gate", workspace: work, runDir, runId: "r1", vars: { github_repo: REPO, trigger_label: LABEL, ...vars } });
const held = () =>
  runShellStepAlone({ flow, stepId: "release_held", workspace: work, runDir, runId: "r1", vars: { github_repo: REPO, trigger_label: LABEL } });

beforeEach(() => {
  gh = fakeGithub();
  for (const k of ["FAKE_GH_CI_RUNS", "FAKE_GH_FAIL_API"]) delete process.env[k];
  work = join(gh.tmp, "work");
  runDir = join(gh.tmp, "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  execFileSync("git", ["clone", "-q", gh.remote, work], { stdio: "pipe" });
  git(work, "config", "user.name", "t");
  git(work, "config", "user.email", "t@t");
  git(work, "checkout", "-q", "-b", "develop");
  writeFileSync(join(work, "f.txt"), "f\n");
  git(work, "add", "f.txt");
  git(work, "commit", "-qm", "Merge #5: x");
  head = git(work, "rev-parse", "HEAD");
});
afterEach(() => gh.restore());

describe("the release_gate step", () => {
  it("is green without a red record and without CI runs: nothing is filed", async () => {
    const r = await gate();
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output.trim().split("\n").at(-1)).toBe("GATE: green");
    expect(gh.createdBodies()).toEqual([]);
  });

  it("is green with a passing CI run", async () => {
    process.env.FAKE_GH_CI_RUNS = ciRuns({ conclusion: "success" });
    expect((await gate()).output).toContain("GATE: green");
  });

  it("holds while the tests on develop are red, links the story, files one with the trigger label, and files none the second time", async () => {
    writeRed(redFile(runDir), REPO, "develop", rec());
    const a = await gate();
    expect(a.exitCode, a.output).toBe(0);
    expect(a.output).toContain("Tests on develop are red");
    expect(a.output).toContain(`FIX_STORY: tests ${head} #101 made`);
    expect(a.output.trim().split("\n").at(-1)).toBe("GATE: held");
    expect(gh.createdBodies()).toHaveLength(1);
    expect(gh.createdBodies()[0]!.labels).toEqual([LABEL]);
    const b = await gate();
    expect(b.output).toContain(`FIX_STORY: tests ${head} #101 found`);
    expect(gh.createdBodies()).toHaveLength(1);
    expect(readFileSync(join(runDir, "gate.md"), "utf8")).toContain("Tests on develop are red");
  });

  it("links the fix story the red record already names, and files none", async () => {
    writeRed(redFile(runDir), REPO, "develop", rec({ fix: { issue: 42, tests: ["a.B.c"], commit: head, label: LABEL } }));
    const r = await gate();
    expect(r.output).toContain(`FIX_STORY: tests ${head} #42 found`);
    expect(r.output).toContain(`https://github.com/${REPO}/issues/42`);
    expect(gh.createdBodies()).toEqual([]);
  });

  it("a red record for another commit does not hold: the release's own tests decide", async () => {
    writeRed(redFile(runDir), REPO, "develop", rec({ commit: "c".repeat(40) }));
    const r = await gate();
    expect(r.output).toContain("GATE: green");
    expect(r.output).toContain("its own tests decide");
  });

  it("holds while the last CI run on develop failed, names it with the run link, files one story, and none the second time", async () => {
    process.env.FAKE_GH_CI_RUNS = ciRuns();
    const a = await gate();
    expect(a.exitCode, a.output).toBe(0);
    expect(a.output).toContain("CI on develop is red");
    expect(a.output).toContain(`https://github.com/${REPO}/actions/runs/9`);
    expect(a.output).toContain(`FIX_STORY: ci ${head} #101 made`);
    expect(a.output.trim().split("\n").at(-1)).toBe("GATE: held");
    expect(gh.createdBodies()).toHaveLength(1);
    expect(gh.createdBodies()[0]).toMatchObject({ labels: [LABEL], title: `Fix the CI on develop (${head.slice(0, 7)})` });
    await gate();
    expect(gh.createdBodies()).toHaveLength(1);
  });

  it("holds when CI cannot be read, and files no story", async () => {
    process.env.FAKE_GH_FAIL_API = "ci";
    const r = await gate();
    expect(r.output).toContain("could not be read");
    expect(r.output.trim().split("\n").at(-1)).toBe("GATE: held");
    expect(gh.createdBodies()).toEqual([]);
  });

  it("a held run without a trigger label files no story and says why", async () => {
    process.env.FAKE_GH_CI_RUNS = ciRuns();
    const r = await gate({ trigger_label: "" });
    expect(r.output).toContain("No trigger label");
    expect(r.output).toContain(`FIX_STORY: ci ${head} - none`);
    expect(gh.createdBodies()).toEqual([]);
  });

  it("a local project skips CI and goes on", async () => {
    process.env.FAKE_GH_CI_RUNS = ciRuns();
    const r = await gate({ github_repo: "local:abc" });
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("GATE: green");
    expect(gh.ghLog()).not.toContain("actions/runs");
  });

  it("routes a held gate to release_held, and release_held is only reached by that jump", () => {
    const g = flow.steps.find((s) => s.id === "release_gate")!;
    expect(g.routes).toEqual([{ if: "^GATE: held\\s*$", goto: "release_held" }]);
    const ids = flow.steps.map((s) => s.id);
    expect(ids.indexOf("release_gate")).toBe(ids.indexOf("changes") + 1);
    expect(ids.indexOf("release_gate")).toBeLessThan(ids.indexOf("verify"));
    expect(flow.steps.find((s) => s.id === "release_held")).toMatchObject({ jump_only: true, on_success: "end" });
    expect(flow.vars.trigger_label).toBe("");
  });
});

describe("the release_held step", () => {
  it("opens no pull request; an open one gets the comment and becomes a draft", async () => {
    process.env.FAKE_GH_CI_RUNS = ciRuns();
    await gate();
    writeFileSync(`${join(gh.tmp, "gh.log")}.prs.json`, JSON.stringify([{ number: 7, headRefName: "develop", state: "OPEN" }]));
    const r = await held();
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("HELD: release held — PR #7 is a draft");
    expect(gh.comments().find((c) => c.issue === 7)!.body).toMatch(/Release held[\s\S]*CI on develop is red[\s\S]*actions\/runs\/9/);
    expect(gh.ghLog()).toContain(`gh pr ready 7 --repo ${REPO} --undo`);
    expect(gh.ghLog()).not.toContain("gh pr create");
  });

  it("without an open pull request nothing is opened", async () => {
    process.env.FAKE_GH_CI_RUNS = ciRuns();
    await gate();
    const r = await held();
    expect(r.output).toContain("HELD: release held — no release pull request was opened");
    expect(gh.ghLog()).not.toContain("gh pr create");
    expect(gh.ghLog()).not.toContain("gh pr ready");
  });
});

describe("release-daily with a red develop (the engine's part)", () => {
  it("skips verify and release_pr, writes one repair line per red commit, and does it only once", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "rg-"));
    execFileSync("git", ["clone", "-q", gh.remote, scratch], { stdio: "pipe" });
    git(scratch, "config", "user.name", "t");
    git(scratch, "config", "user.email", "t@t");
    git(scratch, "checkout", "-q", "-b", "develop");
    writeFileSync(join(scratch, "g.txt"), "g\n");
    git(scratch, "add", "g.txt");
    git(scratch, "commit", "-qm", "Merge #5: x");
    git(scratch, "push", "-q", "origin", "develop");
    const sha = git(scratch, "rev-parse", "HEAD");
    const runsDir = join(gh.tmp, "runs");
    writeRed(redFile(runsDir), REPO, "develop", rec({ commit: sha }));
    const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 3 });
    const go = () => runFlow(loadFlow("release-daily", gh.tmp).flow, { task: "", repo: gh.tmp, runsDir, claudeBin, config, vars: { github_repo: REPO, test_cmd: "true", trigger_label: LABEL } });
    const a = await go();
    expect(a.status, a.reason).toBe("succeeded");
    expect(a.history.map((h) => h.id)).toEqual(["clone", "sonar_skill_pending", "review_learn", "security_learn_reconcile", "security_learn", "changes", "release_gate", "release_held"]);
    expect(a.history.at(-1)!.output).toContain("HELD: release held — no release pull request was opened");
    expect(gh.ghLog()).not.toContain("gh pr create");
    expect(gh.createdBodies()).toHaveLength(1);
    const b = await go();
    expect(b.status, b.reason).toBe("succeeded");
    expect(gh.createdBodies()).toHaveLength(1);
    const lines = readFileSync(repairFile(), "utf8").split("\n").filter((l) => l.includes("release-held"));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ repair: "release-held", class: "auto", result: "done", where: REPO });
  });
});

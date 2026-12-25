import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error a tool without types
import { ANSWERS_DIR, ask, askedCommand, BRANCHES_DIR, readAnswer, cleanLeftBranches, deleteBranch, failureReport, HELPER_LIFE_SEC, isGithubUrl, remember, runCommand, startsOnCiPush, verdictCommand } from "../tools/github-ci.mjs";

const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const TESTS_YML = "name: Tests\non:\n  push:\n    branches: [\"ci/**\"]\n  pull_request:\n    branches: [develop]\njobs: {}\n";

/** A fake git and gh: every call is recorded; `o` says what GitHub answers. */
const GONE = "error: unable to delete 'ci/x': remote ref does not exist\nerror: failed to push some refs to 'origin'";
type Fake = { remote?: string; dirty?: string; workflows?: Record<string, string>; push?: number; conclusions?: string[]; status?: string; none?: boolean; ran?: Array<[path: string, event?: string]>; del?: "ok" | "gone" | "fail"; runName?: string; stallFrom?: number; onPush?: (args: string[]) => void };
function fake(o: Fake = {}) {
  const calls: string[] = [];
  const answers = [...(o.conclusions ?? ["success"])];
  let current = "success";
  let pushes = 0;
  const run = vi.fn((command: string, args: string[]) => {
    calls.push(`${command} ${args.join(" ")}`);
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    if (command === "git") {
      if (args[0] === "remote") return ok(o.remote ?? "https://github.com/acme/app.git".replace(/\.git$/, ""));
      if (args[0] === "status") return ok(o.dirty);
      if (args[0] === "rev-parse") return ok(SHA);
      if (args[0] === "ls-tree") return o.workflows ? ok(Object.keys(o.workflows).join("\n")) : { status: 128, stdout: "", stderr: "fatal: not a tree object" };
      if (args[0] === "show") return ok((o.workflows ?? {})[args[1]!.split("/").pop()!] ?? "");
      if (args.includes("--delete")) {
        o.onPush?.(args);
        if (o.del === "fail") return { status: 1, stdout: "", stderr: "denied" };
        return o.del === "gone" ? { status: 1, stdout: "", stderr: GONE } : ok();
      }
      if (args[0] === "push") {
        o.onPush?.(args);
        pushes++;
        current = answers.shift() ?? current; // every push is a new try on GitHub
        return { status: o.push ?? 0, stdout: "", stderr: "denied" };
      }
    }
    if (command === "gh" && args[0] === "api") {
      const status = o.stallFrom !== undefined && pushes > o.stallFrom ? "in_progress" : (o.status ?? "completed");
      const runs = (o.none ? [] : (o.ran ?? [[".github/workflows/tests.yml"]])).map(([path, event = "push"], i) => (
        { id: 7 + i, path, event, head_sha: SHA, name: o.runName ?? "CI", status, conclusion: current, html_url: "https://github.com/acme/app/actions/runs/7" }
      ));
      return ok(JSON.stringify({ workflow_runs: runs }));
    }
    if (command === "gh" && args[1] === "view" && args.includes("jobs")) return ok(JSON.stringify({ jobs: [{ name: "tests 1 of 8", conclusion: "failure", steps: [{ name: "npm test", conclusion: "failure" }, { name: "setup", conclusion: "success" }] }] }));
    if (command === "gh" && args[1] === "view") return ok("tests\tnpm test\t2026-01-01T00:00:00.0000000Z FAIL tests/a.test.ts > adds\ntests\tnpm test\t2026-01-01T00:00:01.0000000Z Error: boom");
    return ok();
  });
  let time = 0;
  const base = (env: Record<string, string> = {}) => ({ run, env, cwd: "/work", now: () => time, sleep: async (ms: number) => void (time += ms) });
  return { run, calls, base, now: () => time, tick: (ms: number) => void (time += ms) };
}
const WORKFLOWS = { "tests.yml": TESTS_YML };

describe("github-ci: which workflows start on a ci/ branch", () => {
  it.each([
    ["on: push", "on: push\n", true],
    ["a list", "on: [push, pull_request]\n", true],
    ["push without a filter", "on:\n  push:\n  pull_request:\n", true],
    ["push as a list item", "on:\n  - push\n", true],
    ["a ci/** filter", TESTS_YML, true],
    ["every branch", "on:\n  push:\n    branches:\n      - '**'\n", true],
    ["only main", "on:\n  push:\n    branches: [main]\n", false],
    ["tags only", "on:\n  push:\n    tags: ['v*']\n", false],
    ["ci ignored", "on:\n  push:\n    branches-ignore:\n      - 'ci/**'\n", false],
    ["pull requests only", "on:\n  pull_request:\n", false],
    ["no trigger", "name: x\n", false],
  ])("%s", (_name, text, wanted) => {
    expect(startsOnCiPush(text)).toBe(wanted);
  });

  it("knows a GitHub address", () => {
    expect(isGithubUrl("https://github.com/acme/app")).toBe(true);
    expect(isGithubUrl("git@github.com:acme/app")).toBe(true);
    expect(isGithubUrl("https://gitlab.com/acme/app")).toBe(false);
    expect(isGithubUrl("/srv/git/app.git")).toBe(false);
  });
});

describe("github-ci: asking GitHub", () => {
  it("sends the commit, reads the run and removes the branch", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake({ workflows: WORKFLOWS });
    const r = await ask(f.base());
    expect(r.status).toBe("passed");
    expect(f.calls).toContain(`git push --quiet origin ${SHA}:refs/heads/ci/scf-abcdef012345-0`);
    expect(f.calls).toContain("git push --quiet origin --delete ci/scf-abcdef012345-0");
  });

  it("sends a failed commit once more, then reports the failure", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake({ workflows: WORKFLOWS, conclusions: ["failure", "failure"] });
    const r = await ask(f.base());
    expect(r.status).toBe("failed");
    expect(f.calls.filter((c) => c.startsWith("git push --quiet origin abc"))).toHaveLength(2);
    expect(r.report).toContain('job "tests 1 of 8" failure: npm test');
    expect(r.report).toContain("FAIL tests/a.test.ts > adds");
  });

  it("passes when the second try passes (a test that failed by chance)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake({ workflows: WORKFLOWS, conclusions: ["failure", "success"] });
    expect((await ask(f.base())).status).toBe("passed");
  });

  it.each([
    ["turned off", { workflows: WORKFLOWS }, { FACTORY_VAR_GITHUB_TESTS: "no" }, "turned off"],
    ["a test command that uses GitHub itself", { workflows: WORKFLOWS }, { FACTORY_VAR_TEST_CMD: "node scripts/github-tests.mjs" }, "itself"],
    ["a repository that is not on GitHub", { workflows: WORKFLOWS, remote: "/srv/git/app.git" }, {}, "not on github.com"],
    ["uncommitted changes", { workflows: WORKFLOWS, dirty: " M a.ts" }, {}, "not committed"],
    ["no workflows", {}, {}, "no GitHub Actions workflows"],
    ["no workflow for a ci/ branch", { workflows: { "x.yml": "on:\n  pull_request:\n" } }, {}, "ci/ branch"],
    ["a refused push", { workflows: WORKFLOWS, push: 1 }, {}, "push failed"],
    ["a run that never starts", { workflows: WORKFLOWS, none: true }, {}, "no workflow started"],
    ["a run that never ends", { workflows: WORKFLOWS, status: "in_progress" }, { GITHUB_TESTS_WAIT_SEC: "100" }, "did not finish"],
  ])("gives no answer for %s", async (_name, o, env, why) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake(o);
    const r = await ask(f.base({ GITHUB_TESTS_POLL_MS: "1000", ...env }));
    expect(r.status).toBe("none");
    expect(r.reason).toContain(why);
    // nothing runs a test: this tool only talks to git and gh
    expect(f.calls.every((c) => /^(git|gh) /.test(c))).toBe(true);
  });

  const TESTS = ".github/workflows/tests.yml";
  const MORE = ".github/workflows/more.yml";

  // Both files and every run carry the same name: only the file and the event tell them apart.
  it.each<[string, Array<[string, string?]>]>([
    ["only one has a run", [[TESTS]]],
    ["one has two runs", [[TESTS], [TESTS]]],
    ["the other ran for another event", [[TESTS], [MORE, "create"]]],
  ])("gives no answer for two workflows when %s", async (_n, ran) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake({ workflows: { ...WORKFLOWS, "more.yml": TESTS_YML }, ran });
    const r = await ask(f.base());
    expect(r).toEqual({ status: "none", reason: `no workflow started on GitHub for: ${MORE}` });
    expect(f.calls).toContain("git push --quiet origin --delete ci/scf-abcdef012345-0");
  });

  it("passes when every workflow ran for the push, also when the path carries a ref", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake({ workflows: { ...WORKFLOWS, "more.yml": TESTS_YML }, ran: [[`${TESTS}@ci/x`], [MORE]] });
    expect((await ask(f.base())).status).toBe("passed");
    expect(f.calls).toContain(`gh api repos/{owner}/{repo}/actions/runs?branch=ci%2Fscf-abcdef012345-0&head_sha=${SHA}&event=push&per_page=100`);
  });

  it("names the failed workflow when the log cannot be read", () => {
    const run = vi.fn((_c: string, args: string[]) => (args.includes("--log-failed") ? { status: 1, stdout: "", stderr: "blocked" } : { status: 0, stdout: JSON.stringify({ jobs: [] }), stderr: "" }));
    const text = failureReport(run, {}, "/w", [{ id: 1, name: "CI", conclusion: "failure", status: "completed", url: "u" }]);
    expect(text).toContain('Workflow "CI" ended as failure');
    expect(text).toContain("could not be read from here");
  });
});

describe("github-ci: the file and the verdict", () => {
  it("writes the answer for the commit and the test step reads it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "gci-"));
    const f = fake({ workflows: WORKFLOWS });
    await runCommand(f.base(), dir);
    expect(JSON.parse(readFileSync(join(dir, "github-tests.json"), "utf8")).status).toBe("passed");
    const v = verdictCommand(f.base(), dir);
    expect(v.code).toBe(0);
    expect(v.text).toContain("not run here");
  });

  it("answers for a github-tests command only when the step hands the answer over", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "gci-"));
    const f = fake({ workflows: WORKFLOWS });
    const env = { FACTORY_VAR_TEST_CMD: "node scripts/github-tests.mjs" };
    expect((await runCommand({ ...f.base(env), handoff: true }, dir)).status).toBe("passed");
    // A step without the hand-over does not reuse that answer either.
    const own = await runCommand(f.base(env), dir);
    expect(own).toMatchObject({ status: "none", reason: expect.stringContaining("itself") });
  });

  it("asks again only when the answer was none, not when it is known", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "gci-"));
    const f = fake({ workflows: WORKFLOWS });
    await runCommand(f.base(), dir);
    const pushes = () => f.calls.filter((c) => c.startsWith("git push --quiet origin abc")).length;
    await runCommand(f.base(), dir);
    expect(pushes()).toBe(1);
    writeFileSync(join(dir, "github-tests.json"), JSON.stringify({ sha: SHA, status: "none", reason: "x" }));
    await runCommand(f.base(), dir);
    expect(pushes()).toBe(2);
  });

  it("says failed with the report, and gives no answer for another commit or no file", () => {
    const dir = mkdtempSync(join(tmpdir(), "gci-"));
    const f = fake();
    expect(verdictCommand(f.base(), dir).code).toBe(2);
    writeFileSync(join(dir, "github-tests.json"), JSON.stringify({ sha: SHA, status: "failed", report: "FAIL tests/a.test.ts" }));
    const failed = verdictCommand(f.base(), dir);
    expect(failed.code).toBe(1);
    expect(failed.text).toContain("FAIL tests/a.test.ts");
    writeFileSync(join(dir, "github-tests.json"), JSON.stringify({ sha: "0".repeat(40), status: "passed", runs: [] }));
    expect(verdictCommand(f.base(), dir).code).toBe(2);
  });
});

describe("github-ci: an answer is kept for each commit", () => {
  const OTHER = "1".repeat(40);
  const kept = (dir: string, sha: string, result: object) => {
    mkdirSync(join(dir, ANSWERS_DIR), { recursive: true });
    writeFileSync(join(dir, ANSWERS_DIR, `${sha}.json`), JSON.stringify(result));
  };

  it("keeps each answer by commit, and the verdict reads it after the file moved on", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = newDir();
    const f = fake({ workflows: WORKFLOWS });
    await runCommand(f.base(), dir);
    expect(existsSync(join(dir, ANSWERS_DIR, `${SHA}.json`))).toBe(true);
    writeFileSync(join(dir, "github-tests.json"), JSON.stringify({ sha: OTHER, status: "passed", runs: [] }));
    expect(verdictCommand(f.base(), dir).code).toBe(0);
  });

  it("the helper reuses a kept answer without sending the commit", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = newDir();
    kept(dir, SHA, { sha: SHA, status: "failed", report: "FAIL x" });
    writeFileSync(join(dir, "github-tests.json"), JSON.stringify({ sha: OTHER, status: "passed", runs: [] }));
    const f = fake({ workflows: WORKFLOWS });
    const r = await runCommand(f.base(), dir);
    expect(r.status).toBe("failed");
    expect(f.calls.some((c) => c.startsWith("git push --quiet origin abc"))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "github-tests.json"), "utf8")).sha).toBe(SHA);
  });

  it("a kept answer with a wrong sha, a bad file name or the status none is ignored", () => {
    const dir = newDir();
    const f = fake();
    kept(dir, SHA, { sha: OTHER, status: "passed", runs: [] });
    expect(verdictCommand(f.base(), dir).code).toBe(2);
    kept(dir, SHA, { sha: SHA, status: "none", reason: "x" });
    expect(verdictCommand(f.base(), dir).code).toBe(2);
    expect(readAnswer(dir, "../escape")).toBeUndefined();
    expect(readAnswer(dir, SHA)).toBeUndefined();
  });

  it("asked: the latest file is for the commit that is checked out, whatever its answer", () => {
    const dir = newDir();
    const f = fake();
    const latest = (result: object) => writeFileSync(join(dir, "github-tests.json"), JSON.stringify(result));
    expect(askedCommand(f.base(), dir)).toBe(false);
    latest({ sha: SHA, status: "none", reason: "x" });
    expect(askedCommand(f.base(), dir)).toBe(true);
    kept(dir, SHA, { sha: SHA, status: "passed", runs: [] });
    latest({ sha: OTHER, status: "passed", runs: [] });
    expect(askedCommand(f.base(), dir)).toBe(false);
    latest({ sha: SHA, status: "failed", report: "x" });
    expect(askedCommand(f.base(), dir)).toBe(true);
  });
});

const OLD = "ci/scf-aaaaaaaaaaaa-5";
const folderOf = (dir: string) => join(dir, BRANCHES_DIR);
const newDir = () => mkdtempSync(join(tmpdir(), "gci-"));
const leave = (dir: string, file: string, content: string) => {
  mkdirSync(folderOf(dir), { recursive: true });
  writeFileSync(join(folderOf(dir), file), content);
};
/** A record written at fake time 0 unless `at` says otherwise. */
const record = (host: string, branch = OLD, at = new Date(0).toISOString()) => JSON.stringify({ branch, pid: 4242, host, at });
const deletes = (calls: string[]) => calls.filter((c) => c.includes("--delete"));
const pushes = (calls: string[]) => calls.filter((c) => c.startsWith("git push --quiet origin abc"));
const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });

describe("github-ci: the time budget", () => {
  it("gives no answer, and sends the commit once, when no time is left for a second try", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake({ workflows: WORKFLOWS, conclusions: ["failure"] });
    const r = await runCommand(f.base({ GITHUB_TESTS_BUDGET_SEC: "100", GITHUB_TESTS_POLL_MS: "60000" }), newDir());
    expect(r.status).toBe("none");
    expect(r.reason).toContain("no time left");
    expect(pushes(f.calls)).toHaveLength(1);
    expect(f.calls).toContain("git push --quiet origin --delete ci/scf-abcdef012345-0");
  });

  it.each([["2900"], ["600"]])("ends inside the budget and the clean-up when the second try never finishes (budget %s s)", async (budget) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake({ workflows: WORKFLOWS, conclusions: ["failure"], stallFrom: 1 });
    const dir = newDir();
    const r = await runCommand(f.base({ GITHUB_TESTS_BUDGET_SEC: budget }), dir);
    expect(r).toMatchObject({ status: "none", reason: expect.stringContaining("did not finish") });
    expect(f.now()).toBeLessThanOrEqual((Number(budget) + 300) * 1000);
    expect(pushes(f.calls)).toHaveLength(2);
    expect(deletes(f.calls)).toHaveLength(2);
    expect(readdirSync(folderOf(dir))).toEqual([]);
  });

  it("starts no command after the deadline, and cuts the preflight calls to the time left", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const gone = fake({ workflows: WORKFLOWS });
    const none = await ask({ ...gone.base(), end: 0 });
    expect(none).toMatchObject({ status: "none", reason: expect.stringContaining("no time left") });
    expect(gone.calls).toEqual([]);

    const f = fake({ workflows: WORKFLOWS });
    await ask({ ...f.base(), end: 1500 });
    expect(f.run.mock.calls.length).toBeGreaterThan(0);
    expect((f.run.mock.calls as unknown[][]).every((c) => (c[2] as { timeout: number }).timeout <= 1500)).toBe(true);
  });

  it("stops the retries of a refused push at the deadline", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake({ workflows: WORKFLOWS, push: 1 });
    const r = await runCommand(f.base({ GITHUB_TESTS_BUDGET_SEC: "50", GITHUB_TESTS_POLL_MS: "30000" }), newDir());
    expect(r.reason).toContain("push failed");
    expect(pushes(f.calls)).toHaveLength(2);
  });

  it("reads no log of a failed run after its time is over", () => {
    const run = vi.fn(() => ({ status: 0, stdout: "{}", stderr: "" }));
    const text = failureReport(run, {}, "/w", [{ id: 1, name: "CI", conclusion: "failure", status: "completed", url: "u" }], 0, () => 1);
    expect(text).toContain("(not read: no time left)");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("github-ci: a branch that is left behind", () => {
  it("writes the branch down before it pushes, and clears the record when the branch is deleted", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = newDir();
    const file = join(folderOf(dir), "ci_scf-abcdef012345-0.json");
    let seen: { branch: string; pid: number; host: string } | undefined;
    const f = fake({ workflows: WORKFLOWS, onPush: (args) => { if (!args.includes("--delete") && existsSync(file)) seen = JSON.parse(readFileSync(file, "utf8")); } });
    await runCommand(f.base(), dir);
    expect(seen).toMatchObject({ branch: "ci/scf-abcdef012345-0", pid: process.pid });
    expect(readdirSync(folderOf(dir))).toEqual([]);
  });

  it("removes a branch whose deletion failed on the next run, before it pushes the new one", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = newDir();
    const opts: Fake = { workflows: WORKFLOWS, del: "fail" };
    const f = fake(opts);
    const env = { GITHUB_TESTS_POLL_MS: "1000" };
    await runCommand(f.base(env), dir);
    expect(readdirSync(folderOf(dir))).toEqual(["ci_scf-abcdef012345-0.json"]);
    opts.del = "ok";
    rmSync(join(dir, "github-tests.json"));
    rmSync(join(dir, "github-answers"), { recursive: true, force: true }); // the kept answer would be reused: ask again
    f.tick(50_000);
    const before = f.calls.length;
    await runCommand({ ...f.base(env), alive: () => false }, dir);
    const second = f.calls.slice(before);
    const old = second.indexOf("git push --quiet origin --delete ci/scf-abcdef012345-0");
    expect(old).toBeGreaterThanOrEqual(0);
    expect(old).toBeLessThan(second.findIndex((c) => c.startsWith("git push --quiet origin abc")));
    expect(readdirSync(folderOf(dir))).toEqual([]);
  });

  it("does not trust a live process id when the record is older than a helper can live (the id may be reused)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = newDir();
    leave(dir, "x.json", record("h1"));
    const f = fake({ workflows: WORKFLOWS });
    f.tick(HELPER_LIFE_SEC * 1000 + 1000);
    await runCommand({ ...f.base(), host: "h1", alive: () => true }, dir);
    expect(f.calls).toContain(`git push --quiet origin --delete ${OLD}`);
    expect(readdirSync(folderOf(dir))).toEqual([]);
  });

  it("removes a record without a valid time, as stale", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = newDir();
    leave(dir, "x.json", record("h1", OLD, "not a time"));
    const f = fake({ workflows: WORKFLOWS });
    await runCommand({ ...f.base(), host: "h1", alive: () => true }, dir);
    expect(f.calls).toContain(`git push --quiet origin --delete ${OLD}`);
    expect(readdirSync(folderOf(dir))).toEqual([]);
  });

  it("counts a branch that is not on GitHub any more as removed", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = newDir();
    leave(dir, "x.json", record("h1"));
    const f = fake({ workflows: WORKFLOWS, del: "gone" });
    await runCommand({ ...f.base(), host: "h1", alive: () => false }, dir);
    expect(f.calls).toContain(`git push --quiet origin --delete ${OLD}`);
    expect(readdirSync(folderOf(dir))).toEqual([]);
  });

  it("leaves the record of a helper that is still running in this container", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = newDir();
    leave(dir, "x.json", record("h1"));
    const f = fake({ workflows: WORKFLOWS });
    await runCommand({ ...f.base(), host: "h1", alive: () => true }, dir);
    expect(f.calls).not.toContain(`git push --quiet origin --delete ${OLD}`);
    expect(readdirSync(folderOf(dir))).toEqual(["x.json"]);
  });

  it("removes the branch of another container even when its process id is alive here", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = newDir();
    leave(dir, "x.json", record("other-container"));
    const f = fake({ workflows: WORKFLOWS });
    await runCommand({ ...f.base(), host: "h1", alive: () => true }, dir);
    expect(f.calls).toContain(`git push --quiet origin --delete ${OLD}`);
    expect(readdirSync(folderOf(dir))).toEqual([]);
  });

  it("never pushes a name that is not a ci/scf branch, and removes that record", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = newDir();
    leave(dir, "a.json", record("h1", "main"));
    leave(dir, "b.json", "not json");
    const f = fake({ workflows: WORKFLOWS });
    await runCommand({ ...f.base(), host: "h1", alive: () => false }, dir);
    expect(f.calls.some((c) => c.includes("--delete main"))).toBe(false);
    expect(readdirSync(folderOf(dir))).toEqual([]);
  });

  it("keeps a record that cannot be read, and goes on", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = newDir();
    mkdirSync(join(folderOf(dir), "unreadable.json"), { recursive: true });
    const f = fake({ workflows: WORKFLOWS });
    const r = await runCommand({ ...f.base(), host: "h1", alive: () => false }, dir);
    expect(r.status).toBe("passed");
    expect(deletes(f.calls)).toEqual(["git push --quiet origin --delete ci/scf-abcdef012345-0"]);
    expect(readdirSync(folderOf(dir))).toEqual(["unreadable.json"]);
  });

  it("writes no record, and creates no folder, without a run folder", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake({ workflows: WORKFLOWS });
    expect((await ask(f.base())).status).toBe("passed");
  });

  it("matches the runs by the workflow file, also when the name of the workflow has a quote", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const yml = "name: 'Tests'' suite'\non:\n  push:\n    branches: [\"ci/**\"]\njobs: {}\n";
    const f = fake({ workflows: { "tests.yml": yml }, runName: "Tests' suite" });
    const r = await ask(f.base());
    expect(r.status).toBe("passed");
    expect(r.runs[0].name).toBe("Tests' suite");
  });

  it("persists a record, pushes the branch, and removes both on the next run (a local repository, real git)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const root = newDir();
    const bare = join(root, "origin.git");
    const work = join(root, "work");
    mkdirSync(work);
    expect(git(root, "init", "--quiet", "--bare", bare).status).toBe(0);
    git(work, "init", "--quiet");
    git(work, "remote", "add", "origin", bare);
    expect(git(work, "commit", "--quiet", "--allow-empty", "-m", "x").status).toBe(0);
    const dir = newDir();
    const branch = "ci/scf-aaaaaaaaaaaa-1";
    const o = { run: spawnSync, env: process.env, cwd: work, now: () => 0, dir, host: "h1", pid: 4242 };
    remember(o, branch);
    expect(readdirSync(join(dir, BRANCHES_DIR))).toEqual(["ci_scf-aaaaaaaaaaaa-1.json"]);
    expect(git(work, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`).status).toBe(0);
    expect(git(bare, "branch", "--list").stdout).toContain(branch);
    // the next run, in another container: the record is stale, so the branch is deleted and the record goes
    const removed = await cleanLeftBranches({ ...o, host: "h2", alive: () => false }, dir);
    expect(removed).toEqual([branch]);
    expect(git(bare, "branch", "--list").stdout).toBe("");
    expect(readdirSync(join(dir, BRANCHES_DIR))).toEqual([]);
  });

  it("takes the wording of git for a branch that is not there (a local repository)", () => {
    const root = newDir();
    const bare = join(root, "origin.git");
    const work = join(root, "work");
    mkdirSync(work);
    expect(git(root, "init", "--quiet", "--bare", bare).status).toBe(0);
    git(work, "init", "--quiet");
    git(work, "remote", "add", "origin", bare);
    expect(git(work, "commit", "--quiet", "--allow-empty", "-m", "x").status).toBe(0);
    expect(git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ci/scf-aaaaaaaaaaaa-1").status).toBe(0);
    const o = { run: spawnSync, env: process.env, cwd: work, now: () => 0 };
    expect(() => deleteBranch(o, "ci/scf-aaaaaaaaaaaa-1", 1e12)).not.toThrow();
    expect(() => deleteBranch(o, "ci/scf-aaaaaaaaaaaa-1", 1e12)).not.toThrow();
    expect(git(bare, "branch", "--list").stdout).toBe("");
  });
});

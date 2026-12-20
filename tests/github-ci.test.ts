import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error a tool without types
import { ask, failureReport, isGithubUrl, runCommand, startsOnCiPush, verdictCommand } from "../tools/github-ci.mjs";

const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const TESTS_YML = "name: Tests\non:\n  push:\n    branches: [\"ci/**\"]\n  pull_request:\n    branches: [develop]\njobs: {}\n";

/** A fake git and gh: every call is recorded; `o` says what GitHub answers. */
function fake(o: { remote?: string; dirty?: string; workflows?: Record<string, string>; push?: number; conclusions?: string[]; status?: string; none?: boolean; ran?: Array<[path: string, event?: string]> } = {}) {
  const calls: string[] = [];
  const answers = [...(o.conclusions ?? ["success"])];
  let current = "success";
  const run = vi.fn((command: string, args: string[]) => {
    calls.push(`${command} ${args.join(" ")}`);
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    if (command === "git") {
      if (args[0] === "remote") return ok(o.remote ?? "https://github.com/acme/app.git".replace(/\.git$/, ""));
      if (args[0] === "status") return ok(o.dirty);
      if (args[0] === "rev-parse") return ok(SHA);
      if (args[0] === "ls-tree") return o.workflows ? ok(Object.keys(o.workflows).join("\n")) : { status: 128, stdout: "", stderr: "fatal: not a tree object" };
      if (args[0] === "show") return ok((o.workflows ?? {})[args[1]!.split("/").pop()!] ?? "");
      if (args.includes("--delete")) return ok();
      if (args[0] === "push") {
        current = answers.shift() ?? current; // every push is a new try on GitHub
        return { status: o.push ?? 0, stdout: "", stderr: "denied" };
      }
    }
    if (command === "gh" && args[0] === "api") {
      const runs = (o.none ? [] : (o.ran ?? [[".github/workflows/tests.yml"]])).map(([path, event = "push"], i) => (
        { id: 7 + i, path, event, head_sha: SHA, name: "CI", status: o.status ?? "completed", conclusion: current, html_url: "https://github.com/acme/app/actions/runs/7" }
      ));
      return ok(JSON.stringify({ workflow_runs: runs }));
    }
    if (command === "gh" && args[1] === "view" && args.includes("jobs")) return ok(JSON.stringify({ jobs: [{ name: "tests 1 of 8", conclusion: "failure", steps: [{ name: "npm test", conclusion: "failure" }, { name: "setup", conclusion: "success" }] }] }));
    if (command === "gh" && args[1] === "view") return ok("tests\tnpm test\t2026-01-01T00:00:00.0000000Z FAIL tests/a.test.ts > adds\ntests\tnpm test\t2026-01-01T00:00:01.0000000Z Error: boom");
    return ok();
  });
  let time = 0;
  const base = (env: Record<string, string> = {}) => ({ run, env, cwd: "/work", now: () => time, sleep: async (ms: number) => void (time += ms) });
  return { run, calls, base };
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

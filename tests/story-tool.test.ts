import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const TOOL = resolve("tools/story");
const STORE = resolve("dist/stories/store.js");
const FAKE_GH = resolve("tests/fixtures/fake-gh.sh");
let tmp: string;
let log: string;

beforeEach(() => {
  if (!existsSync(STORE)) throw new Error("dist/stories/store.js is missing — run `npm run build` first");
  tmp = mkdtempSync(join(tmpdir(), "story-tool-"));
  log = join(tmp, "gh.log");
  writeFileSync(log, "");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function run(args: string[], o: { input?: string; env?: Record<string, string | undefined>; tool?: string } = {}) {
  return spawnSync(process.execPath, [o.tool ?? TOOL, ...args], {
    input: o.input ?? "", cwd: tmp, encoding: "utf8",
    env: { PATH: process.env.PATH, FACTORY_GH_BIN: FAKE_GH, FAKE_GH_LOG: log, FACTORY_VAR_GITHUB_REPO: "o/r", FACTORY_VAR_ISSUE: "7", ...o.env } as NodeJS.ProcessEnv,
  });
}
const ghLog = () => readFileSync(log, "utf8");
const ISSUE = JSON.stringify({ number: 7, title: "T", body: "B", updatedAt: "2026-01-01T00:00:00Z" });

describe("tools/story reads", () => {
  it("view prints the issue JSON unchanged", () => {
    const r = run(["view"], { env: { FAKE_GH_ISSUE_JSON: ISSUE } });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${ISSUE}\n`);
    expect(ghLog()).toContain("gh issue view 7 --repo o/r --json body,number,title,updatedAt");
  });

  it("comments prints the lines unchanged, and an empty answer is empty", () => {
    const lines = '{"id":1,"body":"a"}\n{"id":2,"body":"b"}\n';
    expect(run(["comments"], { env: { FAKE_GH_ISSUE_COMMENTS_JSONL: lines } }).stdout).toBe(lines);
    const empty = run(["comments"], { env: { FAKE_GH_ISSUE_COMMENTS_JSONL: "" } });
    expect(empty.status).toBe(0);
    expect(empty.stdout).toBe("");
  });

  it("foundry-comments prints the ids", () => {
    const r = run(["foundry-comments"], { env: { FAKE_GH_FOUNDRY_COMMENTS_JSON: "[2]" } });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("[2]");
  });

  it("body and text print what gh prints", () => {
    const body = run(["body"], { env: { FAKE_GH_ISSUE_BODIES: JSON.stringify({ 7: "Do it" }) } });
    expect(body.stdout).toBe("Do it\n");
    const text = run(["text"]);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("# #7: Add a feature\nhttps://github.com/owner/repo/issues/7\n");
    expect(ghLog()).toContain("--json number,title,body,url,labels,comments --jq");
  });

  it("a 404 gives exit 1, no stdout and gh's text", () => {
    const r = run(["view"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("Not Found");
  });
});

describe("tools/story comment", () => {
  it("passes the text unchanged on stdin and prints the link", () => {
    const text = "a $(x) `y` \"q\" 'r'\nline two\n";
    const r = run(["comment"], { input: text });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("https://github.com/owner/repo/issues/7#issuecomment-1\n");
    expect(ghLog()).toContain("gh issue comment 7 --repo o/r --body-file -\n--- comment on #7:\n" + text);
  });

  it("shows gh's text when the call fails", () => {
    const r = run(["comment"], { input: "x", env: { FAKE_GH_FAIL: "issue comment", FAKE_GH_FAIL_TEXT: "gh exploded" } });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("gh exploded");
  });

  it("--marker posts once: the same text again makes no second post and prints the same link", () => {
    const marker = "<!-- claude-factory run=r-1 plan -->";
    const text = `the plan\n\n${marker}\n`;
    const env = { FAKE_GH_COMMENTS_FROM_LOG: "1" };
    const a = run(["comment", "--marker", marker], { input: text, env });
    const b = run(["comment", "--marker", marker], { input: text, env });
    expect(a.status, a.stderr).toBe(0);
    expect(b.status, b.stderr).toBe(0);
    expect(a.stdout).toBe("https://github.com/owner/repo/issues/7#issuecomment-1\n");
    expect(b.stdout).toBe(a.stdout);
    expect(ghLog().split("--- comment on #7:").length - 1).toBe(1);
  });
});

describe("tools/story create", () => {
  it("creates with the text on stdin, labels as given, and prints the address", () => {
    const r = run(["create", "--title", "--odd $(x) title", "--label", "a", "--label", "b"], { input: "Body $(y)\nmore", env: { FACTORY_VAR_ISSUE: undefined } });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("https://github.com/owner/repo/issues/101\n");
    expect(ghLog()).toContain("--- created issue: issue create --repo o/r --title --odd $(x) title --body-file - --label a --label b\nBody $(y)\nmore");
  });

  it("works without a label", () => {
    expect(run(["create", "--title", "T"], { input: "x" }).status).toBe(0);
    expect(ghLog()).not.toContain("--label");
  });

  it("takes --timeout-sec and still creates the story", () => {
    const r = run(["create", "--title", "T", "--timeout-sec", "30"], { input: "x" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("https://github.com/owner/repo/issues/101\n");
  });

  it("stops gh at --timeout-sec: exit 1, the timeout text, and the gh process is gone", async () => {
    const hold = join(tmp, "hold");
    const pidFile = join(tmp, "gh.pid");
    writeFileSync(hold, "");
    let pid = 0;
    const alive = (p: number) => {
      try {
        process.kill(p, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code !== "ESRCH";
      }
    };
    try {
      // the outer deadline of spawnSync is the test's own: a broken time limit fails the test instead of hanging the worker
      const r = spawnSync(process.execPath, [TOOL, "create", "--title", "T", "--timeout-sec", "1"], {
        input: "x", cwd: tmp, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL",
        env: { PATH: process.env.PATH, FACTORY_GH_BIN: FAKE_GH, FAKE_GH_LOG: log, FACTORY_VAR_GITHUB_REPO: "o/r", FAKE_GH_HOLD: hold, FAKE_GH_HOLD_ON: "issue create", FAKE_GH_PIDFILE: pidFile } as NodeJS.ProcessEnv,
      });
      expect(r.error).toBeUndefined();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("timeout");
      pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      // the recorded process must end: polled with a bound, not a fixed wait
      const until = Date.now() + 10_000;
      while (alive(pid) && Date.now() < until) await new Promise((done) => setTimeout(done, 50));
      expect(alive(pid)).toBe(false);
    } finally {
      rmSync(hold, { force: true });
      if (pid > 0 && alive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* it ended on its own */
        }
      }
    }
    // gh was stopped while it waited, so nothing is created once the hold is gone
    expect(ghLog()).not.toContain("--- created issue");
  });

  it("fails when gh cannot set a label", () => {
    const r = run(["create", "--title", "T", "--label", "nope"], { input: "x", env: { FAKE_GH_FAIL: "issue create", FAKE_GH_FAIL_TEXT: "could not add label" } });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("could not add label");
  });
});

describe("tools/story refuses bad input before gh runs", () => {
  it.each([
    [[], {}],
    [["constructor"], {}],
    [["nope"], {}],
    [["view", "extra"], {}],
    [["comment", "--body", "x"], {}],
    [["comment", "--marker", "<!-- x -->"], {}],
    [["comment", "--marker", ""], {}],
    [["view"], { FACTORY_VAR_GITHUB_REPO: "" }],
    [["view"], { FACTORY_VAR_GITHUB_REPO: "o" }],
    [["view"], { FACTORY_VAR_GITHUB_REPO: "--repo" }],
    [["view"], { FACTORY_VAR_ISSUE: "" }],
    [["view"], { FACTORY_VAR_ISSUE: "0" }],
    [["view"], { FACTORY_VAR_ISSUE: "1;x" }],
    [["view"], { FACTORY_VAR_ISSUE: "--help" }],
    [["create"], {}],
    [["create", "--title"], {}],
    [["create", "--title", ""], {}],
    [["create", "--title", "T", "--unknown", "x"], {}],
    [["create", "--title", "T", "stray"], {}],
    [["create", "--title", "T", "--timeout-sec", "0"], {}],
    [["create", "--title", "T", "--timeout-sec", "3601"], {}],
    [["create", "--title", "T", "--timeout-sec", "x"], {}],
  ] as [string[], Record<string, string>][])("%j %j", (args, env) => {
    const r = run(args, { input: "x", env });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^story: /);
    expect(r.stdout).toBe("");
    expect(ghLog()).toBe("");
  });
});

describe("tools/story ci-last", () => {
  const sha = "a".repeat(40);
  const runs = JSON.stringify({ total_count: 1, workflow_runs: [{ workflow_id: 7, name: "CI", status: "completed", conclusion: "failure", head_sha: sha, created_at: "2026-01-02T00:00:00Z", html_url: "https://github.com/o/r/actions/runs/9" }] });

  it("prints the newest completed run of each workflow as JSON", () => {
    const r = run(["ci-last", "--branch", "develop"], { env: { FAKE_GH_CI_RUNS: runs } });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ state: "red", runs: [{ workflow: "CI", conclusion: "failure", sha, url: "https://github.com/o/r/actions/runs/9", at: "2026-01-02T00:00:00.000Z" }] });
    expect(ghLog()).toContain("gh api repos/o/r/actions/runs?branch=develop&status=completed&per_page=100");
  });

  it("says none when there are no runs", () => {
    expect(JSON.parse(run(["ci-last", "--branch", "develop"]).stdout)).toEqual({ state: "none", runs: [] });
  });

  it("needs --branch, refuses a local project before any call, and fails when gh fails", () => {
    expect(run(["ci-last"]).status).toBe(1);
    const local = run(["ci-last", "--branch", "develop"], { env: { FACTORY_VAR_GITHUB_REPO: "local:app-0123abcd" } });
    expect(local.status).toBe(1);
    expect(local.stderr).toContain("CI is not available for a local project");
    expect(ghLog()).toBe("");
    const bad = run(["ci-last", "--branch", "develop"], { env: { FAKE_GH_FAIL_API: "ci" } });
    expect(bad.status).toBe(1);
    expect(bad.stdout).toBe("");
  });
});

describe("tools/story CI runs and permission", () => {
  const failed = (runs: string, args = ["ci-failed-run", "--branch", "feat"]) => run(args, { env: { FAKE_GH_CI_RUNS: runs } });

  it("ci-failed-run prints the id of the first run, or nothing", () => {
    const r = failed('{"workflow_runs":[{"id":4242}]}');
    expect([r.status, r.stdout]).toEqual([0, "4242\n"]);
    const none = failed('{"workflow_runs":[]}');
    expect([none.status, none.stdout]).toEqual([0, ""]);
    expect(run(["ci-failed-run", "--branch", "feat"]).stdout).toBe("123\n");
  });

  it("ci-failed-run refuses an answer that is not a runs list, with no output", () => {
    const r = failed("not json");
    expect([r.status, r.stdout]).toEqual([1, ""]);
    expect(r.stderr).toBe("story: the CI answer could not be read\n");
  });

  it("ci-failed-run fails when gh fails, and needs a good --branch before any call", () => {
    const bad = run(["ci-failed-run", "--branch", "feat"], { env: { FAKE_GH_FAIL_API: "ci" } });
    expect([bad.status, bad.stdout]).toEqual([1, ""]);
    for (const args of [["ci-failed-run"], ["ci-failed-run", "--branch", "-x"], ["ci-failed-run", "--branch", ""]]) {
      expect(run(args).status).toBe(1);
    }
    expect(ghLog()).toContain("status=failure");
    expect(ghLog().match(/gh /g)).toHaveLength(1);
  });

  it("ci-run and ci-failed-log pass gh's text and exit status through", () => {
    const summary = "workflow: CI\ncommit: abc\nbranch: feat\nurl: https://example.invalid/r/31";
    expect(run(["ci-run", "31"], { env: { FAKE_GH_RUN_SUMMARY: summary } }).stdout).toBe(`${summary}\n`);
    const text = "line 1\nline 2\nline 3";
    expect(run(["ci-failed-log", "31"], { env: { FAKE_GH_FAILED_LOG: text } }).stdout).toBe(`${text}\n`);
    const bad = run(["ci-failed-log", "31"], { env: { FAKE_GH_FAIL: "run view" } });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("boom");
  });

  it.each([["0"], ["abc"], ["1".repeat(16)], [undefined]])("refuses the run number %s before any gh call", (n) => {
    for (const sub of ["ci-run", "ci-failed-log"]) {
      const r = run(n === undefined ? [sub] : [sub, n]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("give the CI run number");
    }
    expect(ghLog()).toBe("");
  });

  it("refuses a run number that looks like a flag with the usage text", () => {
    const r = run(["ci-run", "-1"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("usage: story");
    expect(ghLog()).toBe("");
  });

  it("refuses every ci command for a local project before any gh call", () => {
    for (const args of [["ci-failed-run", "--branch", "feat"], ["ci-run", "31"], ["ci-failed-log", "31"], ["ci-last", "--branch", "feat"]]) {
      const r = run(args, { env: { FACTORY_VAR_GITHUB_REPO: "local:app-0123abcd" } });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("CI is not available for a local project");
    }
    expect(ghLog()).toBe("");
  });

  it("permission prints the permission of a login, and fails when the lookup fails", () => {
    expect(run(["permission", "alice"]).stdout).toBe("write\n");
    expect(run(["permission", "alice"], { env: { FAKE_GH_READONLY: "alice" } }).stdout).toBe("read\n");
    const bad = run(["permission", "alice"], { env: { FAKE_GH_PERMISSION: "fail" } });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("502");
  });

  it("permission refuses a bad login before any gh call", () => {
    for (const l of ["a/b", "a b", "a".repeat(40), "a$(x)"]) {
      const r = run(["permission", l]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("give a login");
    }
    expect(run(["permission", "-x"]).stderr).toContain("usage: story");
    expect(run(["permission"]).stderr).toContain("give a login");
    expect(ghLog()).toBe("");
  });
});

describe("tools/story environment", () => {
  it("an empty FACTORY_GH_BIN means gh on the PATH", () => {
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    copyFileSync(FAKE_GH, join(bin, "gh"));
    spawnSync("chmod", ["+x", join(bin, "gh")]);
    const r = run(["view"], { env: { FACTORY_GH_BIN: "", PATH: `${bin}:${process.env.PATH}`, FAKE_GH_ISSUE_JSON: ISSUE } });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${ISSUE}\n`);
  });

  it("says so when the compiled store is missing", () => {
    const lone = join(tmp, "lone");
    mkdirSync(lone);
    copyFileSync(TOOL, join(lone, "story"));
    const r = run(["view"], { tool: join(lone, "story") });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("story: could not load the story store");
    expect(ghLog()).toBe("");
  });
});

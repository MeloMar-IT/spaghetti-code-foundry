// `story` on a repository whose code platform a plugin supplies (#1876): pr-open and pr-merge go through the request folder of the
// step; every other pr- and ci- command is refused and calls no gh. The tool is started as a process (it is a script); the "server"
// is this test, which reads the request file and writes the answer file.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const STORY = join(import.meta.dirname, "..", "tools", "story");
let root: string;
let ghLog: string;
let fakeGh: string;
let n = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "story-platform-"));
  ghLog = join(root, "gh.log");
  fakeGh = join(root, "gh");
  writeFileSync(fakeGh, `#!/bin/sh\necho "$@" >> "${ghLog}"\n`);
  chmodSync(fakeGh, 0o755);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}
// Every child this file starts is stopped after each test, also when the test fails (its request folder waits for an answer).
const running: { child: ChildProcess; done: Promise<Ran> }[] = [];
afterEach(async () => {
  for (const { child, done } of running.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await done;
  }
});

function story(args: string[], o: { dir?: string; stdin?: string; env?: Record<string, string | undefined>; cwd?: string } = {}): { done: Promise<Ran> } {
  const env: Record<string, string | undefined> = { ...process.env, FACTORY_NO_PUSH: undefined, SCF_NO_PUSH: undefined, FACTORY_CODE_PLATFORM: "fake", FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_GH_BIN: fakeGh, ...(o.dir ? { FACTORY_PLATFORM_REQUESTS: o.dir } : { FACTORY_PLATFORM_REQUESTS: undefined }), ...o.env };
  const child = spawn(process.execPath, [STORY, ...args], { env: env as NodeJS.ProcessEnv, cwd: o.cwd ?? root, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  child.stdin.end(o.stdin ?? "");
  const done = new Promise<Ran>((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
  running.push({ child, done });
  return { done };
}
const folder = () => {
  const dir = join(root, `req${++n}`);
  mkdirSync(dir);
  return dir;
};
const ghCalls = () => (existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "");

/** Waits for the request file, answers it, and gives the request. */
async function serve(dir: string, answer: unknown): Promise<unknown> {
  await vi.waitFor(() => expect(readdirSync(dir).some((f) => f.endsWith(".req.json"))).toBe(true), { timeout: 10_000 });
  const name = readdirSync(dir).find((f) => f.endsWith(".req.json"))!;
  const request = JSON.parse(readFileSync(join(dir, name), "utf8")) as unknown;
  writeFileSync(join(dir, name.replace(".req.json", ".res.json")), typeof answer === "string" ? answer : JSON.stringify(answer));
  return request;
}

describe("story pr-open and pr-merge on a plugin platform", () => {
  it("writes one request, prints the address as the last line and exits 0", async () => {
    const dir = folder();
    const run = story(["pr-open", "--head", "feat/x", "--base", "main", "--title", "T", "--draft"], { dir, stdin: "Body text\n" });
    const request = await serve(dir, { outcome: "done", output: "https://code.example/acme/app/changes/1" });
    const res = await run.done;
    expect(request).toEqual({ op: "pull-request", head: "feat/x", base: "main", title: "T", body: "Body text\n", draft: true });
    expect(res.code).toBe(0);
    expect(res.stdout.trim().split("\n").pop()).toBe("https://code.example/acme/app/changes/1");
    expect(ghCalls()).toBe("");
    expect(readdirSync(dir).filter((f) => f.endsWith(".res.json"))).toEqual([]);
  });

  it("sends no body field for an empty stdin", async () => {
    const dir = folder();
    const run = story(["pr-open", "--head", "feat/x", "--base", "main", "--title", "T"], { dir });
    const request = await serve(dir, { outcome: "done", output: "https://code.example/1" });
    expect(request).toEqual({ op: "pull-request", head: "feat/x", base: "main", title: "T" });
    expect((await run.done).code).toBe(0);
  });

  it("writes the merge request for pr-merge", async () => {
    const dir = folder();
    const run = story(["pr-merge", "feat/x"], { dir });
    expect(await serve(dir, { outcome: "done", output: "merged pull request 1 as abc" })).toEqual({ op: "merge", head: "feat/x" });
    const res = await run.done;
    expect([res.code, res.stdout]).toEqual([0, "merged pull request 1 as abc\n"]);
  });

  it("exits 1 with the text on stderr for a failed or refused answer, and for an answer of a wrong shape", async () => {
    const cases = [
      { answer: { outcome: "failed", output: "no known outcome" }, text: "no known outcome" },
      { answer: { outcome: "refused", output: "not allowed" }, text: "not allowed" },
      { answer: { outcome: "done" }, text: "not valid" },
    ];
    for (const { answer, text } of cases) {
      const dir = folder();
      const run = story(["pr-merge", "feat/x"], { dir });
      await serve(dir, answer);
      const res = await run.done;
      expect(res.code, text).toBe(1);
      expect(res.stderr, text).toContain(text);
      expect(res.stdout, text).toBe("");
    }
  });

  it("takes the base from origin/HEAD, or asks for --base", async () => {
    const dir = folder();
    const res = await story(["pr-open", "--head", "feat/x", "--title", "T"], { dir, cwd: mkdtempSync(join(root, "nogit-")) }).done;
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("give --base");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses without a request folder, writing nothing and calling no gh", async () => {
    const res = await story(["pr-open", "--head", "feat/x", "--base", "main", "--title", "T"]).done;
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("repo_access: true");
    expect(res.stderr).toContain("Docker image");
    expect(ghCalls()).toBe("");
  });

  it("refuses below the autonomy level delivery-handoff and writes no request", async () => {
    const dir = folder();
    for (const args of [["pr-open", "--head", "feat/x", "--base", "main", "--title", "T"], ["pr-merge", "feat/x"]]) {
      const res = await story(args, { dir, env: { FACTORY_NO_PUSH: "1" } }).done;
      expect(res.code, args[0]).toBe(1);
      expect(res.stderr.length, args[0]).toBeGreaterThan(0);
    }
    expect(readdirSync(dir)).toEqual([]);
    expect(ghCalls()).toBe("");
  });

  it("refuses every other pr- and ci- command before any gh call", async () => {
    for (const args of [["pr-find", "feat/x"], ["pr-review-decision", "feat/x"], ["pr-review-comments", "3"], ["pr-list", "--head", "a", "--base", "b"], ["pr-text", "3"], ["pr-merge-state", "feat/x"]]) {
      const res = await story(args, { dir: folder() }).done;
      expect(res.code, args[0]).toBe(1);
      expect(res.stderr, args[0]).toContain(`story ${args[0]} is not available on code platform fake yet`);
    }
    expect(ghCalls()).toBe("");
  });

  it("refuses pr-merge --match-head, writing no request and calling no gh (#1861)", async () => {
    const dir = folder();
    const res = await story(["pr-merge", "feat/x", "--match-head", "a".repeat(40)], { dir }).done;
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("story pr-merge --match-head is not available on code platform fake yet");
    expect(readdirSync(dir)).toEqual([]);
    expect(ghCalls()).toBe("");
  });

  it("refuses a name that is not a platform name", async () => {
    const res = await story(["pr-find", "feat/x"], { env: { FACTORY_CODE_PLATFORM: "Bad Name" } }).done;
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("not the name of a code platform");
  });

  it("writes the edit request of pr-edit with the text from stdin, prints nothing and calls no gh (#1891)", async () => {
    const dir = folder();
    const run = story(["pr-edit", "3", "--title", "T2"], { dir, stdin: "new text" });
    expect(await serve(dir, { outcome: "done", output: "" })).toEqual({ op: "edit", id: 3, title: "T2", body: "new text" });
    const res = await run.done;
    expect([res.code, res.stdout]).toEqual([0, ""]);
    expect(ghCalls()).toBe("");
  });

  it("sends an empty text of pr-edit as an empty body, and exits 1 with the text of a failed answer (#1891)", async () => {
    const dir = folder();
    const run = story(["pr-edit", "3", "--title", "T2"], { dir });
    expect(await serve(dir, { outcome: "failed", output: "no known outcome" })).toEqual({ op: "edit", id: 3, title: "T2", body: "" });
    const res = await run.done;
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("no known outcome");
    expect(ghCalls()).toBe("");
  });

  it("writes no request for pr-edit with an empty title or a text over 65536 characters (#1891)", async () => {
    const dir = folder();
    const empty = await story(["pr-edit", "3", "--title", ""], { dir, stdin: "x" }).done;
    const long = await story(["pr-edit", "3", "--title", "T"], { dir, stdin: "x".repeat(65_537) }).done;
    expect(empty.code).toBe(1);
    expect(long.code).toBe(1);
    expect(long.stderr).toContain("too long");
    expect(readdirSync(dir)).toEqual([]);
    expect(ghCalls()).toBe("");
  });

  it("still calls gh as before when no code platform is set", async () => {
    const res = await story(["pr-find", "feat/x"], { env: { FACTORY_CODE_PLATFORM: undefined } }).done;
    expect(res.code === 0 || res.code === 1).toBe(true);
    expect(ghCalls()).not.toBe("");
  });
});

describe("story checks, reviews, comments and CI on a plugin platform (#1968)", () => {
  // the case above that still calls gh leaves a log behind
  beforeEach(() => rmSync(ghLog, { force: true }));
  it("pr-checks writes the checks request; a done answer prints the table, a failed one exits 1", async () => {
    const dir = folder();
    const ok = story(["pr-checks", "feat/x"], { dir });
    expect(await serve(dir, { outcome: "done", output: "build\tpass\t\n" })).toEqual({ op: "checks", ref: "feat/x" });
    const res = await ok.done;
    expect([res.code, res.stdout]).toEqual([0, "build\tpass\t\n"]);
    const dir2 = folder();
    const bad = story(["pr-checks", "feat/x"], { dir: dir2 });
    await serve(dir2, { outcome: "failed", output: "build\tfail\t" });
    const res2 = await bad.done;
    expect(res2.code).toBe(1);
    expect(res2.stderr).toContain("build\tfail");
    expect(ghCalls()).toBe("");
  });

  it("pr-reviews writes the reviews request", async () => {
    const dir = folder();
    const run = story(["pr-reviews", "3"], { dir });
    expect(await serve(dir, { outcome: "done", output: "--- review by ann (APPROVED):\nok\n" })).toEqual({ op: "reviews", id: 3 });
    expect((await run.done).stdout).toBe("--- review by ann (APPROVED):\nok\n");
    expect(ghCalls()).toBe("");
  });

  it("pr-comment sends stdin as the body and prints the comment id", async () => {
    const dir = folder();
    const run = story(["pr-comment", "3"], { dir, stdin: "hi\n" });
    expect(await serve(dir, { outcome: "done", output: "n1\n" })).toEqual({ op: "comment", id: 3, body: "hi\n" });
    expect((await run.done).stdout).toBe("n1\n");
    expect(ghCalls()).toBe("");
  });

  it("pr-comment with no text, with --marker or with too long a text writes no request", async () => {
    const dir = folder();
    const empty = await story(["pr-comment", "3"], { dir }).done;
    expect([empty.code, empty.stderr]).toEqual([1, expect.stringContaining("needs the text of the comment")]);
    const marker = await story(["pr-comment", "3", "--marker", "<!-- claude-factory run=r1 -->"], { dir, stdin: "x" }).done;
    expect(marker.code).toBe(1);
    expect(marker.stderr).toContain("story pr-comment --marker is not available on code platform fake yet");
    const long = await story(["pr-comment", "3"], { dir, stdin: "x".repeat(65_537) }).done;
    expect([long.code, long.stderr]).toEqual([1, expect.stringContaining("too long")]);
    expect(readdirSync(dir)).toEqual([]);
    expect(ghCalls()).toBe("");
  });

  it("ci-last sends the commit of origin/<branch> of the checkout", async () => {
    const repo = mkdtempSync(join(root, "git-"));
    const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "x");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const sha = git("rev-parse", "HEAD");
    const dir = folder();
    const run = story(["ci-last", "--branch", "main"], { dir, cwd: repo });
    expect(await serve(dir, { outcome: "done", output: '{"state":"none","runs":[]}\n' })).toEqual({ op: "ci-last", commit: sha });
    expect((await run.done).code).toBe(0);
    // a branch the checkout does not know
    const empty = folder();
    const other = await story(["ci-last", "--branch", "gone"], { dir: empty, cwd: repo }).done;
    expect([other.code, other.stderr]).toEqual([1, expect.stringContaining("fetch the branch first")]);
    const nogit = await story(["ci-last", "--branch", "main"], { dir: empty, cwd: mkdtempSync(join(root, "nogit-")) }).done;
    expect([nogit.code, nogit.stderr]).toEqual([1, expect.stringContaining("fetch the branch first")]);
    expect(readdirSync(empty)).toEqual([]);
    expect(ghCalls()).toBe("");
  });

  it("the CI run commands exit 1 with their reason, print nothing and write no request", async () => {
    const dir = folder();
    const failedRun = await story(["ci-failed-run", "--branch", "main"], { dir }).done;
    expect([failedRun.code, failedRun.stdout]).toEqual([1, ""]);
    expect(failedRun.stderr).toContain("needs CI run ids");
    for (const sub of ["ci-run", "ci-failed-log"]) {
      const res = await story([sub, "5"], { dir }).done;
      expect([res.code, res.stdout], sub).toEqual([1, ""]);
      expect(res.stderr, sub).toContain("needs a CI run id");
    }
    expect(readdirSync(dir)).toEqual([]);
    expect(ghCalls()).toBe("");
  });
});

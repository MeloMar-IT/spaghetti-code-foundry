import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { markerText, parseRecord, parseScanState, recordContent, REVIEW_FORM, scanBatch } from "../src/review-learn.js";
import { repoKey } from "../src/security-learn.js";
import { RULES_DIR, scanFile } from "../src/send-back-rules.js";

// The reliability follow-up of #1756 (#1901): review_learn and review_learn_pr run alone on a real git checkout with a bare remote and
// the fake gh. The decisions themselves are unit tests (tests/review-learn.test.ts).
// test-budget: the bounded scan case runs ten real recovery pull requests, each with a fetch.
const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const LINE = "Handle every error that you catch.";
const CLAUDE = { FACTORY_AGENT_OF_REVIEW_LEARN_WRITE: "Claude" };
const CODEX = { FACTORY_AGENT_OF_REVIEW_LEARN_CHECK: "Codex" };
const ERRORS = "[high] the handler swallows an error";
const DAY = 86_400_000;
const KEY = repoKey("acme/app");

let realGit: string;
let root: string, template: string, flow: Flow;
let tmp: string, work: string, remote: string, data: string, log: string;
let outputs: Map<string, string>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "scf-review-recover-"));
  flow = loadFlow("release-daily", root).flow;
  template = join(root, "template");
  mkdirSync(template);
  git(template, "init", "-q", "-b", "develop");
  writeFileSync(join(template, "CLAUDE.md"), "# Project\n");
  git(template, "add", "-A");
  git(template, ...IDENTITY, "commit", "-q", "-m", "first");
  mkdirSync(join(root, "bin"));
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(root, "bin", "gh"));
  chmodSync(resolve("tests/fixtures/fake-gh.sh"), 0o755);
  // a git that logs its first argument and fails the ones named in GIT_FAIL; used by scanTool
  realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  expect(realGit).not.toBe("");
  mkdirSync(join(root, "gitlog"));
  const wrapper = join(root, "gitlog", "git");
  writeFileSync(wrapper, '#!/bin/sh\nprintf \'%s\\n\' "$1" >> "$GIT_CALLS"\ncase " $GIT_FAIL " in *" $1 "*) exit 1 ;; esac\nexec "$REAL_GIT" "$@"\n');
  chmodSync(wrapper, 0o755);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  tmp = mkdtempSync(join(root, "case-"));
  work = join(tmp, "work");
  remote = join(tmp, "remote.git");
  data = join(tmp, "data");
  log = join(tmp, "gh.log");
  mkdirSync(join(data, "runs"), { recursive: true });
  cpSync(template, work, { recursive: true });
  git(tmp, "clone", "-q", "--bare", template, remote);
  git(work, "remote", "add", "origin", remote);
  git(work, "fetch", "-q", "origin");
  outputs = new Map();
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function story(id: string, n: number, daysAgo = 1) {
  const dir = join(data, "runs", id);
  mkdirSync(dir, { recursive: true });
  const startedAt = new Date(Date.now() - daysAgo * DAY).toISOString();
  writeFileSync(join(dir, "run.json"), JSON.stringify({ status: "succeeded", startedAt, vars: { github_repo: "acme/app", issue: String(n) } }));
  const findings = [{ id: "C1", sources: ["review"], severity: "high", text: ERRORS, blocking: false }];
  writeFileSync(join(dir, "findings.json"), JSON.stringify({ version: 1, collect: { cause: "review", findings } }));
}
const stories = (n: number, daysAgo = 1, from = 1) => Array.from({ length: n }, (_, i) => story(`s${from + i}`, from + i, daysAgo));

async function step(id: string, env: Record<string, string> = {}, run = "r1") {
  const runDir = join(data, "runs", run);
  mkdirSync(runDir, { recursive: true });
  const r = await runShellStepAlone({
    flow,
    stepId: id,
    workspace: work,
    runDir,
    runId: run,
    outputs: [...outputs],
    vars: { github_repo: "acme/app", review_learn_stories: "3" },
    fakeTools: join(root, "bin"),
    env: { FAKE_GH_LOG: log, ...env },
    timeoutMs: 120_000,
  });
  outputs.delete(id);
  outputs.set(id, r.output);
  return r;
}
const ghLog = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
const creates = () => ghLog().split("\n").filter((l) => l.startsWith("gh pr create"));
const remoteBranches = () => git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
const runFolder = (run: string) => join(data, "runs", run, "review-learn");
const recordOf = (run: string) => parseRecord(readFileSync(join(runFolder(run), "record.json"), "utf8"));
const merge = (run: string) => {
  git(remote, "update-ref", "refs/heads/develop", `refs/heads/review-rules/proposal-${run}`);
  git(work, "fetch", "-q", "origin");
};
/** A rule line that reached develop `days` days ago. */
function ruleOnDevelop(days: number, count = 3) {
  const body = ["<!-- spaghetti-code-foundry:review-rules:begin -->", "## Review rules (kept by the Foundry)", "", REVIEW_FORM.format({ rule: "error-handling", text: LINE, count, since: "2026-01-01" }), "<!-- spaghetti-code-foundry:review-rules:end -->"];
  writeFileSync(join(work, "CLAUDE.md"), `# Project\n\n${body.join("\n")}\n`);
  git(work, "add", "-A");
  const date = new Date(Date.now() - days * DAY).toISOString();
  execFileSync("git", [...IDENTITY, "commit", "-q", "-m", "rule"], { cwd: work, env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
  git(work, "push", "-q", "origin", "develop");
}
const pendingRecord = (dropped: string[], tried: string[] = []) => recordContent({ repo: KEY, at: new Date().toISOString(), dropped, tried });
/** A run that stopped after its push: its pending record is there and its own record has no drop. */
function stoppedRun(run: string, dropped: string[]) {
  mkdirSync(runFolder(run), { recursive: true });
  writeFileSync(join(runFolder(run), "pending.json"), pendingRecord(dropped));
  writeFileSync(join(runFolder(run), "record.json"), pendingRecord([]));
}
/** A proposal commit on develop's first commit, with the marker of its run; it is on no branch yet. */
const proposalCommit = (id: string) =>
  git(work, ...IDENTITY, "commit-tree", "develop^{tree}", "-p", "develop", "-m", `Review: learned rules from repeated review findings\n\n<!-- ${markerText(id)} -->`);
/** Pushed proposal branches that have no pull request. */
const pushProposals = (...ids: string[]) => git(work, "push", "-q", "origin", ...ids.map((id) => `${proposalCommit(id)}:refs/heads/review-rules/proposal-${id}`));
const scanProgress = () => parseScanState(readFileSync(join(data, RULES_DIR, scanFile(KEY)), "utf8"));
const tool = () => resolve("tools/review-learn.mjs");
const markRun = (run: string) => execFileSync("node", [tool(), "mark", join(data, "runs", run)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

describe("a dropped kind stays paused after a run stopped between the push and mark", () => {
  it("pauses the kind once the proposal of the stopped run is in develop", async () => {
    ruleOnDevelop(20);
    stories(3, 3);
    const first = await step("review_learn");
    expect(first.output).toMatch(/^REVIEW LEARN: commit — 1 drops/);
    await step("review_learn_pr", { ...CLAUDE, ...CODEX });
    // the run stopped before `mark`
    stoppedRun("r1", ["error-handling"]);
    merge("r1");
    stories(3, 1, 10);
    outputs = new Map();
    const next = await step("review_learn", {}, "r2");
    expect(next.output).toMatch(/^REVIEW LEARN: nothing — no kind/);
  });
  it("pauses nothing while the proposal of the stopped run is not in develop (the push failed)", async () => {
    stoppedRun("r1", ["error-handling"]);
    stories(3);
    const next = await step("review_learn", {}, "r2");
    expect(next.output).toMatch(/^REVIEW LEARN: write — 1 kinds/);
  });
  it("finishes the record while the pushed branch is on the remote, so a merge with an edited message keeps the pause", async () => {
    stoppedRun("r1", ["error-handling"]);
    pushProposals("r1");
    const next = await step("review_learn", {}, "r2");
    expect(next.output).toMatch(/nothing — a proposal waits on review-rules\/proposal-r1/);
    expect(existsSync(join(runFolder("r1"), "pending.json"))).toBe(false);
    expect(recordOf("r1")).toMatchObject({ dropped: ["error-handling"] });
    // a squash merge without the marker; the branch is deleted
    git(work, ...IDENTITY, "commit", "-q", "--allow-empty", "-m", "Edited message");
    git(work, "push", "-q", "origin", "develop", ":refs/heads/review-rules/proposal-r1");
    stories(3);
    outputs = new Map();
    expect((await step("review_learn", {}, "r3")).output).toMatch(/^REVIEW LEARN: nothing — no kind/);
  });
  it("pauses the kind when the marker is in develop's history", async () => {
    stoppedRun("r1", ["error-handling"]);
    git(work, ...IDENTITY, "commit", "-q", "--allow-empty", "-m", `Review: merged\n\n<!-- ${markerText("r1")} -->`);
    git(work, "push", "-q", "origin", "develop");
    stories(3);
    const next = await step("review_learn", {}, "r2");
    expect(next.output).toMatch(/^REVIEW LEARN: nothing — no kind/);
  });
});

describe("mark", () => {
  it("is safe to repeat: no duplicates, and the earlier tried kinds stay", () => {
    const dir = runFolder("rm");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "record.json"), pendingRecord([], ["concurrency"]));
    for (let i = 0; i < 2; i++) {
      writeFileSync(join(dir, "pending.json"), pendingRecord(["error-handling"]));
      markRun("rm");
      expect(existsSync(join(dir, "pending.json"))).toBe(false);
    }
    expect(recordOf("rm")).toMatchObject({ dropped: ["error-handling"], tried: ["concurrency"] });
  });
  it("stops with an error and keeps the pending record when the old record cannot be read", () => {
    const dir = runFolder("rm");
    mkdirSync(join(dir, "record.json"), { recursive: true });
    writeFileSync(join(dir, "pending.json"), pendingRecord(["error-handling"]));
    let status: number | null = 0;
    try {
      markRun("rm");
    } catch (e) {
      status = (e as { status: number | null }).status;
    }
    expect(status).toBe(1);
    expect(existsSync(join(dir, "pending.json"))).toBe(true);
  });
  it("stops with an error and keeps a record that cannot be parsed", () => {
    const dir = runFolder("rm");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "record.json"), "{ not json");
    writeFileSync(join(dir, "pending.json"), pendingRecord(["error-handling"]));
    expect(() => markRun("rm")).toThrow();
    expect(readFileSync(join(dir, "record.json"), "utf8")).toBe("{ not json");
    expect(existsSync(join(dir, "pending.json"))).toBe(true);
  });
});

describe("a rule that changed on develop after it was judged", () => {
  it("is not removed, and nothing is pushed", async () => {
    ruleOnDevelop(20, 3);
    stories(3, 3);
    expect((await step("review_learn")).output).toMatch(/^REVIEW LEARN: commit — 1 drops/);
    // the same text with another count reaches develop while the step waits
    ruleOnDevelop(16, 5);
    const pr = await step("review_learn_pr", { ...CLAUDE, ...CODEX });
    expect(pr.output).toMatch(/^REVIEW LEARN: nothing/m);
    expect(pr.output).toContain("not removed error-handling");
    expect(remoteBranches().filter((b) => b.startsWith("review-rules/"))).toEqual([]);
    expect(existsSync(join(runFolder("r1"), "pending.json"))).toBe(false);
  });
});

describe("the proposal branches are scanned in a bounded batch", () => {
  it("looks up at most 10 unsettled branches and never one that is in develop", async () => {
    // x00 is merged into develop: its marker is in develop's history
    const settled = proposalCommit("x00");
    git(work, "push", "-q", "origin", `${settled}:refs/heads/review-rules/proposal-x00`, `${settled}:refs/heads/develop`);
    pushProposals(...Array.from({ length: 12 }, (_, i) => `x${String(i + 1).padStart(2, "0")}`));
    git(work, "fetch", "-q", "origin");
    stories(3);
    const r = await step("review_learn", {}, "r9");
    expect(creates()).toHaveLength(10);
    expect(ghLog()).not.toContain("proposal-x00");
    expect(r.output).toMatch(/REVIEW LEARN: nothing — a proposal waits on review-rules\/proposal-x\d\d\s*$/);
    expect(r.output).not.toContain("REVIEW LEARN: write");
    // the progress is kept: the merged branch is settled at its tip, and the two that were left out come first in the next run
    const state = scanProgress();
    expect(state?.branches.find((b) => b.branch.endsWith("x00"))).toMatchObject({ settled });
    expect(state && scanBatch(state).slice(0, 2)).toEqual(["review-rules/proposal-x11", "review-rules/proposal-x12"]);
  }, 120_000);
  it("goes on with the next branch after a run that stopped at a branch that fails", async () => {
    pushProposals("x01", "x02");
    const first = await step("review_learn", { FAKE_GH_FAIL_ON: "pr create" }, "r8");
    expect(first.output).toContain("nothing — the pull request of review-rules/proposal-x01 was not opened");
    const second = await step("review_learn", { FAKE_GH_FAIL_ON: "pr create" }, "r9");
    expect(second.output).toContain("nothing — the pull request of review-rules/proposal-x02 was not opened");
  });
  it("stops and keeps the progress file when it cannot be read", async () => {
    const file = join(data, RULES_DIR, scanFile(KEY));
    mkdirSync(join(data, RULES_DIR));
    writeFileSync(file, "{ not json");
    stories(3);
    const r = await step("review_learn");
    expect(r.output).toMatch(/^REVIEW LEARN: nothing — the proposal branches could not be checked\nREVIEW LEARN: error — send-back-rules\/scan-[0-9a-f]{16}\.json cannot be read/);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });
});

/** `review-learn scan` run directly, with a git wrapper on PATH that logs the first argument of every call (and can fail some). */
function scanTool(run: string, failing?: string): { status: number | null; stdout: string; calls: string[] } {
  const runDir = join(data, "runs", run);
  mkdirSync(runFolder(run), { recursive: true });
  writeFileSync(join(runFolder(run), "remote-proposals.txt"), git(work, "ls-remote", "origin", "refs/heads/review-rules/proposal-*") + "\n");
  const calls = join(tmp, "git-calls.log");
  const r = spawnSync("node", [tool(), "scan", runDir], {
    cwd: work,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, FACTORY_VAR_GITHUB_REPO: "acme/app", PATH: `${join(root, "gitlog")}:${process.env.PATH ?? ""}`, GIT_CALLS: calls, GIT_FAIL: failing ?? "", REAL_GIT: realGit },
  });
  // a timeout or a signal is a failure of the test, never a result
  expect(r.error).toBeUndefined();
  expect(r.signal).toBeNull();
  return { status: r.status, stdout: r.stdout, calls: existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter((l) => l !== "") : [] };
}
const ids = (n: number) => Array.from({ length: n }, (_, i) => `y${String(i + 1).padStart(2, "0")}`);
const scanLines = (out: string) => out.split("\n").filter((l) => l.startsWith("REVIEW SCAN: "));
/** One commit on develop that holds the marker of each id. */
function markersOnDevelop(list: string[]) {
  git(work, ...IDENTITY, "commit", "-q", "--allow-empty", "-m", `Review: merged\n\n${list.map((id) => `<!-- ${markerText(id)} -->`).join("\n")}`);
  git(work, "push", "-q", "origin", "develop");
  git(work, "fetch", "-q", "origin");
}

describe("the scan stays bounded and reports unreadable runs (#2023)", () => {
  it("starts at most 3 git processes for 30 branches and names 10", () => {
    pushProposals(...ids(30));
    git(work, "fetch", "-q", "origin");
    const r = scanTool("r1");
    expect(r.status).toBe(0);
    expect(r.calls.length).toBeLessThanOrEqual(3);
    expect(r.calls.every((c) => ["log", "cat-file", "rev-list"].includes(c))).toBe(true);
    expect(scanLines(r.stdout)).toHaveLength(10);
    expect(r.stdout).toContain("REVIEW SCAN MORE: 20");
  });
  it("saves the settled tips, so a second scan starts no git process", () => {
    pushProposals(...ids(30));
    markersOnDevelop(ids(30));
    const first = scanTool("r1");
    expect(first.status).toBe(0);
    expect(scanLines(first.stdout)).toEqual([]);
    const state = scanProgress();
    expect(state?.branches).toHaveLength(30);
    expect(state?.branches.every((b) => b.settled !== undefined)).toBe(true);
    rmSync(join(tmp, "git-calls.log"), { force: true });
    const second = scanTool("r2");
    expect(second.status).toBe(0);
    expect(second.calls).toEqual([]);
    expect(scanLines(second.stdout)).toEqual([]);
  });
  it("settles nothing when the bulk git passes fail, and still exits 0", () => {
    pushProposals(...ids(30));
    markersOnDevelop(ids(30));
    const r = scanTool("r1", "log cat-file");
    expect(r.status).toBe(0);
    expect(scanLines(r.stdout)).toHaveLength(10);
    expect(r.stdout).toContain("REVIEW SCAN MORE: 20");
    expect(scanProgress()?.branches.some((b) => b.settled !== undefined)).toBe(false);
  });
  it("stops with an error and keeps the file when a listed run's review-learn is a plain file (ENOTDIR)", () => {
    mkdirSync(join(data, "runs", "y01"), { recursive: true });
    writeFileSync(join(data, "runs", "y01", "review-learn"), "not a folder");
    pushProposals("y01");
    git(work, "fetch", "-q", "origin");
    const r = scanTool("r1");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("REVIEW LEARN: error — y01/review-learn/pending.json cannot be read (ENOTDIR)");
    expect(readFileSync(join(data, "runs", "y01", "review-learn"), "utf8")).toBe("not a folder");
    expect(existsSync(join(data, RULES_DIR, scanFile(KEY)))).toBe(false);
  });
});

describe("run files that cannot be counted", () => {
  it.each(["findings.json", "run.json"])("a %s that is a directory decides nothing", async (file) => {
    stories(3);
    rmSync(join(data, "runs", "s2", file));
    mkdirSync(join(data, "runs", "s2", file));
    const r = await step("review_learn");
    expect(r.output).toContain(`REVIEW LEARN: nothing — the counts are not complete: 1 files could not be read (first: s2/${file} is not a plain file)`);
    expect(existsSync(join(runFolder("r1"), "candidates.json"))).toBe(false);
  });
  it("a review-learn folder that became a plain file decides nothing", async () => {
    stories(3);
    writeFileSync(join(data, "runs", "s2", "review-learn"), "not a folder");
    const r = await step("review_learn");
    expect(r.output).toContain("REVIEW LEARN: nothing — the counts are not complete: 1 files could not be read (first: s2/review-learn/record.json cannot be read (ENOTDIR))");
    expect(existsSync(join(runFolder("r1"), "candidates.json"))).toBe(false);
  });
  it("treats a missing findings file as normal", async () => {
    stories(3);
    // a stray file next to the run folders is not a run
    writeFileSync(join(data, "runs", ".DS_Store"), "x");
    rmSync(join(data, "runs", "s2", "findings.json"));
    const r = await step("review_learn");
    expect(r.output).toMatch(/^REVIEW LEARN: nothing — no kind/);
  });
});

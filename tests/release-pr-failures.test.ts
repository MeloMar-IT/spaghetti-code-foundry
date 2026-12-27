import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// The failure paths of the release_pr step of release-daily (#1690), run alone with the fake gh: a failed lookup of the open
// pull request is never "none", a body that cannot be written stops before GitHub changes, and a failed edit or checks comment
// stops the step before "PR:". FACTORY_GH_RETRY_MS is empty, so every "gh pr list" call is one attempt of the shell loop.
// test-budget: every case runs the real shell step with the real story tool (node start-up per gh call), about 1.5 s each; 16 cases.
const flow = parseFlow(readFileSync(resolve("flows/release-daily.yaml"), "utf8"));
const BAD_GATEWAY = "HTTP 502: Bad Gateway";
const MARKER = "<!-- claude-factory run=r-1 release -->";

let shared: string, template: string;
let tmp: string, work: string, runDir: string, log: string;
beforeAll(() => {
  chmodSync(resolve("tests/fixtures/fake-gh.sh"), 0o755);
  shared = mkdtempSync(join(tmpdir(), "release-failures-shared-"));
  template = join(shared, "template");
  mkdirSync(template);
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: template, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "Merge #5: a change");
  git("update-ref", "refs/remotes/origin/develop", "HEAD");
});
afterAll(() => rmSync(shared, { recursive: true, force: true }));
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "release-failures-"));
  work = join(tmp, "work"); runDir = join(tmp, "run"); log = join(tmp, "gh.log");
  cpSync(template, work, { recursive: true });
  mkdirSync(runDir); mkdirSync(join(tmp, "bin"));
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(tmp, "bin", "gh"));
  writeFileSync(join(runDir, "checks.md"), "checks\n");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const seed = () =>
  writeFileSync(`${log}.prs.json`, JSON.stringify([{ number: 41, headRefName: "develop", state: "OPEN", isDraft: false, author: { login: "foundry-owner", is_bot: false }, url: "https://github.com/owner/repo/pull/41" }]));
const open = () => (JSON.parse(readFileSync(`${log}.prs.json`, "utf8")) as { number: number; state: string }[]).filter((p) => p.state === "OPEN").map((p) => p.number);

const ghLines = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("gh ")) : []);
const release = async (gh: Record<string, string> = {}, opts: { keepLog?: boolean } = {}) => {
  vi.unstubAllEnvs();
  const before = opts.keepLog ? ghLines().length : 0; // with keepLog, calls and count cover only the lines this run adds
  if (!opts.keepLog && existsSync(log)) rmSync(log);
  for (const [k, v] of Object.entries({ FAKE_GH_LOG: log, ...gh })) vi.stubEnv(k, v);
  const r = await runShellStepAlone({
    flow, stepId: "release_pr", workspace: work, runDir, runId: "r-1", fakeTools: join(tmp, "bin"),
    outputs: [["verify", "CHECKS: yes"]], vars: { github_repo: "acme/app", release_pr_waits: "0 0" },
    env: { FACTORY_GH_RETRY_MS: "" },
  });
  const calls = ghLines().slice(before);
  const count = (start: string) => calls.filter((l) => l.startsWith(start)).length;
  return { status: r.exitCode, out: r.output + r.stderr, stdout: r.output, calls, count };
};

describe("release_pr failure paths", () => {
  it("tries a lookup again after a short failure and edits the open pull request", async () => {
    seed();
    const r = await release({ FAKE_GH_FAIL: "pr list", FAKE_GH_FAIL_TIMES: "1", FAKE_GH_FAIL_TEXT: BAD_GATEWAY });
    expect(r.status).toBe(0);
    expect(r.out).toContain("GitHub failed for a moment");
    expect([r.count("gh pr edit"), r.count("gh pr create")]).toEqual([1, 0]);
    expect(r.stdout).toMatch(/^PR: 41$/m);
    const body = readFileSync(join(runDir, "pr.md"), "utf8");
    expect(body.trimEnd().split("\n").at(-1)).toBe(MARKER);
    expect(existsSync(join(runDir, "pr.md.tmp"))).toBe(false);
  });

  it("stops when the lookup keeps failing, after three attempts, and changes nothing", async () => {
    seed();
    const r = await release({ FAKE_GH_FAIL: "pr list", FAKE_GH_FAIL_TEXT: BAD_GATEWAY });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("GitHub is failing: the open release pull request could not be looked up");
    expect(r.count("gh pr list")).toBe(3);
    expect([r.count("gh pr create"), r.count("gh pr edit"), r.count("gh pr comment")]).toEqual([0, 0, 0]);
    expect(r.stdout).not.toMatch(/^PR:/m);
  });

  it("does not try a refused lookup again", async () => {
    seed();
    const r = await release({ FAKE_GH_FAIL: "pr list", FAKE_GH_FAIL_TEXT: "HTTP 401: Bad credentials" });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("not tried again");
    expect([r.count("gh pr list"), r.count("gh pr create"), r.count("gh pr edit")]).toEqual([1, 0, 0]);
  });

  it("stops at an answer that is not a JSON list and creates nothing", async () => {
    const r = await release({ FAKE_GH_PRS: "not json" });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("could not be looked up");
    expect(r.count("gh pr create")).toBe(0);
  });

  it("makes one pull request when the lookup fails after a create that worked, and a rerun edits it", async () => {
    const first = await release({ FAKE_GH_CREATE_THEN_FAIL: "1", FAKE_GH_FAIL: "pr list", FAKE_GH_FAIL_FROM: "2", FAKE_GH_FAIL_TEXT: BAD_GATEWAY });
    expect(first.status).not.toBe(0);
    expect(first.out).toContain("could not be looked up");
    expect(first.out).toContain("an earlier create may have worked");
    expect(first.count("gh pr create")).toBe(1);
    expect(first.stdout).not.toMatch(/^PR:/m);
    expect(open()).toEqual([99]);
    const again = await release();
    expect(again.status).toBe(0);
    expect([again.count("gh pr create"), again.count("gh pr edit")]).toEqual([0, 1]);
    expect(again.stdout).toMatch(/^PR: 99$/m);
    expect(open()).toEqual([99]);
  });

  it("stops without PR when the edit fails", async () => {
    seed();
    const r = await release({ FAKE_GH_FAIL: "pr edit", FAKE_GH_FAIL_TEXT: BAD_GATEWAY });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("could not be updated");
    expect(r.count("gh pr comment")).toBe(0);
    expect(r.stdout).not.toMatch(/^PR:/m);
  });

  it("stops without PR when the checks comment fails", async () => {
    seed();
    const r = await release({ FAKE_GH_FAIL: "pr comment" });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("checks comment on the release pull request #41 could not be posted");
    expect(r.count("gh pr edit")).toBe(1);
    expect(r.stdout).not.toMatch(/^PR:/m);
  });

  it("stops before any GitHub call when the text cannot be written, and keeps the old text", async () => {
    seed();
    mkdirSync(join(runDir, "pr.md.tmp"));
    writeFileSync(join(runDir, "pr.md"), "OLD\n");
    const r = await release();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("could not be written");
    expect(r.calls.filter((l) => l.startsWith("gh pr"))).toEqual([]);
    expect(readFileSync(join(runDir, "pr.md"), "utf8")).toBe("OLD\n");
  });

  it("stops before any GitHub call when a part of the text fails after the file is open, and keeps the old text", async () => {
    seed();
    writeFileSync(join(runDir, "sonar.on"), "");
    writeFileSync(join(runDir, "sonar.md"), "report\n", { mode: 0o000 }); // not empty, but cat cannot read it: it fails in the middle of the group
    if (process.getuid?.() === 0) return; // root reads it anyway
    writeFileSync(join(runDir, "pr.md"), "OLD\n");
    const r = await release();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("could not be written");
    expect(r.calls.filter((l) => l.startsWith("gh pr"))).toEqual([]);
    expect(readFileSync(join(runDir, "pr.md"), "utf8")).toBe("OLD\n");
    expect(existsSync(join(runDir, "pr.md.tmp"))).toBe(false);
  });

  // A folder in place of a report is "not empty" for [ -s ] but cat fails on it, also as root (a mode 000 file is read by root).
  it("stops before any GitHub call when checks.md is missing", async () => {
    seed();
    rmSync(join(runDir, "checks.md"));
    const r = await release();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("could not be written completely");
    expect(r.calls.filter((l) => l.startsWith("gh pr"))).toEqual([]);
    expect(r.stdout).not.toMatch(/^PR:/m);
    expect(existsSync(join(runDir, "checks-comment.md.tmp"))).toBe(false);
  });

  it("stops before any GitHub call when checks.md is empty", async () => {
    seed();
    writeFileSync(join(runDir, "checks.md"), "");
    const r = await release();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("could not be written completely");
    expect(r.calls.filter((l) => l.startsWith("gh pr"))).toEqual([]);
    expect(r.stdout).not.toMatch(/^PR:/m);
    expect(existsSync(join(runDir, "checks-comment.md.tmp"))).toBe(false);
  });

  it("stops before any GitHub call when checks.md cannot be read", async () => {
    seed();
    rmSync(join(runDir, "checks.md"));
    mkdirSync(join(runDir, "checks.md"));
    const r = await release();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("could not be written completely");
    expect(r.calls.filter((l) => l.startsWith("gh pr"))).toEqual([]);
    expect(r.stdout).not.toMatch(/^PR:/m);
    expect(existsSync(join(runDir, "checks-comment.md.tmp"))).toBe(false);
  });

  it("stops before any GitHub call when contracts.md is not empty but cannot be read", async () => {
    seed();
    mkdirSync(join(runDir, "contracts.md"));
    const r = await release();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("could not be written completely");
    expect(r.calls.filter((l) => l.startsWith("gh pr"))).toEqual([]);
    expect(r.stdout).not.toMatch(/^PR:/m);
    expect(existsSync(join(runDir, "checks-comment.md.tmp"))).toBe(false);
  });

  it("goes on when contracts.md is missing", async () => {
    seed();
    const r = await release();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^PR: 41$/m);
  });

  it("a resume after GitHub took the comment but the answer was lost leaves one comment", async () => {
    seed();
    const lost = await release({ FAKE_GH_COMMENTS_FROM_LOG: "1", FAKE_GH_COMMENT_THEN_FAIL: "1" });
    expect(lost.status).not.toBe(0);
    expect(lost.out).toContain("could not be posted");
    expect(lost.stdout).not.toMatch(/^PR:/m);
    const again = await release({ FAKE_GH_COMMENTS_FROM_LOG: "1" }, { keepLog: true });
    expect(again.status).toBe(0);
    expect(again.stdout).toMatch(/^PR: 41$/m);
    expect(again.count("gh pr comment")).toBe(0);
    const text = readFileSync(log, "utf8");
    expect(text.match(/^--- comment on #41:$/gm)).toHaveLength(1);
    expect(text).toContain("<!-- claude-factory run=r-1 daily -->");
  });

  it("a second run after a full success leaves one comment and posts nothing", async () => {
    seed();
    const first = await release({ FAKE_GH_COMMENTS_FROM_LOG: "1" });
    expect(first.status).toBe(0);
    expect(first.count("gh pr comment")).toBe(1);
    const second = await release({ FAKE_GH_COMMENTS_FROM_LOG: "1" }, { keepLog: true });
    expect(second.status).toBe(0);
    expect(second.stdout).toMatch(/^PR: 41$/m);
    expect(second.count("gh pr comment")).toBe(0);
    expect(readFileSync(log, "utf8").match(/^--- comment on #41:$/gm)).toHaveLength(1);
  });
});

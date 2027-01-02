import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";

// wait_quiet_develop, push_develop's landed line and `area-lock busy`, run for real against a local bare remote:
// no server, no agent. The flow's own script text is used, so the test follows the generated flow.
const TOOLS = resolve("tools");
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const script = (id: string): string => String((flow.steps.find((s) => s.id === id) as { run?: string }).run);

describe("wait_quiet_develop", () => {
  let tmp: string, work: string, remote: string, runDir: string, lockDir: string;
  const env = (extra: Record<string, string> = {}) => ({
    ...process.env, FACTORY_TOOLS: TOOLS, FACTORY_RUN_ID: "r1", FACTORY_VAR_DEVELOP_BRANCH: "develop", FACTORY_VAR_FEATURE_PREFIX: "feature/",
    FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_ISSUE: "6", AREA_LOCK_POLL_MS: "100",
    FACTORY_DEVELOP_SETTLE_SEC: "0.3", FACTORY_DEVELOP_QUIET_POLL_SEC: "0.1", FACTORY_DEVELOP_QUIET_MAX_SEC: "30",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...extra,
  });
  const text = (id: string) => script(id).replaceAll("{{run.dir}}", runDir);
  const sh = (extra: Record<string, string> = {}) => spawnSync("sh", ["-c", text("wait_quiet_develop")], { cwd: work, encoding: "utf8", env: env(extra) });
  /** The step in the background: its output so far, and its exit code. */
  const start = (extra: Record<string, string> = {}) => {
    const child = spawn("sh", ["-c", text("wait_quiet_develop")], { cwd: work, env: env(extra) });
    const run = { out: "", code: undefined as number | undefined, done: new Promise<void>((r) => child.on("close", (c) => { run.code = c ?? 1; r(); })) };
    child.stdout.on("data", (d) => (run.out += d));
    return run;
  };
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
    expect(ok()).toBe(true);
  };
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8", env: env() }).stdout.trim();
  const lock = (...a: string[]) => spawnSync(join(TOOLS, "area-lock"), a, { encoding: "utf8", env: env() });
  const runFolder = (id: string) => {
    const d = join(tmp, id);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "run.json"), JSON.stringify({ status: "running" }));
    return d;
  };
  const state = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(readFileSync(join(runDir, "develop-moves"), "utf8"))?.[1];
  /** What merge_develop and test_develop leave behind: the merge on develop, recorded as tested. */
  const merge = (n: number) => {
    git("checkout", "-q", "-B", "develop", "origin/develop");
    writeFileSync(join(runDir, "develop-before"), git("rev-parse", "HEAD"));
    git("merge", "--no-ff", "-q", "-m", `Merge #6: x (round ${n})`, "feature/6-x");
    writeFileSync(join(runDir, "develop-tested"), git("rev-parse", "HEAD") + "\n");
    lock("acquire", "r1", runDir, "src/area", "--wait-sec", "0");
    lock("acquire", "r1", runDir, "@develop", "--wait-sec", "0");
  };
  const move = (n: number) => { merge(n); return sh(); };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "quiet-"));
    work = join(tmp, "work"); remote = join(tmp, "remote.git"); lockDir = join(tmp, "locks");
    runDir = runFolder("r1");
    mkdirSync(work);
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", remote]);
    git("init", "-q", "-b", "develop");
    git("remote", "add", "origin", remote);
    writeFileSync(join(work, "a.txt"), "a\n");
    git("add", "."); git("commit", "-qm", "start"); git("push", "-q", "origin", "develop");
    git("checkout", "-q", "-b", "feature/6-x");
    writeFileSync(join(work, "f.txt"), "feature\n");
    git("add", "."); git("commit", "-qm", "implement #6"); git("push", "-q", "origin", "feature/6-x");
    writeFileSync(join(runDir, "feature-branch"), "feature/6-x\n");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("merges again after moves 1 and 2, keeps develop, and counts one tested commit once", () => {
    const one = move(1);
    expect(one.status, one.stdout + one.stderr).toBe(0);
    expect(one.stdout).toContain("(1 of 3) — merging again");
    expect(sh().stdout).toContain("(1 of 3)");
    expect(state("moves")).toBe("1");
    expect(move(2).stdout).toContain("(2 of 3)");
    expect(lock("list").stdout).toContain("@develop");
  });

  it("after move 3 gives up only develop and waits; after move 4 keeps the merge on the feature branch and stops", () => {
    move(1); move(2);
    const three = move(3);
    expect(three.status, three.stdout + three.stderr).toBe(0);
    expect(three.stdout).toContain("waiting for a quiet moment");
    expect(three.stdout).toContain("quiet: trying develop once more");
    expect(lock("list").stdout).not.toContain("@develop");
    expect(lock("list").stdout).toContain("src/area");

    merge(4);
    // as after resolved conflicts: the tested merge holds content that neither side has
    writeFileSync(join(work, "f.txt"), "resolved\n");
    git("commit", "-qa", "--amend", "--no-edit");
    writeFileSync(join(runDir, "develop-tested"), git("rev-parse", "HEAD") + "\n");
    const develop = git("ls-remote", "origin", "refs/heads/develop");
    const four = sh();
    expect(four.status).toBe(1);
    expect(four.stdout).toContain("develop was not changed, and the work is kept on feature/6-x");
    expect(four.stdout).toMatch(/^DEVELOP_KEPT_MOVING: feature\/6-x$/m);
    expect(state("stopped")).toBe("yes");
    expect(lock("list").stdout).not.toContain("@develop");
    expect(git("ls-remote", "origin", "refs/heads/develop")).toBe(develop);
    expect(git("--git-dir", remote, "show", "feature/6-x:f.txt")).toBe("resolved");

    // interrupted before the engine recorded the stop (or the repair could not be written): the stop is repeated,
    // not turned into another try, and the count does not move
    const again = sh();
    expect(again.status).toBe(1);
    expect(again.stdout).toContain("DEVELOP_KEPT_MOVING:");
    expect(again.stdout).not.toContain("waiting for a quiet moment");
    expect(state("moves")).toBe("4");
    expect(existsSync(join(runDir, "develop-stop-recorded"))).toBe(false);
    // recorded (the engine writes this file): a resume waits and tries once more, without counting
    writeFileSync(join(runDir, "develop-stop-recorded"), "");
    const resumed = sh();
    expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain("waiting for a quiet moment");
    expect(state("moves")).toBe("4");
    expect(sh().status).toBe(0); // an interrupted wait waits again
  });

  it("waits while another run holds develop", async () => {
    move(1); move(2); merge(3);
    lock("release", "r1", "@develop");
    lock("acquire", "r2", runFolder("r2"), "@develop", "--wait-sec", "0");
    const run = start();
    await until(() => run.out.includes("BUSY: run r2 holds @develop"));
    await new Promise((r) => setTimeout(r, 500)); // longer than the settle time
    expect(run.code).toBeUndefined();
    lock("release", "r2");
    await run.done;
    expect(run.code).toBe(0);
    expect(run.out).toContain("quiet: trying");
  });

  it("starts the settle time again when develop moves", async () => {
    move(1); move(2); merge(3);
    const run = start({ FACTORY_DEVELOP_SETTLE_SEC: "1.5" });
    await until(() => run.out.includes("develop is at"));
    git("push", "-q", "origin", `${git("commit-tree", "origin/develop^{tree}", "-p", "origin/develop", "-m", "other")}:refs/heads/develop`);
    await until(() => (run.out.match(/develop is at/g) ?? []).length === 2);
    await run.done;
    expect(run.out).toContain("quiet: trying");
  });

  it("stops waiting at the cap; a remote that cannot be read or does not answer is never quiet", () => {
    move(1); move(2); merge(3);
    git("remote", "set-url", "origin", join(tmp, "nowhere.git"));
    const bad = sh({ FACTORY_DEVELOP_QUIET_MAX_SEC: "1", FACTORY_DEVELOP_SETTLE_SEC: "0" });
    expect(bad.status).toBe(0);
    expect(bad.stdout).toContain("cannot read develop on the remote");
    expect(bad.stdout).toContain("trying once more anyway");
    // a git that hangs on ls-remote
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\n[ "$1" = ls-remote ] && exec sleep 20\nexec "${real}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const began = Date.now();
    const hung = sh({ FACTORY_DEVELOP_QUIET_MAX_SEC: "1", FACTORY_DEVELOP_QUIET_POLL_SEC: "60", PATH: `${bin}${delimiter}${process.env.PATH}` });
    expect(hung.status).toBe(0);
    expect(hung.stdout).toContain("trying once more anyway");
    expect(Date.now() - began).toBeLessThan(15_000);
  });

  it("uses the defaults for settings that are not numbers, and caps the longest wait", async () => {
    expect(spawnSync(process.execPath, [join(TOOLS, "quiet-wait.mjs")]).status).toBe(2);
    const child = spawn(process.execPath, [join(TOOLS, "quiet-wait.mjs"), "develop"], {
      cwd: work, env: env({ FACTORY_DEVELOP_SETTLE_SEC: "x", FACTORY_DEVELOP_QUIET_MAX_SEC: "99999", FACTORY_DEVELOP_QUIET_POLL_SEC: "-1" }),
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const closed = new Promise((r) => child.on("close", r));
    await until(() => out.includes("\n"));
    child.kill();
    await closed;
    expect(out).toContain("unchanged for 120s and no other run at @develop (at most 2100s)");
  });

  it("push_develop says the work landed only after a stop", () => {
    merge(1);
    const push = () => spawnSync("sh", ["-c", text("push_develop")], { cwd: work, encoding: "utf8", env: env({ FACTORY_VAR_DELETE_MERGED_BRANCHES: "no" }) });
    const plain = push();
    expect(plain.status, plain.stdout + plain.stderr).toBe(0);
    expect(plain.stdout).not.toContain("DEVELOP_LANDED");
    expect(existsSync(join(runDir, "develop-moves"))).toBe(false);
    writeFileSync(join(runDir, "develop-moves"), "stopped=yes\n");
    expect(push().stdout).toMatch(/^DEVELOP_LANDED:/m);
  });

  it("area-lock busy sees holders and waiters of other runs only, and drops left-over waiters", async () => {
    const busy = () => lock("busy", "r1", "@develop").stdout.trim();
    expect(busy()).toBe("QUIET");
    lock("acquire", "r1", runDir, "@develop", "--wait-sec", "0");
    lock("acquire", "r2", runFolder("r2"), "src/x", "--wait-sec", "0");
    expect(busy()).toBe("QUIET");
    const waiting = spawn(join(TOOLS, "area-lock"), ["acquire", "r3", runFolder("r3"), "@develop", "--wait-sec", "30"], { env: env() });
    const closed = new Promise((r) => waiting.on("close", r));
    await until(() => busy() === "BUSY: run r3 waits for @develop");
    lock("release", "r1");
    await closed;
    expect(busy()).toBe("BUSY: run r3 holds @develop");
    lock("release", "r3");
    const dir = join(lockDir, "acme_app", ".waiting");
    expect(readdirSync(dir)).toEqual([]);
    const left = (at: string, id: string) => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ runId: id, runDir: join(tmp, id), areas: ["@develop"], at }));
    left("2020-01-01T00:00:00.000Z", "r2"); // stale
    left(new Date().toISOString(), "gone"); // its run is not there
    expect(busy()).toBe("QUIET");
    expect(readdirSync(dir)).toEqual([]);
    expect(lock("busy", "r1").status).toBe(2);
  });
});

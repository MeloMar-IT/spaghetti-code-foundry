// test-budget: about 25 s on a quiet machine: the real-process cases (kills, a stalled fetch with a 1 s deadline, a moved default branch) each start the tool and the step; the decisions are unit tests
// Recovery of tools/repo-mirror (#1341): a clone that was cut off, a fetch that runs into the deadline, a default branch that moved.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { fakeGit, fakeGithub, flowPath } from "./helpers/fake-github.js";
import { cleanupVerdict, dropClone, headRepair, readRecord, recordOf } from "../tools/repo-mirror-names.mjs";

const TOOL = resolve("tools/repo-mirror");
const URL = "https://github.com/acme/app";
const CUT_OFF = "MIRROR: a clone that was cut off is removed";
const PENDING = "head-pending";

// ── decisions, in process: no git, no child process ─────────────────────────────────────────────────────────────────

describe("the recovery decisions", () => {
  it("headRepair: nothing pending means nothing to do; a resolving HEAD clears the pending name", () => {
    expect(headRepair({ pending: undefined, headOk: false, pendingOk: true })).toBe("none");
    expect(headRepair({ pending: "", headOk: false, pendingOk: true })).toBe("none");
    expect(headRepair({ pending: "refs/heads/trunk", headOk: true, pendingOk: true })).toBe("clear");
    expect(headRepair({ pending: "refs/heads/trunk", headOk: true, pendingOk: false })).toBe("clear");
  });

  it("headRepair: a dangling HEAD is pointed at the pending branch only when that branch exists", () => {
    expect(headRepair({ pending: "refs/heads/trunk", headOk: false, pendingOk: true })).toBe("point");
    expect(headRepair({ pending: "refs/heads/trunk", headOk: false, pendingOk: false })).toBe("none");
  });

  const rec = { repo: "/data/mirrors/acme/app/x/repo.git", url: URL };
  it("cleanupVerdict: a folder is unfinished only with positive evidence (no config, or origin still the mirror folder)", () => {
    expect(cleanupVerdict({ record: rec, hasConfig: false })).toBe("unfinished");
    expect(cleanupVerdict({ record: rec, hasConfig: true, origin: rec.repo })).toBe("unfinished");
    expect(cleanupVerdict({ record: rec, hasConfig: true, origin: URL })).toBe("finished");
  });

  it("cleanupVerdict: any other origin, a missing origin or no usable record is ambiguous and nothing is deleted", () => {
    expect(cleanupVerdict({ record: rec, hasConfig: true, origin: `${URL}.git` })).toBe("ambiguous");
    expect(cleanupVerdict({ record: rec, hasConfig: true, origin: "https://example.invalid/other/app" })).toBe("ambiguous");
    expect(cleanupVerdict({ record: rec, hasConfig: true, origin: null })).toBe("ambiguous");
    expect(cleanupVerdict({ record: undefined, hasConfig: false })).toBe("ambiguous");
  });

  it("readRecord accepts only the record with both addresses", () => {
    expect(readRecord(JSON.stringify(rec))).toEqual(rec);
    expect(readRecord("")).toBeUndefined();
    expect(readRecord(JSON.stringify({ repo: rec.repo }))).toBeUndefined();
  });
});

describe("the clone record, in process", () => {
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "mirror-record-"));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("is one name per folder, in the mirror folder, and never the folder's own name", () => {
    const a = join(tmp, "a"), b = join(tmp, "b");
    mkdirSync(a);
    mkdirSync(b);
    const idDir = join(tmp, "mirror");
    expect(recordOf(idDir, a)).toBe(recordOf(idDir, a));
    expect(recordOf(idDir, a)).not.toBe(recordOf(idDir, b));
    expect(recordOf(idDir, a)).toBe(join(idDir, `clone-${createHash("sha256").update(realpathSync(a)).digest("hex")}`));
    expect(recordOf(idDir, a)).not.toContain(a);
  });

  it("dropClone empties the folder and removes the record", () => {
    const dest = join(tmp, "cut");
    mkdirSync(join(dest, ".git"), { recursive: true });
    writeFileSync(join(dest, "file.txt"), "left over");
    const record = join(tmp, "record-cut");
    writeFileSync(record, "");
    dropClone(dest, record);
    expect(readdirSync(dest)).toEqual([]);
    expect(existsSync(record)).toBe(false);
  });

  it("dropClone keeps the record when the folder cannot be read, so the next run finishes the clean-up", () => {
    const record = join(tmp, "record-missing");
    writeFileSync(record, "");
    dropClone(join(tmp, "no-such-folder"), record);
    expect(existsSync(record)).toBe(true);
  });
});

// ── the tool and the step, as real processes against a bare repository (one fixture for the file) ──────────────────

describe("tools/repo-mirror recovery, as real processes", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let home: string;
  let cmdLog: string;
  let seq = 0;
  const flow = parseFlow(readFileSync(flowPath("issue-gitflow"), "utf8"), flowPath("issue-gitflow"));
  const children = new Set<ChildProcess>();
  const pidFiles: string[] = [];

  beforeAll(() => {
    gh = fakeGithub();
    fakeGit(gh, URL);
    gh.remoteGit("branch", "develop", "main");
    home = join(gh.tmp, "scf");
    mkdirSync(home);
    cmdLog = join(gh.tmp, "commands.log");
    writeFileSync(cmdLog, "");
    process.env.FAKE_GIT_COMMAND_LOG = cmdLog;
  });
  afterAll(() => gh.restore());
  afterEach(() => {
    for (const f of pidFiles.splice(0)) if (existsSync(f)) spawnSync("kill", ["-9", readFileSync(f, "utf8").trim()]);
    for (const c of children) c.kill("SIGKILL");
    children.clear();
  });

  // each test has its own mirror id, so the cases share the fixture without sharing mirror state
  const newId = () => (0x1000 + ++seq).toString(16).padStart(32, "0");
  const idDir = (id: string) => join(home, "mirrors", "acme", "app", id);
  const repoOf = (id: string) => join(idDir(id), "repo.git");
  const recordsOf = (id: string) => readdirSync(idDir(id)).filter((f) => f.startsWith("clone-"));
  const recordFor = (id: string, dir: string) =>
    join(idDir(id), `clone-${createHash("sha256").update(realpathSync(dir)).digest("hex")}`);
  const env = (id: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    ...process.env,
    FACTORY_VAR_GITHUB_REPO: "acme/app", SCF_HOME: home, FACTORY_MIRROR_ID: id, FACTORY_REPO_URL: URL,
    FACTORY_GIT_RETRY_TRIES: "1", FACTORY_GIT_RETRY_PAUSE: "0", FACTORY_MIRROR_POLL_MS: "20", ...extra,
  });
  const commands = () => readFileSync(cmdLog, "utf8").split("\n").filter(Boolean);
  const inRepo = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  const folder = () => {
    const d = join(gh.tmp, `ws-${++seq}`);
    mkdirSync(d);
    return d;
  };
  /** A `git` first on PATH; `body` runs first, then the fake git gets the same arguments. */
  const gitWrapper = (body: string) => {
    const bin = join(gh.tmp, `bin-${++seq}`);
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\n${body}\nexec "${join(gh.tmp, "bin", "git")}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    return { PATH: `${bin}:${process.env.PATH}` };
  };
  const fakeGitPath = () => join(gh.tmp, "bin", "git");
  /** The tool, run as the flow does: in the workspace, with "." as the folder. */
  const tool = (cmd: "clone" | "recover", cwd: string, id: string, extra: Record<string, string> = {}) =>
    spawnSync("node", [TOOL, cmd, "."], { cwd, env: env(id, extra), encoding: "utf8", timeout: 30_000 });
  /** A clone that its git wrapper kills with SIGKILL. Resolves once the tool is gone (its git may still be ending). */
  const killedClone = async (cwd: string, id: string, extra: Record<string, string>) => {
    const child = spawn("node", [TOOL, "clone", "."], { cwd, env: env(id, extra), stdio: "ignore" });
    children.add(child);
    const signal = await new Promise<NodeJS.Signals | null>((ok) => child.once("exit", (_code, sig) => ok(sig)));
    expect(signal).toBe("SIGKILL");
  };
  /** A git that kills the tool (the grandparent of git) before origin is set. */
  const cutAtSetUrl = () => gitWrapper('case "$*" in *set-url*) kill -9 $PPID; exit 1 ;; esac');
  const featureBranch = (workspace: string, id: string) =>
    runShellStepAlone({
      flow, stepId: "feature_branch", workspace, runDir: gh.tmp, runId: `r-${++seq}`,
      vars: { github_repo: "acme/app", issue: "7", develop_branch: "develop", main_branch: "main", hotfix_labels: "", feature_prefix: "feature/" },
      env: env(id),
    });
  const isGone = (pid: string) => {
    const state = spawnSync("ps", ["-o", "stat=", "-p", pid], { encoding: "utf8" }).stdout.trim();
    return state === "" || state.startsWith("Z");
  };

  it("a finished clone leaves no record", () => {
    const id = newId();
    const r = tool("clone", folder(), id);
    expect(r.status, r.stderr).toBe(0);
    expect(recordsOf(id)).toEqual([]);
  });

  it("feature_branch removes a clone that was killed before origin was set, and clones again", async () => {
    const id = newId(), ws = folder();
    await killedClone(ws, id, cutAtSetUrl());
    expect(existsSync(recordFor(id, ws))).toBe(true);
    writeFileSync(cmdLog, "");

    const r = await featureBranch(ws, id);
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(r.output).toContain(CUT_OFF);
    expect(inRepo(ws, "config", "--get", "remote.origin.url")).toBe(URL);
    expect(recordsOf(id)).toEqual([]);
    expect(commands().filter((l) => /^fetch -q origin\b/.test(l))).toEqual([]);
  });

  it("a record left under the old mirror id (the credential changed) does not hide a cut-off clone", async () => {
    const oldId = newId(), ws = folder();
    await killedClone(ws, oldId, cutAtSetUrl());
    expect(existsSync(recordFor(oldId, ws))).toBe(true);
    writeFileSync(cmdLog, "");

    const r = await featureBranch(ws, newId());
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(r.output).toContain(CUT_OFF);
    expect(inRepo(ws, "config", "--get", "remote.origin.url")).toBe(URL);
    expect(commands().filter((l) => /^fetch -q origin\b/.test(l))).toEqual([]);
  });

  it.each([".git", join(".git", "config")])("feature_branch finishes an interrupted clean-up that already lost %s", async (lost) => {
    const id = newId(), ws = folder();
    await killedClone(ws, id, cutAtSetUrl());
    rmSync(join(ws, lost), { recursive: true });
    writeFileSync(join(ws, "left.txt"), "left over");

    const r = await featureBranch(ws, id);
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(r.output).toContain(CUT_OFF);
    expect(existsSync(join(ws, "left.txt"))).toBe(false);
    expect(inRepo(ws, "config", "--get", "remote.origin.url")).toBe(URL);
    expect(recordsOf(id)).toEqual([]);
  });

  it("recover ends the clone worker that is still alive before it empties the folder", async () => {
    const id = newId(), ws = folder();
    const pidFile = join(gh.tmp, "sleep.pid"), ended = join(gh.tmp, "ended");
    pidFiles.push(pidFile);
    const wrapper = gitWrapper(
      [
        'if [ "$1" = clone ]; then',
        `  "${fakeGitPath()}" "$@" || exit 1`,
        "  eval dest=\\${$#}",
        `  trap 'echo late > "$dest/late"; echo x > "${ended}"; exit 1' TERM`,
        "  sleep 60 &",
        `  echo $! > "${pidFile}"`,
        "  kill -9 $PPID",
        "  wait",
        "  exit 1",
        "fi",
      ].join("\n"),
    );
    await killedClone(ws, id, wrapper);

    const r = tool("recover", ws, id);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(CUT_OFF);
    expect(existsSync(ended)).toBe(true);
    expect(readdirSync(ws)).toEqual([]);
    expect(isGone(readFileSync(pidFile, "utf8").trim())).toBe(true);
    expect(recordsOf(id)).toEqual([]);
  });

  /** A checkout the tool finished (record removed), with a local commit and an untracked file. */
  const finishedWithWork = (id: string) => {
    const ws = folder();
    expect(tool("clone", ws, id).status).toBe(0);
    writeFileSync(join(ws, "mine.txt"), "local work");
    inRepo(ws, "add", "mine.txt");
    inRepo(ws, "commit", "-qm", "mine");
    writeFileSync(join(ws, "untracked.txt"), "keep");
    return { ws, head: inRepo(ws, "rev-parse", "HEAD") };
  };

  it("a marker left behind by a finished clone keeps the checkout when the URL later changes", () => {
    const id = newId();
    const { ws, head } = finishedWithWork(id);
    // the marker was not removed after set-url (its removal failed): it still names the address the clone was made for
    writeFileSync(recordFor(id, ws), JSON.stringify({ repo: repoOf(id), url: URL }));
    const r = tool("recover", ws, id, { FACTORY_REPO_URL: `${URL}.git` });
    expect(r.status, r.stderr).toBe(0);
    expect(inRepo(ws, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(ws, "untracked.txt"), "utf8")).toBe("keep");
    expect(recordsOf(id)).toEqual([]);
  });

  it("a checkout whose origin is neither the address nor the mirror is preserved, with its marker", () => {
    const id = newId();
    const { ws, head } = finishedWithWork(id);
    inRepo(ws, "remote", "set-url", "origin", "https://example.invalid/other/app");
    writeFileSync(recordFor(id, ws), JSON.stringify({ repo: repoOf(id), url: URL }));
    const r = tool("recover", ws, id);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("does not match its clone record");
    expect(inRepo(ws, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(ws, "untracked.txt"), "utf8")).toBe("keep");
    expect(existsSync(recordFor(id, ws))).toBe(true);
  });

  it("deletes nothing without a record, also when there is no origin", async () => {
    const id = newId(), ws = folder();
    inRepo(ws, "init", "-q", "-b", "main");
    writeFileSync(join(ws, ".gitignore"), "ignored.txt\n");
    inRepo(ws, "add", ".gitignore");
    inRepo(ws, "commit", "-qm", "mine");
    writeFileSync(join(ws, "ignored.txt"), "keep");
    const head = inRepo(ws, "rev-parse", "HEAD");

    const r = await featureBranch(ws, id);
    expect(r.ok).toBe(false);
    expect(r.output).toContain("could not fetch origin");
    expect(inRepo(ws, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(ws, "ignored.txt"), "utf8")).toBe("keep");
  });

  it("a second feature_branch reuses the finished checkout", async () => {
    const id = newId(), ws = folder();
    expect((await featureBranch(ws, id)).ok).toBe(true);
    writeFileSync(cmdLog, "");
    const r = await featureBranch(ws, id);
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(r.output).not.toContain("cut off");
    expect(commands().some((l) => /^fetch -q origin\b/.test(l))).toBe(true);
  });

  it("uses the filled mirror when the fetch runs into the deadline", () => {
    const id = newId();
    expect(tool("clone", folder(), id).status).toBe(0);
    const pidFile = join(gh.tmp, "fetch.pid");
    pidFiles.push(pidFile);
    const stall = gitWrapper(`case " $* " in *" fetch "*) sleep 60 & echo $! > "${pidFile}"; wait ;; esac`);
    const ws = folder();
    const r = tool("clone", ws, id, { ...stall, FACTORY_MIRROR_GIT_TIMEOUT_SEC: "1" });
    expect(r.status, r.stderr).toBe(10);
    expect(r.stdout).toContain("it may be old");
    expect(inRepo(ws, "config", "--get", "remote.origin.url")).toBe(URL);
    expect(isGone(readFileSync(pidFile, "utf8").trim())).toBe(true);
    expect(recordsOf(id)).toEqual([]);
  });

  describe("when the default branch moved to trunk on GitHub", () => {
    // the mirrors are filled before the move, so the cases below start from a copy that still has main
    const offlineId = newId(), interruptedId = newId(), reachableId = newId(), deadlineId = newId();
    beforeAll(() => {
      for (const id of [offlineId, interruptedId, reachableId, deadlineId]) expect(tool("clone", folder(), id).status).toBe(0);
      gh.remoteGit("branch", "trunk", "main");
      gh.remoteGit("symbolic-ref", "HEAD", "refs/heads/trunk");
      gh.remoteGit("branch", "-D", "main");
    });

    it("keeps the mirror HEAD when the fetch fails", () => {
      const r = tool("clone", folder(), offlineId, { ...gitWrapper('case " $* " in *" fetch "*) export FAKE_GIT_OFFLINE=1 ;; esac') });
      expect(r.status, r.stderr).toBe(10);
      expect(inRepo(repoOf(offlineId), "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    });

    it("repairs HEAD when the run stops right after the fetch, so the next offline run still uses the copy", async () => {
      // the fetch prunes main, and the run is ended before HEAD moves: HEAD dangles
      const kill = gitWrapper(
        `case " $* " in *" fetch "*) "${fakeGitPath()}" "$@"; rc=$?; kill -9 $(ps -o ppid= -p $PPID | tr -d ' '); exit $rc ;; esac`,
      );
      await killedClone(folder(), interruptedId, kill);
      expect(existsSync(join(idDir(interruptedId), PENDING))).toBe(true);
      expect(spawnSync("git", ["-C", repoOf(interruptedId), "rev-parse", "-q", "--verify", "HEAD^{commit}"]).status).not.toBe(0);

      const r = tool("clone", folder(), interruptedId, { FAKE_GIT_OFFLINE: "1" });
      expect(r.status, r.stderr).toBe(10);
      expect(r.stdout).toContain("it may be old");
      expect(inRepo(repoOf(interruptedId), "symbolic-ref", "HEAD")).toBe("refs/heads/trunk");
      expect(existsSync(join(idDir(interruptedId), PENDING))).toBe(false);
    });

    it("repairs HEAD when the fetch moved the refs and then ran into the deadline, and uses the copy", () => {
      // the real fetch finishes (it prunes main and gets trunk), then the wrapper stalls until the deadline ends it
      const pidFile = join(gh.tmp, "deadline.pid"), fetched = join(gh.tmp, "fetched.marker");
      pidFiles.push(pidFile);
      const stall = gitWrapper(
        `case " $* " in *" fetch "*) "${fakeGitPath()}" "$@" || exit $?; touch "${fetched}"; sleep 60 & echo $! > "${pidFile}"; wait ;; esac`,
      );
      const ws = folder();
      const r = tool("clone", ws, deadlineId, { ...stall, FACTORY_MIRROR_GIT_TIMEOUT_SEC: "4" });
      expect(existsSync(fetched)).toBe(true);
      expect(spawnSync("git", ["-C", repoOf(deadlineId), "rev-parse", "-q", "--verify", "refs/heads/trunk"]).status).toBe(0);
      expect(r.status, r.stderr).toBe(10);
      expect(r.stdout).toContain("it may be old");
      expect(inRepo(repoOf(deadlineId), "symbolic-ref", "HEAD")).toBe("refs/heads/trunk");
      expect(existsSync(join(idDir(deadlineId), PENDING))).toBe(false);
      expect(inRepo(ws, "config", "--get", "remote.origin.url")).toBe(URL);
      expect(isGone(readFileSync(pidFile, "utf8").trim())).toBe(true);
      expect(recordsOf(deadlineId)).toEqual([]);
    });

    it("follows the new default branch after a fetch that worked", () => {
      const ws = folder();
      const r = tool("clone", ws, reachableId);
      expect(r.status, r.stderr).toBe(0);
      expect(inRepo(repoOf(reachableId), "symbolic-ref", "HEAD")).toBe("refs/heads/trunk");
      expect(inRepo(ws, "symbolic-ref", "HEAD")).toBe("refs/heads/trunk");
    });
  });
});

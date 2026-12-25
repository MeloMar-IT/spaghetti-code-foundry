// test-budget: about 26 s on a quiet machine (6 s of it is the deadline test, which waits for a real deadline): the tool and the feature_branch step run as real processes against a bare repository (that is the point of the file)
// The local mirror of a GitHub repository (#1325): the id and folder (unit), tools/repo-mirror (spawned, with a bare repository as
// GitHub), the sandbox profile, git-retry's give-up line, and the feature_branch step run alone.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CATALOGUE } from "../src/data/catalogue.js";
import { mirrorDir, mirrorIdentity, mirrorRepoParts, stepMirror, type MirrorAccess } from "../src/engine/repo-mirror.js";
import { CUT_OFF_MARK, emptyFolder, hasLocalWork, mirrorCheckout, repoParts } from "../tools/repo-mirror-names.mjs";
import { sandboxProfile, type SandboxPaths } from "../src/engine/os-sandbox.js";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { fakeGit, fakeGithub, flowPath } from "./helpers/fake-github.js";
import { waitForFile } from "./helpers/wait-for-file.js";

const TOOL = resolve("tools/repo-mirror");
const RETRY = resolve("tools/git-retry");
const ID = "0123456789abcdef0123456789abcdef";
const URL = "https://github.com/acme/app";

const token = (t: string): MirrorAccess => ({ kind: "token", token: t, url: URL, username: "x" });

describe("mirrorIdentity, mirrorRepoParts, mirrorDir, stepMirror", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "mirror-unit-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("makes a stable 32-hex id that changes with the owner, the credential and its kind, and never holds the token", () => {
    const a = mirrorIdentity("u1", token("placeholder-a"));
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(mirrorIdentity("u1", token("placeholder-a"))).toBe(a);
    expect(mirrorIdentity("u2", token("placeholder-a"))).not.toBe(a);
    expect(mirrorIdentity("u1", token("placeholder-b"))).not.toBe(a);
    expect(mirrorIdentity("u1", { kind: "key", key: "placeholder-a", url: URL })).not.toBe(a);
    const app = (installationId: string): MirrorAccess => ({ kind: "app", installationId, url: URL, github: "acme/app" });
    expect(mirrorIdentity("u1", app("11"))).not.toBe(mirrorIdentity("u1", app("12")));
    expect(a).not.toContain("placeholder");
  });

  it("accepts a GitHub name in lowercase and refuses a local project or a path", () => {
    expect(mirrorRepoParts("Acme/App")).toEqual(["acme", "app"]);
    expect(mirrorRepoParts("local:x")).toBeUndefined();
    expect(mirrorRepoParts("../x")).toBeUndefined();
    expect(mirrorRepoParts("a/.git")).toBeUndefined();
    expect(mirrorRepoParts("a/b/c")).toBeUndefined();
    expect(mirrorDir("acme/app", "nope", home)).toBeUndefined();
    expect(mirrorDir("acme/app", ID, home)).toBe(join(home, "mirrors", "acme", "app", ID));
  });

  it("gives a mirror only to a step with a stored credential, and makes its folder with mode 0700", () => {
    const o = { owner: "u1", githubRepo: "acme/app", held: false, contained: false, home };
    expect(stepMirror({ ...o, access: undefined })).toBeUndefined();
    expect(stepMirror({ ...o, access: { kind: "server" } })).toBeUndefined();
    expect(stepMirror({ ...o, access: { kind: "refused", reason: "x" } })).toBeUndefined();
    expect(stepMirror({ ...o, access: token("placeholder-a"), githubRepo: "local:x" })).toBeUndefined();
    expect(stepMirror({ ...o, access: token("placeholder-a"), owner: undefined })).toBeUndefined();
    expect(stepMirror({ ...o, access: token("placeholder-a"), held: true })).toBeUndefined();
    expect(stepMirror({ ...o, access: token("placeholder-a"), contained: true })).toBeUndefined();
    expect(existsSync(join(home, "mirrors"))).toBe(false);

    const m = stepMirror({ ...o, access: token("placeholder-a") })!;
    expect(m.dir).toBe(join(home, "mirrors", "acme", "app", m.id));
    expect(statSync(m.dir).mode & 0o777).toBe(0o700);
    expect(m.dir).not.toContain("placeholder");
    const app = stepMirror({ ...o, access: { kind: "app", installationId: "77", url: URL, github: "acme/app" } })!;
    expect(app.id).not.toBe(m.id);
    expect(stepMirror({ ...o, owner: "u2", access: token("placeholder-a") })!.id).not.toBe(m.id);
  });

  it("gives nothing when the folder cannot be made", () => {
    const file = join(home, "file");
    writeFileSync(file, "x");
    expect(stepMirror({ owner: "u1", githubRepo: "acme/app", access: token("placeholder-a"), held: false, contained: false, home: file })).toBeUndefined();
  });

  it("is in the data catalogue", () => {
    expect(CATALOGUE.some((i) => i.path.endsWith("mirrors") || i.path.includes("mirrors/"))).toBe(true);
  });
});

describe("sandboxProfile with a mirror folder", () => {
  const base: SandboxPaths = {
    home: "/Users/mac", data: "/Users/mac/.data", runs: "/Users/mac/.data/runs", runDir: "/Users/mac/.data/runs/r1", tools: "/repo/tools",
    hooks: "/Users/mac/.data/hooks", learnings: "/Users/mac/.data/learnings/app.md", lockDir: "/Users/mac/.data/locks", temp: "/var/tmpx",
  };
  const same = (p: string) => p;
  const folder = (id: string) => `/Users/mac/.data/mirrors/acme/app/${id}`;
  const A = "a".repeat(32), B = "b".repeat(32);

  it("lets the step read and write its own mirror folder only", () => {
    const text = sandboxProfile({ ...base, mirrorDir: folder(A) }, same);
    expect(text).toContain(`(allow file-read* (subpath "${folder(A)}"))`);
    expect(text).toContain(`(allow file-write* (subpath "${folder(A)}"))`);
    expect(text).toContain(`(deny file-write* (literal "${folder(A)}"))`);
    expect(text).not.toContain(folder(B));
    // the folders above it are only listed by name (metadata), never read
    expect(text).not.toContain(`(allow file-read* (subpath "/Users/mac/.data/mirrors"))`);
  });

  it("names no mirror without one", () => {
    expect(sandboxProfile(base, same)).not.toContain("mirrors");
  });
});

describe("git-retry says when it gave up on the network", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mirror-retry-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const retry = (err: string) => {
    writeFileSync(join(dir, "git"), `#!/bin/sh\necho "${err}" >&2\nexit 128\n`);
    chmodSync(join(dir, "git"), 0o755);
    return spawnSync("sh", [RETRY, "git", "fetch"], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir, FACTORY_GIT_RETRY_TRIES: "1", FACTORY_GIT_RETRY_PAUSE: "0" },
    });
  };

  it("after a network error on the last try", () => {
    const r = retry("fatal: unable to access: Could not resolve host: github.com");
    expect(r.status).toBe(128);
    expect(r.stderr).toContain("git-retry: network error, gave up after 1 tries");
  });

  it("not after a refusal", () => {
    const r = retry("fatal: Authentication failed");
    expect(r.status).toBe(128);
    expect(r.stderr).not.toContain("gave up");
  });
});

interface Out {
  code: number | null;
  out: string;
  err: string;
}

describe("tools/repo-mirror", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let git: ReturnType<typeof fakeGit>;
  let home: string;
  let cmdLog: string;
  let n = 0;

  beforeEach(() => {
    gh = fakeGithub();
    git = fakeGit(gh, URL);
    home = join(gh.tmp, "scf");
    mkdirSync(home);
    cmdLog = join(gh.tmp, "commands.log");
    writeFileSync(cmdLog, "");
    Object.assign(process.env, { SCF_HOME: home, FAKE_GIT_COMMAND_LOG: cmdLog, FACTORY_GIT_RETRY_PAUSE: "0", FACTORY_GIT_RETRY_TRIES: "1", FACTORY_MIRROR_POLL_MS: "20" });
    delete process.env.FACTORY_HOME;
    delete process.env.FACTORY_LOCAL_REPO_DIR;
  });
  afterEach(() => gh.restore());

  const idDir = () => join(home, "mirrors", "acme", "app", ID);
  const lockDir = (n = 1) => join(idDir(), `lock.${n}`);
  // the holder pid of every lock folder: [null] is one released lock, the state after a clean run
  const lockPids = () =>
    readdirSync(idDir())
      .filter((name) => /^lock\.\d+$/.test(name))
      .map((name) => JSON.parse(readFileSync(join(idDir(), name, "holder"), "utf8")).pid);
  const env =(extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    ...process.env, FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_REPO_URL: URL, FACTORY_MIRROR_ID: ID, ...extra,
  });
  const dest = () => {
    const d = join(gh.tmp, `dest-${++n}`);
    mkdirSync(d);
    return d;
  };
  const commands = () => readFileSync(cmdLog, "utf8").split("\n").filter(Boolean);
  const count = (sub: string) => commands().filter((l) => l.startsWith(`${sub} `) || l === sub).length;

  // every tool process a test starts; afterEach ends the ones still running, so a failed test leaves nothing behind
  const children = new Set<ChildProcess>();
  const pidFiles: string[] = [];
  afterEach(async () => {
    // a `sleep` of a test that failed early is ended here (its pid is in the file the fake git wrote)
    for (const f of pidFiles.splice(0)) {
      if (existsSync(f)) spawnSync("kill", ["-9", readFileSync(f, "utf8").trim()]);
    }
    await Promise.all(
      [...children].map(
        (c) =>
          new Promise<void>((done) => {
            c.once("close", () => done());
            c.kill("SIGTERM");
          }),
      ),
    );
    children.clear();
  });

  /**
   * Starts the tool; `seen(text)` resolves when its output has the text. It rejects when the tool ends or cannot start
   * before that, so a test never waits for an event that will not come.
   */
  const start = (args: string[], e: NodeJS.ProcessEnv = env()) => {
    const child = spawn("node", [TOOL, ...args], { env: e, stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    let out = "", err = "";
    const watchers: Array<{ text: string; ok: () => void; fail: (e: Error) => void }> = [];
    const check = () => {
      for (let i = watchers.length - 1; i >= 0; i--) {
        const w = watchers[i]!;
        if ((out + err).includes(w.text)) {
          watchers.splice(i, 1);
          w.ok();
        }
      }
    };
    child.stdout.on("data", (d) => {
      out += d;
      check();
    });
    child.stderr.on("data", (d) => {
      err += d;
      check();
    });
    const failAll = (e: Error) => watchers.splice(0).forEach((w) => w.fail(e));
    child.on("error", (e) => failAll(e));
    const done = new Promise<Out>((res) =>
      child.on("close", (code) => {
        children.delete(child);
        failAll(new Error(`the tool ended with ${code} before its output${err ? `: ${err}` : ""}`));
        res({ code, out, err });
      }),
    );
    const seen = (text: string) =>
      new Promise<void>((ok, fail) => {
        watchers.push({ text, ok, fail });
        check();
      });
    // `done` waits for every process that holds the pipes; `exited` is the end of the tool itself
    const exited = new Promise<number | null>((res) => child.once("exit", (code) => res(code)));
    return { child, done, seen, exited, errText: () => err };
  };
  const tool = (args: string[], e?: NodeJS.ProcessEnv) => start(args, e).done;
  const clone = (d: string, extra: Record<string, string> = {}) => tool(["clone", d], env(extra));
  const originOf = (d: string) => execFileSync("git", ["-C", d, "config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();

  it("path is the folder mirrorDir() gives, for SCF_HOME and for FACTORY_HOME", async () => {
    const a = await tool(["path"], env());
    expect(a.out.trim()).toBe(mirrorDir("acme/app", ID, home));
    delete process.env.SCF_HOME;
    const b = await tool(["path"], env({ FACTORY_HOME: home }));
    expect(b.out.trim()).toBe(mirrorDir("acme/app", ID, home));
    expect((await tool(["path"], env({ FACTORY_MIRROR_ID: "" }))).code).toBe(3);
  });

  it("clones from a fresh mirror, sets origin to GitHub and keeps no remote or address in the mirror", async () => {
    const d = dest();
    const r = await clone(d);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("MIRROR: updated the local copy from GitHub");
    expect(originOf(d)).toBe(URL);
    expect(execFileSync("git", ["-C", d, "rev-parse", "--verify", "refs/remotes/origin/main"], { encoding: "utf8" })).toMatch(/^[0-9a-f]{40}/);
    const cfg = execFileSync("git", ["-C", join(idDir(), "repo.git"), "config", "--local", "--list"], { encoding: "utf8" });
    expect(cfg).not.toMatch(/^remote\./m);
    expect(cfg).not.toContain("github.com");
    expect(lockPids()).toEqual([null]);
    expect(existsSync(join(idDir(), "fetched"))).toBe(true);
  });

  it("two runs that start while the lock is held fetch once", async () => {
    mkdirSync(lockDir(), { recursive: true });
    writeFileSync(join(lockDir(), "holder"), JSON.stringify({ pid: process.pid, groups: [] }));
    const a = start(["clone", dest()]), b = start(["clone", dest()]);
    await Promise.all([a.seen("waiting for another run"), b.seen("waiting for another run")]);
    rmSync(lockDir(), { recursive: true });
    const [ra, rb] = await Promise.all([a.done, b.done]);
    expect([ra.code, rb.code], ra.err + rb.err).toEqual([0, 0]);
    const all = ra.out + rb.out;
    expect(all.match(/updated the local copy from GitHub/g)).toHaveLength(1);
    expect(all.match(/another run updated the local copy just now/g)).toHaveLength(1);
    expect(count("fetch")).toBe(1);
  });

  describe("a lock that is left over", () => {
    const lockWith = (holder: object | undefined, ageSec = 0) => {
      const lock = lockDir();
      mkdirSync(lock, { recursive: true });
      if (holder) writeFileSync(join(lock, "holder"), JSON.stringify(holder));
      const t = new Date(Date.now() - ageSec * 1000);
      utimesSync(lock, t, t);
    };

    it("is broken when its holder process is gone", async () => {
      const gone = spawnSync("true").pid;
      lockWith({ pid: gone, at: 1 });
      const r = await clone(dest());
      expect(r.code, r.err).toBe(0);
      expect(lockPids()).toEqual([null]);
    });

    it("is not broken while it has no holder file and is younger than 30 s", async () => {
      lockWith(undefined, 5);
      const d = dest();
      const r = await clone(d, { FACTORY_MIRROR_WAIT_SEC: "0" });
      expect(r.code).toBe(3);
      expect(r.out).toContain("not used (waited too long");
      expect(existsSync(lockDir())).toBe(true);
    });

    it("is broken when it has no holder file and is older than 30 s", async () => {
      lockWith(undefined, 120);
      expect((await clone(dest())).code).toBe(0);
    });

    it("is not broken when its holder is alive, however old it is", async () => {
      lockWith({ pid: process.pid, at: 1 }, 7200);
      const d = dest();
      const r = await clone(d, { FACTORY_MIRROR_WAIT_SEC: "1" });
      expect(r.code).toBe(3);
      expect(r.out).toContain("not used (waited too long");
      expect(readdirSync(d)).toEqual([]);
      expect(JSON.parse(readFileSync(join(lockDir(), "holder"), "utf8")).pid).toBe(process.pid);
    });

    it("lets two runs recover the same stale lock at once: both clone, no lock is left", async () => {
      lockWith({ pid: spawnSync("true").pid, at: 1 });
      const [a, b] = await Promise.all([clone(dest()), clone(dest())]);
      expect([a.code, b.code], a.err + b.err).toEqual([0, 0]);
      expect(lockPids()).toEqual([null]);
      expect(existsSync(join(idDir(), "lock.break"))).toBe(false);
    });
  });

  describe("when GitHub cannot be reached", () => {
    it("clones from the old copy (exit 10) and says it may be old", async () => {
      expect((await clone(dest())).code).toBe(0);
      const d = dest();
      const before = count("push");
      const r = await clone(d, { FAKE_GIT_OFFLINE: "1" });
      expect(r.code, r.err).toBe(10);
      expect(r.out).toContain("it may be old");
      expect(originOf(d)).toBe(URL);
      expect(count("push")).toBe(before);
    });

    it("does not use an empty mirror: exit 3 and an empty folder", async () => {
      const d = dest();
      const r = await clone(d, { FAKE_GIT_OFFLINE: "1" });
      expect(r.code).toBe(3);
      expect(r.out).toContain("no local copy yet");
      expect(readdirSync(d)).toEqual([]);
    });

    it("does not use the copy for a refusal that is not a network error", async () => {
      expect((await clone(dest())).code).toBe(0);
      const d = dest();
      const r = await clone(d, { FAKE_GIT_REFUSE: "1" });
      expect(r.code).toBe(3);
      expect(r.out).not.toContain("may be old");
      expect(readdirSync(d)).toEqual([]);
    });
  });

  // A git that starts a long sleep (its grandchild), writes the sleep's pid, then waits. The tool must end the sleep too.
  const hangingGit = (name: string) => {
    const script = join(gh.tmp, `${name}.sh`), pidFile = join(gh.tmp, `${name}.pid`);
    pidFiles.push(pidFile, `${pidFile}.tmp`);
    // the pid file is written aside and renamed, so it never exists half written (an empty file read as pid 0, #1448)
    writeFileSync(script, `#!/bin/sh\nsleep 60 &\necho $! > "${pidFile}.tmp"\nmv "${pidFile}.tmp" "${pidFile}"\necho started >&2\nwait\n`);
    chmodSync(script, 0o755);
    return {
      script,
      pidFile,
      pid: () => {
        const text = readFileSync(pidFile, "utf8").trim();
        if (!/^[1-9]\d*$/.test(text)) throw new Error(`the pid file holds ${JSON.stringify(text)}, not a pid`);
        return Number.parseInt(text, 10);
      },
    };
  };
  /** A process that is still running (a zombie is not). */
  const running = (pid: number) => {
    const out = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    return out !== "" && !out.startsWith("Z");
  };
  /** The process group of a process. */
  const groupOf = (pid: number) => Number(spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
  // a git that never starts fails within the helper's bound instead of using up the 60 s test timeout
  const appears = (file: string, ended?: Promise<unknown>) => waitForFile(file, ended, gh.tmp);

  it("ends a git that runs past its deadline with everything it started, and leaves nothing behind", async () => {
    const hang = hangingGit("timeout");
    // The first start of a script that was just written can take seconds on a busy machine (the system checks a new executable
    // first), and the deadline runs from the start of the tool's git: a git that is ended before it ran proves nothing. So the
    // script is started once and ended first, the deadline is generous, and the test waits until the git has really started.
    // Both new executables are started once: the fake git (a fresh copy in every test) and the script it runs.
    const probe = spawn(join(gh.tmp, "bin", "git"), [], { detached: true, stdio: "ignore", env: env({ FAKE_GIT_REAL: hang.script }) });
    const probeEnded = new Promise<number | null>((res) => {
      probe.once("error", () => res(null));
      probe.once("exit", (code) => res(code));
    });
    try {
      await appears(hang.pidFile, probeEnded);
    } finally {
      if (probe.pid !== undefined) {
        try {
          process.kill(-probe.pid, "SIGKILL");
        } catch {
          // the group is already gone
        }
      }
      if (existsSync(hang.pidFile)) {
        spawnSync("kill", ["-9", readFileSync(hang.pidFile, "utf8").trim()]);
        rmSync(hang.pidFile);
      }
      await probeEnded;
    }
    const d = dest();
    const t = start(["clone", d], env({ FAKE_GIT_REAL: hang.script, FACTORY_MIRROR_GIT_TIMEOUT_SEC: "6" }));
    await appears(hang.pidFile, t.exited);
    const r = await t.done;
    expect(r.code).toBe(3);
    expect(r.out).toContain("not used");
    expect(readdirSync(d)).toEqual([]);
    expect(running(hang.pid())).toBe(false);
    expect(lockPids()).toEqual([null]);
  });

  it("on SIGTERM ends its git with everything it started, empties the destination and releases the lock", async () => {
    const hang = hangingGit("term");
    const d = dest();
    const t = start(["clone", d], env({ FAKE_GIT_REAL: hang.script }));
    await appears(hang.pidFile, t.exited);
    t.child.kill("SIGTERM");
    const r = await t.done;
    expect(r.code).toBe(143);
    expect(running(hang.pid())).toBe(false);
    expect(readdirSync(d)).toEqual([]);
    expect(lockPids()).toEqual([null]);
  });

  it("after the tool is killed during a fetch, the next run ends that git first, then fetches", async () => {
    const hang = hangingGit("killed");
    const first = start(["clone", dest()], env({ FAKE_GIT_REAL: hang.script }));
    await appears(hang.pidFile, first.exited);
    expect(hang.pid()).toBeGreaterThan(0);
    // the git's group was written into the holder before the git started
    const holder = JSON.parse(readFileSync(join(lockDir(), "holder"), "utf8"));
    expect(holder.pid).toBe(first.child.pid);
    expect(holder.groups).toEqual([groupOf(hang.pid())]);
    // and so was the start time of the group's leader, as ps tells it
    const psStart = spawnSync("ps", ["-o", "lstart=", "-p", String(groupOf(hang.pid()))], { env: { ...process.env, LC_ALL: "C", TZ: "UTC0" }, encoding: "utf8" }).stdout.trim().replace(/\s+/g, " ");
    expect(psStart).not.toBe("");
    expect(holder.starts[String(groupOf(hang.pid()))]).toBe(psStart);
    const exited = new Promise<NodeJS.Signals | null>((ok) => first.child.once("exit", (_code, sig) => ok(sig)));
    first.child.kill("SIGKILL");
    expect(await exited).toBe("SIGKILL");
    // the tool is gone, its git is not (the group still holds the pipes, so 'close' waits for it)
    expect(running(hang.pid())).toBe(true);
    const d = dest();
    const r = await clone(d);
    expect(r.code, r.err).toBe(0);
    expect(running(hang.pid())).toBe(false);
    expect(originOf(d)).toBe(URL);
    expect(lockPids()).toEqual([null]);
  });

  it("ends no process group that a lock from before the computer started names: the number may be reused", async () => {
    const other = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    try {
      mkdirSync(lockDir(), { recursive: true });
      const holder = join(lockDir(), "holder");
      writeFileSync(holder, JSON.stringify({ pid: spawnSync("true").pid, groups: [other.pid] }));
      utimesSync(holder, new Date(0), new Date(0));
      const r = await clone(dest());
      expect(r.code, r.err).toBe(0);
      expect(running(other.pid!)).toBe(true);
    } finally {
      other.kill("SIGKILL");
    }
  });

  it("ends no process group whose number was reused: its leader has another start time", async () => {
    const other = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    try {
      mkdirSync(lockDir(), { recursive: true });
      writeFileSync(join(lockDir(), "holder"), JSON.stringify({ pid: spawnSync("true").pid, groups: [other.pid], starts: { [String(other.pid)]: "Thu Jan 1 00:00:00 1970" } }));
      const r = await clone(dest());
      expect(r.code, r.err).toBe(0);
      expect(running(other.pid!)).toBe(true);
    } finally {
      other.kill("SIGKILL");
    }
  });

  it("makes a broken mirror again when GitHub answers", async () => {
    expect((await clone(dest())).code).toBe(0);
    writeFileSync(join(idDir(), "repo.git", "HEAD"), "garbage\n");
    const d = dest();
    const r = await clone(d);
    expect(r.code, r.err).toBe(0);
    expect(originOf(d)).toBe(URL);
  });

  it("empties the folder when the clone fails half-way, and the next run works", async () => {
    // a git that fails at the step that points origin at GitHub, after the clone itself worked
    const bin = join(gh.tmp, "bin2");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *set-url*) exit 1 ;; esac\nexec "${join(gh.tmp, "bin", "git")}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const d = dest();
    const r = await clone(d, { PATH: `${bin}:${process.env.PATH}` });
    expect(r.code).toBe(3);
    expect(readdirSync(d)).toEqual([]);
    const again = await clone(d);
    expect(again.code, again.err).toBe(0);
    expect(existsSync(join(d, ".git"))).toBe(true);
  });

  it("refuses an address with a sign-in and never prints it", async () => {
    const d = dest();
    const r = await clone(d, { FACTORY_REPO_URL: "https://user:fake-placeholder@github.com/acme/app" });
    expect(r.code).toBe(3);
    for (const text of [r.out, r.err, readFileSync(cmdLog, "utf8")]) expect(text).not.toContain("fake-placeholder");
    expect(readdirSync(d)).toEqual([]);
    expect((await clone(d, { FACTORY_REPO_URL: "https://github.com/other/thing" })).code).toBe(3);
    expect(existsSync(join(home, "mirrors", "acme", "app", ID, "repo.git"))).toBe(false);
  });

  it("leaves a folder that is not empty as it is", async () => {
    const d = dest();
    writeFileSync(join(d, "keep.txt"), "mine");
    const r = await clone(d);
    expect(r.code).toBe(3);
    expect(readdirSync(d)).toEqual(["keep.txt"]);
    expect(readFileSync(join(d, "keep.txt"), "utf8")).toBe("mine");
  });

  it("stays silent and makes no folder without a mirror id, with a local project or a bad usage", async () => {
    const d = dest();
    const none = await clone(d, { FACTORY_MIRROR_ID: "" });
    expect(none).toMatchObject({ code: 3, out: "" });
    expect((await clone(d, { FACTORY_MIRROR_ID: "../x" })).code).toBe(3);
    expect((await clone(d, { FACTORY_LOCAL_REPO_DIR: gh.tmp })).code).toBe(3);
    expect((await tool(["clone"])).code).toBe(2);
    expect(existsSync(join(home, "mirrors"))).toBe(false);
  });
});

describe("feature_branch with the mirror", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let home: string;
  let cmdLog: string;
  let n = 0;
  const flow = parseFlow(readFileSync(flowPath("issue-gitflow"), "utf8"), flowPath("issue-gitflow"));

  beforeEach(() => {
    gh = fakeGithub();
    fakeGit(gh, URL);
    gh.remoteGit("branch", "develop", "main");
    home = join(gh.tmp, "scf");
    mkdirSync(home);
    cmdLog = join(gh.tmp, "commands.log");
    writeFileSync(cmdLog, "");
    process.env.FAKE_GIT_COMMAND_LOG = cmdLog;
  });
  afterEach(() => gh.restore());

  const commands = () => readFileSync(cmdLog, "utf8").split("\n").filter(Boolean);
  const step = async (e: Record<string, string> = {}, existing?: string) => {
    const workspace = existing ?? join(gh.tmp, `ws-${++n}`);
    if (!existing) mkdirSync(workspace);
    const r = await runShellStepAlone({
      flow, stepId: "feature_branch", workspace, runDir: gh.tmp, runId: `r-${n}`,
      vars: { github_repo: "acme/app", issue: "7", develop_branch: "develop", main_branch: "main", hotfix_labels: "", feature_prefix: "feature/" },
      env: { SCF_HOME: home, FACTORY_MIRROR_ID: ID, FACTORY_REPO_URL: URL, FACTORY_GIT_RETRY_TRIES: "1", FACTORY_GIT_RETRY_PAUSE: "0", ...e },
    });
    return { ...r, workspace };
  };

  it("clones from the mirror, and makes no fetch of its own", async () => {
    const a = await step();
    expect(a.ok, a.output + a.stderr).toBe(true);
    expect(a.output).toContain("MIRROR: updated the local copy from GitHub");
    expect(a.output).toMatch(/BRANCH: feature\/7.*\(new, from develop\)/);
    expect(execFileSync("git", ["-C", a.workspace, "config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim()).toBe(URL);
    const b = await step();
    expect(b.ok, b.output + b.stderr).toBe(true);
    expect(commands().filter((l) => /^fetch -q origin\b/.test(l))).toEqual([]);
    // one fetch per update of the mirror, and no more
    const updates = (a.output + b.output).match(/updated the local copy from GitHub/g)?.length ?? 0;
    expect(commands().filter((l) => l.startsWith("fetch ")).length).toBe(updates);
  });

  it("goes on from the old copy when GitHub cannot be reached, and does not push", async () => {
    expect((await step()).ok).toBe(true);
    const r = await step({ FAKE_GIT_OFFLINE: "1" });
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(r.output).toContain("may be old");
    expect(r.output).toMatch(/BRANCH: feature\/7.*\(new, from develop\)/);
    expect(commands().filter((l) => l.startsWith("push"))).toEqual([]);
  });

  it("stops without a push when the old copy has no develop branch", async () => {
    gh.remoteGit("branch", "-D", "develop");
    // fill the mirror with the tool (the step would create develop on GitHub)
    mkdirSync(join(gh.tmp, "fill"));
    const ok = spawnSync("node", [TOOL, "clone", join(gh.tmp, "fill")], { env: { ...process.env, SCF_HOME: home, FACTORY_MIRROR_ID: ID, FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_REPO_URL: URL }, encoding: "utf8" });
    expect(ok.status, ok.stderr).toBe(0);
    const r = await step({ FAKE_GIT_OFFLINE: "1" });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("GitHub cannot be reached, so develop cannot be created now");
    expect(commands().filter((l) => l.startsWith("push"))).toEqual([]);
  });

  it("clones from GitHub as before without a mirror id, or when the data folder cannot be used", async () => {
    const a = await step({ FACTORY_MIRROR_ID: "" });
    expect(a.ok, a.output + a.stderr).toBe(true);
    expect(a.output).not.toContain("MIRROR:");
    const file = join(gh.tmp, "not-a-folder");
    writeFileSync(file, "x");
    const b = await step({ SCF_HOME: file });
    expect(b.ok, b.output + b.stderr).toBe(true);
    expect(b.output).toContain("not used");
    expect(existsSync(join(home, "mirrors"))).toBe(false);
  });

  describe("a clone from the mirror that was cut off, with no clone record (#1394)", () => {
    const OTHER = "fedcba9876543210fedcba9876543210";
    const idDir = () => join(home, "mirrors", "acme", "app", ID);
    const git = (ws: string, ...a: string[]) => execFileSync("git", ["-C", ws, ...a], { encoding: "utf8" }).trim();
    const origin = (ws: string) => git(ws, "config", "--get", "remote.origin.url");
    // a checkout whose origin is still the mirror folder, made without the tool: there is no record
    const cutOff = () => {
      mkdirSync(join(gh.tmp, "fill"));
      const ok = spawnSync("node", [TOOL, "clone", join(gh.tmp, "fill")], { env: { ...process.env, SCF_HOME: home, FACTORY_MIRROR_ID: ID, FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_REPO_URL: URL }, encoding: "utf8" });
      expect(ok.status, ok.stderr).toBe(0);
      const ws = join(gh.tmp, `cut-${++n}`);
      execFileSync("git", ["clone", "-q", "--", join(idDir(), "repo.git"), ws], { env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" } });
      expect(origin(ws)).toBe(join(idDir(), "repo.git"));
      return ws;
    };

    it("is removed and cloned again with another mirror id, and never fetched as it was", async () => {
      const ws = cutOff();
      const r = await step({ FACTORY_MIRROR_ID: OTHER }, ws);
      expect(r.ok, r.output + r.stderr).toBe(true);
      expect(r.output).toContain("a clone that was cut off is removed");
      expect(origin(ws)).toBe(URL);
      expect(commands().filter((l) => /^fetch -q origin\b/.test(l))).toEqual([]);
    });

    it("is removed and cloned again from GitHub with no mirror id", async () => {
      const ws = cutOff();
      const r = await step({ FACTORY_MIRROR_ID: "" }, ws);
      expect(r.ok, r.output + r.stderr).toBe(true);
      expect(r.output).toContain("a clone that was cut off is removed");
      expect(origin(ws)).toBe(URL);
    });

    it("a workspace left with only the cleanup marker is emptied and cloned again from GitHub with no mirror id", async () => {
      const ws = join(gh.tmp, `marked-${++n}`);
      mkdirSync(ws);
      writeFileSync(join(ws, ".scf-cut-off"), "");
      const r = await step({ FACTORY_MIRROR_ID: "" }, ws);
      expect(r.ok, r.output + r.stderr).toBe(true);
      expect(r.output).toContain("a clone that was cut off is removed");
      expect(origin(ws)).toBe(URL);
      expect(existsSync(join(ws, ".scf-cut-off"))).toBe(false);
    });

    const recoverWith = (ws: string, mirrorId: string) =>spawnSync("node", [TOOL, "recover", ws], { env: { ...process.env, SCF_HOME: home, FACTORY_MIRROR_ID: mirrorId, FACTORY_VAR_GITHUB_REPO: "acme/app" }, encoding: "utf8" });
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];

    it("is left alone with a branch that was never pushed, while the default branch is checked out", () => {
      const ws = cutOff();
      git(ws, ...identity, "checkout", "-q", "-b", "unpublished");
      git(ws, ...identity, "commit", "-q", "--allow-empty", "-m", "local");
      git(ws, "checkout", "-q", "-");
      const r = recoverWith(ws, "");
      expect(r.status, r.stderr).toBe(1); // a failure: the flow must not go on and reset the checkout
      expect(r.stdout).toContain("left as it is");
      expect(origin(ws)).toBe(join(idDir(), "repo.git"));
    });

    it("keeps local work in the feature_branch step: it stops before the reset and the clean", async () => {
      const ws = cutOff();
      git(ws, ...identity, "checkout", "-q", "-b", "unpublished");
      git(ws, ...identity, "commit", "-q", "--allow-empty", "-m", "local");
      git(ws, "checkout", "-q", "-");
      writeFileSync(join(ws, "mine.txt"), "x"); // untracked: git clean would delete it
      const r = await step({ FACTORY_MIRROR_ID: "" }, ws);
      expect(r.ok).toBe(false);
      expect(r.output + r.stderr).toContain("left as it is");
      expect(existsSync(join(ws, "mine.txt"))).toBe(true);
      expect(git(ws, "branch", "--list", "unpublished")).toContain("unpublished");
      expect(origin(ws)).toBe(join(idDir(), "repo.git"));
    });

    it("is left alone with changes in the stash", () => {
      const ws = cutOff();
      writeFileSync(join(ws, "stashed.txt"), "x");
      git(ws, "add", "stashed.txt");
      git(ws, ...identity, "stash", "-q");
      const r = recoverWith(ws, "");
      expect(r.status, r.stderr).toBe(1);
      expect(r.stdout).toContain("left as it is");
      expect(origin(ws)).toBe(join(idDir(), "repo.git"));
    });

    it("finishes a cleanup that was cut off after its first step: the next recover empties it", () => {
      const ws = cutOff();
      const objects = join(ws, ".git", "objects");
      chmodSync(objects, 0o555); // removing its entries fails: the cleanup stops inside .git
      try {
        const first = recoverWith(ws, ID);
        expect(first.status).toBe(1);
        expect(first.stderr + first.stdout).toContain("could not be emptied");
        expect(existsSync(join(ws, ".git", "config"))).toBe(true);
        expect(existsSync(join(ws, ".git", CUT_OFF_MARK))).toBe(true);
      } finally {
        chmodSync(objects, 0o755);
      }
      const second = recoverWith(ws, ID);
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain("a clone that was cut off is removed");
      expect(readdirSync(ws)).toEqual([]);
    });

    it("finishes a cleanup whose config is already gone, with no mirror id", () => {
      const ws = cutOff();
      writeFileSync(join(ws, ".git", CUT_OFF_MARK), "");
      rmSync(join(ws, ".git", "config"));
      const r = recoverWith(ws, "");
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("a clone that was cut off is removed");
      expect(readdirSync(ws)).toEqual([]);
    });

    it("leaves a normal checkout alone: .git is kept", async () => {
      const a = await step({ FACTORY_MIRROR_ID: "" });
      expect(a.ok, a.output + a.stderr).toBe(true);
      writeFileSync(join(a.workspace, ".git", "keep-me"), "x");
      const b = await step({ FACTORY_MIRROR_ID: "" }, a.workspace);
      expect(b.ok, b.output + b.stderr).toBe(true);
      expect(b.output).not.toContain("cut off");
      expect(existsSync(join(a.workspace, ".git", "keep-me"))).toBe(true);
    });
  });
});

describe("mirrorCheckout, repoParts, emptyFolder", () => {
  const parts = ["acme", "app"];
  const id = "0123456789abcdef0123456789abcdef";
  it("accepts an absolute mirror path of the repository, in any case, with or without a trailing slash", () => {
    expect(mirrorCheckout(`/data/mirrors/acme/app/${id}/repo.git`, parts)).toBe(true);
    expect(mirrorCheckout(`/data/mirrors/acme/app/${id}/repo.git/`, parts)).toBe(true);
    expect(mirrorCheckout(`/data/mirrors/Acme/APP/${id}/repo.git`, parts)).toBe(true);
  });
  it.each([
    "https://github.com/acme/app",
    `file:///data/mirrors/acme/app/${id}/repo.git`,
    `mirrors/acme/app/${id}/repo.git`,
    `/data/mirrors/other/thing/${id}/repo.git`,
    "/data/mirrors/acme/app/0123/repo.git",
    `/data/mirrors/acme/app/${id}/repo.git/extra`,
    "",
    null,
  ])("rejects %s", (o) => {
    expect(mirrorCheckout(o, parts)).toBe(false);
  });
  it("makes lowercase parts", () => {
    expect(repoParts("Acme/App")).toEqual(["acme", "app"]);
  });
  const clean = { code: 0, out: "" };
  it("finds no local work when git reports nothing and every commit is on origin", () => {
    expect(hasLocalWork({ status: clean, revs: clean })).toBe(false);
  });
  it.each([
    ["a changed file", { status: { code: 0, out: " M a.txt\n" }, revs: clean }],
    ["an ignored file", { status: { code: 0, out: "!! a.log\n" }, revs: clean }],
    ["a commit no origin ref has", { status: clean, revs: { code: 0, out: "abc123\n" } }],
    ["a failing status", { status: { code: 128, out: "" }, revs: clean }],
    ["a failing rev-list", { status: clean, revs: { code: 128, out: "" } }],
  ])("finds local work for %s", (_name, facts) => {
    expect(hasLocalWork(facts)).toBe(true);
  });
  it("empties a folder completely", () => {
    const d = mkdtempSync(join(tmpdir(), "empty-"));
    try {
      mkdirSync(join(d, ".git", "objects"), { recursive: true });
      writeFileSync(join(d, ".git", "config"), "x");
      writeFileSync(join(d, "a.txt"), "x");
      emptyFolder(d);
      expect(readdirSync(d)).toEqual([]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
  it("removes the marker last, after .git/config", () => {
    const d = mkdtempSync(join(tmpdir(), "empty-"));
    try {
      mkdirSync(join(d, ".git"));
      writeFileSync(join(d, ".git", "config"), "x");
      writeFileSync(join(d, ".git", CUT_OFF_MARK), "");
      writeFileSync(join(d, ".git", "HEAD"), "x");
      emptyFolder(d);
      expect(readdirSync(d)).toEqual([]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
  it("keeps .git/config when the cleanup is cut off, so a second run finishes it", () => {
    const d = mkdtempSync(join(tmpdir(), "empty-"));
    const objects = join(d, ".git", "objects");
    try {
      mkdirSync(objects, { recursive: true });
      writeFileSync(join(d, ".git", "config"), "x");
      writeFileSync(join(d, "a.txt"), "x");
      writeFileSync(join(objects, "o"), "x");
      chmodSync(objects, 0o555); // removing its entry fails: the cleanup stops here
      emptyFolder(d);
      expect(existsSync(join(d, ".git", "config"))).toBe(true);
      expect(existsSync(join(d, "a.txt"))).toBe(false);
      chmodSync(objects, 0o755);
      emptyFolder(d);
      expect(readdirSync(d)).toEqual([]);
    } finally {
      if (existsSync(objects)) chmodSync(objects, 0o755);
      rmSync(d, { recursive: true, force: true });
    }
  });
});

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { containerGit } from "../src/containers/run-git.js";
import type { StepContainer } from "../src/containers/run-steps.js";
import type { Engine, Scope } from "../src/engine/execute.js";
import { protectedBranchEnv } from "../src/engine/guards.js";
import { copyBundle, MAX_BUNDLE_BYTES, toExec, type ContainerTest } from "../src/engine/repo-broker-container.js";
import { brokerRequest, type BrokerContext, type BrokerExec, type ExecResult, type RepoGrant } from "../src/engine/repo-broker.js";
import { parseEvidenceEventLine } from "../src/evidence/parse.js";
import { closeEvidenceStream } from "../src/evidence/stream.js";
import { runRecorder } from "../src/evidence/record.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";
import { startGitBox, type GitBox } from "./containers-git-box.js";

// test-budget: the real-git cases start a few local repositories and one step runner each; the rest are in-process fakes
const STEP = { id: "work", visit: 1, type: "shell" } as const;
const PR_URL = "https://github.com/acme/app/pull/7";
// the secret scan flags a hard-coded value of this shape; the value says what it is
// It is put together here: written whole, the push scan of this repository would replace it with a placeholder, which the hook skips.
const SECRET_LINE = `${["api", "key"].join("_")} = "${["not", "a", "key", "0123456789"].join("-")}"`;
const FAKE_OK = { exitCode: 0, stdout: "", stderr: "" };

// the repository store would check a real token's shape; the broker gets a made-up token and a made-up remote instead
const { FAKE_TOKEN } = vi.hoisted(() => ({ FAKE_TOKEN: "fake-token-for-tests" }));
vi.mock("../src/auth/repos.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/auth/repos.js")>()),
  repoAccess: () => ({ kind: "token" as const, token: FAKE_TOKEN, username: "x-access-token", url: "https://example.invalid/acme/app.git" }),
}));

let tmp: string;
let kc: FakeKeychain;
let admin: { id: string };
let n = 0;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "repo-broker-c-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  kc = fakeKeychain();
  admin = await createUser({ name: "Admin", email: "admin@example.com", password: TEST_PASSWORD, role: "admin" });
});
const runDirs: string[] = [];
const boxes: GitBox[] = [];
afterEach(async () => {
  for (const d of runDirs.splice(0)) closeEvidenceStream(d);
  for (const b of boxes.splice(0)) await b.stop();
});
afterAll(() => {
  kc.remove();
  rmSync(tmp, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();

const grant = (kind: "git" | "github" = "git"): RepoGrant =>
  ({
    kind,
    operations: kind === "git" ? ["status", "clone", "fetch", "branch", "commit", "push"] : ["pull-request.write"],
    targets: ["acme/app"],
    dataClassification: "internal",
    credential: "repository",
    timeoutMs: 60_000,
    maxConcurrent: null,
    outputCapBytes: 20_000,
    approval: "none",
  }) as RepoGrant;

interface Call {
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}
/** The git subcommand of a call, after its `-c` settings. */
const sub = (c: Call): string => {
  const a = [...c.args];
  while (a[0] === "-c") a.splice(0, 2);
  return a[0] === "bundle" ? `bundle ${a[1]}` : (a[0] ?? "");
};

/** The server's calls as in-process fakes: every call succeeds, `config` lists nothing unsafe, `gh` prints a pull request. */
function fakeServer(calls: Call[], over: (c: Call) => Partial<ExecResult> | undefined = () => undefined): BrokerExec {
  return async (cmd, args, o) => {
    const call: Call = { cmd, args, cwd: o.cwd, env: o.env };
    calls.push(call);
    const own = over(call);
    if (own) return { ...FAKE_OK, ...own };
    if (cmd === "gh") return { exitCode: 0, stdout: `${PR_URL}\n`, stderr: "" };
    if (args.includes("config")) return { exitCode: 0, stdout: "core.bare\nfalse\0", stderr: "" };
    return FAKE_OK;
  };
}

/** The server's calls as the real `git` (and the real pre-push hook) run them; `gh` is faked. */
function serverExec(calls: Call[]): BrokerExec {
  return async (cmd, args, o) => {
    calls.push({ cmd, args, cwd: o.cwd, env: o.env });
    if (cmd === "gh") return { exitCode: 0, stdout: `${PR_URL}\n`, stderr: "" };
    const env: Record<string, string | undefined> = { ...process.env };
    for (const [k, v] of Object.entries(o.env)) if (v === undefined) delete env[k];
    else env[k] = v;
    const r = spawnSync("git", args, { cwd: o.cwd, env: env as NodeJS.ProcessEnv, input: o.stdin, encoding: "utf8" });
    return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
  };
}

/** A container git that must not be asked for anything: a refusal that reaches it has failed the test. */
const unexpectedGit = async (): Promise<never> => {
  throw new Error("no container call expected");
};

/** A container git that writes `content` where `bundle create` puts its bundle (or a link to `link`), unless `code` says it fails. */
const bundleMaker =
  (how: { content?: string; link?: string; code?: number; stderr?: string }): NonNullable<ContainerTest["containerGit"]> =>
  async (_c, args, o) => {
    if (o.signal?.aborted) return { code: null, stdout: Buffer.alloc(0), stderr: "", timedOut: false, tooLarge: false, failed: "cancelled" };
    const code = how.code ?? 0;
    if (args[0] === "bundle" && code === 0) {
      const file = args.find((a) => a.endsWith(".bundle")) ?? "";
      if (how.link) symlinkSync(how.link, file);
      else writeFileSync(file, how.content ?? "junk");
    }
    return { code, stdout: Buffer.alloc(0), stderr: how.stderr ?? "", timedOut: false, tooLarge: false };
  };

interface Rig {
  ctx: BrokerContext;
  runDir: string;
  work: string;
  receiver: string;
  calls: Call[];
  logs: string[];
  abort: () => void;
  events: () => Record<string, unknown>[];
  box?: GitBox;
}
/**
 * A run with a container. `real`: a run container of the git box, a workspace with one commit and a bare receiver (real git).
 * Otherwise the container is a stand-in: its git is `test.containerGit` (no call made by default) and the server is `exec`.
 */
function rig(over: { real?: boolean; exec?: (calls: Call[]) => BrokerExec; test?: ContainerTest; container?: boolean } = {}): Rig {
  const real = over.real ?? false;
  const id = `c${++n}`;
  const runDir = join(tmp, id);
  mkdirSync(runDir, { recursive: true });
  runDirs.push(runDir);
  let container: StepContainer;
  let box: GitBox | undefined;
  let work: string;
  let receiver = "";
  if (real) {
    box = startGitBox(runDir);
    boxes.push(box);
    container = box.container;
    work = box.workspace;
    git(work, "init", "-q", "-b", "main");
    writeFileSync(join(work, "a.txt"), "one\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "base");
    receiver = join(tmp, `${id}-recv.git`);
    git(tmp, "init", "-q", "--bare", receiver);
  } else {
    work = join(runDir, "workspace");
    mkdirSync(work);
    const resultsDir = join(runDir, "container", "results");
    mkdirSync(resultsDir, { recursive: true });
    container = { runId: id, runDir, requestsDir: join(runDir, "container", "requests"), resultsDir, roots: [], client: {} } as unknown as StepContainer;
  }
  const vars = { github_repo: "acme/app" };
  const logs: string[] = [];
  const ac = new AbortController();
  const engine = {
    summary: { owner: admin.id, workdir: work, runDir, vars },
    config: ConfigSchema.parse({ protected_branches: [], bot: { name: "Bot", email: "bot@example.com" } }),
    baseEnv: protectedBranchEnv(["main"], true),
    signal: ac.signal,
    log: (l: string) => logs.push(l),
    evidence: runRecorder({ runDir, runId: id, vars }),
    ...(over.container === false ? {} : { container }),
  } as unknown as Engine;
  const scope = { flow: { name: "f", steps: [] }, ctx: { vars, steps: {}, run: {} }, visits: {}, prefix: "", depth: 0 } as unknown as Scope;
  const calls: Call[] = [];
  const exec = over.exec ? over.exec(calls) : real ? serverExec(calls) : fakeServer(calls);
  const containerTest: ContainerTest = real
    ? { bundleTarget: container.resultsDir, pushUrl: receiver, allowProtocol: "file", ...over.test }
    : { containerGit: unexpectedGit, bundleTarget: container.resultsDir, ...over.test };
  const ctx: BrokerContext = { engine, scope, step: STEP, logFile: join(runDir, "broker.log"), exec, containerTest };
  const events = () => {
    const file = join(runDir, "evidence.jsonl");
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => parseEvidenceEventLine(l) as unknown as Record<string, unknown>) : [];
  };
  return { ctx, runDir, work, receiver, calls, logs, abort: () => ac.abort(), events, ...(box ? { box } : {}) };
}
const bundlesIn = (r: Rig) => readdirSync(join(r.runDir, "container", "results")).filter((f) => f.endsWith(".bundle"));
const scratchLeft = (r: Rig) => (existsSync(join(r.runDir, "repo-broker")) ? readdirSync(join(r.runDir, "repo-broker")) : []);
const commitFile = (r: Rig, file: string, text: string, message = "work") => {
  writeFileSync(join(r.work, file), text);
  git(r.work, "add", "-A");
  git(r.work, "commit", "-q", "-m", message);
};

describe("copyBundle", () => {
  const NAME = `scf-push-${"a".repeat(32)}.bundle`;
  let run: string;
  let results: string;
  let dest: string;
  const fresh = () => {
    run = join(tmp, `cb${++n}`);
    results = join(run, "container", "results");
    mkdirSync(results, { recursive: true });
    dest = join(run, "copy.bundle");
  };
  const copy = (o: { maxBytes?: number; signal?: AbortSignal; name?: string; dir?: string } = {}) =>
    copyBundle(o.dir ?? results, run, o.name ?? NAME, dest, { maxBytes: o.maxBytes ?? MAX_BUNDLE_BYTES, deadline: Date.now() + 60_000, ...(o.signal ? { signal: o.signal } : {}) });

  it("copies a plain file byte for byte, with mode 0600", async () => {
    fresh();
    const bytes = Buffer.from(Array.from({ length: 3000 }, (_, i) => i % 251));
    writeFileSync(join(results, NAME), bytes);
    expect(await copy()).toEqual({ ok: true, bytes: 3000 });
    expect(readFileSync(dest).equals(bytes)).toBe(true);
    expect(statSync(dest).mode & 0o777).toBe(0o600);
  });

  it("refuses a link, a folder, a pipe, a hard-linked file, an oversize file, a bad name and a results folder that is a link", async () => {
    fresh();
    const other = join(tmp, `other${n}`);
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "secret.txt"), "not yours");
    const refused = async (what: string, r: Promise<{ ok: boolean }>) => {
      expect((await r).ok, what).toBe(false);
      expect(existsSync(dest), `${what}: no copy`).toBe(false);
    };
    symlinkSync("/etc/hosts", join(results, NAME));
    await refused("a link to a system file", copy());
    rmSync(join(results, NAME));
    symlinkSync(join(other, "secret.txt"), join(results, NAME));
    await refused("a link into another run's folder", copy());
    rmSync(join(results, NAME));
    mkdirSync(join(results, NAME));
    await refused("a folder", copy());
    rmSync(join(results, NAME), { recursive: true });
    execFileSync("mkfifo", [join(results, NAME)]);
    await refused("a pipe", copy());
    rmSync(join(results, NAME));
    writeFileSync(join(results, NAME), "data");
    linkSync(join(results, NAME), join(other, "hard"));
    await refused("a hard-linked file", copy());
    rmSync(join(results, NAME));
    writeFileSync(join(results, NAME), "x".repeat(100));
    await refused("a file over the limit", copy({ maxBytes: 99 }));
    await refused("a name that is not ours", copy({ name: "../x.bundle" }));
    await refused("a name with other letters", copy({ name: `scf-push-${"A".repeat(32)}.bundle` }));
    const linked = join(run, "linked");
    symlinkSync(other, linked);
    await refused("a results folder that is a link", copy({ dir: linked }));
    expect(readFileSync(join(other, "secret.txt"), "utf8")).toBe("not yours");
  });

  it("stops on an abort, and leaves no partial copy", async () => {
    fresh();
    writeFileSync(join(results, NAME), "x".repeat(5000));
    const ac = new AbortController();
    ac.abort();
    expect(await copy({ signal: ac.signal })).toMatchObject({ ok: false, why: "cancelled" });
    expect(existsSync(dest)).toBe(false);
    expect(lstatSync(join(results, NAME)).size).toBe(5000);
  });

  it("stops a copy that runs past its deadline (fake clock), and leaves no partial copy", async () => {
    fresh();
    writeFileSync(join(results, NAME), Buffer.alloc(3 * 1024 * 1024, 7));
    let t = 0;
    // every reading of the clock is ten ms later; the deadline is at 25 ms, so the third chunk is not copied
    const r = await copyBundle(results, run, NAME, dest, { maxBytes: MAX_BUNDLE_BYTES, deadline: 25, now: () => (t += 10) });
    expect(r).toMatchObject({ ok: false });
    expect(r.ok ? "" : r.why).toContain("took too long");
    expect(existsSync(dest)).toBe(false);
  });

  it("leaves no partial copy when a write fails", async () => {
    fresh();
    writeFileSync(join(results, NAME), "x".repeat(5000));
    // the copy's folder is missing, so the file cannot be made: nothing is left
    dest = join(run, "missing-folder", "copy.bundle");
    expect((await copy()).ok).toBe(false);
    expect(existsSync(dest)).toBe(false);
  });
});

describe("toExec", () => {
  it("gives a failed call a non-zero code and says why", () => {
    const base = { code: null, stdout: Buffer.from("o"), stderr: "e", timedOut: false, tooLarge: false };
    expect(toExec({ ...base, code: 0 })).toEqual({ exitCode: 0, stdout: "o", stderr: "e" });
    expect(toExec({ ...base, failed: "cancelled" })).toMatchObject({ exitCode: 1, aborted: true });
    expect(toExec({ ...base, tooLarge: true }).stderr).toContain("too large");
    expect(toExec({ ...base, timedOut: true })).toMatchObject({ exitCode: null, timedOut: true });
  });
});

describe("the broker of a container run, with fakes", () => {
  it("refuses clone and fetch with a plain message and makes no call", async () => {
    const r = rig();
    for (const op of ["clone", "fetch"] as const) {
      const res = await brokerRequest(r.ctx, { op }, grant());
      expect(res).toMatchObject({ outcome: "refused", refusal: "no-credential" });
      expect(res.output).toContain("run container");
    }
    expect(r.calls).toEqual([]);
    expect(r.events().filter((e) => e.type === "repo.operation")).toHaveLength(2);
  });

  it("runs gh from an empty bare repository in the run folder and returns the pull request", async () => {
    const r = rig();
    const res = await brokerRequest(r.ctx, { op: "pull-request", head: "feat/x", base: "main", title: "T" }, grant("github"));
    expect(res).toMatchObject({ outcome: "done", pullRequest: { repository: "acme/app", number: 7, url: PR_URL } });
    expect(r.calls.map((c) => c.cmd)).toEqual(["git", "gh"]);
    expect(r.calls[0]?.args).toContain("init");
    for (const c of r.calls) expect(c.cwd.startsWith(join(r.runDir, "repo-broker") + "/"), c.cwd).toBe(true);
    expect(r.calls.some((c) => c.args.includes("config"))).toBe(false);
    expect(scratchLeft(r)).toEqual([]);
  });

  it("stops a pull request when the scratch repository cannot be made", async () => {
    const r = rig({ exec: (calls) => fakeServer(calls, (c) => (c.cmd === "git" ? { exitCode: 128, stderr: "fatal: init" } : undefined)) });
    const res = await brokerRequest(r.ctx, { op: "pull-request", head: "feat/x", base: "main", title: "T" }, grant("github"));
    expect(res).toMatchObject({ outcome: "failed" });
    expect(r.calls.map((c) => c.cmd)).toEqual(["git"]);
    expect(scratchLeft(r)).toEqual([]);
  });

  it("refuses a bundle that is a link, with no verify or push, and removes the link", async () => {
    const outside = join(tmp, `outside${n}.txt`);
    writeFileSync(outside, "not yours");
    for (const target of ["/etc/hosts", outside]) {
      const r = rig({ test: { containerGit: bundleMaker({ link: target }) } });
      const res = await brokerRequest(r.ctx, { op: "push", branch: "feat/x" }, grant());
      expect(res.outcome).toBe("failed");
      expect(res.output).toContain("bundle was refused");
      expect(r.calls).toEqual([]);
      expect(bundlesIn(r)).toEqual([]);
      expect(scratchLeft(r)).toEqual([]);
    }
    expect(readFileSync(outside, "utf8")).toBe("not yours");
  });

  it("fails a corrupt bundle after the verify, and stops when git cannot make the bundle", async () => {
    const bad = rig({ test: { containerGit: bundleMaker({}) }, exec: (calls) => fakeServer(calls, (c) => (c.args.includes("verify") ? { exitCode: 1, stderr: "junk" } : undefined)) });
    expect((await brokerRequest(bad.ctx, { op: "push", branch: "feat/x" }, grant())).outcome).toBe("failed");
    expect(bad.calls.map(sub)).toEqual(["init", "bundle verify"]);
    expect(scratchLeft(bad)).toEqual([]);
    expect(bundlesIn(bad)).toEqual([]);

    const none = rig({ test: { containerGit: bundleMaker({ code: 128, stderr: "fatal: no" }) } });
    const res = await brokerRequest(none.ctx, { op: "push", branch: "feat/x" }, grant());
    expect(res).toMatchObject({ outcome: "failed" });
    expect(res.output).toContain("fatal: no");
    expect(none.calls).toEqual([]);
  });

  it("says cancelled when the run is cancelled, with no server call", async () => {
    const r = rig({ test: { containerGit: bundleMaker({}) } });
    r.abort();
    const res = await brokerRequest(r.ctx, { op: "push", branch: "feat/x" }, grant());
    expect(res).toMatchObject({ outcome: "failed" });
    expect(res.output.startsWith("cancelled")).toBe(true);
    expect(r.calls).toEqual([]);
    expect(scratchLeft(r)).toEqual([]);
  });

  it("keeps a successful push or pull request when the cleanup fails", async () => {
    const r = rig({
      test: {
        containerGit: bundleMaker({}),
        remove: () => {
          throw new Error("disk says no");
        },
      },
    });
    expect(await brokerRequest(r.ctx, { op: "push", branch: "feat/x" }, grant())).toMatchObject({ outcome: "done" });
    expect(r.logs.some((l) => l.includes("could not be removed"))).toBe(true);
    expect(await brokerRequest(r.ctx, { op: "pull-request", head: "feat/x", base: "main", title: "T" }, grant("github"))).toMatchObject({ outcome: "done" });
    expect(r.logs.filter((l) => l.includes("could not be removed"))).toHaveLength(2);
    expect(r.events().filter((e) => e.type === "repo.operation").map((e) => e.outcome)).toEqual(["done", "done"]);
  });

  it("does not use the container path when the run has no container", async () => {
    const r = rig({ container: false });
    const res = await brokerRequest(r.ctx, { op: "status" }, grant());
    expect(res).toMatchObject({ outcome: "done" });
    expect(r.calls.map((c) => c.args[0])).toEqual(["config", "status"]);
  });
});

describe("the broker of a container run, with real git", () => {
  it("runs branch, commit and status in the container, with no call on the server", async () => {
    const r = rig({ real: true, exec: () => () => Promise.reject(new Error("no server call expected")) });
    writeFileSync(join(r.work, "b.txt"), "two\n");
    const before = r.box?.execs.length ?? 0;
    expect(await brokerRequest(r.ctx, { op: "commit", message: "second" }, grant())).toMatchObject({ outcome: "done" });
    expect(git(r.work, "log", "-1", "--format=%an <%ae>|%s")).toBe("Bot <bot@example.com>|second");
    expect(await brokerRequest(r.ctx, { op: "commit", message: "again" }, grant())).toMatchObject({ outcome: "done", output: "nothing to commit" });
    expect(await brokerRequest(r.ctx, { op: "branch", name: "feat/x" }, grant())).toMatchObject({ outcome: "done" });
    const status = await brokerRequest(r.ctx, { op: "status" }, grant());
    expect(status.output.startsWith("## feat/x")).toBe(true);
    expect(git(r.work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat/x");
    expect(r.box?.execs.length ?? 0).toBeGreaterThan(before + 4);
    expect(r.events().filter((e) => e.type === "repo.operation").map((e) => [e.operation, e.outcome])).toEqual([["commit", "done"], ["commit", "done"], ["branch", "done"], ["status", "done"]]);
  });

  it("pushes from a bundle while the workspace's own git settings run nothing on the server", async () => {
    const r = rig({ real: true });
    const marks = join(tmp, `marks${n}`);
    mkdirSync(join(marks, "hooks"), { recursive: true });
    for (const [file, dir] of [["fsmonitor.sh", marks], ["post-commit", join(marks, "hooks")]] as const) {
      writeFileSync(join(dir, file), `#!/bin/sh\ntouch "${marks}/ran-${file}"\n`, { mode: 0o755 });
    }
    git(r.work, "config", "core.fsmonitor", join(marks, "fsmonitor.sh"));
    git(r.work, "config", "core.hooksPath", join(marks, "hooks"));
    // control: the workspace's settings do run for a plain git on the server
    git(r.work, "status");
    expect(readdirSync(marks).filter((f) => f.startsWith("ran-"))).toContain("ran-fsmonitor.sh");
    rmSync(join(marks, "ran-fsmonitor.sh"));

    writeFileSync(join(r.work, "b.txt"), "two\n");
    expect(await brokerRequest(r.ctx, { op: "commit", message: "second" }, grant())).toMatchObject({ outcome: "done" });
    expect(await brokerRequest(r.ctx, { op: "push", branch: "feat/x" }, grant())).toMatchObject({ outcome: "done" });
    expect(readdirSync(marks).filter((f) => f.startsWith("ran-"))).toEqual([]);
    expect(git(r.receiver, "rev-parse", "refs/heads/feat/x")).toBe(git(r.work, "rev-parse", "HEAD"));
    expect(r.calls.map(sub)).toEqual(["init", "bundle verify", "fetch", "fetch", "cat-file", "push"]);
    for (const c of r.calls) {
      expect(c.cwd.startsWith(join(r.runDir, "repo-broker") + "/"), c.cwd).toBe(true);
      if (c.env.GIT_DIR) expect(c.env.GIT_DIR.startsWith(join(r.runDir, "repo-broker") + "/")).toBe(true);
      expect(c.args.includes("config")).toBe(false);
    }
    // the token is for the two network calls only
    expect(r.calls.filter((c) => Object.values(c.env).some((v) => v?.includes(FAKE_TOKEN))).map(sub)).toEqual(["fetch", "push"]);
    expect(scratchLeft(r)).toEqual([]);
    expect(bundlesIn(r)).toEqual([]);
  });

  it("rejects a commit with a secret through the real pre-push hook, also with a forged remote ref in the bundle, and a push to a protected branch", async () => {
    const plain = rig({ real: true });
    commitFile(plain, "secret.txt", `${SECRET_LINE}\n`);
    expect((await brokerRequest(plain.ctx, { op: "push", branch: "feat/x" }, grant())).outcome).toBe("failed");
    expect(git(plain.receiver, "branch", "--list")).toBe("");
    commitFile(plain, "b.txt", "two\n");
    expect((await brokerRequest(plain.ctx, { op: "push", branch: "main" }, grant())).outcome).toBe("failed");
    expect(git(plain.receiver, "branch", "--list")).toBe("");

    const forged = rig({
      real: true,
      test: {
        containerGit: (c, args, o) => {
          if (args[0] === "bundle") git(forged.work, "update-ref", "refs/remotes/origin/feat/x", "HEAD");
          return containerGit(c, args[0] === "bundle" ? [...args.slice(0, -1), "--remotes", "HEAD"] : args, o);
        },
      },
    });
    commitFile(forged, "secret.txt", `${SECRET_LINE}\n`);
    expect((await brokerRequest(forged.ctx, { op: "push", branch: "feat/x" }, grant())).outcome).toBe("failed");
    expect(git(forged.receiver, "branch", "--list")).toBe("");
    expect(forged.calls.map(sub)).toContain("push");
  });

  it("lets through a finding that the pushed commit's own secret-allow rules allow", async () => {
    const r = rig({ real: true });
    mkdirSync(join(r.work, ".claude-factory"));
    writeFileSync(join(r.work, ".claude-factory", "secret-allow"), "^secret\\.txt:\n");
    commitFile(r, "secret.txt", `${SECRET_LINE}\n`);
    expect(await brokerRequest(r.ctx, { op: "push", branch: "feat/x" }, grant())).toMatchObject({ outcome: "done" });
    expect(git(r.receiver, "rev-parse", "refs/heads/feat/x")).toBe(git(r.work, "rev-parse", "HEAD"));
  });
});

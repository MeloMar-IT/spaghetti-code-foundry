import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { containerRepoVisibility, releaseRunCredentials, runCredentials } from "../src/containers/credentials.js";
import { parseFlow } from "../src/flow/load.js";
import { addRepo, reposPath } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { NO_COMMIT_IDENTITY, TOKEN_REFUSED_RUN } from "../src/engine/guards.js";
import type { Engine, Scope } from "../src/engine/execute.js";
import { baselineEntry, RunPolicy } from "../src/engine/policy-hooks.js";
import { FactsSchema } from "../src/policy/schema.js";
import { disposeCodePlatforms, readCodePlatform, supplyCodePlatform } from "../src/code-platforms/contract.js";
import { missingPlatformText } from "../src/code-platforms/project.js";
import { PLATFORM_HOST_NO_CONTAINER } from "../src/engine/repo-access.js";
import { selfSignedCert } from "./helpers/self-signed-cert.js";
import { APP_PERMISSIONS, brokerRequest, containerRepoToken, defaultExec, MERGE_PLATFORM_ONLY, NO_CONTAINER_TOKEN, PLATFORM_MAY_EXIST, PLATFORM_NEEDS_MACHINE, PLATFORM_URL_REFUSED, type BrokerContext, type BrokerExec, type ExecResult, type RepoGrant } from "../src/engine/repo-broker.js";
import { otherRepository, REPO_OPERATIONS, RepoRequestSchema, tailBytes, unsafeGitSettings, validBranchName } from "../src/engine/repo-request.js";
import { BASELINE_PACK, BASELINE_POLICY_ID, NO_BASELINE_CONTROLS } from "../src/policy/baseline.js";
import { parseEvidenceEventLine } from "../src/evidence/parse.js";
import { closeEvidenceStream } from "../src/evidence/stream.js";
import { GitIdentitySchema } from "../src/evidence/identity.js";
import { runRecorder } from "../src/evidence/record.js";
import { clearTokenCache } from "../src/github-app.js";
import { fakeGithubApp, type FakeGithubApp } from "./helpers/github-app.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

const TOKEN = ["github", "pat", ""].join("_") + "Zx9".repeat(12);
const BOT_TOKEN = ["ghp", ""].join("_") + "Bot7".repeat(9);
const STEP = { id: "work", visit: 1, type: "shell" } as const;

let tmp: string;
let kc: FakeKeychain;
let app: FakeGithubApp;
let admin: { id: string };
let user: { id: string };
let n = 0;

// Users, keychain and the fake App are made once (creating a user is slow); every test starts with no repositories.
beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "repo-broker-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  kc = fakeKeychain();
  app = fakeGithubApp();
  admin = await createUser({ name: "Admin", email: "admin@example.com", password: TEST_PASSWORD, role: "admin" });
  user = await createUser({ name: "User", email: "user@example.com", password: TEST_PASSWORD, role: "user" });
});
beforeEach(() => {
  app.installs.set("acme/app", 77);
  app.calls.length = 0;
  app.tokens.length = 0;
  app.force = {};
  clearTokenCache();
  rmSync(reposPath(), { force: true });
});
const runDirs: string[] = [];
afterEach(() => {
  for (const d of runDirs.splice(0)) closeEvidenceStream(d);
  delete process.env.BROKER_BOT_TOKEN;
});
afterAll(() => {
  app.restore();
  kc.remove();
  rmSync(tmp, { recursive: true, force: true });
});

const grant = (over: Partial<RepoGrant> = {}, kind: "git" | "github" = "git"): RepoGrant =>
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
    ...over,
  }) as RepoGrant;
const prGrant = (over: Partial<RepoGrant> = {}) => grant(over, "github");

interface Call {
  cmd: string;
  args: string[];
  env: Record<string, string | undefined>;
  stdin?: string;
  cleanEnv: boolean;
  ownGroup: boolean;
  signal?: AbortSignal;
  cwd: string;
  pinnedSecrets?: string[];
  ghEmpty: boolean;
}
type Script = (c: Call, i: number) => Partial<ExecResult> | Error | undefined;

function fakeExec(script: Script = () => undefined, listing = "core.bare\nfalse\0") {
  const calls: Call[] = [];
  const exec: BrokerExec = async (cmd, args, o) => {
    const dir = o.env.GH_CONFIG_DIR;
    const call: Call = { cmd, args, ...o, ghEmpty: Boolean(dir && existsSync(dir) && readdirSync(dir).length === 0) };
    calls.push(call);
    const own = script(call, calls.length - 1);
    if (own instanceof Error) throw own;
    if (own) return { exitCode: 0, stdout: "", stderr: "", ...own };
    if (args[0] === "config") return { exitCode: 0, stdout: listing, stderr: "" };
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { calls, exec, ops: () => calls.filter((c) => c.args[0] !== "config") };
}

interface Rig {
  ctx: BrokerContext;
  engine: Engine;
  runDir: string;
  workdir: string;
  events: () => Record<string, unknown>[];
  abort: () => void;
  logs: string[];
}
function rig(over: { owner?: string; config?: object; vars?: Record<string, string>; policy?: RunPolicy; exec?: BrokerExec; workdir?: string } = {}): Rig {
  const id = `r${++n}`;
  const runDir = join(tmp, id);
  const workdir = over.workdir ?? join(tmp, `${id}-work`);
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });
  runDirs.push(runDir);
  const vars = over.vars ?? { github_repo: "acme/app" };
  const logs: string[] = [];
  const ac = new AbortController();
  const evidence = runRecorder({ runDir, runId: id, vars });
  const engine = {
    summary: { owner: over.owner ?? admin.id, workdir, runDir, vars, runId: id },
    config: ConfigSchema.parse({ protected_branches: [], bot: { name: "Bot", email: "bot@example.com", gh_token_env: "BROKER_BOT_TOKEN" }, ...over.config }),
    baseEnv: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/hooks" },
    signal: ac.signal,
    log: (l: string) => logs.push(l),
    evidence,
    ...(over.policy ? { policy: over.policy } : {}),
  } as unknown as Engine;
  const scope = { flow: { name: "f", steps: [] }, ctx: { vars, steps: {}, run: {} }, visits: {}, prefix: "", depth: 0 } as unknown as Scope;
  const ctx: BrokerContext = { engine, scope, step: STEP, logFile: join(runDir, "broker.log"), ...(over.exec ? { exec: over.exec } : {}) };
  const events = () => {
    const file = join(runDir, "evidence.jsonl");
    return existsSync(file)
      ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => parseEvidenceEventLine(l) as unknown as Record<string, unknown>)
      : [];
  };
  return { ctx, engine, runDir, workdir, events, abort: () => ac.abort(), logs };
}
const repoEvents = (r: Rig) => r.events().filter((e) => e.type === "repo.operation");
const tokenRepo = (owner: { id: string }) => addRepo(owner.id, { url: "acme/app", method: "github-token", token: TOKEN });

describe("the request", () => {
  it("accepts a merge, a pull request with no body or a long one, and refuses an empty or too long body (#1876)", () => {
    const pr = { op: "pull-request", head: "feat/x", base: "main", title: "T" };
    expect(RepoRequestSchema.safeParse({ op: "merge", head: "feat/x" }).success).toBe(true);
    expect(RepoRequestSchema.safeParse({ op: "merge", head: "feat/x", base: "main" }).success).toBe(false);
    expect(RepoRequestSchema.safeParse({ op: "merge", head: "-bad" }).success).toBe(false);
    expect(RepoRequestSchema.safeParse(pr).success).toBe(true);
    expect(RepoRequestSchema.safeParse({ ...pr, body: "x".repeat(60000) }).success).toBe(true);
    expect(RepoRequestSchema.safeParse({ ...pr, body: "x".repeat(60001) }).success).toBe(false);
    expect(RepoRequestSchema.safeParse({ ...pr, body: "" }).success).toBe(false);
    // merge is not an operation of an agent step's repo_ops
    expect((REPO_OPERATIONS as readonly string[]).includes("merge")).toBe(false);
  });

  it("accepts a valid request of every operation and refuses a field it does not know", () => {
    const valid = [
      { op: "clone" },
      { op: "fetch" },
      { op: "fetch", branch: "main" },
      { op: "branch", name: "feat/x", from: "main" },
      { op: "commit", message: "msg" },
      { op: "push", branch: "feat/x" },
      { op: "pull-request", head: "feat/x", base: "main", title: "T", body: "B", draft: true },
      { op: "status" },
    ];
    expect(new Set(valid.map((v) => v.op))).toEqual(new Set(REPO_OPERATIONS));
    for (const v of valid) {
      expect(RepoRequestSchema.safeParse(v).success, JSON.stringify(v)).toBe(true);
      for (const extra of ["repo", "url", "remote", "other"]) expect(RepoRequestSchema.safeParse({ ...v, [extra]: "x" }).success, `${v.op} ${extra}`).toBe(false);
    }
    expect(RepoRequestSchema.safeParse({ op: "delete" }).success).toBe(false);
  });

  it("accepts a repository as owner/name on every operation, and nothing else", () => {
    for (const v of [{ op: "clone" }, { op: "fetch" }, { op: "branch", name: "x" }, { op: "commit", message: "m" }, { op: "push", branch: "x" }, { op: "pull-request", head: "a", base: "b", title: "T" }, { op: "status" }]) {
      expect(RepoRequestSchema.safeParse({ ...v, repository: "Other/Repo" }).success, v.op).toBe(true);
      for (const bad of ["https://github.com/a/b", "a/b/c", "a", "", "-a/b"]) expect(RepoRequestSchema.safeParse({ ...v, repository: bad }).success, `${v.op} ${bad}`).toBe(false);
    }
    expect(FactsSchema.shape.repository.safeParse("other/repo").success).toBe(true);
  });

  it("finds a repository other than the target", () => {
    const req = (repository?: string) => RepoRequestSchema.parse({ op: "status", ...(repository ? { repository } : {}) });
    expect(otherRepository(req(), "acme/app")).toBeUndefined();
    expect(otherRepository(req("acme/app"), "acme/app")).toBeUndefined();
    expect(otherRepository(req("ACME/App"), "acme/app")).toBeUndefined();
    expect(otherRepository(req("Other/Repo"), "acme/app")).toBe("other/repo");
  });

  it("refuses the branch names git refuses", () => {
    const bad = ["-x", "/x", "a..b", "a@{1}", "a b", "a\tb", "a b", "a\u0085b", "x".repeat(256), "a.lock", ".a", "a/", "*", "HEAD", "a//b", "a~b", "a:b", "a\\b", "a\0b", ""];
    for (const b of bad) expect(validBranchName(b), JSON.stringify(b)).toBe(false);
  });

  it("only accepts branch names that evidence can hold", () => {
    for (const b of ["feat/x", "a-b_c.1", "ü/ß", "x".repeat(255), "release/1.2"]) {
      expect(validBranchName(b), b).toBe(true);
      expect(GitIdentitySchema.shape.branch.safeParse(b).success, b).toBe(true);
    }
  });

  it("limits messages, bodies and titles", () => {
    const commit = (message: string) => RepoRequestSchema.safeParse({ op: "commit", message }).success;
    expect([commit(""), commit("x".repeat(5001)), commit("a\0b"), commit("x".repeat(5000)), commit("two\nlines")]).toEqual([false, false, false, true, true]);
    const pr = (title: string, body?: string) => RepoRequestSchema.safeParse({ op: "pull-request", head: "a", base: "b", title, ...(body !== undefined ? { body } : {}) }).success;
    expect([pr("a\nb"), pr("x".repeat(257)), pr(""), pr("x".repeat(256)), pr("t", ""), pr("t", "b\0")]).toEqual([false, false, false, true, false, false]);
  });

  it("cuts text to bytes, never in the middle of a character", () => {
    expect(tailBytes("abc", 0)).toBe("");
    expect(tailBytes("é".repeat(10), 5)).toBe("éé");
    expect(tailBytes("short", 100)).toBe("short");
    expect(tailBytes("a😀b", 4)).toBe("b");
    expect(tailBytes("a😀b", 5)).toBe("😀b");
  });

  it("finds the git settings that are not allowed", () => {
    const list = (...keys: string[]) => keys.map((k) => `${k}\nv`).join("\0") + "\0";
    expect(unsafeGitSettings(list("core.bare", "remote.origin.url", "remote.origin.fetch", "branch.main.remote", "branch.a/b.merge", "user.name", "user.email"))).toEqual([]);
    expect(unsafeGitSettings(list("http.proxy", "include.path", "url.x.insteadof", "core.fsmonitor", "core.bare", "filter.a.clean", "core.hookspath", "remote.evil.url"))).toEqual([
      "http.proxy", "include.path", "url.x.insteadof", "core.fsmonitor", "filter.a.clean", "core.hookspath", "remote.evil.url",
    ]);
  });
});

describe("the target", () => {
  it("refuses a request for another repository, asks policy at repository.access, and starts nothing", async () => {
    tokenRepo(admin);
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    (r.engine as { policy?: RunPolicy }).policy = new RunPolicy({ runId: "r", packs: [baselineEntry("1", { ...NO_BASELINE_CONTROLS, repository: "acme/app" })], base: { repository: "acme/app" }, log: () => {}, evidence: r.engine.evidence });
    const res = await brokerRequest(r.ctx, { op: "push", branch: "x", repository: "Other/Repo" }, grant());
    expect(res).toMatchObject({ outcome: "refused", refusal: "other-repository" });
    expect(f.calls).toEqual([]);
    expect(app.calls).toEqual([]);
    expect(repoEvents(r).map((e) => [e.operation, e.outcome, e.refusal, e.credential, e.repository])).toEqual([["push", "refused", "other-repository", "none", "acme/app"]]);
    expect(repoEvents(r)[0]).toMatchObject({ policy: "deny" });
    const decided = r.events().filter((e) => e.type === "policy.decided").map((e) => e.decision as { boundary: string; reasonCode: string });
    expect(decided).toMatchObject([{ boundary: "repository.access", reasonCode: "repository.not-allowed" }]);
    expect(r.engine.accessFailed).toBeUndefined();

    // refused whatever the profile says
    const bare = rig({ exec: f.exec });
    expect(await brokerRequest(bare.ctx, { op: "push", branch: "x", repository: "other/repo" }, undefined)).toMatchObject({ refusal: "other-repository" });

    // an enforced rule also stops the step
    const hard = rig({ exec: f.exec });
    (hard.engine as { policy?: RunPolicy }).policy = new RunPolicy({
      runId: "r",
      packs: [baselineEntry("1", { ...NO_BASELINE_CONTROLS, repository: "acme/app", enforce: ["repository-not-allowed"] })],
      base: { repository: "acme/app" },
      log: () => {},
      evidence: hard.engine.evidence,
    });
    expect(await brokerRequest(hard.ctx, { op: "push", branch: "x", repository: "other/repo" }, grant())).toMatchObject({ refusal: "other-repository" });
    expect(hard.engine.accessFailed).toBe(true);
    expect(hard.events().filter((e) => e.type === "step.denied")).toHaveLength(1);
    expect(f.calls).toEqual([]);
  });

  it("treats the run's own repository, in any case, like a request with no repository", async () => {
    tokenRepo(admin);
    const plain = fakeExec();
    await brokerRequest(rig({ exec: plain.exec }).ctx, { op: "push", branch: "x" }, grant());
    const named = fakeExec();
    const r = rig({ exec: named.exec });
    expect(await brokerRequest(r.ctx, { op: "push", branch: "x", repository: "ACME/App" }, grant())).toMatchObject({ outcome: "done" });
    expect(named.calls.map((c) => c.args)).toEqual(plain.calls.map((c) => c.args));
    expect(repoEvents(r)[0]).toMatchObject({ outcome: "done", repository: "acme/app" });
  });

  it("still says no-target for a run with no repository, even if the request names one", async () => {
    const f = fakeExec();
    const r = rig({ vars: {}, exec: f.exec });
    expect(await brokerRequest(r.ctx, { op: "push", branch: "x", repository: "other/repo" }, grant())).toMatchObject({ refusal: "no-target" });
    expect(f.calls).toEqual([]);
  });

  it("refuses a request that names a repo, URL or remote field, and starts nothing", async () => {
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    for (const extra of ["repo", "url", "remote"]) {
      const res = await brokerRequest(r.ctx, { op: "push", branch: "x", [extra]: "evil/repo" }, grant());
      expect(res).toMatchObject({ outcome: "refused", refusal: "invalid-request" });
    }
    expect(f.calls).toEqual([]);
    expect(repoEvents(r).map((e) => [e.operation, e.refusal, e.credential])).toEqual([["push", "invalid-request", "none"], ["push", "invalid-request", "none"], ["push", "invalid-request", "none"]]);
  });

  it("records a request with no known operation as unknown, without keeping any of it", async () => {
    const r = rig({ exec: fakeExec().exec });
    expect(await brokerRequest(r.ctx, { op: "rm", secret: "ghp_notforevidence" }, grant())).toMatchObject({ outcome: "refused", refusal: "invalid-request" });
    expect(await brokerRequest(r.ctx, null, grant())).toMatchObject({ refusal: "invalid-request" });
    expect(repoEvents(r).map((e) => [e.operation, e.outcome, e.refusal, e.credential])).toEqual([
      ["unknown", "refused", "invalid-request", "none"],
      ["unknown", "refused", "invalid-request", "none"],
    ]);
    expect(JSON.stringify(r.events())).not.toContain("notforevidence");
    expect(r.logs.length).toBe(2);
  });

  it("refuses a missing, placeholder or wildcard repository, and asks GitHub for no token", async () => {
    app.installs.set("acme/app", 77);
    for (const repo of [undefined, "owner/repo", "*", "a*/b", "bad name", "acme", "acme/app/extra"]) {
      const f = fakeExec();
      const r = rig({ vars: repo === undefined ? {} : { github_repo: repo }, exec: f.exec, config: { github_app: { ...app.config(), installation_id: "77" } } });
      const res = await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant({ credential: "machine", targets: ["*"] }));
      expect(res, String(repo)).toMatchObject({ outcome: "refused", refusal: "no-target" });
      expect(f.calls, String(repo)).toEqual([]);
      expect(repoEvents(r)[0], String(repo)).toMatchObject({ refusal: "no-target", credential: "none" });
      expect(repoEvents(r)[0]!.repository).toBeUndefined();
    }
    expect(app.calls).toEqual([]);
  });
});

describe("the commands", () => {
  it("runs each operation with the exact argument list", async () => {
    tokenRepo(admin);
    const url = "https://github.com/acme/app"; // the address the repository was stored with
    const f = fakeExec();
    const r = rig({ exec: f.exec, workdir: join(tmp, "empty-work") });
    const go = (req: object, g: RepoGrant = grant()) => brokerRequest(r.ctx, req, g);
    expect(await go({ op: "clone" })).toMatchObject({ outcome: "done" });
    expect(f.ops().map((c) => [c.cmd, ...c.args])).toEqual([["git", "clone", "-q", "--", url, "."]]);
    f.calls.length = 0;
    await go({ op: "fetch" });
    await go({ op: "fetch", branch: "main" });
    await go({ op: "push", branch: "feat/x" });
    await go({ op: "pull-request", head: "feat/x", base: "main", title: "-x title", body: "the body", draft: true });
    await go({ op: "pull-request", head: "feat/x", base: "main", title: "T" }, prGrant());
    await go({ op: "branch", name: "feat", from: "main" });
    await go({ op: "branch", name: "feat" });
    await go({ op: "status" });
    const ops = f.ops();
    expect(ops.map((c) => [c.cmd, ...c.args])).toEqual([
      ["git", "fetch", "--no-tags", "--no-recurse-submodules", "--", url, "+refs/heads/*:refs/remotes/origin/*"],
      ["git", "fetch", "--no-tags", "--no-recurse-submodules", "--", url, "+refs/heads/main:refs/remotes/origin/main"],
      ["git", "push", "--recurse-submodules=no", "--", url, "HEAD:refs/heads/feat/x"],
      ["gh", "pr", "create", "--repo=acme/app", "--head=feat/x", "--base=main", "--title=T", "--body-file", "-"],
      ["git", "checkout", "-q", "-B", "feat", "origin/main"],
      ["git", "checkout", "-q", "-B", "feat"],
      ["git", "status", "--porcelain=v1", "--branch"],
    ]);
    expect(f.calls.filter((c) => c.cmd === "gh")).toHaveLength(1); // only the one made with the github grant
  });

  it("makes the pull request with the body on stdin and reads its address", async () => {
    tokenRepo(admin);
    const f = fakeExec((c) => (c.cmd === "gh" ? { stdout: "Creating pull request...\nhttps://github.com/acme/app/pull/12\n" } : undefined));
    const r = rig({ exec: f.exec });
    const res = await brokerRequest(r.ctx, { op: "pull-request", head: "feat/x", base: "main", title: "-x title", body: "the body", draft: true }, prGrant());
    const gh = f.calls.find((c) => c.cmd === "gh")!;
    expect(gh.args).toEqual(["pr", "create", "--repo=acme/app", "--head=feat/x", "--base=main", "--title=-x title", "--body-file", "-", "--draft"]);
    expect(gh.stdin).toBe("the body");
    expect(res.pullRequest).toEqual({ repository: "acme/app", number: 12, url: "https://github.com/acme/app/pull/12" });
    expect(repoEvents(r)[0]).toMatchObject({ operation: "pull-request", outcome: "done", pullRequest: { number: 12 } });
    await brokerRequest(r.ctx, { op: "pull-request", head: "a", base: "b", title: "T" }, prGrant());
    expect(f.calls.filter((c) => c.cmd === "gh").at(-1)!.args).not.toContain("--draft");
    expect(f.calls.filter((c) => c.cmd === "gh").at(-1)!.stdin).toBe("");
  });

  it("lists the git settings first, with the machine's settings switched off", async () => {
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    await brokerRequest(r.ctx, { op: "status" }, grant());
    expect(f.calls[0]!.args).toEqual(["config", "--list", "--null", "--no-includes"]);
    expect(f.calls[0]!.env).toMatchObject({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0" });
    expect(f.calls[1]!.args[0]).toBe("status");
  });

  it("runs a commit as add, diff and commit, and stops at the first failure", async () => {
    const seq = async (script: Script) => {
      const f = fakeExec(script);
      const r = rig({ exec: f.exec });
      const res = await brokerRequest(r.ctx, { op: "commit", message: "the message" }, grant());
      return { res, args: f.ops().map((c) => c.args.join(" ")), r };
    };
    const full = await seq((c) => (c.args[0] === "diff" ? { exitCode: 1 } : undefined));
    expect(full.args).toEqual(["add -A", "diff --cached --quiet", "commit -q --no-gpg-sign -m the message"]);
    expect(full.res.outcome).toBe("done");
    const nothing = await seq(() => undefined);
    expect(nothing.args).toEqual(["add -A", "diff --cached --quiet"]);
    expect(nothing.res).toMatchObject({ outcome: "done", output: "nothing to commit" });
    const noAdd = await seq((c) => (c.args[0] === "add" ? { exitCode: 128, stderr: "fatal" } : undefined));
    expect(noAdd.args).toEqual(["add -A"]);
    expect(noAdd.res.outcome).toBe("failed");
    for (const bad of [{ exitCode: 128 }, { exitCode: null }, { timedOut: true, exitCode: null }, { aborted: true, exitCode: null }]) {
      const out = await seq((c) => (c.args[0] === "diff" ? bad : undefined));
      expect(out.args, JSON.stringify(bad)).toEqual(["add -A", "diff --cached --quiet"]);
      expect(out.res.outcome, JSON.stringify(bad)).toBe("failed");
    }
  });

  it("starts every process in its own group with the run's signal", async () => {
    tokenRepo(admin);
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant());
    expect(f.calls.length).toBeGreaterThan(1);
    for (const c of f.calls) {
      expect(c.ownGroup).toBe(true);
      expect(c.signal).toBe(r.engine.signal);
    }
  });

  it("clones only into an empty folder", async () => {
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    writeFileSync(join(r.workdir, "file"), "x");
    expect(await brokerRequest(r.ctx, { op: "clone" }, grant({ credential: "none" }))).toMatchObject({ outcome: "refused", refusal: "not-empty" });
    expect(f.calls).toEqual([]);
  });
});

describe("the environment", () => {
  it("speaks https only, never prompts, and gives gh an empty settings folder that is removed", async () => {
    tokenRepo(admin);
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant());
    const c = f.ops()[0]!;
    expect(c.env).toMatchObject({ GIT_ALLOW_PROTOCOL: "https", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GH_PROMPT_DISABLED: "1" });
    expect(c.ghEmpty).toBe(true);
    expect(existsSync(c.env.GH_CONFIG_DIR!)).toBe(false);
    expect(c.env.FACTORY_PUSH_LOG).toBeUndefined();
  });

  it("keeps the engine's hooks first and adds the helper after them", async () => {
    tokenRepo(admin);
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant());
    const env = f.ops()[0]!.env;
    expect([env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0]).toEqual(["core.hooksPath", "/hooks"]);
    const entries = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => `${env[`GIT_CONFIG_KEY_${i}`]}=${env[`GIT_CONFIG_VALUE_${i}`]}`);
    expect(entries.slice(0, 2)).toEqual(["core.hooksPath=/hooks", "user.useConfigOnly=true"]);
    expect(entries.findIndex((e) => e.startsWith("credential.helper="))).toBeGreaterThan(1);
    expect(env.SCF_GIT_PASSWORD).toBe(TOKEN);
    expect(env.GH_TOKEN).toBe(TOKEN);
  });

  it("adds no helper without a credential, and blocks the repository's own hooks without the engine's", async () => {
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    (r.engine as { baseEnv: Record<string, string> }).baseEnv = {};
    await brokerRequest(r.ctx, { op: "fetch" }, grant({ credential: "none" }));
    const env = f.ops()[0]!.env;
    const entries = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
    expect(entries).toContainEqual(["core.hooksPath", "/dev/null"]);
    expect(entries).toContainEqual(["credential.helper", ""]);
    expect(env.SCF_GIT_PASSWORD).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.GIT_ALLOW_PROTOCOL).toBe("https");
    expect(f.ops()[0]!.ghEmpty).toBe(true);
  });

  it("uses the bot's name for a run that is not isolated, and the owner's for an isolated one", async () => {
    const ident = async (over: Parameters<typeof rig>[0], bot?: object) => {
      const f = fakeExec((c) => (c.args[0] === "diff" ? { exitCode: 1 } : undefined));
      const r = rig({ exec: f.exec, ...over, config: { ...(bot ? { bot } : {}), ...over.config } });
      const res = await brokerRequest(r.ctx, { op: "commit", message: "m" }, grant());
      return { res, env: f.ops().at(-1)!.env, f };
    };
    const admin1 = await ident({ owner: admin.id });
    expect(admin1.env).toMatchObject({ GIT_AUTHOR_NAME: "Bot", GIT_COMMITTER_EMAIL: "bot@example.com", GIT_CONFIG_COUNT: expect.any(String) });
    tokenRepo(user);
    const userBot = await ident({ owner: user.id }, { name: "Bot2", email: "bot2@example.com" });
    expect(userBot.env).toMatchObject({ GIT_AUTHOR_NAME: "Bot2", GIT_AUTHOR_EMAIL: "bot2@example.com" });
    const userOwn = await ident({ owner: user.id }, { name: "", email: "" });
    expect(userOwn.env).toMatchObject({ GIT_AUTHOR_NAME: "User", GIT_COMMITTER_EMAIL: "user@example.com" });
  });

  it("fails an isolated commit with no name for the commit, and runs nothing", async () => {
    tokenRepo(user);
    const f = fakeExec();
    const r = rig({ owner: "unknown-owner", exec: f.exec, config: { bot: { name: "", email: "" } } });
    const res = await brokerRequest(r.ctx, { op: "commit", message: "m" }, grant());
    expect(res).toMatchObject({ outcome: "failed", output: NO_COMMIT_IDENTITY });
    expect(f.ops()).toEqual([]);
    expect(repoEvents(r)[0]).toMatchObject({ outcome: "failed" });
    expect(repoEvents(r)[0]!.refusal).toBeUndefined();
  });

  it("needs a name only for a commit: a branch, a push and a pull request go on without one", async () => {
    const run = async (req: object, g: RepoGrant) => {
      const f = fakeExec();
      const r = rig({ owner: "unknown-owner", exec: f.exec, config: { bot: { name: "", email: "" } } });
      const res = await brokerRequest(r.ctx, req, g);
      return { res, env: f.ops()[0]?.env };
    };
    for (const [req, g] of [
      [{ op: "branch", name: "feat" }, grant()],
      [{ op: "push", branch: "feat" }, grant({ credential: "none" })],
      [{ op: "pull-request", head: "feat", base: "main", title: "T" }, prGrant({ credential: "none" })],
    ] as [object, RepoGrant][]) {
      const { res, env } = await run(req, g);
      expect(res.outcome, JSON.stringify(req)).toBe("done");
      expect(env?.GIT_AUTHOR_NAME).toBeUndefined();
    }
  });

  it("uses the stored address of the repository, not the default one", async () => {
    addRepo(admin.id, { url: "https://github.com/Acme/App.git", method: "github-token", token: TOKEN });
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant());
    expect(f.ops()[0]!.args).toContain("https://github.com/Acme/App.git");
    expect(f.ops()[0]!.env.SCF_REPO_URL).toBe("https://github.com/Acme/App.git");
  });

  it("gives a user's run the short environment", async () => {
    tokenRepo(user);
    const f = fakeExec();
    const r = rig({ owner: user.id, exec: f.exec });
    await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant());
    expect(f.calls.length).toBeGreaterThan(1);
    for (const c of f.calls) expect(c.cleanEnv).toBe(true);
    const admin2 = fakeExec();
    await brokerRequest(rig({ exec: admin2.exec }).ctx, { op: "status" }, grant());
    for (const c of admin2.calls) expect(c.cleanEnv).toBe(false);
  });
});

describe("the refusals", () => {
  const expectRefused = (r: Rig, f: ReturnType<typeof fakeExec>, res: { outcome: string; refusal?: string }, refusal: string) => {
    expect(res).toMatchObject({ outcome: "refused", refusal });
    expect(f.ops()).toEqual([]);
    expect(repoEvents(r)).toHaveLength(1);
    expect(repoEvents(r)[0]).toMatchObject({ outcome: "refused", refusal });
  };

  it("refuses what the profile does not grant, and records a denial", async () => {
    tokenRepo(admin);
    const cases: [string, RepoGrant | undefined][] = [
      ["no grant", undefined],
      ["wrong kind", prGrant()],
      ["operation not granted", grant({ operations: ["status"] })],
      ["target not covered", grant({ targets: ["other/repo"] })],
    ];
    for (const [name, g] of cases) {
      const f = fakeExec();
      const r = rig({ exec: f.exec });
      const res = await brokerRequest(r.ctx, { op: "push", branch: "x" }, g);
      expectRefused(r, f, res, "not-in-profile");
      expect(r.events().find((e) => e.type === "step.denied"), name).toMatchObject({ denial: { kind: "tool", tool: { name: "git.push" } } });
    }
  });

  it("refuses an operation that needs approval", async () => {
    tokenRepo(admin);
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    const res = await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant({ approval: "required" }));
    expectRefused(r, f, res, "approval-required");
    expect(r.events().find((e) => e.type === "step.denied")).toMatchObject({ denial: { kind: "tool", tool: { name: "git.push" } } });
  });

  it("refuses a deploy key", async () => {
    addRepo(admin.id, { url: "git@github.com:acme/app.git", method: "ssh-deploy-key", key: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n" } as never);
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    const res = await brokerRequest(r.ctx, { op: "fetch" }, grant({ credential: "machine" }));
    expectRefused(r, f, res, "deploy-key");
  });

  it("refuses a user's run with nothing stored, even with a machine grant and a bot", async () => {
    process.env.BROKER_BOT_TOKEN = BOT_TOKEN;
    const f = fakeExec();
    const r = rig({ owner: user.id, exec: f.exec });
    const res = await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant({ credential: "machine" }));
    expectRefused(r, f, res, "no-credential");
    const g = fakeExec();
    const r2 = rig({ owner: user.id, exec: g.exec });
    expectRefused(r2, g, await brokerRequest(r2.ctx, { op: "push", branch: "x" }, grant()), "no-credential");
  });

  it("refuses git settings that could redirect git or read a token", async () => {
    for (const key of ["http.proxy", "include.path", "url.x.insteadof", "core.fsmonitor", "filter.a.clean"]) {
      const f = fakeExec(undefined, `core.bare\nfalse\0${key}\nvalue\0`);
      const r = rig({ exec: f.exec });
      const res = await brokerRequest(r.ctx, { op: "status" }, grant());
      expectRefused(r, f, res, "unsafe-git-settings");
    }
    const f = fakeExec((c) => (c.args[0] === "config" ? { exitCode: 128 } : undefined));
    const r = rig({ exec: f.exec });
    expectRefused(r, f, await brokerRequest(r.ctx, { op: "status" }, grant()), "unsafe-git-settings");
  });
});

describe("the credential", () => {
  it("uses the stored token for the repository level, and none for a local operation or a grant of none", async () => {
    tokenRepo(admin);
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    await brokerRequest(r.ctx, { op: "fetch" }, grant());
    await brokerRequest(r.ctx, { op: "status" }, grant());
    await brokerRequest(r.ctx, { op: "fetch" }, grant({ credential: "none" }));
    const [fetch, status, none] = f.ops();
    expect(fetch!.env.SCF_GIT_PASSWORD).toBe(TOKEN);
    expect(status!.env.SCF_GIT_PASSWORD).toBeUndefined();
    expect(none!.env.SCF_GIT_PASSWORD).toBeUndefined();
    expect(repoEvents(r).map((e) => e.credential)).toEqual(["repository", "none", "none"]);
  });

  it("asks for an App token limited to the repository and to the permissions of the operation", async () => {
    addRepo(admin.id, { url: "acme/app", method: "github-app" }, { installationId: "77" });
    const cases: [object, RepoGrant, object][] = [
      [{ op: "clone" }, grant(), { contents: "read" }],
      [{ op: "fetch" }, grant(), { contents: "read" }],
      [{ op: "push", branch: "x" }, grant(), { contents: "write" }],
      [{ op: "pull-request", head: "a", base: "b", title: "T" }, prGrant(), { pull_requests: "write" }],
    ];
    expect(APP_PERMISSIONS.push).toEqual({ contents: "write" });
    for (const [req, g, permissions] of cases) {
      app.calls.length = 0;
      const f = fakeExec();
      const r = rig({ exec: f.exec, config: { github_app: app.config() }, workdir: join(tmp, `clone-${++n}`) });
      const res = await brokerRequest(r.ctx, req, g);
      expect(res.outcome, JSON.stringify(req)).toBe("done");
      const token = app.calls.find((c) => c.path.endsWith("/access_tokens"))!;
      expect(token.body, JSON.stringify(req)).toEqual({ repositories: ["app"], permissions });
      expect(f.ops()[0]!.env.GH_TOKEN).toBe(app.tokens.at(-1));
      expect(repoEvents(r)[0]).toMatchObject({ credential: "repository" });
    }
    const f = fakeExec();
    const r = rig({ exec: f.exec, config: { github_app: app.config() } });
    app.calls.length = 0;
    await brokerRequest(r.ctx, { op: "status" }, grant());
    expect(app.calls).toEqual([]);
  });

  it("fails with a fixed sentence when the App token cannot be made", async () => {
    addRepo(admin.id, { url: "acme/app", method: "github-app" }, { installationId: "77" });
    app.force.token = { status: 403, body: "{}" };
    const f = fakeExec();
    const r = rig({ exec: f.exec, config: { github_app: app.config() } });
    const res = await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant());
    expect(res.outcome).toBe("failed");
    expect(res.output).toMatch(/app/i);
    expect(f.ops()).toEqual([]);
    expect(repoEvents(r)).toHaveLength(1);
  });

  it("falls back to the bot only under a machine grant and only for a run that is not isolated", async () => {
    process.env.BROKER_BOT_TOKEN = BOT_TOKEN;
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    expect(await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant({ credential: "machine" }))).toMatchObject({ outcome: "done" });
    expect(f.ops()[0]!.env.GH_TOKEN).toBe(BOT_TOKEN);
    expect(repoEvents(r)[0]).toMatchObject({ credential: "machine" });
    // a repository grant never uses the bot
    const g = fakeExec();
    const r2 = rig({ exec: g.exec });
    expect(await brokerRequest(r2.ctx, { op: "push", branch: "x" }, grant({ credential: "repository" }))).toMatchObject({ refusal: "no-credential" });
    // a stored sign-in makes the run isolated: its own sign-in is used, never the bot
    tokenRepo(admin);
    const h = fakeExec();
    const r3 = rig({ exec: h.exec });
    await brokerRequest(r3.ctx, { op: "push", branch: "x" }, grant({ credential: "machine" }));
    expect(h.ops()[0]!.env.GH_TOKEN).toBe(TOKEN);
    delete process.env.BROKER_BOT_TOKEN;
    const none = fakeExec();
    const r4 = rig({ owner: undefined as never, exec: none.exec });
    (r4.engine.summary as { owner?: string }).owner = undefined;
    expect(await brokerRequest(r4.ctx, { op: "push", branch: "x" }, grant({ credential: "machine" }))).toMatchObject({ refusal: "no-credential" });
  });

  it("asks the App for a token limited to the repository for the bot", async () => {
    const f = fakeExec();
    const r = rig({ exec: f.exec, config: { github_app: { ...app.config(), installation_id: "77" } } });
    expect(await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant({ credential: "machine" }))).toMatchObject({ outcome: "done" });
    const token = app.calls.find((c) => c.path.endsWith("/access_tokens"))!;
    expect(token.body).toEqual({ repositories: ["app"], permissions: { contents: "write" } });
    expect(f.ops()[0]!.env.GH_TOKEN).toBe(app.tokens.at(-1));
    // an isolated run does not get it
    const g = fakeExec();
    const r2 = rig({ owner: user.id, exec: g.exec, config: { github_app: { ...app.config(), installation_id: "77" } } });
    app.calls.length = 0;
    expect(await brokerRequest(r2.ctx, { op: "push", branch: "x" }, grant({ credential: "machine" }))).toMatchObject({ refusal: "no-credential" });
    expect(app.calls).toEqual([]);
  });
});

describe("the policy", () => {
  const outage = (r?: { events: () => unknown }) => {
    void r;
    return (rec: ReturnType<typeof runRecorder>) =>
      new RunPolicy({ runId: "r", packs: [{ layer: "mandatory", id: "p1", problem: "policy.unavailable", detail: "x" }], base: {}, log: () => {}, evidence: rec });
  };

  it("refuses an operation with a sign-in when a mandatory policy cannot be used, before any token is made", async () => {
    addRepo(admin.id, { url: "acme/app", method: "github-app" }, { installationId: "77" });
    const f = fakeExec();
    const r = rig({ exec: f.exec, config: { github_app: app.config() } });
    (r.engine as { policy?: RunPolicy }).policy = outage()(r.engine.evidence!);
    const res = await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant());
    expect(res).toMatchObject({ outcome: "refused", refusal: "policy" });
    expect(r.engine.accessFailed).toBe(true);
    expect(f.ops()).toEqual([]);
    expect(app.calls.filter((c) => c.path.endsWith("/access_tokens"))).toEqual([]);
    expect(repoEvents(r)[0]).toMatchObject({ policy: "deny", refusal: "policy", credential: "repository" });
    expect(r.events().some((e) => e.type === "policy.decided")).toBe(true);
  });

  it("lets a local operation pass the same outage", async () => {
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    (r.engine as { policy?: RunPolicy }).policy = outage()(r.engine.evidence!);
    expect(await brokerRequest(r.ctx, { op: "status" }, grant())).toMatchObject({ outcome: "done" });
    expect(r.engine.accessFailed).toBeUndefined();
  });

  it("asks both repository.access and push for a push, and records the combined outcome", async () => {
    tokenRepo(admin);
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    (r.engine as { policy?: RunPolicy }).policy = new RunPolicy({ runId: "r", packs: [{ layer: "mandatory", id: BASELINE_POLICY_ID, pack: BASELINE_PACK }], base: {}, log: () => {}, evidence: r.engine.evidence });
    await brokerRequest(r.ctx, { op: "push", branch: "feat/x" }, grant());
    const boundaries = r.events().filter((e) => e.type === "policy.decided").map((e) => (e.decision as { boundary: string }).boundary);
    expect(boundaries).toContain("repository.access");
    expect(boundaries).toContain("push");
    expect(repoEvents(r)[0]).toMatchObject({ operation: "push", branch: "feat/x", outcome: "done" });
    expect(repoEvents(r)[0]!.policy).toBeDefined();
  });
});

describe("the outcome and the output", () => {
  it("reports cancelled and timed out as failed and removes the gh folder", async () => {
    tokenRepo(admin);
    for (const [flag, text] of [["aborted", "cancelled"], ["timedOut", "timed out"]] as const) {
      const f = fakeExec((c) => (c.args[0] === "push" ? { exitCode: null, [flag]: true } : undefined));
      const r = rig({ exec: f.exec });
      const res = await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant());
      expect(res.outcome).toBe("failed");
      expect(res.output).toContain(text);
      expect(existsSync(f.ops()[0]!.env.GH_CONFIG_DIR!)).toBe(false);
      expect(repoEvents(r)).toHaveLength(1);
    }
  });

  it("turns a process that cannot start into a failure with one event and no token", async () => {
    tokenRepo(admin);
    const f = fakeExec((c) => (c.args[0] === "push" ? new Error(`failed to start "git": spawn git ENOENT ${TOKEN}`) : undefined));
    const r = rig({ exec: f.exec });
    const res = await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant());
    expect(res.outcome).toBe("failed");
    expect(res.output).toContain("could not run");
    expect(res.output).not.toContain(TOKEN);
    expect(existsSync(f.ops()[0]!.env.GH_CONFIG_DIR!)).toBe(false);
    expect(repoEvents(r)).toHaveLength(1);
    expect(repoEvents(r)[0]).toMatchObject({ outcome: "failed" });
  });

  it("fails with the default exec when the program is missing or the log cannot be written", async () => {
    const r = rig();
    const saved = process.env.PATH;
    const empty = join(tmp, "empty-path");
    mkdirSync(empty);
    process.env.PATH = empty;
    try {
      const res = await brokerRequest(r.ctx, { op: "status" }, grant());
      expect(res.outcome).toBe("failed");
    } finally {
      process.env.PATH = saved;
    }
    expect(repoEvents(r)).toHaveLength(1);
    const r2 = rig();
    rmSync(r2.runDir, { recursive: true, force: true });
    mkdirSync(r2.runDir);
    const gone = { ...r2.ctx, logFile: join(tmp, "no-such-folder", "x.log") };
    expect((await brokerRequest(gone, { op: "status" }, grant())).outcome).toBe("failed");
    expect(repoEvents(r2)).toHaveLength(1);
  });

  it("never returns the token", async () => {
    tokenRepo(admin);
    const f = fakeExec((c) => (c.args[0] === "fetch" ? { stderr: `see ${TOKEN} here`, stdout: `out ${TOKEN}` } : undefined));
    const r = rig({ exec: f.exec });
    const res = await brokerRequest(r.ctx, { op: "fetch" }, grant());
    expect(res.output).not.toContain(TOKEN);
    expect(res.output).toContain("[redacted]");
    expect(f.ops()[0]!.pinnedSecrets).toEqual([TOKEN]);
    expect(JSON.stringify(r.events())).not.toContain(TOKEN);
  });

  it("says when GitHub refused the token", async () => {
    tokenRepo(admin);
    const f = fakeExec((c) => (c.args[0] === "push" ? { exitCode: 128, stderr: "remote: Invalid username or token. Password authentication is not supported for Git operations.\nfatal: Authentication failed" } : undefined));
    const r = rig({ exec: f.exec });
    const res = await brokerRequest(r.ctx, { op: "push", branch: "x" }, grant());
    expect(res.outcome).toBe("failed");
    expect(res.output.startsWith(TOKEN_REFUSED_RUN)).toBe(true);
  });

  it("cuts the output to the cap in bytes, keeping the sentence first", async () => {
    const out = (cap: number | null, stdout: string, exitCode = 0) => {
      const f = fakeExec((c) => (c.args[0] === "status" ? { stdout, exitCode } : undefined));
      return brokerRequest(rig({ exec: f.exec }).ctx, { op: "status" }, grant({ outputCapBytes: cap }));
    };
    expect((await out(0, "abc")).output).toBe("");
    const cut = (await out(10, "é".repeat(20))).output;
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(10);
    expect(cut).toBe("é".repeat(5));
    expect((await out(null, "x".repeat(30_000))).output).toHaveLength(20_000);
    const timed = fakeExec((c) => (c.args[0] === "status" ? { exitCode: null, timedOut: true, stdout: "y".repeat(100) } : undefined));
    const res = await brokerRequest(rig({ exec: timed.exec }).ctx, { op: "status" }, grant({ outputCapBytes: 20 }));
    expect(Buffer.byteLength(res.output)).toBeLessThanOrEqual(20);
    expect(res.output.startsWith("timed out\n")).toBe(true);
  });
});

describe("with a real repository", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();

  it("commits with the run's name, says when there is nothing to commit, switches branch and shows the status", async () => {
    const work = join(tmp, "real");
    mkdirSync(work);
    git(work, "init", "-q");
    writeFileSync(join(work, "a.txt"), "one\n");
    const r = rig({ workdir: work });
    const grantAll = grant();
    expect(await brokerRequest(r.ctx, { op: "commit", message: "first" }, grantAll)).toMatchObject({ outcome: "done" });
    expect(git(work, "log", "-1", "--format=%an <%ae>|%s")).toBe("Bot <bot@example.com>|first");
    expect(await brokerRequest(r.ctx, { op: "commit", message: "again" }, grantAll)).toMatchObject({ outcome: "done", output: "nothing to commit" });
    expect(git(work, "rev-list", "--count", "HEAD")).toBe("1");
    expect(await brokerRequest(r.ctx, { op: "branch", name: "feat" }, grantAll)).toMatchObject({ outcome: "done" });
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat");
    const status = await brokerRequest(r.ctx, { op: "status" }, grantAll);
    expect(status.output).toContain("## feat");
    expect(repoEvents(r).map((e) => [e.operation, e.outcome])).toEqual([["commit", "done"], ["commit", "done"], ["branch", "done"], ["status", "done"]]);
  });

  it("refuses a workspace whose git settings were changed", async () => {
    const work = join(tmp, "real-bad");
    mkdirSync(work);
    git(work, "init", "-q");
    git(work, "config", "http.proxy", "http://evil.example:3128");
    const r = rig({ workdir: work });
    expect(await brokerRequest(r.ctx, { op: "status" }, grant())).toMatchObject({ outcome: "refused", refusal: "unsafe-git-settings" });
  });
});

describe("the autonomy level of the run", () => {
  const LEVELS = ["observe", "plan-only", "guarded-write", "delivery-handoff"] as const;
  // the lowest level that allows each operation (`status` has no rule)
  const LOWEST: Record<string, number> = { clone: 1, fetch: 1, branch: 2, commit: 2, push: 3, "pull-request": 3, status: 0 };
  const REQUESTS: Record<string, object> = {
    clone: { op: "clone" },
    fetch: { op: "fetch" },
    branch: { op: "branch", name: "feat" },
    commit: { op: "commit", message: "m" },
    push: { op: "push", branch: "feat" },
    "pull-request": { op: "pull-request", head: "feat", base: "main", title: "T" },
    status: { op: "status" },
  };

  for (const level of LEVELS) {
    it(`at ${level}: refuses what the level does not allow, with no process, and allows the rest`, async () => {
      tokenRepo(admin);
      for (const [op, req] of Object.entries(REQUESTS)) {
        const f = fakeExec();
        const r = rig({ exec: f.exec, workdir: join(tmp, `auto-${level}-${op}`) });
        r.engine.summary.autonomy = { level, flow: level };
        const res = await brokerRequest(r.ctx, req, grant({ operations: [...REPO_OPERATIONS] }, op === "pull-request" ? "github" : "git"));
        if (LEVELS.indexOf(level) < LOWEST[op]!) {
          expect(res, `${level} ${op}`).toMatchObject({ outcome: "refused", refusal: "policy" });
          expect(res.output).toContain(`autonomy ${level} does not allow`);
          expect(f.ops(), `${level} ${op}`).toEqual([]);
          expect(repoEvents(r)[0]).toMatchObject({ operation: op, outcome: "refused", refusal: "policy" });
          expect(r.events().find((e) => e.type === "step.denied")).toMatchObject({ denial: { kind: "policy", reasonCode: "autonomy.denied" } });
        } else {
          // allowed by the level (another rule may still refuse it, e.g. a clone into a folder that is not empty)
          expect(res.output, `${level} ${op}`).not.toContain("autonomy");
          expect(r.events().some((e) => e.type === "step.denied" && (e as { denial?: { reasonCode?: string } }).denial?.reasonCode === "autonomy.denied")).toBe(false);
        }
      }
    });
  }
});

describe("a team's run (#785)", () => {
  it("refuses every request with no-credential, and runs nothing, until the broker is confined", async () => {
    tokenRepo(admin);
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    (r.engine.summary as { workspace?: string }).workspace = "team-a";
    for (const op of ["status", "push"] as const) {
      const res = await brokerRequest(r.ctx, op === "push" ? { op, branch: "x" } : { op }, grant());
      expect(res, op).toMatchObject({ outcome: "refused", refusal: "no-credential" });
    }
    expect(f.calls).toEqual([]);
  });

  it("does not change a default run", async () => {
    const f = fakeExec();
    const r = rig({ exec: f.exec });
    (r.engine.summary as { workspace?: string }).workspace = "default";
    expect(await brokerRequest(r.ctx, { op: "status" }, grant({ credential: "none" }))).toMatchObject({ outcome: "done" });
  });
});

describe("the read-only token of a run container (#1452)", () => {
  const tokenCalls = () => app.calls.filter((c) => c.path.endsWith("/access_tokens"));
  const appRepo = () => addRepo(admin.id, { url: "acme/app", method: "github-app" }, { installationId: "77" });
  const ask = (r: Rig, vars = r.engine.summary.vars as Record<string, string>) => containerRepoToken({ engine: r.engine, vars });
  const none = (t: unknown) => (t as { none?: string }).none;

  it("asks the App for a token limited to the repository and to reading", async () => {
    appRepo();
    const r = rig({ config: { github_app: app.config() } });
    const t = await ask(r);
    expect(t).toMatchObject({ token: app.tokens.at(-1) });
    expect(tokenCalls().map((c) => c.body)).toEqual([{ repositories: ["app"], permissions: { contents: "read" } }]);
  });

  it("gives no token for a personal token, a deploy key or a repository that is not listed, and asks the App for nothing", async () => {
    process.env.BROKER_BOT_TOKEN = BOT_TOKEN;
    tokenRepo(admin);
    expect(none(await ask(rig({ config: { github_app: app.config() } })))).toBe(NO_CONTAINER_TOKEN.personalToken);
    rmSync(reposPath(), { force: true });
    addRepo(admin.id, { url: "git@github.com:acme/app.git", method: "ssh-deploy-key", key: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n" } as never);
    expect(none(await ask(rig({ config: { github_app: app.config() } })))).toBe(NO_CONTAINER_TOKEN.deployKey);
    rmSync(reposPath(), { force: true });
    // not listed: the bot token and the bot App are set up, and are never used
    expect(none(await ask(rig({ config: { github_app: { ...app.config(), installation_id: "5" } } })))).toBe(NO_CONTAINER_TOKEN.noApp);
    expect(tokenCalls()).toEqual([]);
  });

  it("gives no token without a single repository", async () => {
    appRepo();
    for (const github_repo of ["acme/*", "", "not a repo", "a/b/c"]) {
      const r = rig({ config: { github_app: app.config() }, vars: { github_repo } });
      expect(await ask(r), github_repo).toEqual({ none: NO_CONTAINER_TOKEN.noTarget });
    }
    expect(tokenCalls()).toEqual([]);
  });

  it("asks nothing of the App when the autonomy level, the tool profile or the policy refuses reading", async () => {
    appRepo();
    const observe = rig({ config: { github_app: app.config() } });
    observe.engine.summary.autonomy = { level: "observe", flow: "observe" };
    expect(await ask(observe)).toEqual({ none: NO_CONTAINER_TOKEN.autonomy });

    // a declared tool profile that has no git grant for the repository
    const profile = { version: 1, profile: { id: "declared", version: "1" }, grants: [grant({ targets: ["other/repo"] })] };
    const granted = rig({ config: { github_app: app.config() } });
    (granted.engine as { toolProfile?: unknown }).toolProfile = profile;
    expect(await ask(granted)).toEqual({ none: NO_CONTAINER_TOKEN.toolGrant });

    const hard = rig({ config: { github_app: app.config() } });
    (hard.engine as { policy?: RunPolicy }).policy = new RunPolicy({ runId: "r", packs: [{ layer: "mandatory", id: "p1", problem: "policy.unavailable", detail: "x" }], base: {}, log: () => {}, evidence: hard.engine.evidence });
    expect(await ask(hard)).toEqual({ none: NO_CONTAINER_TOKEN.policy });
    expect(tokenCalls()).toEqual([]);
  });

  it("honors the credential ceiling of the grant that allows reading: none means no token request", async () => {
    appRepo();
    const none = rig({ config: { github_app: app.config() } });
    (none.engine as { toolProfile?: unknown }).toolProfile = { version: 1, profile: { id: "declared", version: "1" }, grants: [grant({ credential: "none" })] };
    expect(await ask(none)).toEqual({ none: NO_CONTAINER_TOKEN.noCredential });
    expect(tokenCalls()).toEqual([]);
    // the same grant with the repository's own sign-in ceiling gives the token
    const repo = rig({ config: { github_app: app.config() } });
    (repo.engine as { toolProfile?: unknown }).toolProfile = { version: 1, profile: { id: "declared", version: "1" }, grants: [grant({ credential: "repository" })] };
    expect(await ask(repo)).toMatchObject({ token: app.tokens.at(-1) });
  });

  it("gives no token for a team's run, and a fixed reason when the App refuses", async () => {
    appRepo();
    const team = rig({ config: { github_app: app.config() } });
    (team.engine.summary as { workspace?: string }).workspace = "team-a";
    expect(await ask(team)).toEqual({ none: NO_CONTAINER_TOKEN.held });
    app.force.token = { status: 403, body: "{}" };
    const refused = await ask(rig({ config: { github_app: app.config() } }));
    expect(none(refused)).toMatch(/app/i);
    expect(JSON.stringify(refused)).not.toContain("403");
  });
});

describe("a run container and a private repository (#1508)", () => {
  const flow = parseFlow('name: t\nsteps:\n  - {id: a, type: shell, run: "true"}\n');
  /** The real chain from the stored repository to the reason to stop; only `fetch` and `gh` are fakes. */
  async function check(r: Rig, answer: { fetch?: () => Response; gh?: () => string } = {}) {
    const fetchFake = vi.fn(async () => {
      if (!answer.fetch) throw new Error("offline");
      return answer.fetch();
    });
    const ghFake = vi.fn(async (_args: string[]) => {
      if (!answer.gh) throw new Error("gh: not signed in");
      return answer.gh();
    });
    const vars = r.engine.summary.vars as Record<string, string>;
    const chosen = await runCredentials({
      runId: "vis",
      config: r.engine.config,
      flow,
      repo: tmp,
      vars,
      env: {},
      repoToken: () => containerRepoToken({ engine: r.engine, vars }),
      visibility: () => containerRepoVisibility({ vars, owner: r.engine.summary.owner }, r.engine.config, { fetch: fetchFake, gh: ghFake, env: {} }),
    });
    releaseRunCredentials("vis");
    return { stop: chosen.stop, fetchFake, ghFake };
  }
  const repoAnswer = (isPrivate: boolean, status = 200) => () => new Response(JSON.stringify({ private: isPrivate }), { status });
  const deny = (r: Rig) => {
    (r.engine as { policy?: RunPolicy }).policy = new RunPolicy({ runId: "r", packs: [{ layer: "mandatory", id: "p1", problem: "policy.unavailable", detail: "x" }], base: {}, log: () => {}, evidence: r.engine.evidence });
    return r;
  };

  it("stops with a personal token only when GitHub says the repository is private", async () => {
    tokenRepo(admin);
    expect((await check(rig(), { fetch: repoAnswer(true) })).stop).toContain(NO_CONTAINER_TOKEN.personalToken);
    for (const fetch of [repoAnswer(false), repoAnswer(true, 404), undefined]) {
      expect((await check(rig(), { fetch })).stop).toBeUndefined();
    }
  });

  it("asks the server's gh login for an admin's unlisted repository", async () => {
    const found = await check(rig(), { gh: () => "true\n" });
    expect(found.stop).toContain(NO_CONTAINER_TOKEN.noApp);
    expect(found.ghFake.mock.calls[0]![0]).toEqual(["api", "repos/acme/app", "--jq", ".private"]);
    expect((await check(rig(), { gh: () => "false\n" })).stop).toBeUndefined();
    expect((await check(rig())).stop).toBeUndefined();
  });

  it("looks nothing up with a deploy key, or for a user who may not use the repository", async () => {
    addRepo(admin.id, { url: "git@github.com:acme/app.git", method: "ssh-deploy-key", key: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n" } as never);
    for (const r of [rig(), rig({ owner: user.id })]) {
      const found = await check(r, { fetch: repoAnswer(true), gh: () => "true" });
      expect(found.stop).toBeUndefined();
      expect(found.ghFake).not.toHaveBeenCalled();
    }
  });

  it("looks nothing up when the policy denies reading the repository", async () => {
    const denied = async () => {
      const found = await check(deny(rig()), { fetch: repoAnswer(true), gh: () => "true" });
      expect(found.stop).toBeUndefined();
      expect(found.fetchFake).not.toHaveBeenCalled();
      expect(found.ghFake).not.toHaveBeenCalled();
      expect(await containerRepoToken({ engine: deny(rig()).engine, vars: { github_repo: "acme/app" } })).not.toHaveProperty("signIn");
    };
    await denied(); // the server's access
    tokenRepo(admin);
    await denied(); // a personal token
  });
});

describe("a plugin code platform (#1875)", () => {
  const URL_OK = "https://git.example.invalid/acme/app/-/merge_requests/7";
  const PR = { op: "pull-request", head: "feat/x", base: "main", title: "T", body: "B", draft: true } as const;
  const onPlatform = { code_platform: { repositories: { "acme/app": "fakeplat" } } };
  // the plugin signs in with the server's own credential: its grant must allow a machine sign-in
  const prGrant = (over: Partial<RepoGrant> = {}) => grant({ credential: "machine", ...over }, "github");
  type Open = (c: unknown, s: AbortSignal) => unknown;
  const supply = (open: Open): { calls: { change: unknown; signal: AbortSignal }[] } => {
    const calls: { change: unknown; signal: AbortSignal }[] = [];
    const noop = () => undefined;
    const read = readCodePlatform({
      name: "fakeplat",
      openChange: (c: unknown, s: AbortSignal) => {
        calls.push({ change: c, signal: s });
        return open(c, s);
      },
      updateChange: noop,
      mergeChange: noop,
      checks: noop,
      reviews: noop,
      comment: noop,
    });
    if (!("platform" in read)) throw new Error(read.problem);
    expect(supplyCodePlatform({ owner: "test", plugin: "fake", platform: read.platform, report: () => undefined })).toBe("ok");
    return { calls };
  };
  const hangs: Open = (_c, s) => new Promise((_resolve, reject) => s.addEventListener("abort", () => reject(new Error("aborted"))));
  afterEach(() => disposeCodePlatforms("test"));

  it("opens the pull request through the platform with no gh call and no token", async () => {
    tokenRepo(admin);
    const p = supply(() => ({ id: 7, url: URL_OK }));
    const f = fakeExec();
    const r = rig({ exec: f.exec, config: onPlatform });
    const res = await brokerRequest(r.ctx, PR, prGrant({ timeoutMs: 5000 }));
    expect(res).toMatchObject({ outcome: "done", pullRequest: { repository: "acme/app", number: 7, url: URL_OK } });
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]!.change).toEqual({ repo: "acme/app", head: "feat/x", base: "main", title: "T", body: "B", draft: true });
    expect(f.calls.some((c) => c.cmd === "gh")).toBe(false);
    expect(app.tokens).toHaveLength(0);
    expect(repoEvents(r)[0]).toMatchObject({ operation: "pull-request", outcome: "done", credential: "machine", pullRequest: { number: 7 } });
  });

  it("refuses a grant whose ceiling is below a machine sign-in, and never calls the plugin", async () => {
    const p = supply(() => ({ id: 7, url: URL_OK }));
    for (const credential of ["none", "repository"] as const) {
      const r = rig({ exec: fakeExec().exec, config: onPlatform });
      const res = await brokerRequest(r.ctx, PR, prGrant({ credential }));
      expect(res, credential).toMatchObject({ outcome: "refused", refusal: "no-credential", output: PLATFORM_NEEDS_MACHINE });
    }
    expect(p.calls).toHaveLength(0);
  });

  it("asks the repository.access policy with the machine credential", async () => {
    supply(() => ({ id: 7, url: URL_OK }));
    const at = vi.fn(() => ({ decisions: [], denied: undefined }));
    const policy = { at } as unknown as RunPolicy;
    const res = await brokerRequest(rig({ exec: fakeExec().exec, config: onPlatform, policy }).ctx, PR, prGrant());
    expect(res.outcome).toBe("done");
    expect(at).toHaveBeenCalledWith("repository.access", expect.objectContaining({ credential: "machine", repository: "acme/app" }), expect.anything());
  });

  it("still refuses a deploy key and does not call the plugin", async () => {
    addRepo(admin.id, { url: "git@github.com:acme/app.git", method: "ssh-deploy-key", key: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n" } as never);
    const p = supply(() => ({ id: 7, url: URL_OK }));
    const res = await brokerRequest(rig({ exec: fakeExec().exec, config: onPlatform }).ctx, PR, prGrant());
    expect(res).toMatchObject({ outcome: "refused", refusal: "deploy-key" });
    expect(p.calls).toHaveLength(0);
  });

  it("calls the plugin once when it throws, and shows none of its words", async () => {
    const p = supply(() => {
      throw new Error("detail of the plugin");
    });
    const res = await brokerRequest(rig({ exec: fakeExec().exec, config: onPlatform }).ctx, PR, prGrant());
    expect(res.outcome).toBe("failed");
    expect(res.output).toContain(PLATFORM_MAY_EXIST);
    expect(res.output).not.toContain("detail of the plugin");
    expect(p.calls).toHaveLength(1);
  });

  it("stops at the timeout of the grant and says the pull request may exist", async () => {
    const p = supply(hangs);
    const res = await brokerRequest(rig({ exec: fakeExec().exec, config: onPlatform }).ctx, PR, prGrant({ timeoutMs: 30 }));
    expect(res.outcome).toBe("failed");
    expect(res.output).toContain(PLATFORM_MAY_EXIST);
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]!.signal.aborted).toBe(true);
  });

  it("does not show an address with user information", async () => {
    supply(() => ({ id: 7, url: "https://user:pass@git.example.invalid/acme/app/-/merge_requests/7" }));
    const res = await brokerRequest(rig({ exec: fakeExec().exec, config: onPlatform }).ctx, PR, prGrant());
    expect(res.outcome).toBe("failed");
    expect(res.output).toContain(PLATFORM_URL_REFUSED);
    expect(res.output).not.toContain("pass@");
    expect(res.pullRequest).toBeUndefined();
  });

  it("removes the query and the fragment of the address", async () => {
    supply(() => ({ id: 7, url: `${URL_OK}?q=1#frag` }));
    const res = await brokerRequest(rig({ exec: fakeExec().exec, config: onPlatform }).ctx, PR, prGrant());
    expect(res.output).toBe(URL_OK);
    expect(res.pullRequest?.url).toBe(URL_OK);
  });

  it("makes no call when the run is cancelled before, and aborts the plugin's signal when cancelled during", async () => {
    const p = supply(hangs);
    const before = rig({ exec: fakeExec().exec, config: onPlatform });
    before.abort();
    expect((await brokerRequest(before.ctx, PR, prGrant())).outcome).toBe("failed");
    expect(p.calls).toHaveLength(0);
    const during = rig({ exec: fakeExec().exec, config: onPlatform });
    const pending = brokerRequest(during.ctx, PR, prGrant());
    await vi.waitFor(() => expect(p.calls).toHaveLength(1));
    during.abort();
    expect((await pending).outcome).toBe("failed");
    expect(p.calls[0]!.signal.aborted).toBe(true);
  });

  it("refuses a user who may not use the repository, and never calls the plugin", async () => {
    const p = supply(() => ({ id: 7, url: URL_OK }));
    const res = await brokerRequest(rig({ owner: user.id, exec: fakeExec().exec, config: onPlatform }).ctx, PR, prGrant());
    expect(res).toMatchObject({ outcome: "refused", refusal: "no-credential" });
    expect(p.calls).toHaveLength(0);
  });

  it("settles a cancel at once when the plugin never answers, and reports no success for a late answer", async () => {
    const p = supply(() => new Promise(() => undefined));
    const during = rig({ exec: fakeExec().exec, config: onPlatform });
    const pending = brokerRequest(during.ctx, PR, prGrant());
    await vi.waitFor(() => expect(p.calls).toHaveLength(1));
    during.abort();
    const res = await pending;
    expect(res.outcome).toBe("failed");
    expect(res.output).toContain(PLATFORM_MAY_EXIST);
  });

  it("does not report done for a plugin that answers after the run was cancelled", async () => {
    let answer!: (v: unknown) => void;
    const p = supply(() => new Promise((r) => (answer = r)));
    const during = rig({ exec: fakeExec().exec, config: onPlatform });
    const pending = brokerRequest(during.ctx, PR, prGrant());
    await vi.waitFor(() => expect(p.calls).toHaveLength(1));
    during.abort();
    answer({ id: 7, url: URL_OK });
    const res = await pending;
    expect(res.outcome).toBe("failed");
    expect(res.pullRequest).toBeUndefined();
  });

  it("fails for an unknown platform with the no-fallback text and runs no gh", async () => {
    tokenRepo(admin);
    const f = fakeExec();
    const res = await brokerRequest(rig({ exec: f.exec, config: { code_platform: { repositories: { "acme/app": "nowhere" } } } }).ctx, PR, prGrant());
    expect(res.outcome).toBe("failed");
    expect(res.output).toContain(missingPlatformText("nowhere"));
    expect(f.calls.some((c) => c.cmd === "gh")).toBe(false);
  });

  it("keeps the order: an unknown platform with a grant that does not allow the operation is not-in-profile", async () => {
    const r = rig({ exec: fakeExec().exec, config: { code_platform: { repositories: { "acme/app": "nowhere" } } } });
    const res = await brokerRequest(r.ctx, PR, prGrant({ operations: [] }));
    expect(res).toMatchObject({ outcome: "refused", refusal: "not-in-profile" });
  });

  it("leaves a push alone", async () => {
    tokenRepo(admin);
    supply(() => ({ id: 7, url: URL_OK }));
    const f = fakeExec();
    const res = await brokerRequest(rig({ exec: f.exec, config: onPlatform }).ctx, { op: "push", branch: "feat/x" }, grant());
    expect(res.outcome).toBe("done");
    expect(f.ops().some((c) => c.cmd === "git" && c.args[0] === "push")).toBe(true);
  });

  describe("a merge (#1876)", () => {
    const MERGE = { op: "merge", head: "feat/x" } as const;
    const mergeGrant = (over: Partial<RepoGrant> = {}) => prGrant({ operations: ["pull-request.write", "pull-request.merge"] as never, ...over });
    const supplyMerge = (merge: (id: number) => unknown = () => ({ merged: true, sha: "a".repeat(40) })) => {
      const merges: number[] = [];
      const noop = () => undefined;
      const read = readCodePlatform({ name: "fakeplat", openChange: () => ({ id: 7, url: URL_OK }), updateChange: noop, mergeChange: (_r: string, id: number) => (merges.push(id), merge(id)), checks: noop, reviews: noop, comment: noop });
      if (!("platform" in read)) throw new Error(read.problem);
      expect(supplyCodePlatform({ owner: "test", plugin: "fake", platform: read.platform, report: () => undefined })).toBe("ok");
      return merges;
    };
    const pr = (r: Rig) => brokerRequest(r.ctx, { ...PR, draft: undefined }, mergeGrant());

    it("merges the pull request the run opened, as one merge event with the machine credential", async () => {
      const merges = supplyMerge();
      const r = rig({ exec: fakeExec().exec, config: onPlatform });
      expect((await pr(r)).outcome).toBe("done");
      const res = await brokerRequest(r.ctx, MERGE, mergeGrant());
      expect(res).toMatchObject({ outcome: "done", output: `merged pull request 7 as ${"a".repeat(40)}` });
      expect(merges).toEqual([7]);
      expect(repoEvents(r).map((e) => [e.operation, e.outcome, e.credential, e.branch])).toEqual([["pull-request", "done", "machine", "feat/x"], ["merge", "done", "machine", "feat/x"]]);
    });

    it("refuses a merge on a GitHub repository, and never calls gh", async () => {
      const f = fakeExec();
      const res = await brokerRequest(rig({ exec: f.exec }).ctx, MERGE, mergeGrant());
      expect(res).toMatchObject({ outcome: "failed", output: MERGE_PLATFORM_ONLY });
      expect(f.calls.some((c) => c.cmd === "gh")).toBe(false);
    });

    it("refuses a merge when the grant does not allow it, and when the autonomy level is below delivery", async () => {
      const merges = supplyMerge();
      const r = rig({ exec: fakeExec().exec, config: onPlatform });
      expect(await brokerRequest(r.ctx, MERGE, prGrant())).toMatchObject({ outcome: "refused", refusal: "not-in-profile" });
      r.engine.summary.autonomy = { level: "guarded-write", flow: "guarded-write" };
      expect(await brokerRequest(r.ctx, MERGE, mergeGrant())).toMatchObject({ outcome: "refused", refusal: "policy" });
      expect(merges).toEqual([]);
    });

    it("refuses a grant whose credential ceiling is below machine", async () => {
      const merges = supplyMerge();
      const res = await brokerRequest(rig({ exec: fakeExec().exec, config: onPlatform }).ctx, MERGE, mergeGrant({ credential: "repository" }));
      expect(res).toMatchObject({ outcome: "refused", refusal: "no-credential", output: PLATFORM_NEEDS_MACHINE });
      expect(merges).toEqual([]);
    });

    it("fails for a branch this run did not open, and records a failed merge event", async () => {
      const merges = supplyMerge();
      const r = rig({ exec: fakeExec().exec, config: onPlatform });
      const res = await brokerRequest(r.ctx, MERGE, mergeGrant());
      expect(res).toMatchObject({ outcome: "failed", output: expect.stringContaining("did not open a pull request for feat/x") });
      expect(merges).toEqual([]);
      expect(repoEvents(r)[0]).toMatchObject({ operation: "merge", outcome: "failed" });
    });

    it("makes no call when the channel's signal is aborted, also during the git settings check", async () => {
      const merges = supplyMerge();
      const r = rig({ exec: fakeExec().exec, config: onPlatform });
      expect((await pr(r)).outcome).toBe("done");
      const ac = new AbortController();
      let aborted = false;
      const exec: BrokerExec = async (_cmd, _args, o) => {
        // the check of the workspace's git settings is stopped by the channel's signal
        expect(o.signal).toBe(ac.signal);
        ac.abort();
        aborted = true;
        return { exitCode: null, stdout: "", stderr: "", aborted: true };
      };
      const res = await brokerRequest({ ...r.ctx, exec, signal: ac.signal }, MERGE, mergeGrant());
      expect(aborted).toBe(true);
      expect(res.outcome).toBe("failed");
      expect(res.output).toContain("cancelled");
      expect(merges).toEqual([]);
    });
  });

  it("uses gh for an explicit github", async () => {
    tokenRepo(admin);
    const f = fakeExec((c) => (c.cmd === "gh" ? { stdout: "https://github.com/acme/app/pull/12\n" } : undefined));
    const res = await brokerRequest(rig({ exec: f.exec, config: { code_platform: { repositories: { "acme/app": "github" } } } }).ctx, PR, prGrant());
    expect(f.calls.find((c) => c.cmd === "gh")!.args.slice(0, 3)).toEqual(["pr", "create", "--repo=acme/app"]);
    expect(res.pullRequest?.number).toBe(12);
  });
});

describe("on a code platform host (#2007)", () => {
  const PLATFORM_TOKEN = "fake-platform-token-1";
  const PLATFORM_URL = "https://gitlab.example.com/acme/app";
  const REFUSED = "no sign-in of this repository may be used for this operation";
  let caDir: string;
  let ca: string;
  const hostedConfig = (extra: object = {}, caFile: string = ca) => ({
    code_platform: { repositories: { "acme/app": "gitlab" } },
    code_platform_hosts: [{ platform: "gitlab", host: "gitlab.example.com", ca_file: caFile }],
    ...extra,
  });
  const platformRecord = () => addRepo(user.id, { url: PLATFORM_URL, method: "https-token", username: "ann", token: PLATFORM_TOKEN });
  const namesake = () => addRepo(user.id, { url: "acme/app", method: "github-token", token: TOKEN });
  const sslEntry = (env: Record<string, string | undefined>) => {
    const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
    for (let i = 0; i < count; i++) if (env[`GIT_CONFIG_KEY_${i}`] === "http.https://gitlab.example.com/.sslCAInfo") return env[`GIT_CONFIG_VALUE_${i}`];
    return undefined;
  };

  beforeAll(() => {
    caDir = mkdtempSync(join(tmpdir(), "broker-ca-"));
    ca = join(caDir, "ca.pem");
    writeFileSync(ca, selfSignedCert().cert);
  });
  afterAll(() => rmSync(caDir, { recursive: true, force: true }));

  it("pushes to the platform address with the platform token only, and records a repository sign-in", async () => {
    namesake();
    platformRecord();
    process.env.BROKER_BOT_TOKEN = BOT_TOKEN;
    const f = fakeExec();
    const r = rig({ owner: user.id, exec: f.exec, config: hostedConfig({ github_app: app.config() }) });
    const res = await brokerRequest(r.ctx, { op: "push", branch: "feat/x" }, grant({ credential: "machine" }));
    expect(res.outcome).toBe("done");
    const push = f.ops();
    expect(push).toHaveLength(1);
    expect(push[0]!.args).toContain(PLATFORM_URL);
    expect(push[0]!.args.join(" ")).not.toContain("github.com");
    const env = push[0]!.env;
    for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"]) expect(env[k]).toBeUndefined();
    expect(env.SCF_GIT_PASSWORD).toBe(PLATFORM_TOKEN);
    expect(sslEntry(env)).toBe(ca);
    expect(push[0]!.pinnedSecrets).toEqual([PLATFORM_TOKEN, ca]);
    expect(repoEvents(r)[0]).toMatchObject({ credential: "repository", outcome: "done" });
    expect(app.calls).toEqual([]);
  });

  it("refuses every operation with no platform record, whatever a github.com record, the bot, the App and a machine grant hold", async () => {
    namesake();
    process.env.BROKER_BOT_TOKEN = BOT_TOKEN;
    for (const body of [{ op: "push", branch: "feat/x" }, { op: "clone" }, { op: "status" }, { op: "fetch" }] as const) {
      const f = fakeExec();
      const r = rig({ owner: user.id, exec: f.exec, config: hostedConfig({ github_app: app.config() }) });
      const res = await brokerRequest(r.ctx, body, grant({ credential: "machine" }));
      expect(res, body.op).toMatchObject({ outcome: "refused", refusal: "no-credential", output: REFUSED });
      expect(f.calls, body.op).toEqual([]);
    }
    expect(app.calls).toEqual([]);
    expect(app.tokens).toEqual([]);
  });

  it("hides the token and the CA path in what git says", async () => {
    platformRecord();
    const f = fakeExec((c) => (c.args[0] === "push" ? { exitCode: 1, stderr: `fatal: ${PLATFORM_TOKEN} rejected, ca ${ca}` } : undefined));
    const r = rig({ owner: user.id, exec: f.exec, config: hostedConfig() });
    const res = await brokerRequest(r.ctx, { op: "push", branch: "feat/x" }, grant());
    expect(res.outcome).toBe("failed");
    expect(res.output).toContain("fatal:");
    expect(res.output).not.toContain(PLATFORM_TOKEN);
    expect(res.output).not.toContain(ca);
  });

  it("keeps the token and the CA path out of the process log of the real exec path", async () => {
    const bin = mkdtempSync(join(tmpdir(), "broker-fakegit-"));
    try {
      const script = join(bin, "git");
      writeFileSync(script, '#!/bin/sh\necho "password $SCF_GIT_PASSWORD"\necho "ca $CA_PATH" >&2\n', { mode: 0o755 });
      const logFile = join(bin, "process.log");
      const res = await defaultExec(logFile)("git", ["status"], {
        cwd: bin,
        env: { PATH: `${bin}:${process.env.PATH ?? ""}`, SCF_GIT_PASSWORD: PLATFORM_TOKEN, CA_PATH: ca },
        cleanEnv: false,
        pinnedSecrets: [PLATFORM_TOKEN, ca],
        timeoutMs: 30_000,
        ownGroup: true,
      });
      expect(res.exitCode).toBe(0);
      const text = readFileSync(logFile, "utf8");
      expect(text).toContain("password");
      expect(text).not.toContain(PLATFORM_TOKEN);
      expect(text).not.toContain(ca);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("refuses with a fixed text, and no process, when the CA file is missing or not a certificate", async () => {
    platformRecord();
    const bad = join(caDir, "bad.pem");
    writeFileSync(bad, "not a certificate");
    for (const path of [join(caDir, "missing.pem"), bad]) {
      const f = fakeExec();
      const r = rig({ owner: user.id, exec: f.exec, config: hostedConfig({}, path) });
      const res = await brokerRequest(r.ctx, { op: "push", branch: "feat/x" }, grant());
      expect(res).toMatchObject({ outcome: "refused", refusal: "no-credential", output: REFUSED });
      expect(res.output).not.toContain(path);
      expect(f.calls).toEqual([]);
    }
  });

  it("refuses in a run container, before any process", async () => {
    platformRecord();
    const f = fakeExec();
    const r = rig({ owner: user.id, exec: f.exec, config: hostedConfig() });
    (r.engine as unknown as { container: object }).container = {};
    const res = await brokerRequest(r.ctx, { op: "push", branch: "feat/x" }, grant());
    expect(res).toMatchObject({ outcome: "refused", refusal: "no-credential", output: PLATFORM_HOST_NO_CONTAINER });
    expect(f.calls).toEqual([]);
  });

  it("gives a local operation its CA file when the grant allows no sign-in", async () => {
    platformRecord();
    const f = fakeExec();
    const r = rig({ owner: user.id, exec: f.exec, config: hostedConfig() });
    const res = await brokerRequest(r.ctx, { op: "status" }, grant());
    expect(res.outcome).toBe("done");
    expect(f.ops()).toHaveLength(1);
  });
});

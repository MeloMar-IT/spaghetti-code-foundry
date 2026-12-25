// test-budget: each case runs the real test_develop, sign_rebuild and push_develop steps through the engine, with real git and
// ssh-keygen, a cut run and its resumes.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addRepo, setRepoSettings } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { addCredential } from "../src/credentials/store.js";
import { RESTART_INTERRUPT, RESTART_INTERRUPTED } from "../src/engine/running.js";
import { resumeRun, runFlow, type RunSummary } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import type { ShellStep } from "../src/flow/schema.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

// A signed batch of three stories (r1, r2 with the file "bad", r3) is found to fail with r2; the owner's cases of #1820: the marker
// of the rebuild cannot be written, the run is cut while sign_rebuild works, and signing is off when the rebuild is due. In
// every case the commit that is pushed is the commit that was tested, and it is signed.
const KEYGEN = "/usr/bin/ssh-keygen";
const gitMinor = (() => {
  const m = /git version (\d+)\.(\d+)/.exec(spawnSync("git", ["--version"], { encoding: "utf8" }).stdout ?? "");
  return m ? Number.parseInt(m[1]!, 10) * 1000 + Number.parseInt(m[2]!, 10) : 0;
})();
const CAN_SIGN = existsSync(KEYGEN) && gitMinor >= 2034;
const generated = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const real = (id: string) => generated.steps.find((s) => s.id === id) as ShellStep;

let keys = "";
let keyText = "";
beforeAll(() => {
  if (!CAN_SIGN) return;
  keys = mkdtempSync(join(tmpdir(), "scf-resume-keys-"));
  const file = join(keys, "k");
  const r = spawnSync(KEYGEN, ["-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", file], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("ssh-keygen failed");
  keyText = readFileSync(file, "utf8");
});
afterAll(() => {
  if (keys) rmSync(keys, { recursive: true, force: true });
});

describe.skipIf(!CAN_SIGN)("a signed batch that loses a story, through the engine", { timeout: 240_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  let kc: FakeKeychain;
  let repoId = "", credId = "", owner = "";
  let remote = "", count = "", holdDir = "";
  const runsDir = () => join(gh.tmp, "runs");
  const config = () => ConfigSchema.parse({ protected_branches: [] });
  const remoteGit = (...a: string[]) => spawnSync("git", ["--git-dir", remote, ...a], { encoding: "utf8" }).stdout.trim();
  const suites = () => (existsSync(count) ? readFileSync(count, "utf8").split("\n").filter(Boolean).length : 0);
  const runFile = (name: string) => join(runsDir(), "r1", name);
  const batch = () => JSON.parse(readFileSync(runFile("batch.json"), "utf8")) as { rebuild?: number };
  const ids = (r: RunSummary) => r.history.map((h) => h.id);
  const resume = (from?: string, signal?: AbortSignal) => resumeRun({ runsDir: runsDir(), runId: "r1", claudeBin, config: config(), ...(from ? { from } : {}), ...(signal ? { signal } : {}) });

  beforeEach(async () => {
    gh = fakeGithub();
    process.env.FACTORY_HOME = join(gh.tmp, "home");
    process.env.FACTORY_LOCK_DIR = join(gh.tmp, "locks");
    mkdirSync(process.env.FACTORY_HOME, { recursive: true });
    kc = fakeKeychain();
    const user = await createUser({ name: "User", email: "user@example.invalid", password: TEST_PASSWORD, role: "user" });
    const cred = addCredential({ userId: user.id, type: "ssh-key", name: "signing", secret: keyText });
    const repo = addRepo(user.id, { url: "https://github.com/acme/app", method: "none" });
    setRepoSettings(repo.id, { signing_key: cred.id });
    repoId = repo.id;
    credId = cred.id;
    owner = user.id;

    // The remote: develop with a.txt, and one feature branch for each story.
    remote = join(gh.tmp, "own.git");
    count = join(gh.tmp, "suites");
    holdDir = join(gh.tmp, "hold");
    mkdirSync(holdDir);
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", remote]);
    const seed = join(gh.tmp, "own-seed");
    spawnSync("git", ["clone", "-q", remote, seed]);
    const g = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: seed, encoding: "utf8" });
    writeFileSync(join(seed, "a.txt"), "a\n");
    g("checkout", "-q", "-B", "develop"); g("add", "."); g("commit", "-qm", "start"); g("push", "-q", "origin", "develop");
    for (const [run, file] of [["r1", "one"], ["r2", "bad"], ["r3", "three"]] as const) {
      g("checkout", "-q", "-B", `feature/${run}`, "develop");
      writeFileSync(join(seed, file), `${run}\n`);
      g("add", "."); g("commit", "-qm", `implement ${run}`); g("push", "-q", "origin", `feature/${run}`);
      // The stories r2 and r3 wait for the merge turn and offered themselves to the batch.
      if (run === "r1") continue;
      const tip = g("rev-parse", "HEAD").stdout.trim();
      const shared = join(process.env.FACTORY_LOCK_DIR, "acme_app");
      const holder = join(gh.tmp, `holder-${run}`);
      mkdirSync(holder, { recursive: true });
      writeFileSync(join(holder, "run.json"), JSON.stringify({ status: "running" }));
      mkdirSync(join(shared, ".batch", "offer"), { recursive: true });
      mkdirSync(join(shared, ".waiting"), { recursive: true });
      writeFileSync(join(shared, ".batch", "offer", `${run}.json`), JSON.stringify({ runId: run, issue: run.slice(1), title: "t", branch: `feature/${run}`, tip, dev: "develop", testCmd: testCmd(), at: new Date().toISOString() }));
      writeFileSync(join(shared, ".waiting", `${run}.json`), JSON.stringify({ runId: run, runDir: holder, areas: ["@develop"], at: new Date().toISOString() }));
    }
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    kc.remove();
    gh.restore();
  });
  const testCmd = () => `echo "$(ls | tr '\\n' ' ')" >> "${count}"; ! test -f bad`;

  /** A git in front of the real one that stops a `git merge` while holdDir/hold exists (the merges of a rebuild). */
  const holdingGit = () => {
    const bin = join(gh.tmp, "holding-bin");
    mkdirSync(bin);
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = merge ] && [ -e "${holdDir}/hold" ]; then : > "${holdDir}/started"; while [ -e "${holdDir}/hold" ]; do sleep 0.05; done; fi\nexec "${realGit}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
  };

  /** The setup merges the stories onto develop, signed, and records the batch the way plan does. */
  const setup = (opts: { blocker?: boolean; hold?: boolean }) => ({
    id: "setup", type: "shell", sign: true,
    run: [
      "set -e",
      `git clone -q "${remote}" .`,
      "git config user.name t && git config user.email t@t",
      "git checkout -q -B develop origin/develop",
      'echo feature/r1 > "{{run.dir}}/feature-branch"',
      "git checkout -q -b feature/r1 origin/feature/r1 && git checkout -q develop",
      't1=$(git rev-parse origin/feature/r1); t2=$(git rev-parse origin/feature/r2); t3=$(git rev-parse origin/feature/r3)',
      'git merge -q --no-ff --no-edit -m "Merge #1: t (feature/r1)" "$t1"; c1=$(git rev-parse HEAD)',
      'git merge -q --no-ff --no-edit -m "Merge #2: t (feature/r2)" "$t2"; c2=$(git rev-parse HEAD)',
      'git merge -q --no-ff --no-edit -m "Merge #3: t (feature/r3)" "$t3"; c3=$(git rev-parse HEAD)',
      `printf '{"id":"r1","items":[{"runId":"r1","issue":"1","title":"t","branch":"feature/r1","tip":"%s","commit":"%s"},{"runId":"r2","issue":"2","title":"t","branch":"feature/r2","tip":"%s","commit":"%s"},{"runId":"r3","issue":"3","title":"t","branch":"feature/r3","tip":"%s","commit":"%s"}],"lo":0,"results":{},"started":%s000,"signed":true}' "$t1" "$c1" "$t2" "$c2" "$t3" "$c3" "$(date +%s)" > "{{run.dir}}/batch.json"`,
      ...(opts.blocker ? ['mkdir -p "{{run.dir}}/sign-rebuild/block"'] : []),
      ...(opts.hold ? [`: > "${holdDir}/hold"`] : []),
    ].join("\n"),
  });

  const flow = (opts: { blocker?: boolean; hold?: boolean } = {}) =>
    parseFlow(JSON.stringify({
      name: "signed-batch",
      workspace: "empty",
      vars: {
        github_repo: "acme/app", issue: "1", develop_branch: "develop", feature_prefix: "feature/", reuse_test_results: "yes", delete_merged_branches: "no",
        test_slots: "0", merge_batch_size: "4", test_cmd: testCmd(),
      },
      steps: [
        setup(opts),
        { ...real("test_develop"), jump_only: false, github_tests: undefined, on_success: "push_develop", on_failure: "fail", routes: (real("test_develop").routes ?? []).filter((r) => r.goto !== "batch_scan_gate") },
        { ...real("sign_rebuild") },
        { ...real("push_develop"), repo_access: undefined, routes: [], on_success: undefined, on_failure: "fail" },
      ],
    }));

  const start = (opts: { blocker?: boolean; hold?: boolean } = {}, signal?: AbortSignal) =>
    runFlow(flow(opts), { task: "t", repo: gh.tmp, runsDir: runsDir(), claudeBin, config: config(), runId: "r1", owner, ...(signal ? { signal } : {}) });

  it("a marker that cannot be written stops the run; nothing is pushed until the rebuild is made", async () => {
    const before = remoteGit("rev-parse", "develop");
    const first = await start({ blocker: true });
    expect(first.status).toBe("failed");
    expect(ids(first).at(-1), JSON.stringify(first.history.map((h) => [h.id, h.output.slice(-900)]), null, 1)).toBe("test_develop");
    expect(first.history.at(-1)?.output).toContain("SIGN_STOP");
    expect(batch().rebuild).toBe(1);
    const testsBefore = suites();
    expect(testsBefore).toBeGreaterThan(0);
    rmSync(runFile("sign-rebuild"), { recursive: true, force: true });
    expect(existsSync(runFile("sign-rebuild"))).toBe(false);

    // Resumed at the push: refused, nothing changes.
    const early = await resume("push_develop");
    expect(early.status).toBe("failed");
    expect(early.history.at(-1)?.output).toContain("a signed rebuild of the batch is due");
    expect(remoteGit("rev-parse", "develop")).toBe(before);
    expect(existsSync(runFile("sign-rebuild"))).toBe(false);

    // Resumed at the test: no test in the first visit, then the rebuild, the tests again, and the push of the tested commit.
    const done = await resume("test_develop");
    expect(done.status, done.reason).toBe("succeeded");
    expect(ids(done).slice(-4)).toEqual(["test_develop", "sign_rebuild", "test_develop", "push_develop"]);
    expect(suites()).toBe(testsBefore + 1);
    expect(existsSync(runFile("sign-rebuild"))).toBe(false);
    expect(batch().rebuild).toBeUndefined();
    const tested = readFileSync(runFile("develop-tested"), "utf8").trim();
    expect(remoteGit("rev-parse", "develop")).toBe(tested);
    expect(remoteGit("ls-tree", "--name-only", "develop").split("\n")).toEqual(["a.txt", "one", "three"]);
    expect(remoteGit("cat-file", "commit", "develop")).toContain("gpgsig");
  });

  it("a run cut while sign_rebuild works makes a new signed merge, tests it, and pushes exactly that commit", async () => {
    holdingGit();
    const restart = new AbortController();
    const resumed = new AbortController();
    const launched: Promise<unknown>[] = [];
    try {
      const firstRun = start({ hold: true }, restart.signal);
      launched.push(firstRun);
      await vi.waitFor(() => expect(existsSync(join(holdDir, "started"))).toBe(true), { timeout: 120_000, interval: 50 });
      restart.abort(RESTART_INTERRUPT);
      const cut = await firstRun;
      expect(cut.reason).toBe(RESTART_INTERRUPTED);
      expect(cut.state?.next).toBe("sign_rebuild");
      expect(batch().rebuild).toBe(1);
      rmSync(join(holdDir, "hold"));

      const second = resume(undefined, resumed.signal);
      launched.push(second);
      const done = await second;
      expect(done.status, done.reason).toBe("succeeded");
      expect(ids(done).slice(-3)).toEqual(["sign_rebuild", "test_develop", "push_develop"]);
      expect(batch().rebuild).toBeUndefined();
      expect(existsSync(runFile("sign-rebuild"))).toBe(false);
      const tested = readFileSync(runFile("develop-tested"), "utf8").trim();
      expect(remoteGit("rev-parse", "develop")).toBe(tested);
      expect(remoteGit("cat-file", "commit", "develop")).toContain("gpgsig -----BEGIN SSH SIGNATURE-----");
      expect(remoteGit("ls-tree", "--name-only", "develop").split("\n")).toEqual(["a.txt", "one", "three"]);
    } finally {
      restart.abort(RESTART_INTERRUPT);
      resumed.abort();
      rmSync(join(holdDir, "hold"), { force: true });
      await Promise.allSettled(launched);
    }
  });

  it("with signing off the rebuild is not made and nothing is pushed; with signing on again the run goes on", async () => {
    const before = remoteGit("rev-parse", "develop");
    const first = await start({ blocker: true });
    expect(first.status).toBe("failed");
    expect(batch().rebuild).toBe(1);
    rmSync(runFile("sign-rebuild"), { recursive: true, force: true });

    // Signing is turned off: the test step records the rebuild again, and sign_rebuild refuses to make it.
    setRepoSettings(repoId, {});
    const off = await resume("test_develop");
    expect(off.status).toBe("failed");
    expect(ids(off).slice(-2)).toEqual(["test_develop", "sign_rebuild"]);
    expect(batch().rebuild).toBe(1);
    expect(existsSync(runFile("sign-rebuild"))).toBe(true);
    expect(remoteGit("rev-parse", "develop")).toBe(before);

    // The push is refused as well while the rebuild is due.
    const push = await resume("push_develop");
    expect(push.status).toBe("failed");
    expect(remoteGit("rev-parse", "develop")).toBe(before);

    setRepoSettings(repoId, { signing_key: credId });
    const done = await resume("sign_rebuild");
    expect(done.status, done.reason).toBe("succeeded");
    expect(remoteGit("rev-parse", "develop")).toBe(readFileSync(runFile("develop-tested"), "utf8").trim());
    expect(remoteGit("cat-file", "commit", "develop")).toContain("gpgsig");
  });
});

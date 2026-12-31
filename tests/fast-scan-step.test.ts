import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// The fast scanners inside the generated run_tests step (#1717), run through the step harness with a fake `vitest` and fake scanners.
// No server, no agent. The repository and the fake tools are made once for the file; each case resets only what it changes.
// test-budget: each case runs the real generated run_tests step (shell and two git commands) in a temporary folder, about 1 s a case; the time is that work, not waiting (one case takes about 5 s because it waits out the shared scan limit).
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const SARIF = (file: string) =>
  `{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"fk"}},"results":[{"ruleId":"fx/r","level":"error","message":{"text":"bad thing"},"locations":[{"physicalLocation":{"artifactLocation":{"uri":"${file}"},"region":{"startLine":1}}}]}]}]}`;
// what the engine records once the fix step has run once: the story's one fix step is fix_findings (#1755, max_visits 1)
const AFTER_FIX = '{"state":{"visits":{"fix_findings":1}},"history":[{"id":"fix_findings"}]}';

/** Polls a condition every 20 ms; fails after 10 s. A wait for an event, not a fixed time. */
const waitUntil = async (ok: () => boolean): Promise<void> => {
  const deadline = Date.now() + 10_000;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error("condition not met within 10 s");
    await new Promise((done) => setTimeout(done, 20));
  }
};

describe("the fast scanners in run_tests", () => {
  let tmp: string, work: string, fake: string, runDir: string;
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" });
  const tool = (name: string, body: string) => writeFileSync(join(fake, "bin", name), `#!/bin/sh\necho x >> "$FAKE/${name}.calls"\n${body}\n`, { mode: 0o755 });
  const setRun = (text: string) => writeFileSync(join(runDir, "run.json"), text);
  const calls = (name: string): number => (existsSync(join(fake, `${name}.calls`)) ? readFileSync(join(fake, `${name}.calls`), "utf8").trimEnd().split("\n").length : 0);
  const step = async (vars: Record<string, string>, env: Record<string, string> = {}) => {
    const r = await runShellStepAlone({
      flow, stepId: "run_tests", workspace: work, runDir, runId: "r1", fakeTools: join(fake, "bin"), timeoutMs: 60_000, env,
      vars: { test_cmd: "vitest run", quick_test_cmd: "", static_check_cmd: "", flow_check: "no", test_slots: "0", reuse_test_results: "no", develop_branch: "develop", ...vars },
    });
    return { status: r.exitCode, out: r.output };
  };

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "fast-scan-step-"));
    work = join(tmp, "work"); fake = join(tmp, "fake"); runDir = join(tmp, "runs", "r1");
    for (const d of [work, join(fake, "bin")]) mkdirSync(d, { recursive: true });
    tool("vitest", '[ ! -f "$FAKE/BUG" ]');
    tool("scan-a", `printf '%s' '${SARIF("a.txt")}'`);
    tool("scan-other", `printf '%s' '${SARIF("other.txt")}'`);
    tool("scan-new", `printf '%s' '${SARIF("n.txt")}'`);
    tool("scan-broken", "echo '{'");
    tool("scan-hang", "sleep 30");
    tool("scan-invalid", `printf '%s' '{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"fk"}},"results":"invalid"}]}'`);
    tool("scan-failed", `printf '%s' '{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"fk"}},"results":[],"invocations":[{"executionSuccessful":false}]}]}'`);
    tool("scan-clean", "printf '%s' '{\"version\":\"2.1.0\",\"runs\":[{\"tool\":{\"driver\":{\"name\":\"fk\"}},\"results\":[]}]}'");
    vi.stubEnv("FAKE", fake);
    writeFileSync(join(work, "a.txt"), "a\n");
    writeFileSync(join(work, "other.txt"), "o\n");
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t"); git("config", "user.email", "t@example.invalid");
    git("add", "."); git("commit", "-qm", "start");
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
  });
  beforeEach(() => {
    git("checkout", "-q", "--", ".");
    git("clean", "-qfd");
    rmSync(runDir, { recursive: true, force: true });
    mkdirSync(runDir, { recursive: true });
    setRun('{"state":{"visits":{}}}');
    for (const name of readdirSync(fake)) if (name.endsWith(".calls") || name === "BUG") rmSync(join(fake, name), { force: true });
    writeFileSync(join(work, "a.txt"), "changed\n");
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("with scan_cmds empty nothing runs and nothing is said", async () => {
    const r = await step({ scan_cmds: "" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("scanners:");
    expect(calls("scan-a")).toBe(0);
  });

  it("a finding in a changed file fails the step once; after the fix step ran, the same finding is left", async () => {
    const first = await step({ scan_cmds: "scan-a" });
    expect(first.status, first.out).toBe(1);
    expect(first.out).toContain("the fix step gets them");
    expect(first.out).toContain("1. error | fk | fx/r | a.txt:1 | bad thing");
    expect(existsSync(join(runDir, "scan-rounds.json"))).toBe(true);
    setRun(AFTER_FIX);
    const again = await step({ scan_cmds: "scan-a" });
    expect(again.status, again.out).toBe(0);
    expect(again.out).toContain("left after the fix round");
  });

  it("a pass that stopped before the fix step ran sends the same finding again", async () => {
    expect((await step({ scan_cmds: "scan-a" })).status).toBe(1);
    const resumed = await step({ scan_cmds: "scan-a" });
    expect(resumed.status, resumed.out).toBe(1);
    expect(resumed.out).toContain("the fix step gets them");
  });

  it("records the rules found in changed files for the learned security rules (#1719); a later clean pass keeps them", async () => {
    const file = join(runDir, "security-learn", "findings.json");
    const args = { github_repo: "Acme/App", issue: "12" };
    // a finding only in an unchanged file is not recorded
    expect((await step({ scan_cmds: "scan-other", ...args })).status).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ version: 1, run: "r1", repo: "github.com/acme/app", story: "issue:12", rules: [] });
    const first = await step({ scan_cmds: "scan-a", ...args });
    expect(first.status, first.out).toBe(1);
    expect(first.out).not.toContain("learned security rules");
    const written = JSON.parse(readFileSync(file, "utf8"));
    expect(written.rules).toHaveLength(1);
    expect(written.rules[0].key).toMatch(/^fk-fx-r-[0-9a-f]{16}$/);
    expect(written.rules[0].sample).toBe("bad thing");
    // the same finding again changes nothing
    expect((await step({ scan_cmds: "scan-a", ...args })).status).toBe(1);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(written);
    // the fix step removed the finding: a clean pass must not erase the rule the run already found (regression)
    const clean = await step({ scan_cmds: "scan-clean", ...args });
    expect(clean.status, clean.out).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(written);
  });

  it("a finding only in an unchanged file passes", async () => {
    const r = await step({ scan_cmds: "scan-other" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("no findings in the files this story changed (1 in other files)");
  });

  it("a finding in a new file, given on standard output, fails the step", async () => {
    writeFileSync(join(work, "n.txt"), "new\n");
    const r = await step({ scan_cmds: "scan-new" });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("n.txt:1");
  });

  it("failing tests mean the scanner never runs", async () => {
    writeFileSync(join(fake, "BUG"), "");
    const r = await step({ scan_cmds: "scan-a" });
    expect(r.status, r.out).toBe(1);
    expect(calls("scan-a")).toBe(0);
    expect(r.out).not.toContain("scanners:");
  });

  it("a scanner that cannot run and one with broken output are skipped, and the story goes on", async () => {
    const r = await step({ scan_cmds: "no-such-scanner-xyz\nscan-broken" });
    expect(r.status, r.out).toBe(0);
    expect(r.out.match(/skipped/g)).toHaveLength(2);
    expect(r.out).not.toContain("no findings");
    expect(r.out).toContain("incomplete");
  });

  it("never fails the step when the fix step has no visit left", async () => {
    setRun('{"state":{"visits":{"fix_findings":1}},"history":[]}');
    const r = await step({ scan_cmds: "scan-a" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("no round left");
  });

  it.each(["scan-invalid", "scan-failed"])("%s: SARIF that says the scan is not whole is called incomplete, never 'no findings', and the story goes on", async (cmd) => {
    const r = await step({ scan_cmds: cmd });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("the scan is incomplete");
    expect(r.out).not.toContain("no findings");
  });

  it("all scanners share one time limit: the one that does not fit is skipped", async () => {
    // 5 s covers the module loads and git calls before scanner 1 on a busy machine; scanner 1 still uses all that is left.
    const r = await step({ scan_cmds: "scan-hang\nscan-a" }, { FACTORY_SCAN_TOTAL_MS: "5000" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("scanner 1: skipped");
    expect(r.out).toContain("scanner 2: skipped — no time left for the scan");
    expect(calls("scan-a")).toBe(0);
    expect(r.out).not.toContain("no findings");
  });

  // a git that hangs on one subcommand, and leaves a child that keeps the output pipe open
  const withStalledGit = async (sub: string, run: () => Promise<void>) => {
    const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const wrapper = join(fake, "bin", "git");
    writeFileSync(wrapper, `#!/bin/sh\ncase "$*" in *core.fsmonitor=false*${sub}*) sleep 30 & exec sleep 30;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    try {
      await run();
    } finally {
      rmSync(wrapper, { force: true });
    }
  };

  it.each(["diff-index", "merge-base"])("a stalled git %s call skips the whole scan as incomplete", async (sub) => {
    await withStalledGit(sub, async () => {
      const r = await step({ scan_cmds: "scan-a" }, { FACTORY_SCAN_TOTAL_MS: "2000" });
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(`skipped — git ${sub} did not finish`);
      expect(r.out).toContain("incomplete");
      expect(calls("scan-a")).toBe(0);
      expect(r.out).not.toContain("no findings");
      expect(r.out).not.toContain("the check stopped with an error");
    });
  });

  // a cancelled step (SIGTERM) kills the stalled git call with its group: nothing is left running
  it("a cancelled step kills a stalled git call and leaves no process behind", async () => {
    const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const wrapper = join(fake, "bin", "git");
    const pidFile = join(fake, "stall.pid");
    const started = join(fake, "stall.started");
    writeFileSync(wrapper, `#!/bin/sh\ncase "$*" in *diff-index*) echo $$ > "$FAKE/stall.pid"; : > "$FAKE/stall.started"; exec sleep 30;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const child = spawn(process.execPath, [resolve("tools/fast-scan.mjs"), runDir, "run_tests", "fix_findings", "1"], {
      cwd: work,
      env: { ...process.env, FAKE: fake, PATH: `${join(fake, "bin")}:${process.env.PATH ?? ""}`, FACTORY_VAR_SCAN_CMDS: "scan-a", FACTORY_RUN_ID: "r1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
      await waitUntil(() => existsSync(started));
      child.kill("SIGTERM");
      expect(await exited).toBe(143);
      const pid = Number(readFileSync(pidFile, "utf8"));
      await waitUntil(() => !alive(pid));
      expect(alive(pid)).toBe(false);
    } finally {
      child.kill("SIGKILL");
      rmSync(wrapper, { force: true });
      rmSync(pidFile, { force: true });
      rmSync(started, { force: true });
    }
  });

  it("a missing merge base still falls back to HEAD", async () => {
    git("update-ref", "-d", "refs/remotes/origin/develop");
    try {
      const r = await step({ scan_cmds: "scan-a" });
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain("a.txt:1");
    } finally {
      git("update-ref", "refs/remotes/origin/develop", "HEAD");
    }
  });

  it("an earlier output that cannot be removed skips only that scanner", async () => {
    mkdirSync(join(runDir, "fast-scan", "1.sarif"), { recursive: true });
    const r = await step({ scan_cmds: "scan-a\nscan-other" });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("scanner 2: skipped — its earlier output could not be removed");
    expect(r.out).toContain("the fix step gets them");
    expect(r.out).toContain("a.txt:1");
    expect(calls("scan-other")).toBe(0);
  });

  it("commands after the tenth are reported, also when there are findings", async () => {
    const clean = await step({ scan_cmds: [...Array.from({ length: 10 }, () => "scan-clean"), "scan-a"].join("\n") });
    expect(clean.status, clean.out).toBe(0);
    expect(calls("scan-clean")).toBe(10);
    expect(calls("scan-a")).toBe(0);
    expect(clean.out).toContain("1 command after the first 10 was skipped");
    expect(clean.out).toContain("incomplete");
    expect(clean.out).not.toContain("no findings");
    const found = await step({ scan_cmds: ["scan-a", ...Array.from({ length: 10 }, () => "scan-clean")].join("\n") });
    expect(found.status, found.out).toBe(1);
    expect(found.out).toContain("1 command after the first 10 was skipped");
    expect(found.out).toContain("incomplete");
  });

  it("stops a hanging scanner at the deadline", async () => {
    const r = await step({ scan_cmds: "scan-hang" }, { FACTORY_SCAN_TIMEOUT_MS: "300" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("skipped");
    expect(r.out).toContain("exit timeout");
  });
});

describe("the generated flow", () => {
  const run = (id: string): string => String((flow.steps.find((s) => s.id === id) as { run?: string }).run);
  const prompt = (id: string): string => String((flow.steps.find((s) => s.id === id) as { prompt?: string }).prompt);
  it("has the setting", () => {
    expect(flow.vars.scan_cmds).toBe("");
    expect(flow.var_info?.scan_cmds).toMatchObject({ kind: "list", separator: "line" });
  });
  // run_tests_2 and fix_tests, fix_tests_1 and fix_tests_2 are not in this flow any more (#1755): one pass of the checks, one fix step
  it("the steps of the old send-back loops are gone, and the story's passes hand their scan findings to the one fix step", () => {
    for (const id of ["run_tests_2", "fix_tests", "fix_tests_1", "fix_tests_2"]) expect(flow.steps.some((s) => s.id === id), id).toBe(false);
    for (const id of ["run_tests", "run_tests_1"]) expect(run(id), id).toContain(`fast-scan.mjs" "{{run.dir}}" ${id} fix_findings 1 `);
    expect(run("run_tests_3")).toContain(" fix_tests_3 ");
  });
  it.each(["run_tests", "run_tests_1", "run_tests_3"])("%s runs the scanners from the environment only", (id) => {
    expect(run(id)).toContain("$FACTORY_VAR_SCAN_CMDS");
    expect(run(id)).toContain("fast-scan.mjs");
    expect(run(id)).not.toContain("{{vars.scan_cmds}}");
    // the scan gets the seconds the step has left of its own limit
    expect(run(id)).toContain("scan_left=$(( 7200 - 300 -");
    expect(run(id)).toContain('"$scan_left"');
  });
  it.each(["fixed_tests", "test_develop"])("%s has no scan", (id) => {
    expect(run(id)).not.toContain("fast-scan.mjs");
  });
  it.each(["fix_findings", "fix_tests_3"])("%s tells the coder about the scanners", (id) => {
    expect(prompt(id)).toContain("fast scanners");
  });
});

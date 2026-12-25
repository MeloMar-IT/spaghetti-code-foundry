import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import {
  atOrAbove, gateCommands, gateDecision, gateFingerprint, gateLevel, newFindings, normaliseSnippet, type GateFinding, type GateLevel,
} from "../src/merge-scan-gate.js";
import { SETTING_TIERS } from "../src/repos/setting-tiers.js";

// The security gate before the merge (#1720): the decisions (units), the generated flow, and the step run alone (step harness) in a
// temporary repository with fake scanners. No server, no agent.
// test-budget: the step cases run the real generated steps with real git worktrees, git commands and a node process per scanner: about
// 1 s a case, 45 s in all, over the 20 s budget. The time is that work, not waiting. The repository is made once for each describe.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const fakeScanner = `node ${resolve("tests/fixtures/fake-sarif-scanner.mjs")}`;
const MARKER = "UNSAFE_EVAL_FIXTURE";

const gf = (over: Partial<GateFinding> = {}): GateFinding => ({
  tool: "t", rule: "r1", level: "error", file: "a.ts", line: 3, message: "bad", snippet: "eval(x)", ...over,
});

describe("the decisions", () => {
  it("reads the level: empty is error, case and spaces do not matter, anything else is refused", () => {
    expect([gateLevel(undefined), gateLevel(""), gateLevel(" Warning "), gateLevel("note")]).toEqual(["error", "error", "warning", "note"]);
    expect(gateLevel("high")).toBeUndefined();
  });

  it("orders the levels", () => {
    const all: GateLevel[] = ["error", "warning", "note"];
    const got = all.map((l) => all.map((m) => atOrAbove(l, m)));
    expect(got).toEqual([[true, true, true], [false, true, true], [false, false, true]]);
  });

  it("takes one scanner a line, and keeps all of a list that is too long", () => {
    expect(gateCommands("\n# a comment\n  one  \n\ntwo\n")).toEqual({ commands: ["one", "two"], tooMany: false });
    expect(gateCommands("OFF")).toEqual({ commands: [], tooMany: false });
    const eleven = Array.from({ length: 11 }, (_, i) => `s${i}`).join("\n");
    const r = gateCommands(eleven);
    expect(r.tooMany).toBe(true);
    expect(r.commands).toHaveLength(11);
  });

  it("normalises white space and never cuts", () => {
    expect(normaliseSnippet("  a \t b\n\n c ")).toBe("a b c");
    expect(normaliseSnippet("x".repeat(5000))).toHaveLength(5000);
  });

  it("makes the fingerprint from tool, rule, file and the snippet, not from the line", () => {
    const fp = gateFingerprint;
    expect(fp(gf({ line: 99 }))).toBe(fp(gf()));
    expect(fp(gf({ file: "b.ts" }))).not.toBe(fp(gf()));
    expect(fp(gf({ rule: "r2" }))).not.toBe(fp(gf()));
    expect(fp(gf({ tool: "u" }))).not.toBe(fp(gf()));
    expect(fp(gf({ snippet: "other" }))).not.toBe(fp(gf()));
  });

  it("lets the partial fingerprints win over the snippet and the message", () => {
    const a = gf({ partial: "k=1", snippet: "one", message: "m1" });
    const b = gf({ partial: "k=1", snippet: "two", message: "m2" });
    expect(gateFingerprint(a)).toBe(gateFingerprint(b));
    expect(gateFingerprint(gf({ partial: "k=2" }))).not.toBe(gateFingerprint(a));
  });

  it("uses the message when there is no snippet", () => {
    expect(gateFingerprint(gf({ snippet: "", message: "m1" }))).not.toBe(gateFingerprint(gf({ snippet: "", message: "m2" })));
  });

  it("does not cut the identity: texts that differ only far out differ", () => {
    const long = "x".repeat(1500);
    expect(gateFingerprint(gf({ snippet: `${long}a` }))).not.toBe(gateFingerprint(gf({ snippet: `${long}b` })));
  });

  it("finds the new findings by set membership", () => {
    const old = gf({ snippet: "old" });
    expect(newFindings([old], [gf({ snippet: "old", line: 40 })])).toEqual([]);
    const fresh = [gf({ snippet: "new", line: 1 }), gf({ snippet: "new", line: 2 })];
    expect(newFindings([old], [old, ...fresh])).toEqual(fresh);
    expect(newFindings([], [old])).toEqual([old]);
  });

  const side = (findings: GateFinding[] = [], problems: string[] = []) => ({ findings, problems });
  const decide = (head: GateFinding[], base: GateFinding[], level: GateLevel = "error") =>
    gateDecision({ level, base: side(base), head: side(head), baseCommit: "b".repeat(40), headCommit: "a".repeat(40) });

  it("blocks on a problem even with no findings, and lists the problem", () => {
    const d = gateDecision({ level: "error", base: side(), head: side([], ["security gate: scanner 1 on the head commit aaaaaaa: skipped"]), baseCommit: "b", headCommit: "a" });
    expect(d.block).toBe(true);
    expect(d.lines.join("\n")).toContain("scanner 1 on the head commit");
    expect(d.lines.join("\n")).toContain("no usable result");
  });

  it("passes a new finding below the level and counts it", () => {
    const d = decide([gf({ level: "warning" }), gf({ snippet: "old" })], [gf({ snippet: "old" })]);
    expect(d.block).toBe(false);
    expect(d.lines.join("\n")).toContain("1 new below it, 1 already on the base");
  });

  it("blocks a new finding at the level and lists it with file and line", () => {
    const d = decide([gf({ level: "warning", file: "f.ts", line: 3 })], [], "warning");
    expect(d.block).toBe(true);
    expect(d.blocking).toHaveLength(1);
    expect(d.lines.join("\n")).toMatch(/1\. warning \| t \| r1 \| f\.ts:3 \| bad/);
    expect(d.lines[0]).toContain("base bbbbbbb, head aaaaaaa");
  });
});

describe("the generated flow", () => {
  type Loose = { id: string; on_success?: string; routes?: Array<{ if: string; goto: string }>; run?: string; repo_access?: boolean };
  const step = (id: string): Loose => flow.steps.find((s) => s.id === id) as unknown as Loose;
  const goto = (id: string, text: string): string | undefined => step(id).routes?.find((r) => new RegExp(r.if, "m").test(text))?.goto;

  it("has the two settings, both of tier 3", () => {
    expect(flow.vars.merge_gate_cmds).toBe("");
    expect(flow.vars.merge_gate_level).toBe("error");
    expect(flow.var_info?.merge_gate_cmds).toMatchObject({ kind: "list", separator: "line" });
    expect(flow.var_info?.merge_gate_level).toMatchObject({ kind: "choice", choices: ["error", "warning", "note"] });
    expect(SETTING_TIERS["vars.merge_gate_cmds"]?.tier).toBe(3);
    expect(SETTING_TIERS["vars.merge_gate_level"]?.tier).toBe(3);
  });

  it("puts the gate between the push and the merge, for a story and for a hotfix", () => {
    expect(step("push_feature").on_success).toBe("merge_scan_gate");
    expect(goto("push_feature", "HOTFIX: yes")).toBe("merge_scan_gate");
    expect(step("merge_scan_gate").on_success).toBe("pretest_merge");
    expect(goto("merge_scan_gate", "HOTFIX: yes")).toBe("merge_main");
    expect(goto("feature_branch", "FINISHED_BEFORE")).toBe("merge_scan_gate");
  });

  it("scans the merge result on develop after a clean merge, a conflict resolution and the check of it", () => {
    expect(step("merge_develop").on_success).toBe("merged_scan_gate");
    expect(step("finish_merge").on_success).toBe("merged_scan_gate");
    expect(step("check_merge").on_success).toBe("merged_scan_gate");
    expect(step("merged_scan_gate").on_success).toBe("test_develop");
    expect(step("merged_scan_gate").run).toContain("merge-scan-gate.mjs");
  });

  it("scans again after a fix and after a commit made in the merge step", () => {
    expect(step("commit_develop_fix").on_success).toBe("fix_scan_gate");
    expect(step("fix_scan_gate").on_success).toBe("merge_develop");
    expect(goto("merge_develop", "MERGE_CHANGED")).toBe("merge_scan_gate");
  });

  it.each(["merge_scan_gate", "fix_scan_gate", "merged_scan_gate"])("%s has no repository access and reads the scanners from the environment only", (id) => {
    expect(step(id).repo_access).toBeUndefined();
    expect(step(id).run).toContain("$FACTORY_VAR_MERGE_GATE_CMDS");
    expect(step(id).run).toContain("merge-scan-gate.mjs");
    expect(step(id).run).not.toContain("{{vars.merge_gate_cmds}}");
  });
});

describe("push_develop pushes only what the gate approved", () => {
  let tmp: string, work: string, runDir: string;
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" });
  const push = async (approved: string | undefined) => {
    if (approved !== undefined) {
      mkdirSync(join(runDir, "merge-gate"), { recursive: true });
      writeFileSync(join(runDir, "merge-gate", "approved"), `${approved}\n`);
    }
    const r = await runShellStepAlone({
      flow, stepId: "push_develop", workspace: work, runDir, runId: "r1",
      vars: { develop_branch: "develop", merge_gate_cmds: "scan-a" },
    });
    return r.output;
  };

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "push-develop-gate-"));
    work = join(tmp, "work"); runDir = join(tmp, "runs", "r1");
    mkdirSync(work, { recursive: true });
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.invalid");
    writeFileSync(join(work, "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-qm", "merge result");
    // origin is a local bare repository: the step fetches and may push, nothing goes over the network
    spawnSync("git", ["init", "-q", "--bare", join(tmp, "origin.git")]);
    git("remote", "add", "origin", join(tmp, "origin.git"));
    git("push", "-q", "origin", "develop");
  });
  beforeEach(() => {
    rmSync(runDir, { recursive: true, force: true });
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "feature-branch"), "develop\n");
    writeFileSync(join(runDir, "develop-tested"), `${git("rev-parse", "HEAD").stdout.trim()}\n`);
  });
  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("refuses a merge result the gate did not approve, and says so", async () => {
    const out = await push("0".repeat(40));
    expect(out).toContain("the security gate did not approve this merge result");
    expect(out).toContain("nothing was pushed");
  });

  it("refuses a merge result that was never scanned", async () => {
    const out = await push(undefined);
    expect(out).toContain("the security gate did not approve this merge result");
  });

  it("does not refuse for the gate when the approved commit is the tested one", async () => {
    const out = await push(git("rev-parse", "HEAD").stdout.trim());
    expect(out).not.toContain("the security gate did not approve");
  });
});

describe("the step run alone", () => {
  let tmp: string, work: string, fake: string, runDir: string, c0: string;
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" });
  const tool = (name: string, body: string) => writeFileSync(join(fake, "bin", name), `#!/bin/sh\necho x >> "$FAKE/${name}.calls"\n${body}\n`, { mode: 0o755 });
  const write = (files: Record<string, string>) => {
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(work, p)), { recursive: true });
      writeFileSync(join(work, p), text);
    }
  };
  // The base is a commit of `target`; the head is a commit on top of it. HEAD stays detached on the head.
  const scenario = (o: { base?: Record<string, string>; head: Record<string, string>; target?: string }) => {
    git("checkout", "-q", "-f", "--detach", c0);
    git("clean", "-qfdx");
    if (o.base) {
      write(o.base);
      git("add", "-A");
      git("commit", "-qm", "base");
    }
    git("update-ref", `refs/remotes/origin/${o.target ?? "develop"}`, "HEAD");
    write(o.head);
    git("add", "-A");
    git("commit", "-qm", "head");
  };
  const calls = (name: string): number => (existsSync(join(fake, `${name}.calls`)) ? readFileSync(join(fake, `${name}.calls`), "utf8").trimEnd().split("\n").length : 0);
  const gate = async (vars: Record<string, string>, env: Record<string, string> = {}) => {
    const r = await runShellStepAlone({
      flow, stepId: "merge_scan_gate", workspace: work, runDir, runId: "r1", fakeTools: join(fake, "bin"), timeoutMs: 60_000, env,
      vars: { develop_branch: "develop", main_branch: "main", merge_gate_level: "error", ...vars },
    });
    return { status: r.exitCode, out: r.output };
  };
  const headSha = () => git("rev-parse", "HEAD").stdout.trim();

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "merge-scan-gate-"));
    work = join(tmp, "work"); fake = join(tmp, "fake"); runDir = join(tmp, "runs", "r1");
    for (const d of [work, join(fake, "bin")]) mkdirSync(d, { recursive: true });
    const sarif = (extra: string) => `{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"fk"}}${extra}}]}`;
    tool("scan-empty", "true");
    tool("scan-broken", "echo '{'");
    // a document with a run that has no tool and a result with nothing in it: the reader fills defaults, the gate does not trust it
    tool("scan-bare", `printf '%s' '{"version":"2.1.0","runs":[{"results":[{}]}]}'`);
    // a level the schema does not know would be read as a warning, which passes the default error level
    tool("scan-bad-level", `printf '%s' '${sarif(',"results":[{"ruleId":"r","level":"invalid","message":{"text":"m"}}]')}'`);
    tool("scan-bad-kind", `printf '%s' '${sarif(',"results":[{"ruleId":"r","kind":"invalid","level":"error","message":{"text":"m"}}]')}'`);
    tool("scan-zero-runs", `printf '%s' '{"version":"2.1.0","runs":[]}'`);
    tool("scan-failed", `printf '%s' '${sarif(',"results":[],"invocations":[{"executionSuccessful":false}]')}'`);
    tool("scan-count", "exit 0");
    tool("scan-hang", "sleep 30");
    tool("scan-long", `node -e 'process.stdout.write(JSON.stringify({version:"2.1.0",runs:[{tool:{driver:{name:"fk"}},results:[{ruleId:"r",level:"error",message:{text:"m"},locations:[{physicalLocation:{artifactLocation:{uri:"n.txt"},region:{startLine:1,snippet:{text:"x".repeat(4100)}}}}]}]}]}))'`);
    // broken (or ending with status 2) only on the base: the base has no head.txt
    tool("scan-base-broken", `[ -f head.txt ] || { echo '{'; exit 0; }\nexec ${fakeScanner}`);
    tool("scan-base-exit2", `[ -f head.txt ] || export FAKE_SARIF_EXIT=2\nexec ${fakeScanner}`);
    vi.stubEnv("FAKE", fake);
    write({ "a.txt": "a\n" });
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.invalid");
    git("add", ".");
    git("commit", "-qm", "start");
    c0 = headSha();
  });
  beforeEach(() => {
    rmSync(runDir, { recursive: true, force: true });
    mkdirSync(runDir, { recursive: true });
    rmSync(join(fake, "scan-count.calls"), { force: true });
    git("update-ref", "-d", "refs/remotes/origin/main");
  });
  afterEach(() => {
    git("worktree", "prune");
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("is off with no scanner, and says so", async () => {
    scenario({ head: { "n.txt": `${MARKER}\n` } });
    const r = await gate({ merge_gate_cmds: "" });
    expect(r.status).toBe(0);
    expect(r.out).toContain("security gate: off");
  });

  it("blocks a finding the head adds, with file, line, rule and message", async () => {
    scenario({ head: { "n.txt": `${MARKER}\n` } });
    const r = await gate({ merge_gate_cmds: fakeScanner });
    expect(r.status).toBe(1);
    expect(r.out).toContain("fixture/unsafe-eval");
    expect(r.out).toContain("n.txt:1");
    expect(r.out).toContain("eval of unchecked input");
    expect(r.out).toContain("MERGE_GATE: blocked");
    expect(existsSync(join(runDir, "merge-gate", "approved"))).toBe(false);
  });

  it("blocks both copies of a new finding", async () => {
    scenario({ head: { "n.txt": `${MARKER}\nx\n${MARKER}\n` } });
    const r = await gate({ merge_gate_cmds: fakeScanner });
    expect(r.status).toBe(1);
    expect(r.out).toContain("adds 2 finding(s)");
  });

  it("passes a finding that is already on the base, also when it moved", async () => {
    scenario({ base: { "n.txt": `${MARKER}\n` }, head: { "n.txt": `a\nb\n${MARKER}\n` } });
    const r = await gate({ merge_gate_cmds: fakeScanner });
    expect(r.status).toBe(0);
    expect(r.out).toContain("1 already on the base");
    expect(readFileSync(join(runDir, "merge-gate", "approved"), "utf8").trim()).toBe(headSha());
  });

  it("lets a new finding below the level pass, and blocks it at that level", async () => {
    scenario({ head: { "n.txt": `${MARKER}\n` } });
    const cmd = `FAKE_SARIF_LEVEL=warning ${fakeScanner}`;
    const pass = await gate({ merge_gate_cmds: cmd });
    expect(pass.status).toBe(0);
    expect(pass.out).toContain("1 new below it");
    const block = await gate({ merge_gate_cmds: cmd, merge_gate_level: "warning" });
    expect(block.status).toBe(1);
    expect(block.out).toContain("warning");
  });

  it("blocks a level that is not one", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: fakeScanner, merge_gate_level: "high" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("is not error, warning or note");
  });

  it.each([
    ["prints nothing", "scan-empty"],
    ["prints broken SARIF", "scan-broken"],
    ["prints no run", "scan-zero-runs"],
    ["prints a result with no tool, rule or message", "scan-bare"],
    ["prints a level the schema does not know", "scan-bad-level"],
    ["prints a kind the schema does not know", "scan-bad-kind"],
    ["says its run failed", "scan-failed"],
  ])("blocks a scanner that %s", async (_why, cmd) => {
    scenario({ head: { "n.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: cmd });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/scanner 1 on the head commit/);
    expect(r.out).toContain("MERGE_GATE: blocked");
  });

  it("does not trust a valid SARIF with an exit status other than 0 or 1", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: `FAKE_SARIF_EXIT=2 ${fakeScanner}` });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/scanner 1 on the head commit .*ended abnormally \(exit 2\)/);
  });

  it.each([["a scanner that cannot read the base", "scan-base-broken"], ["a scanner that ends with status 2 on the base", "scan-base-exit2"]])("blocks %s", async (_why, cmd) => {
    scenario({ head: { "head.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: cmd });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/scanner 1 on the base commit/);
    expect(r.out).not.toMatch(/scanner 1 on the head commit/);
  });

  it("scans the merge result on develop too: a finding a conflict resolution adds blocks it", async () => {
    scenario({ head: { "n.txt": `${MARKER}\n` } });
    const r = await runShellStepAlone({
      flow, stepId: "merged_scan_gate", workspace: work, runDir, runId: "r1", fakeTools: join(fake, "bin"), timeoutMs: 60_000,
      vars: { develop_branch: "develop", main_branch: "main", merge_gate_level: "error", merge_gate_cmds: fakeScanner },
    });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("n.txt:1");
    expect(r.output).toContain("MERGE_GATE: blocked");
  });

  it("blocks eleven scanners and runs none", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: Array.from({ length: 11 }, () => "scan-count").join("\n") });
    expect(r.status).toBe(1);
    expect(r.out).toContain("at most 10");
    expect(calls("scan-count")).toBe(0);
  });

  it("blocks when two findings differ only past the text limit", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: "scan-long" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("longer than the gate's limit");
  });

  it("stops a scanner at the time limit and gives no verdict", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: "scan-hang" }, { FACTORY_SCAN_TOTAL_MS: "400" });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/deadline|no time left/);
  });

  it("blocks when the base commit cannot be found", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    git("update-ref", "-d", "refs/remotes/origin/develop");
    const r = await gate({ merge_gate_cmds: fakeScanner });
    expect(r.status).toBe(1);
    expect(r.out).toContain("base commit cannot be found");
  });

  it("judges a hotfix against main, and says HOTFIX: yes when it passes", async () => {
    git("checkout", "-q", "-f", "--detach", c0);
    git("clean", "-qfdx");
    git("update-ref", "refs/remotes/origin/develop", c0);
    scenario({ base: { "m.txt": `${MARKER}\n` }, head: { "n.txt": "x\n" }, target: "main" });
    writeFileSync(join(runDir, "hotfix"), "");
    const r = await gate({ merge_gate_cmds: fakeScanner });
    expect(r.status).toBe(0);
    expect(r.out).toContain("HOTFIX: yes");
    expect(r.out).toContain("1 already on the base");
    // the same commits as a story are judged against develop, where m.txt is new
    rmSync(join(runDir, "hotfix"));
    const story = await gate({ merge_gate_cmds: fakeScanner });
    expect(story.status).toBe(1);
    expect(story.out).toContain("m.txt:1");
  });

  it("leaves the workspace and the worktree list as they were", async () => {
    scenario({ head: { "n.txt": `${MARKER}\n` } });
    const before = headSha();
    await gate({ merge_gate_cmds: fakeScanner });
    scenario({ head: { "n.txt": "x\n" } });
    const after = headSha();
    const ok = await gate({ merge_gate_cmds: fakeScanner });
    expect(ok.status).toBe(0);
    expect(readFileSync(join(runDir, "merge-gate", "approved"), "utf8").trim()).toBe(after);
    expect(before).not.toBe(after);
    expect(headSha()).toBe(after);
    expect(git("status", "--porcelain").stdout).toBe("");
    expect(git("worktree", "list", "--porcelain").stdout.split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
  });

  it("stops the scanner's own children and removes its worktrees when it is stopped during a scan", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    const pidFile = join(tmp, "scanner-child.pid");
    let childPid = 0;
    // the scanner starts a child that outlives its shell: only the group kill stops it
    const cmd = 'sleep 30 & echo $! > "$GATE_PIDFILE"; wait';
    const child = spawn("node", [resolve("tools/merge-scan-gate.mjs"), runDir, "develop"], {
      cwd: work,
      env: { ...process.env, PATH: [join(fake, "bin"), process.env.PATH].join(delimiter), FACTORY_VAR_MERGE_GATE_CMDS: cmd, FACTORY_VAR_MERGE_GATE_LEVEL: "error", GATE_PIDFILE: pidFile },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const closed = new Promise<void>((done) => child.once("close", () => done()));
    try {
      await new Promise<void>((done, fail) => {
        let text = "";
        child.stdout.on("data", (b: Buffer) => {
          text += b.toString();
          if (text.includes("security gate: $")) done();
        });
        void closed.then(() => fail(new Error("the gate ended before the scan started")));
      });
      expect(git("worktree", "list", "--porcelain").stdout.split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(2);
      // wait for the event: the scanner has written the pid of its child
      const deadline = Date.now() + 10_000;
      while (!existsSync(pidFile) || readFileSync(pidFile, "utf8").trim() === "") {
        if (Date.now() > deadline) throw new Error("the scanner did not start its child");
        await new Promise((r) => setTimeout(r, 20));
      }
      childPid = Number(readFileSync(pidFile, "utf8").trim());
      child.kill("SIGTERM");
      await closed;
    } finally {
      child.kill("SIGKILL");
    }
    expect(git("worktree", "list", "--porcelain").stdout.split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
    // the child is gone too (a zombie still answers signal 0, so wait until it is reaped)
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const until = Date.now() + 10_000;
    while (alive(childPid) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    expect(alive(childPid)).toBe(false);
  });
});

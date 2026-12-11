import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOOLS_DIR } from "../src/engine/guards.js";
import { outputEnvName, varEnvName } from "../src/engine/template.js";
import { parseFlow } from "../src/flow/load.js";
import { testStepCommand } from "../src/flow/step-harness-cli.js";
import { checkStepResult, HARNESS_TIMEOUT_MS, harnessStep, harnessTimeoutMs, listFiles, runShellStepAlone, StepHarnessError, type StepHarnessOptions } from "../src/flow/step-harness.js";

const gitflow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const yamlOf = (run: string) => `name: t\nworkspace: empty\nsteps:\n  - id: s\n    type: shell\n    run: ${JSON.stringify(run)}\n`;

let tmp: string, workspace: string, runDir: string, bin: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "harness-"));
  workspace = join(tmp, "work");
  runDir = join(tmp, "run");
  bin = join(tmp, "bin");
  for (const d of [workspace, runDir, bin]) mkdirSync(d);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const run = (command: string, o: Partial<StepHarnessOptions> = {}) => runShellStepAlone({ flow: parseFlow(yamlOf(command)), stepId: "s", workspace, runDir, ...o });
const fakeGh = () => {
  writeFileSync(join(bin, "gh"), '#!/bin/sh\necho "fake gh $*"\n');
  chmodSync(join(bin, "gh"), 0o755);
};
const testsFailed = () => {
  writeFileSync(join(runDir, "tests.log"), "FAIL  a.test.ts > t\nAssertionError: x\n");
  writeFileSync(join(runDir, "tests.marker"), "");
};

describe("runShellStepAlone", () => {
  it("runs a shell step of a built-in flow", async () => {
    testsFailed();
    const r = await runShellStepAlone({ flow: gitflow, stepId: "red_back", workspace, runDir, vars: { develop_branch: "develop", main_branch: "main" } });
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("fix attempt 1 of 2");
    expect(r.runFiles).toContain("back-red");
    expect(r.command).toContain(`${runDir}/back-red`);
    expect(checkStepResult(r, { exitCode: 0, runFiles: ["back-red"] }).every((c) => c.ok)).toBe(true);
  });

  it("gives the step the engine's environment", async () => {
    await run('env | grep -E "^(FACTORY|SCF)_" > "{{run.dir}}/env.txt"', { vars: { github_repo: "x" }, outputs: [["run-tests", "out text"]] });
    const env = readFileSync(join(runDir, "env.txt"), "utf8").split("\n");
    for (const line of [
      `${varEnvName("github_repo")}=x`,
      `${outputEnvName("run-tests")}=out text`,
      "FACTORY_RAN_RUN_TESTS=1",
      `FACTORY_TOOLS=${TOOLS_DIR}`,
      "FACTORY_RUN_ID=step-harness",
      `FACTORY_WORKDIR=${workspace}`,
      "SCF_VAR_GITHUB_REPO=x",
    ]) expect(env).toContain(line);
  });

  it("removes an inherited variable when its env value is undefined", async () => {
    vi.stubEnv("SOME_HARNESS_VAR", "inherited");
    try {
      const kept = await run('echo "${SOME_HARNESS_VAR-unset}"');
      const gone = await run('echo "${SOME_HARNESS_VAR-unset}"', { env: { SOME_HARNESS_VAR: undefined } });
      expect(kept.output.trim()).toBe("inherited");
      expect(gone.output.trim()).toBe("unset");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not pass on the values of a live run", async () => {
    const names = ["FACTORY_OUT_OTHER", "FACTORY_TESTED_DIR", "FACTORY_LOCK_DIR", "SCF_VAR_X"];
    const before = names.map((n) => [n, process.env[n]] as const);
    for (const n of names) process.env[n] = "poisoned";
    try {
      const r = await run('env | grep -E "^(FACTORY|SCF)_"');
      expect(r.output).not.toContain("poisoned");
      const dir = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(r.output)![1]!;
      expect(dirname(dir("FACTORY_LOCK_DIR"))).toBe(dirname(dir("FACTORY_TESTED_DIR")));
      expect(dir("FACTORY_LOCK_DIR")).toContain("scf-step-");
      expect(existsSync(dirname(dir("FACTORY_LOCK_DIR")))).toBe(false);
    } finally {
      for (const [n, v] of before) {
        if (v === undefined) delete process.env[n];
        else process.env[n] = v;
      }
    }
  });

  it("runs a fake tool before the real one", async () => {
    fakeGh();
    const r = await run('gh issue view "$FACTORY_VAR_ISSUE" | tee "{{run.dir}}/issue.txt"', { vars: { issue: "7" }, fakeTools: bin });
    expect(r.output).toContain("fake gh issue view 7");
    expect(readFileSync(join(runDir, "issue.txt"), "utf8")).toContain("fake gh issue view 7");
  });

  it("checks the exit code and the files", async () => {
    const r = await run("touch made.txt; exit 3");
    expect(checkStepResult(r, { exitCode: 0 })[0]).toEqual({ ok: false, line: "✘ exit code: expected 0, got 3" });
    expect(checkStepResult(r, { exitCode: 3, runFiles: ["nope"], workspaceFiles: ["made.txt"] }).map((c) => c.line)).toEqual([
      "✔ exit code 3",
      "✔ workspace file made.txt",
      "✘ run file nope: missing",
    ]);
    for (const path of ["../x", "/etc/passwd"]) expect(checkStepResult(r, { runFiles: [path] })[1]!.line).toBe(`✘ run file ${path}: not inside the folder`);
  });

  it("fails the exit code check after a timeout, also when the step then ends with 0", async () => {
    const r = await run("trap 'exit 0' TERM; sleep 5 & wait", { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(checkStepResult(r, { exitCode: r.exitCode ?? 0 })[0]).toEqual({ ok: false, line: "✘ exit code: timed out" });
  });

  it("refuses an unknown step, a step that is not shell and a missing folder", async () => {
    await expect(run("true", { stepId: "nope" })).rejects.toThrow('flow "t" has no step "nope" (steps: s)');
    const claude = runShellStepAlone({ flow: gitflow, stepId: "implement", workspace, runDir });
    await expect(claude).rejects.toThrow(StepHarnessError);
    await expect(claude).rejects.toThrow("is a claude step");
    await expect(run("true", { workspace: join(tmp, "gone") })).rejects.toThrow("is not a folder");
  });

  it("keeps untrusted values out of the command", async () => {
    const text = '$(touch pwned); "';
    const r = await run('printf %s "$FACTORY_OUT_A"', { outputs: [["a", text]] });
    expect(r.output).toBe(text);
    expect(existsSync(join(workspace, "pwned"))).toBe(false);
    await expect(run('echo "{{steps.a.output}}"', { outputs: [["a", text]] })).rejects.toThrow("not allowed");
    await expect(run('echo "{{task}}"', { task: text })).rejects.toThrow("not allowed");
  });

  it("gives a flow without a time limit a finite one, and lets the flow, the step or the option set it", () => {
    const plain = parseFlow(yamlOf("true"));
    const step = harnessStep(plain, "s");
    expect(harnessTimeoutMs(plain, step)).toBe(HARNESS_TIMEOUT_MS);
    expect(HARNESS_TIMEOUT_MS).toBeGreaterThan(0);
    const flowLimit = parseFlow("name: t\nworkspace: empty\ndefaults:\n  timeout_sec: 2\nsteps:\n  - id: s\n    type: shell\n    run: 'true'\n");
    expect(harnessTimeoutMs(flowLimit, harnessStep(flowLimit, "s"))).toBe(2000);
    const stepLimit = parseFlow("name: t\nworkspace: empty\ndefaults:\n  timeout_sec: 2\nsteps:\n  - id: s\n    type: shell\n    timeout_sec: 3\n    run: 'true'\n");
    expect(harnessTimeoutMs(stepLimit, harnessStep(stepLimit, "s"))).toBe(3000);
    expect(harnessTimeoutMs(stepLimit, harnessStep(stepLimit, "s"), 500)).toBe(500);
  });

  it("lists nested files without .git", () => {
    for (const d of ["a", ".git"]) mkdirSync(join(workspace, d));
    for (const f of ["a/b.txt", ".git/HEAD", "c"]) writeFileSync(join(workspace, f), "");
    expect(listFiles(workspace)).toEqual(["a/b.txt", "c"]);
  });
});

describe("scf test-step", () => {
  const cli = async (args: string[]) => {
    const lines: string[] = [];
    const code = await testStepCommand(args, { out: (s) => lines.push(s), err: (s) => lines.push(s) }, { cwd: tmp });
    return { code, lines, text: lines.join("\n") };
  };
  const flowFile = (command: string) => {
    const dir = join(tmp, ".claude-factory", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "t.yaml"), yamlOf(command));
    return ["t", "s", "--repo", tmp];
  };
  // the command's own temporary folders go below `scratch`, so a leftover is seen
  let scratch: string, oldTmp: string | undefined;
  beforeEach(() => {
    scratch = join(tmp, "scratch");
    mkdirSync(scratch);
    oldTmp = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
  });
  afterEach(() => {
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
  });
  const leftovers = () => readdirSync(scratch).filter((n) => n.startsWith("scf-"));

  it("passes a built-in step with a prepared run folder and keeps that folder", async () => {
    testsFailed();
    const r = await cli(["issue-gitflow", "red_back", "--repo", tmp, "--run-dir", "run", "--expect-run-file", "back-red"]);
    expect(r.code, r.text).toBe(0);
    expect(r.lines).toContain("✔ exit code 0");
    expect(r.lines).toContain("✔ run file back-red");
    expect(r.text).toContain("fix attempt 1 of 2");
    expect(existsSync(join(runDir, "back-red"))).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it("ends with 1 on a wrong exit code or a missing file", async () => {
    const r = await cli([...flowFile("exit 2"), "--expect-file", "missing.txt"]);
    expect(r.code).toBe(1);
    expect(r.lines).toContain("✘ exit code: expected 0, got 2");
    expect(r.lines).toContain("✘ workspace file missing.txt: missing");
    expect(leftovers()).toEqual([]);
  });

  it("passes earlier outputs and fake tools", async () => {
    fakeGh();
    writeFileSync(join(tmp, "a.txt"), "line 1\nline 2\n");
    const r = await cli([...flowFile('gh pr list; echo "$FACTORY_OUT_A"'), "--out", "a=a.txt", "--fake-bin", "bin"]);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain("fake gh pr list\nline 1\nline 2");
  });

  it("removes its temporary folders after a refusal or a rejected run, but not with --keep", async () => {
    await expect(cli(flowFile('echo "{{task}}"'))).rejects.toThrow("not allowed");
    await expect(cli([...flowFile("true"), "--run-dir", "gone"])).rejects.toThrow("is not a folder");
    expect(leftovers()).toEqual([]);
    const r = await cli([...flowFile("true"), "--keep"]);
    expect(r.code).toBe(0);
    expect(leftovers()).toHaveLength(1);
  });

  it("stops a step that runs past --timeout and fails its exit code check", async () => {
    flowFile("sleep 5");
    const r = await cli(["t", "s", "--repo", tmp, "--timeout", "0.3"]);
    expect(r.code).toBe(1);
    expect(r.lines).toContain("✘ exit code: timed out");
    expect(leftovers()).toEqual([]);
  });

  it("refuses input of the wrong form", async () => {
    await expect(cli([...flowFile("true"), "--timeout", "0"])).rejects.toThrow("--timeout expects seconds above 0");
    await expect(cli([...flowFile("true"), "--timeout", "soon"])).rejects.toThrow("--timeout expects seconds above 0");
    await expect(cli([...flowFile("true"), "--out", "bad"])).rejects.toThrow("--out expects name=value");
    await expect(cli([...flowFile("true"), "--var", "=x"])).rejects.toThrow("--var expects name=value");
    await expect(cli([...flowFile("true"), "--expect-exit", "x"])).rejects.toThrow("expects a number");
    await expect(cli([...flowFile("true"), "--nope"])).rejects.toThrow("usage: scf test-step");
    expect((await cli(["--help"])).code).toBe(0);
  });
});

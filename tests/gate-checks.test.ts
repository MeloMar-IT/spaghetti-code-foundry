import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { aggregate, budgetVerdict, GATE_ONLY, readSettings, realGit, resolveStatic, resolveTest, staticVerdict } from "../tools/gate-checks.mjs";

// factory-check (the coder's gate checks, #1754) against the gate steps it mirrors: the guard, the static check of run_tests
// and test_budget_1, each run alone through the step harness, with fakes for the test runner.
const load = (name: string) => parseFlow(readFileSync(resolve("flows", `${name}.yaml`), "utf8"));
const flow = load("issue-gitflow");
const FACTORY_CHECK = resolve("tools/agent-bin/factory-check");
const AGENT_BIN = resolve("tools/agent-bin");
// A disabled test, written in two parts so that the guard does not read this file's own source as a disabled test.
const DISABLED = "it." + 'skip("b", () => {});\n';
const FAKE_VITEST =`#!/bin/sh
echo "$*" >> "$FAKE/calls.log"
env > "$FAKE/env.log"
[ -n "$NOREPORT" ] && exit 0
echo "{\\"testResults\\":[{\\"name\\":\\"$PWD/$2\\",\\"startTime\\":1000,\\"endTime\\":31000,\\"assertionResults\\":[]}]}" > "$FACTORY_TEST_REPORT_DIR/test-report.json"
`;

describe("factory-check and its gates", () => {
  let tmp = "", work = "", fake = "", runDir = "", slots = "", settingsFile = "";
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" });
  const put = (path: string, text: string) => {
    mkdirSync(join(work, path, ".."), { recursive: true });
    writeFileSync(join(work, path), text);
  };
  const settings = (over: Record<string, string> = {}) =>
    writeFileSync(settingsFile, JSON.stringify({ version: 1, testCmdSelector: "vitest run", staticCheckCmd: "true", forbiddenPaths: "", docsRequired: "", budgetSec: "20", testSlots: "2", developBranch: "develop", githubRepo: "o/r", ...over }));
  /** The real tools/agent-bin/factory-check, with the environment an agent step gets. */
  const fc = (what: string, env: Record<string, string> = {}, path = [join(fake, "bin"), AGENT_BIN, process.env.PATH ?? ""].join(delimiter)) => {
    const r = spawnSync("/bin/sh", [FACTORY_CHECK, what], {
      cwd: work, encoding: "utf8",
      env: { PATH: path, HOME: tmp, FAKE: fake, FACTORY_GATE_CHECKS_FILE: settingsFile, FACTORY_TEST_SLOTS_DIR: slots, FACTORY_AGENT_TEST_WAIT_SEC: "5", ...env },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const alone = (stepId: string, vars: Record<string, string> = {}, env?: Record<string, string>) =>
    runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r1", fakeTools: join(fake, "bin"), env,
      vars: { test_cmd: "vitest run", test_slots: "0", test_file_budget_sec: "20", propose_testing_doc: "no", github_repo: "o/r", develop_branch: "develop", quick_test_cmd: "off", flow_check: "no", ...vars },
    });
  const lines = (text: string, start: string) => text.split("\n").filter((l) => l.startsWith(start));

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "gate-checks-"));
    work = join(tmp, "work");
    fake = join(tmp, "fake");
    runDir = join(tmp, "runs", "r1");
    slots = join(tmp, "test-slots");
    settingsFile = join(runDir, "gate-checks.json");
    for (const d of [work, join(fake, "bin"), runDir, slots]) mkdirSync(d, { recursive: true });
    writeFileSync(join(fake, "bin", "vitest"), FAKE_VITEST, { mode: 0o755 });
    vi.stubEnv("FAKE", fake);
    vi.stubEnv("HOME", tmp);
    // The tests use a plain git: a read-only git wrapper of an agent session (a folder `image-bin`) would refuse `git add`.
    vi.stubEnv("PATH", (process.env.PATH ?? "").split(delimiter).filter((p) => !p.split("/").includes("image-bin")).join(delimiter));
    put("src/a.ts", "export const a = 1;\n");
    put("tests/a.test.ts", 'it("a", () => {});\n');
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t");
    git("config", "user.email", "t@t");
    git("add", ".");
    git("commit", "-qm", "start");
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
  });
  beforeEach(() => {
    rmSync(join(work, ".git", "index.lock"), { force: true });
    git("reset", "-q", "--hard");
    git("clean", "-qfd");
    rmSync(join(runDir, "static-check-off"), { force: true });
    rmSync(join(runDir, "gate-checks.json"), { force: true });
    rmSync(join(runDir, "test-budget"), { recursive: true, force: true });
    rmSync(join(runDir, "gate-checks"), { recursive: true, force: true });
    rmSync(join(runDir, "image-bin"), { recursive: true, force: true });
    rmSync(join(runDir, "image-log"), { recursive: true, force: true });
    rmSync(join(fake, "calls.log"), { force: true });
    rmSync(slots, { recursive: true, force: true });
    mkdirSync(slots);
    settings();
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  describe("the gate_checks step", () => {
    it("lists the commands and, for each check only the gate can run, a reason; and writes the settings", async () => {
      const r = await alone("gate_checks", { static_check_cmd: "npm run lint", forbidden_paths: "secret/" });
      expect(r.exitCode, r.output).toBe(0);
      for (const text of ["factory-check guard", "factory-check static", "static checks: npm run lint", "vitest run", "factory-check budget", "factory-check all", "Checked by the gate only", "secret/"]) expect(r.output).toContain(text);
      const gateOnly = r.output.split("Checked by the gate only (you cannot run these):")[1]?.trim().split("\n") ?? [];
      expect(gateOnly).toHaveLength(GATE_ONLY.length);
      for (const l of gateOnly) expect(l).toMatch(/^\s*- [^:]+: \S.{10,}/);
      expect(r.output).not.toMatch(/sonar/i);
      const saved = JSON.parse(readFileSync(join(runDir, "gate-checks.json"), "utf8"));
      expect(saved).toMatchObject({ testCmdSelector: "vitest run", staticCheckCmd: "npm run lint", forbiddenPaths: "secret/", budgetSec: "20", testSlots: "0" });
    });

    it("says when a check is off, and never fails", async () => {
      expect((await alone("gate_checks", { test_file_budget_sec: "0" })).output).toContain("time budget: off");
      expect((await alone("gate_checks", { static_check_cmd: "off" })).output).toContain("static checks: off (static_check_cmd is empty or off)");
      writeFileSync(join(runDir, "static-check-off"), "it already fails before the change (exit 1)\n");
      expect((await alone("gate_checks")).output).toContain("static checks: off for this story");
      const empty = join(tmp, "empty");
      mkdirSync(empty, { recursive: true });
      const r = await runShellStepAlone({ flow, stepId: "gate_checks", workspace: empty, runDir, vars: { test_cmd: "auto", static_check_cmd: "auto" } });
      expect(r.exitCode, r.output).toBe(0);
      expect(r.output).toContain("(no test command found)");
    });

    it("says in a container step that the checks are not available", async () => {
      rmSync(join(runDir, "gate-checks.json"));
      const r = await alone("gate_checks", {}, { FACTORY_RUN_DOCKER: "off" });
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain("not available in this session");
      expect(existsSync(join(runDir, "gate-checks.json"))).toBe(false);
    });
  });

  describe("guard", () => {
    const cases: Array<[string, () => void, Record<string, string>, number]> = [
      ["a clean change", () => put("src/a.ts", "export const a = 2;\n"), {}, 0],
      ["a disabled test in a new file", () => { put("src/a.ts", "export const a = 2;\n"); put("tests/b.test.ts", DISABLED); }, {}, 1],
      ["a removed test", () => put("tests/a.test.ts", "// gone\n"), {}, 1],
      ["no changes", () => undefined, {}, 1],
      ["a forbidden path", () => put("secret/key.txt", "x\n"), { forbidden_paths: "secret/" }, 1],
    ];
    it.each(cases)("gives the verdict of the guard step on %s", async (_name, change, vars, expected) => {
      change();
      settings({ forbiddenPaths: vars.forbidden_paths ?? "" });
      const index = join(work, ".git", "index");
      const before = readFileSync(index);
      const mine = fc("guard");
      expect(readFileSync(index).equals(before), "the real index is unchanged").toBe(true);
      expect(git("diff", "--cached", "--name-only").stdout).toBe("");
      const gate = await alone("guard", vars);
      expect(mine.code, mine.out).toBe(expected);
      expect(gate.exitCode).toBe(expected);
      expect(mine.out.trimEnd()).toBe(gate.output.trimEnd());
    });

    /** A git that fails with 128 when one argument is $BREAK, and is the real git otherwise. */
    const brokenGit = () => {
      const dir = join(tmp, "broken-git");
      mkdirSync(dir, { recursive: true });
      const real = realGit(process.env.PATH, join(tmp, "nowhere"));
      writeFileSync(join(dir, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = "$BREAK" ] && exit 128; done\nexec "${real}" "$@"\n`, { mode: 0o755 });
      chmodSync(join(dir, "git"), 0o755);
      return join(dir, "git");
    };

    it.each([
      ["add", "add -N"],
      ["--name-only", "diff --name-only"],
      ["-U0", "diff -U0"],
    ])("refuses to pass when git %s fails", (op, label) => {
      put("src/a.ts", "export const a = 2;\n");
      put("secret/key.txt", "x\n");
      const r = spawnSync("sh", [resolve("tools/change-guard.sh")], {
        cwd: work, encoding: "utf8", timeout: 30_000,
        env: { ...process.env, FACTORY_GIT: brokenGit(), BREAK: op, FACTORY_VAR_FORBIDDEN_PATHS: "" },
      });
      expect(r.status, r.stdout).toBe(2);
      expect(r.stdout).toContain(`guard: not checked — git ${label} failed (exit 128)`);
      expect(r.stdout).not.toContain("guard ok");
    });

    it("factory-check and the guard step agree when git cannot show the change", async () => {
      put("src/a.ts", "export const a = 2;\n");
      const broken = brokenGit();
      const mine = fc("guard", { BREAK: "add" }, [join(tmp, "broken-git"), join(fake, "bin"), AGENT_BIN, process.env.PATH ?? ""].join(delimiter));
      const gate = await alone("guard", {}, { FACTORY_GIT: broken, BREAK: "add" });
      expect(gate.exitCode, gate.output).toBe(2);
      expect(gate.output).toContain("not checked");
      expect(mine.code, mine.out).toBe(3);
      expect(mine.out.trimEnd()).toBe(gate.output.trimEnd());
    });

    it("a locked index stops the guard step, not factory-check's own copy", async () => {
      put("src/a.ts", "export const a = 2;\n");
      const lock = join(work, ".git", "index.lock");
      writeFileSync(lock, "");
      try {
        const gate = await alone("guard");
        expect(gate.exitCode, gate.output).toBe(2);
        expect(gate.output).toContain("git add -N failed");
        const mine = fc("guard");
        expect(mine.code, mine.out).toBe(0);
        expect(mine.out).toContain("guard ok: 1 files changed");
      } finally {
        rmSync(lock, { force: true });
      }
    });

    it("also gives it past a read-only git wrapper that refuses add and ls-files, and calls a refused static check not run", () => {
      const wrapper = join(runDir, "image-bin", "x");
      const log = join(runDir, "image-log", "x", "refused.log");
      mkdirSync(wrapper, { recursive: true });
      mkdirSync(join(runDir, "image-log", "x"), { recursive: true });
      writeFileSync(log, "");
      const real = realGit(process.env.PATH, join(tmp, "nowhere"));
      writeFileSync(join(wrapper, "git"), `#!/bin/sh\ncase "$1" in add|ls-files) echo "git $1" >> "${log}"; exit 126 ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
      chmodSync(join(wrapper, "git"), 0o755);
      const path = [wrapper, join(fake, "bin"), AGENT_BIN, process.env.PATH ?? ""].join(delimiter);
      put("src/a.ts", "export const a = 2;\n");
      put("tests/b.test.ts", DISABLED);
      const guard = fc("guard", {}, path);
      expect(guard.code).toBe(1);
      expect(guard.out).toContain("tests were disabled or skipped:");
      settings({ staticCheckCmd: "git add -A" });
      const stat = fc("static", {}, path);
      expect(stat.code, stat.out).toBe(3);
      expect(stat.out).toContain("static checks: not run");
    });
  });

  describe("static", () => {
    it.each([
      ["true", 0, "static checks passed"],
      ["false", 1, "static checks FAILED (exit 1)"],
      ["no-such-program-xyz", 0, "static checks could not run (exit 127) — skipped"],
      ["off", 0, "static checks: off (static_check_cmd is empty or off)"],
    ])("static_check_cmd %s gives the same line as run_tests_3", async (cmd, code, line) => {
      settings({ staticCheckCmd: cmd });
      const mine = fc("static");
      // run_tests_3 stops at a failed static check; the two story passes (#1755) record it as a finding and go on.
      const gate = await alone("run_tests_3", { static_check_cmd: cmd, test_cmd: "true" });
      expect(mine.code, mine.out).toBe(code);
      expect(gate.exitCode === 0, gate.output).toBe(code === 0);
      expect(lines(mine.out, "static checks")).toEqual(lines(gate.output, "static checks"));
      expect(mine.out).toContain(line);
    });

    it("gives the line of the static-check-off file, as run_tests does", async () => {
      writeFileSync(join(runDir, "static-check-off"), "it already fails before the change (exit 2)\n");
      const mine = fc("static");
      const gate = await alone("run_tests", { test_cmd: "true" });
      expect(mine.code).toBe(0);
      expect(lines(mine.out, "static checks")).toEqual(["static checks: off for this story — it already fails before the change (exit 2)"]);
      expect(lines(gate.output, "static checks")).toEqual(lines(mine.out, "static checks"));
    });

    it("picks up a change of the static command made after the list was written", () => {
      settings({ staticCheckCmd: "auto" });
      put(".claude-factory/config.yaml", "vars:\n  static_check_cmd: true\n");
      expect(fc("static").code).toBe(0);
      put(".claude-factory/config.yaml", "vars:\n  static_check_cmd: false\n");
      const r = fc("static");
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain("static checks FAILED (exit 1)");
    });

    it("does not run without a slot: not run, exit 3, the command never starts", () => {
      const marker = join(tmp, "ran-marker");
      settings({ staticCheckCmd: `touch ${marker}`, testSlots: "1" });
      mkdirSync(join(slots, "slot-1"));
      writeFileSync(join(slots, "slot-1", "pid"), String(process.pid));
      const r = fc("static", { FACTORY_AGENT_TEST_WAIT_SEC: "0" });
      expect(r.code, r.out).toBe(3);
      expect(r.out).toContain("not run — no test slot came free");
      expect(existsSync(marker)).toBe(false);
      const none = fc("static", { FACTORY_TEST_SLOTS_DIR: join(tmp, "no-such-folder") });
      expect(none.code).toBe(3);
      expect(none.out).toContain("not run");
      expect(existsSync(marker)).toBe(false);
    });
  });

  describe("budget", () => {
    const over = "OVER  tests/slow.test.ts  30 s (budget 20 s)";
    it("gives the OVER line of test_budget_1 at budget 20 and none at 60, and writes nothing into the run folder", async () => {
      put("tests/slow.test.ts", "a\n");
      const mine = fc("budget");
      expect(mine.code, mine.out).toBe(1);
      expect(mine.out).toContain(over);
      expect(existsSync(join(runDir, "testing-note.md")) || existsSync(join(runDir, "test-budget"))).toBe(false);
      const gate = await alone("test_budget_1");
      expect(lines(gate.output, "OVER")).toEqual(lines(mine.out, "OVER"));
      rmSync(join(runDir, "test-budget"), { recursive: true, force: true });
      settings({ budgetSec: "60" });
      const ok = fc("budget");
      expect(ok.code, ok.out).toBe(0);
      expect(lines(ok.out, "OVER")).toEqual([]);
      expect(lines((await alone("test_budget_1", { test_file_budget_sec: "60" })).output, "OVER")).toEqual([]);
    });

    it("is not run (exit 3) when nothing could be measured, or there is no slots folder", () => {
      put("tests/slow.test.ts", "a\n");
      const r = fc("budget", { NOREPORT: "1" });
      expect(r.code, r.out).toBe(3);
      expect(r.out).toContain("not measured");
      const none = fc("budget", { FACTORY_TEST_SLOTS_DIR: join(tmp, "no-such-folder") });
      expect(none.code).toBe(3);
      expect(none.out).toContain("not run");
    });

    it("resolves the test command at the check, so a change after the list is seen", () => {
      put("tests/slow.test.ts", "a\n");
      settings({ testCmdSelector: "auto" });
      put(".claude-factory/config.yaml", "vars:\n  test_cmd: vitest run\n");
      expect(lines(fc("budget").out, "OVER")).toEqual([expect.stringContaining("tests/slow.test.ts")]);
      put(".claude-factory/config.yaml", "vars:\n  test_cmd: make test\n");
      const r = fc("budget");
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain("`make test` cannot run one test file alone");
    });

    it("keeps the real git handle out of the environment of the test run", () => {
      put("tests/slow.test.ts", "a\n");
      expect(fc("budget").code).toBe(1);
      const seen = readFileSync(join(fake, "env.log"), "utf8");
      expect(seen).toContain("FACTORY_TEST_SLOT_STRICT=1");
      expect(seen).not.toContain("FACTORY_GIT");
    });
  });

  describe("all and bad input", () => {
    it("runs every check and lets a failure beat a not-run", () => {
      put("tests/b.test.ts", DISABLED);
      const r = fc("all", { FACTORY_TEST_SLOTS_DIR: join(tmp, "no-such-folder") });
      expect(r.code, r.out).toBe(1);
      for (const part of ["--- guard ---", "--- static ---", "--- budget ---"]) expect(r.out).toContain(part);
    });

    it("calls a check not run (exit 3), never a crash, when the scratch folder cannot be used", () => {
      writeFileSync(join(runDir, "gate-checks"), "a file where the folder should be\n");
      put("src/a.ts", "export const a = 2;\n");
      for (const what of ["guard", "static", "budget"]) {
        const r = fc(what);
        expect(r.code, `${what}: ${r.out}${r.err}`).toBe(3);
        expect(r.out).toContain("not run");
        expect(r.err).not.toContain("Error");
      }
      const all = fc("all");
      expect(all.code).toBe(3);
      expect(all.out.match(/not run/g)).toHaveLength(3);
    });

    it("exits 2 and says why when the settings are missing or bad", () => {
      const run = (file: string) => fc("guard", { FACTORY_GATE_CHECKS_FILE: file });
      const missing = run(join(runDir, "nope.json"));
      expect(missing.code).toBe(2);
      expect(missing.err).toContain("does not exist");
      writeFileSync(join(runDir, "bad.json"), "{nope");
      expect(run(join(runDir, "bad.json")).code).toBe(2);
      writeFileSync(join(runDir, "num.json"), JSON.stringify({ testCmdSelector: 5 }));
      expect(run(join(runDir, "num.json")).err).toContain("not a string");
      expect(run("gate-checks.json").code).toBe(2);
      expect(fc("guard", { FACTORY_GATE_CHECKS_FILE: "" }).code).toBe(2);
    });
  });

  describe("helpers", () => {
    it("staticVerdict maps the exit codes as the static check of the test steps", () => {
      expect(staticVerdict(0, true, false)).toMatchObject({ line: "static checks passed", exit: 0 });
      expect(staticVerdict(1, true, false)).toMatchObject({ exit: 1, tail: 150 });
      expect(staticVerdict(126, true, false)).toMatchObject({ line: "static checks could not run (exit 126) — skipped", exit: 0 });
      expect(staticVerdict(127, true, false)).toMatchObject({ exit: 0 });
      expect(staticVerdict(75, false, false, 7)).toMatchObject({ exit: 3 });
      expect(staticVerdict(75, false, false, 7).line).toContain("within 7 s");
      expect(staticVerdict(75, true, false)).toMatchObject({ exit: 1 });
      expect(staticVerdict(126, true, true).exit).toBe(3);
      expect(staticVerdict(0, true, true).exit).toBe(0);
    });

    it("budgetVerdict fails on OVER without a reason, and never passes what was not measured", () => {
      expect(budgetVerdict("OVER  a  30 s (budget 20 s) — no test-budget: reason in the file", true)).toBe(1);
      expect(budgetVerdict("OVER  a  30 s (budget 20 s) — reason in the file: a server", true)).toBe(0);
      expect(budgetVerdict("a.test.ts  not measured: no new report names this file", true)).toBe(3);
      expect(budgetVerdict("time budget: not checked — the check stopped with an error (EIO)", true)).toBe(3);
      expect(budgetVerdict("ok    a  1 s", false)).toBe(3);
      expect(budgetVerdict("OVER  a  30 s (budget 20 s) — no test-budget: reason in the file\nb  not measured: x", true)).toBe(1);
      expect(budgetVerdict("time budget: not checked — no new or changed test files", true)).toBe(0);
    });

    it("resolveTest keeps a pinned command and finds one for an empty or auto selector, when it is asked", () => {
      expect(resolveTest("npm test", () => "x")).toBe("npm test");
      expect(resolveTest("auto", () => "npm test")).toBe("npm test");
      expect(resolveTest("", () => "go test ./...")).toBe("go test ./...");
      expect(resolveTest("auto", () => "")).toBe("");
    });

    it("aggregate: fail beats not-run beats pass", () => {
      expect(aggregate([0, 3, 1])).toBe(1);
      expect(aggregate([0, 3, 0])).toBe(3);
      expect(aggregate([0, 0])).toBe(0);
    });

    it("resolveStatic picks the command as the test steps do", () => {
      expect(resolveStatic("npm run lint", () => "x")).toEqual({ cmd: "npm run lint", note: "" });
      expect(resolveStatic("none", () => "x").cmd).toBe("");
      expect(resolveStatic("auto", () => "npm run lint").cmd).toBe("npm run lint");
      expect(resolveStatic("auto", () => "").note).toContain("none found");
    });

    it("realGit skips the read-only wrapper folder of the run", () => {
      const run = join(tmp, "rg-run");
      const wrapper = join(run, "image-bin", "s-1");
      const real = join(tmp, "rg-real");
      for (const d of [wrapper, real]) {
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, "git"), "#!/bin/sh\n", { mode: 0o755 });
      }
      expect(realGit([wrapper, real].join(delimiter), run)).toBe(join(real, "git"));
      expect(realGit(wrapper, run)).toBeUndefined();
    });

    it("readSettings reads only a small regular file of strings", () => {
      expect(readSettings(settingsFile).testCmdSelector).toBe("vitest run");
      writeFileSync(join(runDir, "big.json"), JSON.stringify({ testCmdSelector: "x".repeat(70_000) }));
      expect(() => readSettings(join(runDir, "big.json"))).toThrow("larger than");
      expect(() => readSettings(runDir)).toThrow("not a regular file");
    });
  });

  describe("the generated flows", () => {
    const prompts = (f: ReturnType<typeof load>) => new Map(f.steps.flatMap((s) => (s.type === "claude" ? [[s.id, s.prompt] as const] : [])));
    it("lists the checks before implement and again in every fix prompt that follows a gate", () => {
      const ids = new Map(flow.steps.map((s) => [s.id, s.on_success] as const));
      expect(ids.get("claim_areas")).toBe("gate_checks");
      expect(ids.get("gate_checks")).toBe("implement");
      const p = prompts(flow);
      for (const id of ["implement", "fix_guard", "fix_tests_3", "fix_findings", "fix_chain", "address_reliability", "fix_fixed_tests"]) {
        expect(p.get(id), id).toContain("{{steps.gate_checks.output}}");
      }
      expect(p.get("fix_findings")).toContain("A failed static check");
      expect(flow.defaults.allowed_tools).toContain("Bash(factory-check *)");
    });

    it("leaves issue-code-daily without the list and runs one guard script in every flow", () => {
      const daily = load("issue-code-daily");
      for (const [, prompt] of prompts(daily)) expect(prompt).not.toContain("gate_checks");
      expect(daily.steps.some((s) => s.id === "gate_checks")).toBe(false);
      for (const f of [flow, daily]) {
        for (const id of ["guard", "final_guard"]) {
          const s = f.steps.find((x) => x.id === id);
          expect(s?.type === "shell" ? s.run : "", id).toContain('sh "$FACTORY_TOOLS/change-guard.sh"');
        }
      }
    });

    it("has the factory-check wrapper in tools/agent-bin", () => {
      expect(readdirSync(AGENT_BIN)).toContain("factory-check");
      expect(readFileSync(FACTORY_CHECK, "utf8")).toContain("gate-checks.mjs");
    });
  });
});

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error a script without types
import { MAC_TESTS, filesHere, inSlot, junitReport, main } from "../scripts/github-tests.mjs";

const ROOT = "/work/repo";
const report = (file: string, status = "passed") => ({
  startTime: 1, numTotalTests: 1, success: status === "passed",
  testResults: [{ name: `/runner/repo/tests/${file}`, status, assertionResults: [{ status, ancestorTitles: ["a"], title: "b", failureMessages: status === "failed" ? ["boom"] : [] }] }],
});

/** A fake git, gh, npm and npx: records every call and answers from `o`. */
function fake(o: { dirty?: string; workflow?: string; push?: number; conclusion?: string; reports?: object[]; status?: string; local?: number; lose?: { call: string; times: number } } = {}) {
  const calls: string[] = [];
  let lost = 0;
  const run = vi.fn((command: string, args: string[]) => {
    calls.push(`${command} ${args.join(" ")}`);
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    if (o.lose && calls.at(-1)!.startsWith(o.lose.call) && lost++ < o.lose.times) return { status: 1, stdout: "", stderr: "connection reset" };
    if (command === "npm" || command === "npx") return { status: o.local ?? 0, stdout: "", stderr: "" };
    if (command === "git") {
      if (args[0] === "status") return ok(o.dirty);
      if (args[0] === "diff") return ok(o.workflow);
      if (args[0] === "rev-parse") return ok("abcdef0123456789");
      return args.includes("--delete") ? ok() : { status: o.push ?? 0, stdout: "", stderr: "refused" };
    }
    if (args[1] === "list") return ok(JSON.stringify([{ databaseId: 7, headSha: "abcdef0123456789", workflowName: "Tests", status: o.status ?? "completed", conclusion: o.conclusion ?? "success" }]));
    const dir = args[args.indexOf("--dir") + 1]!;
    (o.reports ?? [report("x.test.ts"), report("y.test.ts")]).forEach((r, i) => {
      mkdirSync(join(dir, `report-${i}`));
      writeFileSync(join(dir, `report-${i}`, "test-report.json"), JSON.stringify(r));
    });
    return ok();
  });
  let time = 0;
  const go = (env: Record<string, string> = {}, platform = "darwin", root = ROOT, makeDir?: () => string) =>
    main({ run, env, root, makeDir, platform, parts: 2, now: () => time, sleep: async (ms: number) => void (time += ms) });
  const here = () => calls.filter((c) => c.startsWith("np"));
  const localEnv = () => (run.mock.calls.find((c) => c[0] === "npx") as unknown as [string, string[], { env: Record<string, string> }])[2].env;
  return { go, calls, here, localEnv };
}

describe("scripts/github-tests.mjs", () => {
  it("sends the commit, removes the branch and runs only the macOS tests here", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake();
    const dir = mkdtempSync(join(tmpdir(), "gh-report-"));
    expect(await f.go({ FACTORY_TEST_REPORT_DIR: dir })).toBe(0);
    expect(f.calls).toContain("git push --quiet origin abcdef0123456789:refs/heads/ci/abcdef012345-0");
    expect(f.calls).toContain("git push --quiet origin --delete ci/abcdef012345-0");
    expect(f.here()).toEqual([`npx vitest run ${MAC_TESTS.join(" ")}`]);
    // The local run writes its report to a folder of its own, which is gone afterwards.
    const scratch = f.localEnv().FACTORY_TEST_REPORT_DIR;
    expect(scratch).toBeDefined();
    expect(scratch).not.toBe(dir);
    expect(existsSync(scratch!)).toBe(false);
    const written = JSON.parse(readFileSync(join(dir, "test-report.json"), "utf8"));
    expect(written.numTotalTests).toBe(2);
    expect(written.testResults[0].name).toBe(`${ROOT}/tests/x.test.ts`);
  });

  it("runs a failing file again here, and this computer's result counts", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const reports = [report("x.test.ts", "failed"), report("y.test.ts")];
    const passes = fake({ conclusion: "failure", reports });
    expect(await passes.go()).toBe(0);
    expect(passes.here()[0]).toContain("npx vitest run tests/x.test.ts ");
    expect(await fake({ conclusion: "failure", reports, local: 1 }).go()).toBe(1);
    expect(await fake({ conclusion: "failure", reports }).go({}, "linux")).toBe(1);
  });

  it("names the tests as vitest's JUnit reporter does", () => {
    const base = { startTime: 1, numTotalTests: 3, numPassedTests: 1, numFailedTests: 1, numPendingTests: 1, success: false };
    const xml: string = junitReport({
      ...base,
      testResults: [
        { name: `${ROOT}/tests/x.test.ts`, status: "failed", assertionResults: [
          { status: "failed", ancestorTitles: ["a"], title: "b", failureMessages: ["boom <&>\u0007"] },
          { status: "passed", ancestorTitles: [], title: "ok", failureMessages: [] },
          { status: "pending", ancestorTitles: [], title: "later", failureMessages: [] },
        ] },
        { name: `${ROOT}/tests/z.test.ts`, status: "failed", message: "cannot load", assertionResults: [] },
        { name: `${ROOT}/tests/y.test.ts`, status: "failed", assertionResults: [] },
      ],
    }, ROOT, ["tests/y.test.ts"]);
    expect(xml).toContain('classname="tests/x.test.ts" name="a &gt; b"');
    expect(xml).toContain('<failure message="boom &lt;&amp;&gt;"');
    expect(xml).not.toContain("\u0007");
    expect(xml).toContain('name="later" time="0"><skipped/>');
    expect(xml).toContain('<testsuite name="tests/x.test.ts" tests="3" failures="1" errors="0" skipped="1"');
    expect(xml).toContain('classname="tests/z.test.ts" name="tests/z.test.ts"');
    expect(xml).not.toContain("tests/y.test.ts");
  });

  it("lists the files that run again here", () => {
    const failed = [{ file: "tests/x.test.ts" }, { file: "tests/x.test.ts" }];
    expect(filesHere(failed, "linux")).toEqual([]);
    expect(filesHere(failed, "darwin")).toEqual(["tests/x.test.ts", ...MAC_TESTS]);
    expect(filesHere(Array.from({ length: 11 }, (_v, i) => ({ file: `tests/f${i}.test.ts` })), "darwin")).toEqual([]);
  });

  it.each([["linux", true], ["darwin", false]])("writes GitHub's failures as a JUnit file on %s; files that run again here are left out", async (platform, listed) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const root = mkdtempSync(join(tmpdir(), "gh-root-"));
    const dir = mkdtempSync(join(tmpdir(), "gh-report-"));
    const f = fake({ conclusion: "failure", reports: [report("x.test.ts", "failed"), report("y.test.ts")] });
    await f.go({ FACTORY_TEST_REPORT_DIR: dir }, platform, root);
    const file = join(root, ".test-reports", "junit-github.xml");
    const text = readFileSync(file, "utf8");
    expect(text.includes('classname="tests/x.test.ts"')).toBe(listed);
    expect(text).toContain('classname="tests/y.test.ts"');
    if (listed) expect(text).toContain("<failure");
    expect(readdirSync(join(root, ".test-reports"))).toEqual(["junit-github.xml"]);
  });

  it("runs the tests here without a report folder when it cannot be made", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "gh-report-"));
    const f = fake();
    const makeDir = () => { throw new Error("disk full"); };
    expect(await f.go({ FACTORY_TEST_REPORT_DIR: dir }, "darwin", ROOT, makeDir)).toBe(0);
    expect(f.here()).toEqual([`npx vitest run ${MAC_TESTS.join(" ")}`]);
    expect(f.localEnv()).not.toHaveProperty("FACTORY_TEST_REPORT_DIR");
  });

  it.each([
    ["uncommitted changes", { dirty: " M src/a.ts" }],
    ["a changed workflow", { workflow: ".github/workflows/tests.yml" }],
    ["a refused push", { push: 1 }],
    ["a run that never ends", { status: "in_progress" }],
    ["a failed run without a failing test", { conclusion: "failure" }],
    ["a part without a report", { reports: [report("x.test.ts")] }],
  ])("runs all the tests here after %s", async (_name, o) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake(o);
    expect(await f.go()).toBe(0);
    expect(f.here()).toEqual(["npm test"]);
  });

  it.each(["git push --quiet origin abc", "gh run list", "gh run download"])("tries `%s` again after a lost connection", async (call) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake({ lose: { call, times: 3 } });
    expect(await f.go()).toBe(0);
    expect(f.here()).toEqual([`npx vitest run ${MAC_TESTS.join(" ")}`]);
  });

  it.each(["gh run list", "gh run download"])("gives up on `%s` when it keeps failing, and removes the branch", async (call) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake({ lose: { call, times: 100 } });
    await f.go();
    expect(f.here()).toEqual(["npm test"]);
    expect(f.calls).toContain("git push --quiet origin --delete ci/abcdef012345-0");
  });

  it("sends nothing when it is turned off", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fake();
    await f.go({ GITHUB_TESTS: "off" });
    expect(f.calls).toEqual(["npm test"]);
  });

  it.each([
    ["passed", "darwin", 0, [`npx vitest run ${MAC_TESTS.join(" ")}`]],
    ["passed", "linux", 0, []],
    ["failed", "darwin", 1, []],
    ["none", "darwin", 0, ["npm test"]],
    ["another commit", "darwin", 0, ["npm test"]],
    ["no file", "darwin", 0, ["npm test"]],
  ])("takes a handed-over answer (%s, %s) without a push", async (status, platform, code, here) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const file = join(mkdtempSync(join(tmpdir(), "gh-given-")), "github-tests.json");
    const sha = status === "another commit" ? "0000" : "abcdef0123456789";
    if (status !== "no file") writeFileSync(file, JSON.stringify({ sha, status: status === "another commit" ? "passed" : status, report: "FAIL the report" }));
    const f = fake();
    expect(await f.go({ GITHUB_TESTS_RESULT: file }, platform)).toBe(code);
    expect(f.here()).toEqual(here);
    expect(f.calls.filter((c) => c.startsWith("git push") || c.startsWith("gh "))).toEqual([]);
    expect(log.mock.calls.flat().includes("FAIL the report")).toBe(status === "failed");
    if (here.length && here[0]!.startsWith("npx")) expect(f.localEnv()).not.toHaveProperty("GITHUB_TESTS_RESULT");
  });

  it("prints the whole handed-over report of a failed answer", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const file = join(mkdtempSync(join(tmpdir(), "gh-given-")), "github-tests.json");
    writeFileSync(file, JSON.stringify({ sha: "abcdef0123456789", status: "failed", report: Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n") }));
    expect(await fake().go({ GITHUB_TESTS_RESULT: file }, "linux")).toBe(1);
    expect(String(log.mock.calls.flat().at(-1)).endsWith("line 300")).toBe(true);
  });

  it("takes a test slot for the tests here only when the flow took none", () => {
    const data = mkdtempSync(join(tmpdir(), "gh-data-"));
    const runDir = join(data, "runs", "r1");
    mkdirSync(join(data, "test-slots"));
    const env = { FACTORY_TOOLS: "/tools", FACTORY_TEST_REPORT_DIR: runDir, FACTORY_VAR_TEST_SLOTS: "0", FACTORY_TEST_SLOT_STARTED_FILE: "s", FACTORY_TEST_SLOT_WAIT_DIR: "w" };
    const c = inSlot("npm", ["test"], env);
    expect(c.args).toEqual(["/tools/test-slot", join(data, "test-slots"), "npm", "test"]);
    // The wait stays on record, so it counts neither as silence nor against the step's time limit.
    expect(c.env).toMatchObject({ FACTORY_VAR_TEST_SLOTS: "2", FACTORY_TEST_SLOT_WAIT_DIR: "w" });
    expect(c.env).not.toHaveProperty("FACTORY_TEST_SLOT_STARTED_FILE");
    // A second slot inside a held one could leave two runs waiting for each other.
    expect(inSlot("npm", ["test"], { ...env, FACTORY_VAR_TEST_SLOTS: "2" }).command).toBe("npm");
    expect(inSlot("npm", ["test"], {}).command).toBe("npm");
  });

  // keychain-real.test.ts is not part of `npm test` (the large lane).
  it("lists every test file that skips tests on Linux", () => {
    const skips = /(?:skipIf|runIf)\((?:!basic|process\.platform (?:!== "darwin"|=== "linux"))/;
    const found = readdirSync("tests").filter((n) => n.endsWith(".test.ts") && !["github-tests.test.ts", "keychain-real.test.ts"].includes(n) && skips.test(readFileSync(join("tests", n), "utf8")));
    expect(MAC_TESTS).toEqual(found.sort().map((n) => `tests/${n}`));
  });
});

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { OSV_MISSING_LINE } from "../src/deps/new-check.js";
import { OSV_ARGS } from "../src/deps/osv.js";

// test-budget: about 17-20 s on a quiet machine. Each case starts the real tool (node, git) as a process, because the tool is the unit under test; the repositories are copied, not rebuilt.
// The dependency check of the test steps: tools/deps-new.mjs in a git repository with a fake osv-scanner
// (tests/fixtures/fake-osv-scanner.mjs), and the run_tests step that calls it. Two base repositories are made once for the
// file; each case copies one. Decisions that need no process are in tests/deps-new.test.ts.

const TOOL = resolve("tools/deps-new.mjs");
const FAKE = resolve("tests/fixtures/fake-osv-scanner.mjs");
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const VULN = { vulnerabilities: [{ id: "GHSA-test" }] };
const SMALL_CAP = "1000"; // FACTORY_DEPS_MANIFEST_MAX_BYTES: the size limit of the too-large case

const bases = { develop: "", none: "" };
const baseDirs: string[] = [];
const made: string[] = [];

function baseRepo(develop: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "deps-base-"));
  baseDirs.push(dir);
  const work = join(dir, "work");
  mkdirSync(work);
  const git = (...a: string[]): void => {
    const r = spawnSync("git", a, { cwd: work, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${a[0]} failed in the test base`);
  };
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  };
  put("package.json", '{"name":"x"}\n');
  put("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": {} } }));
  put("go.mod", "module example.invalid/m\n\ngo 1.21\n");
  git("init", "-q", "-b", develop ? "develop" : "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@t");
  git("add", ".");
  git("commit", "-qm", "start");
  if (develop) git("update-ref", "refs/remotes/origin/develop", "HEAD");
  return work;
}

beforeAll(() => {
  bases.develop = baseRepo(true);
  bases.none = baseRepo(false);
});

afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

afterAll(() => {
  for (const d of baseDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Call { args: string[]; leaked: string[] }

function repo(develop = true) {
  const root = mkdtempSync(join(tmpdir(), "deps-new-"));
  made.push(root);
  const work = join(root, "work");
  cpSync(develop ? bases.develop : bases.none, work, { recursive: true });
  const real = realpathSync(work);
  const bin = join(root, "bin");
  const runDir = join(root, "run");
  const home = join(root, "home");
  const log = join(root, "osv.log");
  const wrapper = join(root, "osv-scanner");
  for (const d of [bin, runDir, home]) mkdirSync(d);
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
  const put = (path: string, text: string | Buffer): void => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  };
  const env = (extra: Record<string, string>): NodeJS.ProcessEnv => {
    const base: NodeJS.ProcessEnv = {};
    // NODE_OPTIONS too: the preload of a Foundry test step (tools/test-activity/env.sh) is not there when a step
    // runs the tool, and Node would read the checkout's package.json for it (an invalid one stops Node at start)
    for (const [k, v] of Object.entries(process.env)) if (k !== "NODE_OPTIONS" && !/^(?:FACTORY_|SCF_|FAKE_OSV)/.test(k)) base[k] = v;
    // a private home folder: the tool's redaction finds no stored credentials and never reads the real ones
    return { ...base, FACTORY_HOME: home, FACTORY_OSV_BIN: wrapper, FAKE_OSV_LOG: log, ...extra };
  };
  const tool = (extra: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [TOOL, "check", runDir], { cwd: work, env: env(extra), encoding: "utf8", timeout: 60_000 });
    return { code: r.status, out: String(r.stdout), err: String(r.stderr) };
  };
  const calls = (): Call[] =>
    existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Call) : [];
  /** The report of the fake: one package, with its source file in this checkout. */
  const report = (source: string, name: string, version: string, ecosystem: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ results: [{ source: { path: join(real, source) }, packages: [{ package: { name, version, ecosystem }, ...extra }] }] });
  const addLodash = (): void =>
    put("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/lodash": { version: "4.17.20" } } }));
  return { root, work, bin, runDir, put, tool, calls, report, addLodash, wrapper, home };
}

describe("tools/deps-new.mjs", () => {
  it("a vulnerable new package gives exit 3; the scanner gets the trusted config and no answers of the agents", () => {
    const r = repo();
    r.addLodash();
    const t = r.tool({ FAKE_OSV_OUT: r.report("package-lock.json", "lodash", "4.17.20", "npm", VULN), FACTORY_OUT_IMPLEMENT: "answer", SCF_OUT_IMPLEMENT: "answer" });
    expect(t.code, t.out + t.err).toBe(3);
    expect(t.out).toContain("npm:lodash 4.17.20 (package-lock.json): known vulnerability GHSA-test");
    const calls = r.calls();
    expect(calls.map((c) => c.args)).toEqual([
      ["--version"],
      ["--config", join(r.runDir, "osv-scanner.toml"), "--all-packages", ...OSV_ARGS],
    ]);
    expect(calls[1]!.leaked).toEqual([]);
  });

  it("a clean new package passes and says so; with licence rules the scanner gets --licenses first", () => {
    const clean = repo();
    clean.addLodash();
    const ok = clean.tool({ FAKE_OSV_OUT: clean.report("package-lock.json", "lodash", "4.17.20", "npm") });
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toContain("dependency check: passed — 1 new dependencies checked (0 kept)");

    const refused = repo();
    refused.addLodash();
    const out = refused.report("package-lock.json", "lodash", "4.17.20", "npm", { licenses: ["GPL-3.0-only"] });
    const t = refused.tool({ FAKE_OSV_OUT: out, FACTORY_VAR_DEPS_LICENCES_REFUSED: "GPL-3.0-only" });
    expect(t.code, t.out).toBe(3);
    expect(t.out).toContain("licence GPL-3.0-only is refused");
    expect(refused.calls()[1]!.args).toEqual(["--config", join(refused.runDir, "osv-scanner.toml"), "--licenses", "--all-packages", ...OSV_ARGS]);
  });

  it("a failed licence run, a run without licence data, and a scanner that fails or does not finish all give exit 3 that DEPENDENCY_KEPT cannot clear", () => {
    const kept = "DEPENDENCY_KEPT: npm:lodash 4.17.20 — needed";
    const licFail = repo();
    licFail.addLodash();
    const lf = licFail.tool({ FAKE_OSV_LICENCE_FAIL: "1", FACTORY_VAR_DEPS_LICENCES_ALLOWED: "MIT", FACTORY_OUT_FIX_TESTS: kept });
    expect(lf.code).toBe(3);
    expect(lf.out).toContain("exit code 2");
    expect(licFail.calls()).toHaveLength(2); // the probe and one licence run: no second run

    const noLicence = repo();
    noLicence.addLodash();
    const nl = noLicence.tool({ FAKE_OSV_OUT: noLicence.report("package-lock.json", "lodash", "4.17.20", "npm"), FACTORY_VAR_DEPS_LICENCES_ALLOWED: "MIT" });
    expect(nl.code).toBe(3);
    expect(nl.out).toContain("no licence data for any package");

    const exit2 = repo();
    exit2.addLodash();
    const e2 = exit2.tool({ FAKE_OSV_EXIT: "2", FACTORY_OUT_FIX_TESTS: kept });
    expect(e2.code).toBe(3);
    expect(e2.out).toContain("exit code 2");

    const badJson = repo();
    badJson.addLodash();
    expect(badJson.tool({ FAKE_OSV_OUT: "this is not json", FACTORY_OUT_FIX_TESTS: kept }).code).toBe(3);

    const slow = repo();
    slow.addLodash();
    const s = slow.tool({ FAKE_OSV_SLEEP: "5000", FACTORY_DEPS_OSV_TIMEOUT_MS: "400", FACTORY_OUT_FIX_TESTS: kept });
    expect(s.code).toBe(3);
    expect(s.out).toContain("did not finish");
  });

  it("an added package missing from the report, and an untracked vulnerable requirements.txt, give exit 3", () => {
    const missing = repo();
    missing.addLodash();
    const m = missing.tool({ FAKE_OSV_OUT: missing.report("package-lock.json", "other", "1.0.0", "npm") });
    expect(m.code).toBe(3);
    expect(m.out).toContain("was not checked");

    const untracked = repo();
    untracked.put("requirements.txt", "flask==1.0\n");
    const u = untracked.tool({ FAKE_OSV_OUT: untracked.report("requirements.txt", "Flask", "1.0", "PyPI", VULN) });
    expect(u.code, u.out).toBe(3);
    expect(u.out).toContain("pip:flask 1.0 (requirements.txt): known vulnerability GHSA-test");
  });

  it("a changed range with only a stale locked version, and a changed yarn.lock, give exit 3", () => {
    const stale = repo();
    stale.put("package.json", JSON.stringify({ name: "x", dependencies: { left: "^2" } }));
    const s = stale.tool({ FAKE_OSV_OUT: stale.report("package-lock.json", "left", "1.0.0", "npm") });
    expect(s.code, s.out).toBe(3);
    expect(s.out).toContain("satisfies ^2");

    const yarn = repo();
    yarn.put("yarn.lock", "# a new lock file\n");
    const y = yarn.tool();
    expect(y.code, y.out).toBe(3);
    expect(y.out).toContain("a yarn or pnpm lock file changed");
  });

  it("a Go replace to a remote module is an addition; a local replace is not and the scanner is not called for it", () => {
    const local = repo();
    local.put("go.mod", "module example.invalid/m\n\ngo 1.21\n\nreplace example.invalid/a => ../a\n");
    const l = local.tool();
    expect(l.code, l.out).toBe(0);
    expect(l.out).toContain("no new dependencies");
    expect(local.calls().map((c) => c.args[0])).toEqual(["--version"]);

    const remote = repo();
    remote.put("go.mod", "module example.invalid/m\n\ngo 1.21\n\nreplace example.invalid/a => example.invalid/fork v1.0.0\n");
    const t = remote.tool({ FAKE_OSV_OUT: remote.report("go.mod", "example.invalid/fork", "1.0.0", "Go", VULN) });
    expect(t.code, t.out).toBe(3);
    expect(t.out).toContain("go:example.invalid/fork 1.0.0 (go.mod)");
  });

  it("a manifest over the size limit, a symbolic link and too many manifests each give exit 3 with the scanner present", () => {
    const big = repo();
    big.put("package.json", "x".repeat(2000));
    const b = big.tool({ FACTORY_DEPS_MANIFEST_MAX_BYTES: SMALL_CAP });
    expect(b.code, b.out + b.err).toBe(3);
    expect(b.out).toContain("it is too large");

    const link = repo();
    link.put("elsewhere.txt", "flask==1.0\n");
    symlinkSync(join(link.work, "elsewhere.txt"), join(link.work, "requirements.txt"));
    const s = link.tool();
    expect(s.code, s.out + s.err).toBe(3);
    expect(s.out).toContain("symbolic link");

    const many = repo();
    for (let i = 0; i < 65; i++) many.put(`m${i}/requirements.txt`, "# nothing\n");
    const n = many.tool();
    expect(n.code, n.out + n.err).toBe(3);
    expect(n.out).toContain("more than 64");
  });

  it("a cut-off git output gives exit 3, and no develop branch gives exit 3 (a block, not the skip)", () => {
    const cut = repo();
    for (let i = 0; i < 10; i++) cut.put(`some/longer/folder/name/requirements-${i}.txt`, "flask==1.0\n");
    const c = cut.tool({ FACTORY_DEPS_GIT_MAX_BYTES: "150" });
    expect(c.code, c.out).toBe(3);
    expect(c.out).toContain("cannot be found");

    const none = repo(false);
    none.put("requirements.txt", "flask==1.0\n");
    const n = none.tool();
    expect(n.code).toBe(3);
    expect(n.out).toContain("cannot be found");
  });

  it("a missing scanner prints exactly one line and exits 0, whatever else is wrong", () => {
    const missing = { FACTORY_OSV_BIN: join(tmpdir(), "no-such-folder-for-osv", "osv-scanner") };
    const a = repo();
    a.addLodash();
    const ta = a.tool(missing);
    expect([ta.code, ta.out], ta.err).toEqual([0, `${OSV_MISSING_LINE}\n`]);

    const none = repo(false);
    none.put("requirements.txt", "flask==1.0\n");
    const tn = none.tool(missing);
    expect([tn.code, tn.out], tn.err).toEqual([0, `${OSV_MISSING_LINE}\n`]);

    const big = repo();
    big.put("package.json", "x".repeat(2000));
    const tb = big.tool({ ...missing, FACTORY_DEPS_MANIFEST_MAX_BYTES: SMALL_CAP });
    expect([tb.code, tb.out], tb.err).toEqual([0, `${OSV_MISSING_LINE}\n`]);
  });

  it("the Node preload of a Foundry test step does not reach the tool: a manifest that is not JSON still gives exit 3", () => {
    const saved = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--require "${resolve("tools/test-activity/preload.cjs")}"`;
    try {
      const big = repo();
      big.put("package.json", "x".repeat(2000));
      const b = big.tool({ FACTORY_DEPS_MANIFEST_MAX_BYTES: SMALL_CAP });
      expect(b.code, b.out + b.err).toBe(3);
      expect(b.out).toContain("it is too large");
    } finally {
      if (saved === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = saved;
    }
  });

  it("a DEPENDENCY_KEPT line clears a finding of its own ecosystem, and the reason is kept for the next loop", () => {
    const r = repo();
    r.addLodash();
    const out = r.report("package-lock.json", "lodash", "4.17.20", "npm", VULN);
    const wrongEcosystem = r.tool({ FAKE_OSV_OUT: out, FACTORY_OUT_FIX_TESTS: "DEPENDENCY_KEPT: pip:lodash 4.17.20 — wrong ecosystem" });
    expect(wrongEcosystem.code).toBe(3);
    const first = r.tool({ FAKE_OSV_OUT: out, FACTORY_OUT_FIX_TESTS: "ok\nDEPENDENCY_KEPT: npm:lodash 4.17.20 — pinned by the client" });
    expect(first.code, first.out).toBe(0);
    expect(first.out).toContain("kept: npm:lodash 4.17.20");
    expect(first.out).toContain("pinned by the client");
    expect(JSON.parse(readFileSync(join(r.runDir, "deps-new.json"), "utf8")).last.blocked).toBe(false);
    const second = r.tool({ FAKE_OSV_OUT: out });
    expect(second.code, second.out).toBe(0);
  });

  it("a kept reason that cannot be saved is reported, and the verdict still stands", () => {
    const r = repo();
    r.addLodash();
    // renaming a file over a non-empty folder fails; the folder stays as it was
    mkdirSync(join(r.runDir, "deps-new.json", "x"), { recursive: true });
    const t = r.tool({
      FAKE_OSV_OUT: r.report("package-lock.json", "lodash", "4.17.20", "npm", VULN),
      FACTORY_OUT_FIX_TESTS: "DEPENDENCY_KEPT: npm:lodash 4.17.20 — pinned by the client",
    });
    expect(t.code, t.out + t.err).toBe(0);
    const lines = t.out.split("\n").filter((l) => l.trim() !== "");
    expect(lines[lines.length - 1]).toMatch(/^dependency check: passed/);
    expect(lines[lines.length - 2]).toMatch(/^Could not save the kept reasons in deps-new\.json \([A-Z][A-Z0-9_]*\): .*DEPENDENCY_KEPT lines/);
    expect(existsSync(join(r.runDir, "deps-new.json.tmp"))).toBe(false);
    expect(existsSync(join(r.runDir, "deps-new.json", "x"))).toBe(true);
    expect(t.out).not.toContain(r.runDir);
  });

  it("no manifest change prints nothing and does not call the scanner", () => {
    const r = repo();
    r.put("src/a.ts", "x\n");
    const t = r.tool();
    expect([t.code, t.out]).toEqual([0, ""]);
    expect(r.calls()).toEqual([]);
  });
});

describe("the run_tests step", () => {
  function project() {
    const r = repo();
    const testsLog = join(r.root, "tests.log");
    writeFileSync(join(r.bin, "faketest"), `#!/bin/sh\necho ran >> "${testsLog}"\n`, { mode: 0o755 });
    const run = async (vars: Record<string, string> = {}, env: Record<string, string> = {}) => {
      rmSync(testsLog, { force: true });
      const res = await runShellStepAlone({
        flow, stepId: "run_tests", workspace: r.work, runDir: r.runDir, runId: "r1", fakeTools: r.bin,
        vars: { test_cmd: "faketest", quick_test_cmd: "off", static_check_cmd: "", test_slots: "0", develop_branch: "develop", ...vars },
        env,
      });
      return { status: res.exitCode, out: res.output, ran: existsSync(testsLog) };
    };
    return { ...r, run };
  }

  it("a vulnerable package fails the step before the tests run", async () => {
    const p = project();
    p.addLodash();
    const r = await p.run({}, { FACTORY_OSV_BIN: p.wrapper, FAKE_OSV_OUT: p.report("package-lock.json", "lodash", "4.17.20", "npm", VULN) });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("dependency check FAILED — the tests of this loop did not run");
    expect(r.ran).toBe(false);
  });

  it("a tool that cannot write its own files fails the step before the tests run", async () => {
    const p = project();
    p.addLodash();
    mkdirSync(join(p.runDir, "osv-scanner.toml.tmp")); // the tool cannot write its configuration
    const r = await p.run({}, { FACTORY_OSV_BIN: p.wrapper });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("dependency check could not run (exit 1)");
    expect(r.ran).toBe(false);
  });

  it("deps_check: no runs the tests with no dependency check text; without a scanner the one line is printed and the tests run", async () => {
    const off = project();
    off.addLodash();
    const o = await off.run({ deps_check: "no" }, { FACTORY_OSV_BIN: off.wrapper, FAKE_OSV_OUT: off.report("package-lock.json", "lodash", "4.17.20", "npm", VULN) });
    expect(o.status, o.out).toBe(0);
    expect(o.out).not.toContain("dependency check");
    expect(o.ran).toBe(true);

    const harness = project();
    harness.addLodash();
    const h = await harness.run();
    expect(h.status, h.out).toBe(0);
    expect(h.out).toContain(OSV_MISSING_LINE);
    expect(h.ran).toBe(true);
  });
});

describe("the flow text", () => {
  it("the fix steps of the test loops explain DEPENDENCY_KEPT; the merge fixers do not", () => {
    const prompt = (id: string) => String((flow.steps.find((s) => s.id === id) as { prompt?: string } | undefined)?.prompt ?? "");
    // fix_tests, fix_tests_1 and fix_tests_2 are not in this flow any more (#1755): fix_findings is the story's one fix step
    for (const id of ["fix_findings", "fix_tests_3", "fix_fixed_tests"]) expect(prompt(id), id).toContain("DEPENDENCY_KEPT:");
    for (const id of ["fix_tests", "fix_tests_1", "fix_tests_2"]) expect(flow.steps.some((s) => s.id === id), id).toBe(false);
    expect(prompt("fix_develop")).not.toContain("DEPENDENCY_KEPT:");
    expect(prompt("fix_back")).not.toContain("DEPENDENCY_KEPT:");
  });
});

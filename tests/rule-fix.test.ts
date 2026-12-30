import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import type { Flow, ShellStep } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { hasVersion, RULE_FIX_BUDGET_MS, runCommand, safeWrite, setVersion, staticCommand, versionBump } from "../tools/rule-fix.mjs";
import { flowPath } from "./helpers/fake-github.js";

// test-budget: about 6 s on a quiet machine; the step cases start a real git repository, node and a shell each (about 25 runs), so a loaded machine can take over 20 s.
// Fixes by fixed rules, without a model (#1757): the pure parts called directly, the step run alone with a fake `npm` (no pipeline,
// no agent, no network).
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const flow: Flow = parseFlow(readFileSync(flowPath("issue-gitflow"), "utf8"), flowPath("issue-gitflow"));
const gitEnv = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv } });
const tmp = () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "rule-fix-"));
  roots.push(dir);
  return dir;
};

type Finding = { id: string; sources: string[]; severity: string; text: string; blocking: boolean; file?: string };
const STATIC: Finding = { id: "T1", sources: ["static"], severity: "high", text: "static checks failed: exit 1", blocking: true };
const review = (id: string, text: string): Finding => ({ id, sources: ["review"], severity: "medium", text, blocking: false });

const LINT = [
  'import { readFileSync } from "node:fs";',
  'const a = readFileSync("src/a.js", "utf8");',
  'const bad = a.includes("  ") ? "double space" : a.includes("TODO") ? "todo" : "";',
  'if (bad) { console.log("NEXT: none"); console.log("lint: " + bad); process.exit(1); }',
].join("\n");
const FORMAT = (stage: boolean) => [
  'import { readFileSync, writeFileSync, appendFileSync } from "node:fs";',
  'import { execFileSync } from "node:child_process";',
  'writeFileSync("src/a.js", readFileSync("src/a.js", "utf8").replaceAll("  ", " "));',
  'appendFileSync("other.js", "// formatted\\n");',
  'writeFileSync("created.js", "made by the formatter\\n");',
  stage ? 'execFileSync("git", ["add", "other.js"]);' : "",
].join("\n");

/** A story: a git repository with one commit, a story change in src/a.js, a fake npm, and findings.json in a separate run folder. */
function story(opts: { formatter?: boolean; stage?: boolean; findings?: Finding[]; version?: string; a?: string; breakAt?: string; testCmd?: string; swap?: boolean; rewriteTo?: string; tamper?: string; nested?: boolean } = {}) {
  const root = tmp();
  const repo = join(root, "repo");
  const runDir = join(root, "run");
  const fake = join(root, "bin");
  for (const d of [repo, runDir, fake, join(repo, "src"), join(repo, "scripts"), join(repo, "node_modules")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(repo, "node_modules", "x"), "x\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  const scripts = opts.formatter === false ? {} : { format: "x" };
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "demo", version: opts.version ?? "1.2.0", scripts }, null, 2) + "\n");
  writeFileSync(join(repo, "lint.mjs"), LINT);
  // the fake test command: it fails only when the version is `breakAt` (a bump that breaks a test)
  // With `swap`, the failing run also replaces package.json by a link to a file outside the checkout (what a hostile test could do).
  const outside = join(root, "outside.txt");
  writeFileSync(outside, "keep\n");
  writeFileSync(join(repo, "run-tests.mjs"), [
    'import { readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";',
    `const bad = ${JSON.stringify(opts.breakAt ?? "")};`,
    'const v = JSON.parse(readFileSync("package.json", "utf8")).version;',
    `if (bad && v === bad && ${opts.swap === true}) { unlinkSync("package.json"); symlinkSync(${JSON.stringify(outside)}, "package.json"); }`,
    // With `tamper`, the failing run runs this code (JavaScript, in the checkout) before it exits: what a hostile or broken test could do.
    `if (bad && v === bad) {\n${opts.tamper ?? ""}\n}`,
    // With `rewriteTo`, a passing run still changes the version in the manifest (a check that edits what it checks).
    `if (${JSON.stringify(opts.rewriteTo ?? "")}) writeFileSync("package.json", readFileSync("package.json", "utf8").replace(v, ${JSON.stringify(opts.rewriteTo ?? "")}));`,
    "process.exit(bad && v === bad ? 1 : 0);",
  ].join("\n"));
  writeFileSync(join(repo, "scripts", "format.mjs"), FORMAT(opts.stage === true));
  writeFileSync(join(repo, "src", "a.js"), "const a = 1;\n");
  writeFileSync(join(repo, "other.js"), "const o = 1;\n");
  if (opts.nested === true) {
    mkdirSync(join(repo, "packages", "a"), { recursive: true });
    writeFileSync(join(repo, "packages", "a", "package.json"), JSON.stringify({ name: "a", version: "1.3.0" }, null, 2) + "\n");
  }
  writeFileSync(join(fake, "npm"), '#!/bin/sh\nexec node "scripts/$2.mjs"\n');
  chmodSync(join(fake, "npm"), 0o755);
  git(repo, "init", "-q", "-b", "develop");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "one");
  writeFileSync(join(repo, "src", "a.js"), opts.a ?? "const  a  =  1;\n"); // the story's own, unformatted change
  const findings = opts.findings ?? [STATIC];
  writeFileSync(join(runDir, "findings.json"), JSON.stringify({ version: 1, collect: { cause: "tests", findings } }, null, 2) + "\n");
  writeFileSync(join(runDir, "static-failed"), "exit 1\n");
  const run = async (env: Record<string, string> = {}) => {
    const r = await runShellStepAlone({ flow, stepId: "rule_fix", workspace: repo, runDir, runId: "r-1", vars: { static_check_cmd: "node lint.mjs", test_cmd: opts.testCmd ?? "node run-tests.mjs" }, fakeTools: fake, env });
    const step = flow.steps.find((s) => s.id === "rule_fix") as ShellStep & { on_success?: string };
    // the engine's rule (src/engine/runner.ts): the first route whose pattern matches the output, else on_success
    const route = step.routes?.find((rt) => new RegExp(rt.if, "m").test(r.output));
    const next = r.ok ? (route?.goto ?? step.on_success) : undefined;
    return { ...r, next };
  };
  const saved = () => JSON.parse(readFileSync(join(runDir, "findings.json"), "utf8")) as { collect: { findings: Finding[]; cause: string; fixedByRule?: Array<{ id: string }> } };
  return { repo, runDir, outside, run, saved, read: (p: string) => readFileSync(join(repo, p), "utf8") };
}

describe("versionBump", () => {
  it("accepts the fixed sentence shape, with or without a leading file and a final period", () => {
    expect(versionBump(review("C1", "[medium] package.json: bump the version to 1.3.0."))).toEqual({ file: "package.json", version: "1.3.0" });
    expect(versionBump(review("C1", "bump the version in packages/a/package.json to v2.0.0"))).toEqual({ file: "packages/a/package.json", version: "2.0.0" });
    expect(versionBump(review("C1", "Update the version of gradle.properties to 3.1.4"))).toEqual({ file: "gradle.properties", version: "3.1.4" });
  });

  it("reads gradle.properties from the text, although the collected finding has no file for an extension this long", () => {
    // the finding as collected: no file (the extension is longer than locate() accepts), the path is in the text
    const f = { id: "C1", sources: ["review"], severity: "medium", text: "[medium] gradle.properties: bump the version to 2.0.0", blocking: false };
    expect(versionBump(f)).toEqual({ file: "gradle.properties", version: "2.0.0" });
  });

  it.each([
    ["a clause after the version", "package.json: bump the version to 1.3.0 and fix the missing export"],
    ["a negation", "do not bump the version to 1.3.0 in package.json"],
    ["two files", "bump the version in package.json to 1.3.0 in Cargo.toml"],
    ["a short version", "bump the version in package.json to 1.3"],
    ["a dependency", "bump the zod version in package.json to 4.7.0"],
    ["a parent folder", "bump the version in ../package.json to 1.3.0"],
    ["an absolute path", "bump the version in /etc/package.json to 1.3.0"],
    ["another file", "bump the version in src/a.ts to 1.3.0"],
    ["a lead and a path that differ", "Cargo.toml: bump the version in package.json to 1.3.0"],
  ])("refuses %s", (_name, text) => {
    expect(versionBump(review("C1", text))).toHaveProperty("reason");
  });

  it("refuses a finding that has another source, and a text that is too long", () => {
    expect(versionBump({ ...review("C1", "bump the version in package.json to 1.3.0"), sources: ["review", "security"] })).toHaveProperty("reason");
    expect(versionBump(review("C1", `bump the version in package.json to 1.3.0 ${"x".repeat(300)}`))).toHaveProperty("reason");
  });
});

describe("setVersion and hasVersion", () => {
  const pkg = '{\n  "name": "a",\n  "version": "1.2.0",\n  "scripts": {}\n}\n';

  it("package.json: replaces the one field and keeps the formatting; refuses a second one or a lower version", () => {
    const r = setVersion("package.json", pkg, "1.3.0");
    expect(r.text).toBe(pkg.replace("1.2.0", "1.3.0"));
    expect(hasVersion("package.json", r.text ?? "", "1.3.0")).toBe(true);
    expect(hasVersion("package.json", r.text ?? "", "1.2.0")).toBe(false);
    expect(setVersion("package.json", pkg.replace('"scripts": {}', '"x": {"version": "1.2.0"}'), "1.3.0")).toHaveProperty("reason");
    expect(setVersion("package.json", pkg, "1.1.0")).toHaveProperty("reason");
    expect(setVersion("package.json", pkg, "1.2.0")).toHaveProperty("reason");
  });

  it("Cargo.toml: changes the version of [package] only; refuses an inherited version", () => {
    const toml = '[package]\nname = "a"\nversion = "0.4.1" # now\n\n[dependencies.foo]\nversion = "0.4.1"\n';
    const r = setVersion("Cargo.toml", toml, "0.5.0");
    expect(r.text).toBe(toml.replace('version = "0.4.1" # now', 'version = "0.5.0" # now'));
    expect(hasVersion("Cargo.toml", r.text ?? "", "0.5.0")).toBe(true);
    expect(setVersion("Cargo.toml", '[package]\nname = "a"\nversion.workspace = true\n', "0.5.0")).toHaveProperty("reason");
    expect(setVersion("Cargo.toml", '[dependencies.foo]\nversion = "0.4.1"\n', "0.5.0")).toHaveProperty("reason");
  });

  it("pyproject.toml: changes the version of [project] only; refuses a dynamic version", () => {
    const toml = '[project]\nname = "a"\nversion = "1.0.0"\n\n[tool.x]\nversion = "1.0.0"\n';
    expect(setVersion("pyproject.toml", toml, "1.0.1").text).toBe(toml.replace('[project]\nname = "a"\nversion = "1.0.0"', '[project]\nname = "a"\nversion = "1.0.1"'));
    expect(setVersion("pyproject.toml", '[project]\nname = "a"\ndynamic = ["version"]\n', "1.0.1")).toHaveProperty("reason");
  });

  it("gradle.properties: the one top-level version= line", () => {
    const r = setVersion("gradle.properties", "group=a\nversion=1.0.0\n", "1.1.0");
    expect(r.text).toBe("group=a\nversion=1.1.0\n");
    expect(setVersion("gradle.properties", "version=1.0.0\nversion=1.0.0\n", "1.1.0")).toHaveProperty("reason");
  });
});

describe("safeWrite", () => {
  const setup = () => {
    const root = tmp();
    const repo = join(root, "repo");
    const out = join(root, "out");
    mkdirSync(repo);
    mkdirSync(out);
    writeFileSync(join(out, "a.txt"), "keep\n");
    return { root, repo, out };
  };
  const file = (content: string) => ({ exists: true as const, content, mode: 0o644 });

  it("writes a new file, also in a folder that is made", () => {
    const { repo } = setup();
    safeWrite(repo, join(repo, "d", "a.txt"), file("one\n"));
    expect(readFileSync(join(repo, "d", "a.txt"), "utf8")).toBe("one\n");
  });

  it("replaces a link at the path by a plain file and leaves its target alone", () => {
    const { repo, out } = setup();
    symlinkSync(join(out, "a.txt"), join(repo, "a.txt"));
    safeWrite(repo, join(repo, "a.txt"), file("one\n"));
    expect(readFileSync(join(out, "a.txt"), "utf8")).toBe("keep\n");
    expect(lstatSync(join(repo, "a.txt")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\n");
  });

  it("refuses a folder that is a link: nothing is written or removed outside", () => {
    const { repo, out } = setup();
    symlinkSync(out, join(repo, "d"));
    expect(() => safeWrite(repo, join(repo, "d", "a.txt"), file("one\n"))).toThrow(/not a plain folder/);
    expect(() => safeWrite(repo, join(repo, "d", "a.txt"), { exists: false })).toThrow(/not a plain folder/);
    expect(readFileSync(join(out, "a.txt"), "utf8")).toBe("keep\n");
  });

  it("a folder swapped for a link between the check and the write: nothing is written outside", () => {
    const { repo, out } = setup();
    mkdirSync(join(repo, "d"));
    const swap = () => {
      rmSync(join(repo, "d"), { recursive: true });
      symlinkSync(out, join(repo, "d"));
    };
    expect(() => safeWrite(repo, join(repo, "d", "a.txt"), file("one\n"), swap)).toThrow(/not inside the checkout/);
    expect(readFileSync(join(out, "a.txt"), "utf8")).toBe("keep\n");
    // the same for a removal: the file outside stays
    mkdirSync(join(repo, "e"));
    const swapE = () => {
      rmSync(join(repo, "e"), { recursive: true });
      symlinkSync(out, join(repo, "e"));
    };
    expect(() => safeWrite(repo, join(repo, "e", "a.txt"), { exists: false }, swapE)).toThrow(/not inside the checkout/);
    expect(existsSync(join(out, "a.txt"))).toBe(true);
  });

  it("a write that fails leaves the original in place and no sibling file behind; a good write leaves none either", () => {
    const { repo } = setup();
    mkdirSync(join(repo, "a.txt"));
    writeFileSync(join(repo, "a.txt", "keep"), "x\n"); // a folder where the file should go: the rename fails
    expect(() => safeWrite(repo, join(repo, "a.txt"), file("one\n"))).toThrow();
    expect(readdirSync(repo)).toEqual(["a.txt"]);
    expect(readFileSync(join(repo, "a.txt", "keep"), "utf8")).toBe("x\n");
    writeFileSync(join(repo, "b.txt"), "old\n");
    safeWrite(repo, join(repo, "b.txt"), file("new\n"));
    expect(readdirSync(repo).sort((x, y) => x.localeCompare(y))).toEqual(["a.txt", "b.txt"]);
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("new\n");
  });

  it("refuses a path outside the checkout", () => {
    const { root, repo } = setup();
    expect(() => safeWrite(repo, join(root, "x.txt"), file("one\n"))).toThrow(/outside the checkout/);
    expect(existsSync(join(root, "x.txt"))).toBe(false);
  });
});

describe("staticCommand", () => {
  it("is empty when off, empty or switched off for the story, and asks detect-commands for auto", () => {
    const dir = tmp();
    const detect = (kind: string) => `detected ${kind}`;
    expect(staticCommand({ FACTORY_VAR_STATIC_CHECK_CMD: "off" }, dir, detect)).toBe("");
    expect(staticCommand({}, dir, detect)).toBe("");
    expect(staticCommand({ FACTORY_VAR_STATIC_CHECK_CMD: "auto" }, dir, detect)).toBe("detected check");
    expect(staticCommand({ FACTORY_VAR_STATIC_CHECK_CMD: "npm run lint" }, dir, detect)).toBe("npm run lint");
    writeFileSync(join(dir, "static-check-off"), "why\n");
    expect(staticCommand({ FACTORY_VAR_STATIC_CHECK_CMD: "npm run lint" }, dir, detect)).toBe("");
  });
});

describe("runCommand", () => {
  // A fake child and a fake clock: the timer is fired by the test, so nothing waits for real time.
  const fakeRun = (kills: Array<[number, string]>) => {
    const child = Object.assign(new EventEmitter(), { pid: 4242 });
    let fire: (() => void) | undefined;
    const deps = {
      spawn: () => child,
      setTimer: (fn: () => void) => {
        fire = fn;
        return 1;
      },
      clearTimer: () => undefined,
      kill: (pid: number, signal: string) => {
        kills.push([pid, signal]);
      },
    };
    const dir = tmp();
    const run = runCommand("sleep 9", { timeoutMs: 1000, env: {}, cwd: dir, logFile: join(dir, "out.log") }, deps);
    return { child, run, fireTimeout: () => fire?.() };
  };

  it("on a timeout, sends SIGKILL to the process group before it resolves, and reports the timeout", async () => {
    const kills: Array<[number, string]> = [];
    const { child, run, fireTimeout } = fakeRun(kills);
    fireTimeout();
    expect(kills).toEqual([[-4242, "SIGKILL"]]);
    child.emit("close", null, "SIGKILL");
    expect(await run).toEqual({ status: 124, timedOut: true });
  });

  it("a command that ends before the timeout is not reported as timed out, and its status is kept", async () => {
    const kills: Array<[number, string]> = [];
    const { child, run } = fakeRun(kills);
    child.emit("close", 0, null);
    expect(await run).toEqual({ status: 0, timedOut: false });
    expect(kills).toEqual([[-4242, "SIGKILL"]]); // the group is cleared on the way out, too
  });

  it("with a real shell: the exit status and the output go to the log", async () => {
    const dir = tmp();
    const r = await runCommand("echo hello; exit 3", { timeoutMs: 60000, env: { PATH: process.env.PATH ?? "" }, cwd: dir, logFile: join(dir, "out.log") });
    expect(r).toEqual({ status: 3, timedOut: false });
    expect(readFileSync(join(dir, "out.log"), "utf8")).toBe("hello\n");
  });

  it("a link planted at the log path is replaced, and the file it points to is not truncated", async () => {
    const dir = tmp();
    const target = join(dir, "target.txt");
    writeFileSync(target, "keep\n");
    symlinkSync(target, join(dir, "out.log"));
    const r = await runCommand("echo hello", { timeoutMs: 60000, env: { PATH: process.env.PATH ?? "" }, cwd: dir, logFile: join(dir, "out.log") });
    expect(r.status).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("keep\n");
    expect(lstatSync(join(dir, "out.log")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dir, "out.log"), "utf8")).toBe("hello\n");
  });

  it("with a real shell: a grandchild still running at the timeout is gone once the step has resolved", async () => {
    const dir = tmp();
    const pidFile = join(dir, "pid");
    // the timeout is the event: the promise resolves only after the group was killed
    const r = await runCommand(`sleep 30 & echo $! > "${pidFile}"; wait`, { timeoutMs: 2000, env: { PATH: process.env.PATH ?? "" }, cwd: dir, logFile: join(dir, "out.log") });
    expect(r.timedOut).toBe(true);
    const pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    expect(Number.isInteger(pid)).toBe(true);
    // Killed means: no such process, or a zombie that its new parent (a container's init) has not reaped yet. Wait for the event, not a fixed time.
    const gone = () => {
      try {
        process.kill(pid, 0);
      } catch {
        return true;
      }
      try {
        return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z");
      } catch {
        return true; // ps finds no such process
      }
    };
    for (let i = 0; i < 100 && !gone(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(gone()).toBe(true);
  });
});

describe("detect-commands format", () => {
  const detect = resolve("tools/detect-commands");
  const format = (files: Record<string, string>, exec: string[] = []) => {
    const dir = tmp();
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    for (const name of exec) chmodSync(join(dir, name), 0o755);
    return execFileSync("sh", [detect, "format"], { cwd: dir, encoding: "utf8" }).trim();
  };

  it("prints the formatter of each supported setup", () => {
    const pkg = JSON.stringify({ scripts: { format: "x" } });
    expect(format({ "package.json": pkg, "node_modules/x": "x" })).toBe("npm run format");
    expect(format({ "package.json": pkg })).toBe("npm install && npm run format");
    expect(format({ "package.json": '{"scripts":{"lint":"x"}}', "node_modules/x": "x" })).toBe("");
    expect(format({ "go.mod": "module a\n" })).toBe("gofmt -w .");
    expect(format({ "Cargo.toml": "[package]\n", "rustfmt.toml": "" })).toBe("cargo fmt");
    expect(format({ gradlew: "#!/bin/sh\n", "build.gradle": "plugins { id 'com.diffplug.spotless' }\n" }, ["gradlew"])).toBe("./gradlew spotlessApply");
    expect(format({ "pom.xml": "<plugin>spotless-maven-plugin</plugin>" })).toBe("mvn -q spotless:apply");
  });

  it("falls through to a Makefile target in a mixed project, and prints nothing when none is configured", () => {
    const make = "format:\n\techo ok\n";
    expect(format({ "Cargo.toml": "[package]\n", Makefile: make })).toBe("make format");
    expect(format({ gradlew: "#!/bin/sh\n", "build.gradle": "plugins {}\n", Makefile: make }, ["gradlew"])).toBe("make format");
    expect(format({ "pom.xml": "<project/>", Makefile: make })).toBe("make format");
    expect(format({ "Cargo.toml": "[package]\n" })).toBe("");
    expect(format({ "README.md": "x" })).toBe("");
  });

  it("uses a pinned format_cmd, and prints nothing when it is off", () => {
    const pkg = JSON.stringify({ scripts: { format: "x" } });
    expect(format({ "package.json": pkg, ".claude-factory/config.yaml": "vars:\n  format_cmd: node f.mjs\n" })).toBe("node f.mjs");
    expect(format({ "package.json": pkg, ".claude-factory/config.yaml": "vars:\n  format_cmd: off\n" })).toBe("");
  });
});

describe("the rule_fix step", () => {
  it("fixes a static finding with the formatter, puts back what the story did not change, and sends nothing to the fix step", async () => {
    const s = story();
    const before = git(s.repo, "ls-files", "-s", "other.js");
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(r.output).toContain("RULE_FIX: T1 fixed");
    expect(r.output.trimEnd().split("\n").at(-1)).toBe("NEXT: none");
    expect(r.next).toBe("docs");
    expect(s.saved().collect.findings).toEqual([]);
    expect(s.saved().collect.fixedByRule?.map((f) => f.id)).toEqual(["T1"]);
    expect(s.read("src/a.js")).toBe("const a = 1;\n");
    expect(s.read("other.js")).toBe("const o = 1;\n");
    expect(existsSync(join(s.repo, "created.js"))).toBe(false);
    expect(git(s.repo, "ls-files", "-s", "other.js")).toBe(before);
    expect(git(s.repo, "status", "--porcelain")).toBe(""); // formatted, a.js equals the commit; nothing else is left
    expect(existsSync(join(s.runDir, "static-failed"))).toBe(false);
    expect(existsSync(join(s.runDir, "rule-fix-pending", "manifest.json"))).toBe(false); // the recovery record is done
  });

  it("a formatter that stages an unrelated file leaves its content and index entry as they were", async () => {
    const s = story({ stage: true });
    const before = git(s.repo, "ls-files", "-s", "other.js");
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(s.read("other.js")).toBe("const o = 1;\n");
    expect(git(s.repo, "ls-files", "-s", "other.js")).toBe(before);
    expect(git(s.repo, "diff", "--cached", "--name-only")).toBe("");
  });

  it("applies a version a review asks for, but keeps the finding on the list, marked, until the confirm review checks it", async () => {
    const s = story({ findings: [review("C1", "[medium] package.json: bump the version to 1.3.0."), review("C2", "[low] src/a.js:1 rename the constant")] });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(JSON.parse(s.read("package.json")).version).toBe("1.3.0");
    expect(s.saved().collect.findings.map((f) => [f.id, (f as { appliedByRule?: string }).appliedByRule])).toEqual([["C1", "version"], ["C2", undefined]]);
    expect(s.saved().collect.fixedByRule ?? []).toEqual([]);
    expect(r.output).toContain("RULE_FIX: C1 applied by the version bump");
    expect(r.output).toContain("ROUND_CAUSE: review");
    expect(r.next).toBe("fix_findings");
    // a second run does not apply it again, and does not complain
    const again = await s.run();
    expect(again.output).not.toContain("not applied");
    expect(s.saved().collect.findings.map((f) => f.id)).toEqual(["C1", "C2"]);
  });

  it("the time limit of rule_fix covers every command in a row", () => {
    const step = flow.steps.find((x) => x.id === "rule_fix") as ShellStep;
    expect(RULE_FIX_BUDGET_MS).toBeGreaterThanOrEqual(600000 + 2 * 1200000 + 900000);
    expect((step.timeout_sec ?? 0) * 1000).toBeGreaterThanOrEqual(RULE_FIX_BUDGET_MS + 10 * 60_000);
  });

  it("an empty list (a repeat after a success) goes to docs and changes nothing", async () => {
    const s = story({ findings: [] });
    const listBefore = readFileSync(join(s.runDir, "findings.json"), "utf8");
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(r.output.trimEnd().split("\n").at(-1)).toBe("NEXT: none");
    expect(r.output).toContain("FINDINGS_LEFT: 0 (0 block)");
    expect(r.next).toBe("docs");
    expect(readFileSync(join(s.runDir, "findings.json"), "utf8")).toBe(listBefore);
    expect(s.read("src/a.js")).toBe("const  a  =  1;\n");
    expect(existsSync(join(s.runDir, "rule-fix-format.log"))).toBe(false);
  });

  it("a second run after the formatter fix goes to docs, not to the fix step", async () => {
    const s = story();
    expect((await s.run()).next).toBe("docs");
    const again = await s.run();
    expect(again.ok, again.output + again.stderr).toBe(true);
    expect(again.next).toBe("docs");
    expect(s.saved().collect.fixedByRule?.map((f) => f.id)).toEqual(["T1"]);
  });

  it("the manifest already has the version (a restart before the list was saved): the tests check it again and it is marked", async () => {
    const s = story({ version: "1.3.0", findings: [review("C1", "package.json: bump the version to 1.3.0"), review("C2", "[low] src/a.js:1 rename the constant")] });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(r.output).toContain("already has 1.3.0");
    expect(r.output).toContain("RULE_FIX: C1 already satisfied");
    expect(s.read("package.json")).toContain('"version": "1.3.0"');
    expect(s.saved().collect.findings.map((f) => [f.id, (f as { appliedByRule?: string }).appliedByRule])).toEqual([["C1", "version"], ["C2", undefined]]);
    expect(r.next).toBe("fix_findings");
    const again = await s.run();
    expect(again.output).not.toContain("not applied");
    expect(again.output).not.toContain("already satisfied");
  });

  it("the version is already there but the tests fail: the finding stays unmarked and the file is untouched", async () => {
    const list = [review("C1", "bump the version in package.json to 1.3.0")];
    const s = story({ version: "1.3.0", findings: list, breakAt: "1.3.0" });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(s.saved().collect.findings).toEqual(list);
    expect(s.read("package.json")).toContain('"version": "1.3.0"');
    expect(r.output).toContain("left as it is");
    expect(r.next).toBe("fix_findings");
  });

  it("the version is already there and the test command is off: not marked, file unchanged", async () => {
    const list = [review("C1", "bump the version in package.json to 1.3.0")];
    const s = story({ version: "1.3.0", findings: list, testCmd: "off" });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(s.saved().collect.findings).toEqual(list);
    expect(s.read("package.json")).toContain('"version": "1.3.0"');
    expect(r.next).toBe("fix_findings");
  });

  it("two findings for a version the manifest already has are both marked", async () => {
    const s = story({ version: "1.3.0", findings: [review("C1", "bump the version in package.json to 1.3.0"), review("C2", "package.json: set the version to 1.3.0")] });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(s.saved().collect.findings.map((f) => (f as { appliedByRule?: string }).appliedByRule)).toEqual(["version", "version"]);
    expect(r.output).toContain("RULE_FIX: C2 already satisfied");
  });

  it("a version already there with a test command that un-formats a source file: the static finding goes back on the list", async () => {
    const s = story({ version: "1.3.0", findings: [STATIC, review("C1", "bump the version in package.json to 1.3.0")], testCmd: "node dirty-tests.mjs" });
    writeFileSync(join(s.repo, "dirty-tests.mjs"), 'import { writeFileSync } from "node:fs";\nwriteFileSync("src/a.js", "const  a  =  1;\\n");\n');
    git(s.repo, "add", "dirty-tests.mjs");
    git(s.repo, "commit", "-q", "-m", "tests");
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(r.output).toContain("the static check fails after the version bumps");
    expect(s.saved().collect.findings.map((f) => f.id)).toEqual(["T1", "C1"]);
    expect(r.next).toBe("fix_findings");
  });

  it("the tests replace an already-there manifest by a FIFO: the rollback replaces it and does not wait on it", async () => {
    const list = [review("C1", "bump the version in package.json to 1.3.0")];
    const s = story({ version: "1.3.0", findings: list, breakAt: "1.3.0", tamper: 'const fs = await import("node:fs"); const cp = await import("node:child_process"); fs.unlinkSync("package.json"); cp.execFileSync("mkfifo", ["package.json"]);' });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(lstatSync(join(s.repo, "package.json")).isFile()).toBe(true);
    expect(s.read("package.json")).toContain('"version": "1.3.0"');
    expect(s.saved().collect.findings).toEqual(list);
    expect(r.next).toBe("fix_findings");
  });

  it("the tests replace an already-there manifest by a link to an identical copy: the rollback puts the regular file back", async () => {
    const list = [review("C1", "bump the version in package.json to 1.3.0")];
    const s = story({ version: "1.3.0", findings: list, breakAt: "1.3.0", tamper: 'const fs = await import("node:fs"); fs.writeFileSync("../same.json", fs.readFileSync("package.json")); fs.unlinkSync("package.json"); fs.symlinkSync("../same.json", "package.json");' });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(lstatSync(join(s.repo, "package.json")).isSymbolicLink()).toBe(false);
    expect(s.read("package.json")).toContain('"version": "1.3.0"');
    expect(s.saved().collect.findings).toEqual(list);
    expect(r.next).toBe("fix_findings");
  });

  it("the tests change only the mode of an already-there manifest: the rollback restores the mode", async () => {
    const list = [review("C1", "bump the version in package.json to 1.3.0")];
    const s = story({ version: "1.3.0", findings: list, breakAt: "1.3.0", tamper: 'const fs = await import("node:fs"); fs.chmodSync("package.json", 0o600);' });
    const before = statSync(join(s.repo, "package.json")).mode & 0o777;
    expect(before).not.toBe(0o600);
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(statSync(join(s.repo, "package.json")).mode & 0o777).toBe(before);
    expect(s.read("package.json")).toContain('"version": "1.3.0"');
    expect(r.next).toBe("fix_findings");
  });

  it("the tests replace the folder of an already-there manifest by a link: the rollback stops and reports it, the file is not written through the link", async () => {
    const list = [review("C1", "bump the version in packages/a/package.json to 1.3.0")];
    const s = story({ version: "1.3.0", nested: true, findings: list, breakAt: "1.3.0", tamper: 'const fs = await import("node:fs"); fs.renameSync("packages", "../moved"); fs.symlinkSync("../moved", "packages");' });
    const r = await s.run();
    expect(r.ok).toBe(false);
    expect(r.output).toContain("could not put packages/a/package.json back");
    expect(readFileSync(join(s.repo, "..", "moved", "a", "package.json"), "utf8")).toContain('"version": "1.3.0"');
  });

  it("a version bump that makes the test command fail is undone, and the review point stays on the list", async () => {
    const list = [review("C1", "bump the version in package.json to 1.3.0")];
    const s = story({ findings: list, breakAt: "1.3.0" });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(s.read("package.json")).toContain('"version": "1.2.0"');
    expect(s.saved().collect.findings).toEqual(list);
    expect(r.output).toContain("the bumps are undone");
    expect(r.next).toBe("fix_findings");
  });

  it("a test that swaps the manifest for a link to an outside file: the undo removes the link and never writes through it", async () => {
    const list = [review("C1", "bump the version in package.json to 1.3.0")];
    const s = story({ findings: list, breakAt: "1.3.0", swap: true });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(readFileSync(s.outside, "utf8")).toBe("keep\n");
    expect(lstatSync(join(s.repo, "package.json")).isSymbolicLink()).toBe(false);
    expect(s.read("package.json")).toContain('"version": "1.2.0"');
    expect(r.next).toBe("fix_findings");
  });

  it("two findings that ask for different versions of one file contradict each other: neither is applied", async () => {
    const list = [review("C1", "bump the version in package.json to 1.3.0"), review("C2", "bump the version in package.json to 1.4.0")];
    const s = story({ findings: list });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(s.read("package.json")).toContain('"version": "1.2.0"');
    expect(s.saved().collect.findings).toEqual(list);
    expect(r.output).toContain("a different version");
    expect(r.next).toBe("fix_findings");
  });

  it("two findings that ask for the same version: one bump, both stay on the list, and the run does not skip the confirm pass", async () => {
    const s = story({ findings: [review("C1", "bump the version in package.json to 1.3.0"), review("C2", "package.json: set the version to 1.3.0.")] });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(s.read("package.json")).toContain('"version": "1.3.0"');
    expect(s.saved().collect.findings.map((f) => f.id)).toEqual(["C1", "C2"]);
    expect(r.output).not.toContain("NEXT: none");
    expect(r.next).toBe("fix_findings"); // never docs: a rule-applied version is checked by the confirm review first
  });

  it("a check that changes the version again: the file is put back and the findings stay", async () => {
    const list = [review("C1", "bump the version in package.json to 1.3.0")];
    const s = story({ findings: list, rewriteTo: "1.9.9" });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(s.read("package.json")).toContain('"version": "1.2.0"');
    expect(s.saved().collect.findings).toEqual(list);
    expect(r.output).toContain("does not have the bumped version");
    expect(r.next).toBe("fix_findings");
  });

  it("with the test command off, a version bump is not applied", async () => {
    const list = [review("C1", "bump the version in package.json to 1.3.0")];
    const s = story({ findings: list, testCmd: "off" });
    const r = await s.run();
    expect(s.read("package.json")).toContain('"version": "1.2.0"');
    expect(s.saved().collect.findings).toEqual(list);
    expect(r.next).toBe("fix_findings");
  });

  it("a bump, then a list that cannot be written: the file goes back to what it was before the bump", async () => {
    const s = story({ findings: [review("C1", "bump the version in package.json to 1.3.0"), review("C2", "set the version of package.json to 1.3.0")] });
    mkdirSync(join(s.runDir, "findings.json.tmp")); // the list cannot be written
    const before = s.read("package.json");
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(r.output).toContain("the list could not be written");
    expect(s.read("package.json")).toBe(before);
    expect(r.next).toBe("fix_findings");
  });

  it("does not apply a version finding with an extra clause or a lower version", async () => {
    const list = [review("C1", "package.json: bump the version to 1.3.0 and fix the missing export"), review("C2", "bump the version in package.json to 1.1.0")];
    const s = story({ findings: list });
    const r = await s.run();
    expect(r.next).toBe("fix_findings");
    expect(JSON.parse(s.read("package.json")).version).toBe("1.2.0");
    expect(s.saved().collect.findings).toEqual(list);
  });

  it("with no formatter configured, leaves the finding and the files as they were", async () => {
    const s = story({ formatter: false });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(r.output).toContain("no formatter is configured");
    expect(s.saved().collect.findings).toEqual([STATIC]);
    expect(s.read("src/a.js")).toBe("const  a  =  1;\n");
    expect(r.next).toBe("fix_findings");
  });

  it("a formatter that does not clear the finding: the finding stays, and a NEXT: line in the log cannot route", async () => {
    const s = story({ a: "const  a  =  1; // TODO\n" });
    const r = await s.run();
    expect(r.ok, r.output + r.stderr).toBe(true);
    expect(s.saved().collect.findings).toEqual([STATIC]);
    expect(r.output).toContain("rule_fix log: NEXT: none");
    expect(r.output.split("\n").filter((l) => l.startsWith("NEXT:"))).toEqual(["NEXT: fix"]);
    expect(r.next).toBe("fix_findings");
    expect(s.read("other.js")).toBe("const o = 1;\n");
    expect(existsSync(join(s.runDir, "static-failed"))).toBe(true);
  });

  it("keeps the earlier list and goes to the fix step when the list is not valid or cannot be written", async () => {
    const bad = story();
    writeFileSync(join(bad.runDir, "findings.json"), "{}");
    const r1 = await bad.run();
    expect(r1.ok).toBe(true);
    expect(r1.next).toBe("fix_findings");
    expect(readFileSync(join(bad.runDir, "findings.json"), "utf8")).toBe("{}");

    const blocked = story();
    mkdirSync(join(blocked.runDir, "findings.json.tmp"));
    const r2 = await blocked.run();
    expect(r2.ok, r2.output + r2.stderr).toBe(true);
    expect(r2.next).toBe("fix_findings");
    expect(blocked.saved().collect.findings).toEqual([STATIC]);
    expect(blocked.read("src/a.js")).toBe("const  a  =  1;\n"); // the story's own file is as it was
  });

  it("changes nothing in a run with risky collect", async () => {
    const s = story();
    const r = await s.run({ FACTORY_RAN_RISKY_COLLECT: "1" });
    expect(r.output).toContain("rule_fix: skipped (risky collect ran; approval is not repeated for rule edits)");
    expect(s.read("src/a.js")).toBe("const  a  =  1;\n");
    expect(s.saved().collect.findings).toEqual([STATIC]);
    expect(r.next).toBe("fix_findings");
  });

  it("is wired without repository access and without an approval", () => {
    const step = flow.steps.find((x) => x.id === "rule_fix") as ShellStep & { repo_access?: boolean };
    expect(step.repo_access).toBeFalsy();
    expect(step.run).not.toContain("risky-approval");
    expect(step.run).not.toContain("approve");
  });
});

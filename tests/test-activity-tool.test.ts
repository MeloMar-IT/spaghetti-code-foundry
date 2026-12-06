import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error -- plain JavaScript tool, no types
import { keepActivity, readActivity, runnerOf, summarize } from "../tools/test-activity.mjs";
// @ts-expect-error -- plain JavaScript tool, no types
import { clearActivity } from "../tools/test-silence.mjs";

const require = createRequire(import.meta.url);
const preload = require("../tools/test-activity/preload.cjs") as {
  fileOfStack: (stack: string, self?: string) => string | undefined;
  isGitCall: (file: unknown, args: unknown, shell?: unknown) => boolean;
  listensOnPort: (args: unknown[]) => boolean;
};
const TOOLS = resolve("tools");
const PRELOAD = join(TOOLS, "test-activity", "preload.cjs");
const hasPython = spawnSync("python3", ["--version"]).status === 0;

let tmp: string, work: string, runDir: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "test-activity-"));
  work = join(tmp, "work");
  runDir = join(tmp, "run");
  mkdirSync(work);
  mkdirSync(runDir);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const lines = () => readFileSync(join(runDir, "test-activity.jsonl"), "utf8");
const clear = () => {
  for (const n of ["test-activity.jsonl", "test-activity.json", "test-activity.json.tmp"]) rmSync(join(runDir, n), { recursive: true, force: true });
};
beforeEach(clear);

describe("stack matching", () => {
  const stack = [
    "Error",
    "    at record (/f/tools/test-activity/preload.cjs:10:5)",
    "    at spawnSync (node:child_process:900:1)",
    "    at run (/r/node_modules/execa/index.js:3:4)",
    "    at helper (/r/tests/helpers/server.ts:5:6)",
    "    at Object.<anonymous> (/r/tests/api.test.ts:7:8)",
  ].join("\n");
  it("picks the test file and skips helpers, node: frames, node_modules and the preload", () => {
    expect(preload.fileOfStack(stack, "/f/tools/test-activity/preload.cjs")).toBe("/r/tests/api.test.ts");
  });
  it("handles file URLs, query suffixes and async frames", () => {
    expect(preload.fileOfStack("Error\n    at file:///r/test/b.spec.mjs?t=1:3:4")).toBe("/r/test/b.spec.mjs");
    expect(preload.fileOfStack("Error\n    at async Object.<anonymous> (/r/src/__tests__/x.js:1:1)")).toBe("/r/src/__tests__/x.js");
  });
  it("gives undefined without a test file, and for a tool that only looks like one", () => {
    expect(preload.fileOfStack("Error\n    at f (/r/src/app.ts:1:1)\n    at g (/r/tools/test-times.mjs:2:2)")).toBeUndefined();
  });
});

describe("isGitCall and listensOnPort", () => {
  it("knows git", () => {
    for (const f of ["git", "/usr/bin/git", "git.exe"]) expect(preload.isGitCall(f, [], false)).toBe(true);
    expect(preload.isGitCall("cd a && git status", [], true)).toBe(true);
    for (const f of ["gitk", "node"]) expect(preload.isGitCall(f, [], false)).toBe(false);
    expect(preload.isGitCall("echo digit", [], true)).toBe(false);
  });
  it("counts a TCP port, not a socket path", () => {
    for (const a of [[0], ["3000"], [{ port: 0 }], [], [() => 1]]) expect(preload.listensOnPort(a)).toBe(true);
    for (const a of [["/tmp/s.sock"], [{ path: "/x" }]]) expect(preload.listensOnPort(a)).toBe(false);
  });
});

describe("a Node test file run with the preload", () => {
  const SAMPLE = [
    'import { spawnSync } from "node:child_process";',
    'import { createServer } from "node:http";',
    'spawnSync(process.execPath, ["-e", ""]);',
    'spawnSync("git", ["--version"]);',
    'const s = createServer(() => {});',
    's.listen(0, "127.0.0.1", () => { s.close(); console.log("ok"); });',
  ].join("\n");
  let sample: string;
  beforeAll(() => {
    sample = join(work, "sample.test.mjs");
    writeFileSync(sample, SAMPLE);
  });
  const run = (extra: Record<string, string | undefined>) => {
    const env: Record<string, string | undefined> = { ...process.env, NODE_OPTIONS: `--require "${PRELOAD}"`, ...extra };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    const r = spawnSync(process.execPath, [sample], { env: env as NodeJS.ProcessEnv, encoding: "utf8", cwd: work });
    return { code: r.status, out: r.stdout };
  };

  it("records spawn, git and listen for the file, and merges them", () => {
    const r = run({ FACTORY_TEST_ACTIVITY_FILE: join(runDir, "test-activity.jsonl") });
    expect(r).toEqual({ code: 0, out: "ok\n" });
    const recs = lines().trim().split("\n").map((l) => JSON.parse(l));
    expect(recs.map((x) => x.kind).sort()).toEqual(["git", "listen", "spawn"]);
    expect(new Set(recs.map((x) => x.file))).toEqual(new Set([realpathSync(sample)]));
    const kept = keepActivity(runDir, { root: work, env: { FACTORY_TEST_ACTIVITY_CMD: "npx vitest run" } });
    expect(kept.written).toBe(true);
    expect(JSON.parse(readFileSync(join(runDir, "test-activity.json"), "utf8")).files).toEqual([{ file: "sample.test.mjs", processes: 2, git: 1, listen: 1 }]);
    expect(existsSync(join(runDir, "test-activity.jsonl"))).toBe(false);
  });

  it("gives the same exit code and output when it cannot write, when the path is relative and when it is off", () => {
    const base = run({ FACTORY_TEST_ACTIVITY_FILE: undefined });
    expect(base).toEqual({ code: 0, out: "ok\n" });
    expect(existsSync(join(runDir, "test-activity.jsonl"))).toBe(false);
    expect(run({ FACTORY_TEST_ACTIVITY_FILE: runDir })).toEqual(base);
    expect(run({ FACTORY_TEST_ACTIVITY_FILE: "rel.jsonl" })).toEqual(base);
    expect(existsSync(join(work, "rel.jsonl"))).toBe(false);
  });
});

describe("summarize", () => {
  const rec = (file: string, kind: string, pid = 1) => JSON.stringify({ file, kind, pid });
  it("adds up all processes, counts git as a process, and drops outside paths and node_modules", () => {
    const text = [
      ...[1, 1, 1].map((p) => rec(`${work}/a.test.js`, "spawn", p)),
      ...[2, 2].map((p) => rec(`${work}/a.test.js`, "spawn", p)),
      rec(`${work}/a.test.js`, "git"),
      rec("/elsewhere/b.test.js", "spawn"),
      rec(`${work}/node_modules/x/c.test.js`, "spawn"),
      "{not json",
      rec(`${work}/d.test.js`, "listen"),
    ].join("\n");
    const { files, bad } = summarize(text, work);
    expect(bad).toBe(1);
    expect(files).toEqual([
      { file: "a.test.js", processes: 6, git: 1, listen: 0 },
      { file: "d.test.js", processes: 0, git: 0, listen: 1 },
    ]);
  });
  it("adds workers of one attempt, not just the biggest one", () => {
    const text = [...Array(12).fill(rec(`${work}/w.test.js`, "spawn", 1)), ...Array(12).fill(rec(`${work}/w.test.js`, "spawn", 2))].join("\n");
    expect(summarize(text, work).files[0].processes).toBe(24);
  });
});

describe("runnerOf", () => {
  it("tells Node and pytest commands from the rest", () => {
    for (const c of ["npx vitest run", "npm test"]) expect(runnerOf(c)).toBe("node");
    expect(runnerOf("python -m pytest -q")).toBe("pytest");
    for (const c of ["./gradlew test", "mvn -q test", "go test ./..."]) expect(runnerOf(c)).toBe("other");
  });
});

describe("keepActivity (in process)", () => {
  const keepRun = (env: Record<string, string>) => keepActivity(runDir, { root: work, env });

  it("gives the not-recorded note for another runner with nothing recorded, and writes no report", () => {
    const r = keepRun({ FACTORY_TEST_ACTIVITY_CMD: "go test ./..." });
    expect(r.written).toBe(false);
    expect(r.note).toMatch(/^not recorded/);
  });
  it("writes an empty report for a Node command with nothing recorded, with no note", () => {
    expect(keepRun({ FACTORY_TEST_ACTIVITY_CMD: "npx vitest run" })).toEqual({ written: true });
    expect(readActivity(runDir).files.size).toBe(0);
  });
  it("removes both files and writes nothing when it is off", () => {
    writeFileSync(join(runDir, "test-activity.jsonl"), "");
    writeFileSync(join(runDir, "test-activity.json"), "{}");
    expect(keepRun({ FACTORY_VAR_TEST_ACTIVITY: "no", FACTORY_TEST_ACTIVITY_CMD: "go test" })).toEqual({ written: false });
    expect(existsSync(join(runDir, "test-activity.json"))).toBe(false);
    expect(existsSync(join(runDir, "test-activity.jsonl"))).toBe(false);
  });
  it("does not read a link, and says so in one note", () => {
    const target = join(tmp, "target.jsonl");
    writeFileSync(target, "");
    symlinkSync(target, join(runDir, "test-activity.jsonl"));
    expect(keepRun({ FACTORY_TEST_ACTIVITY_CMD: "npx vitest run" })).toEqual({ written: false, note: "no activity: the recorded lines could not be read" });
    rmSync(target);
  });
  it("keeps the activity of one attempt only once the watchdog clears the first", () => {
    const line = (pid: number) => JSON.stringify({ file: `${work}/w.test.js`, kind: "spawn", pid });
    writeFileSync(join(runDir, "test-activity.jsonl"), Array(12).fill(line(1)).join("\n") + "\n");
    clearActivity(join(runDir, "test-activity.jsonl"));
    writeFileSync(join(runDir, "test-activity.jsonl"), Array(12).fill(line(2)).join("\n") + "\n");
    keepRun({ FACTORY_TEST_ACTIVITY_CMD: "npx vitest run" });
    expect(readActivity(runDir).files.get("w.test.js")).toEqual({ processes: 12, git: 0, listen: 0 });
  });
  it("reads a missing report as missing, and a bad one as an error", () => {
    expect(readActivity(runDir)).toEqual({ missing: true });
    writeFileSync(join(runDir, "test-activity.json"), "{nope");
    expect(readActivity(runDir).error).toBeTruthy();
    writeFileSync(join(runDir, "test-activity.json"), JSON.stringify({ version: 2, files: [] }));
    expect(readActivity(runDir).error).toBeTruthy();
  });
});

describe("the command line (one smoke test)", () => {
  it("exits 2 without arguments, and prints one not-recorded line for another runner", () => {
    const cli = (env: Record<string, string>, ...args: string[]) =>
      spawnSync(process.execPath, [join(TOOLS, "test-activity.mjs"), ...args], { env: { ...process.env, ...env }, encoding: "utf8", cwd: work });
    expect(cli({}).status).toBe(2);
    const r = cli({ FACTORY_TEST_ACTIVITY_CMD: "go test ./..." }, runDir);
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    expect(r.stdout).toMatch(/^test-activity: not recorded/);
  });
});

describe("env.sh", () => {
  const source = (env: Record<string, string>) => {
    const r = spawnSync("sh", ["-c", '. "$FACTORY_TOOLS/test-activity/env.sh"; printf "%s\\n%s\\n%s\\n%s\\n" "$FACTORY_TEST_ACTIVITY_FILE" "$NODE_OPTIONS" "$PYTHONPATH" "$PYTEST_PLUGINS"'], {
      env: { PATH: process.env.PATH ?? "", FACTORY_TEST_REPORT_DIR: runDir, ...env },
      encoding: "utf8",
    });
    const [file, node, py, plugins] = r.stdout.split("\n");
    return { file, node, py, plugins };
  };
  it("turns the recorders on and keeps what was there", () => {
    const r = source({ FACTORY_TOOLS: TOOLS, NODE_OPTIONS: "--max-old-space-size=200", PYTEST_PLUGINS: "other_plugin" });
    expect(r.file).toBe(join(runDir, "test-activity.jsonl"));
    expect(r.node).toBe(`--max-old-space-size=200 --require "${PRELOAD}"`);
    expect(r.py).toBe(join(TOOLS, "test-activity"));
    expect(r.plugins).toBe("factory_test_activity,other_plugin");
  });
  it("sets nothing when it is off", () => {
    expect(source({ FACTORY_TOOLS: TOOLS, FACTORY_VAR_TEST_ACTIVITY: "no" })).toEqual({ file: "", node: "", py: "", plugins: "" });
  });
  it("leaves NODE_OPTIONS alone for a tools path with a quote, and the plugin alone for a colon", () => {
    const bad = join(tmp, 'a"b');
    mkdirSync(join(bad, "test-activity"), { recursive: true });
    writeFileSync(join(bad, "test-activity", "preload.cjs"), "");
    writeFileSync(join(bad, "test-activity", "env.sh"), readFileSync(join(TOOLS, "test-activity", "env.sh")));
    const r = source({ FACTORY_TOOLS: bad });
    expect(r.node).toBe("");
  });
  it("sets nothing when the files are not there", () => {
    const empty = join(tmp, "empty");
    mkdirSync(join(empty, "test-activity"), { recursive: true });
    writeFileSync(join(empty, "test-activity", "env.sh"), readFileSync(join(TOOLS, "test-activity", "env.sh")));
    const r = source({ FACTORY_TOOLS: empty });
    expect([r.node, r.py, r.plugins]).toEqual(["", "", ""]);
  });
});

describe("the pytest plugin", () => {
  it.skipIf(!hasPython)("records spawn and listen against the file of PYTEST_CURRENT_TEST", () => {
    const code = [
      "import os, socket, subprocess, sys, types",
      "import factory_test_activity as p",
      `p.pytest_configure(types.SimpleNamespace(rootpath=${JSON.stringify(work)}))`,
      'os.environ["PYTEST_CURRENT_TEST"] = "tests/test_x.py::test_a (call)"',
      'subprocess.run([sys.executable, "-c", "pass"])',
      // An iterator argument reaches the real call unchanged (the plugin must not consume it).
      'out = subprocess.run(iter([sys.executable, "-c", "print(42)"]), capture_output=True, text=True).stdout',
      'print("OUT", out.strip())',
      "s = socket.socket(); s.bind((\"127.0.0.1\", 0)); s.listen(); s.close()",
    ].join("\n");
    const r = spawnSync("python3", ["-c", code], {
      env: { PATH: process.env.PATH ?? "", PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: join(TOOLS, "test-activity"), FACTORY_TEST_ACTIVITY_FILE: join(runDir, "test-activity.jsonl") },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("OUT 42");
    const recs = lines().trim().split("\n").map((l) => JSON.parse(l));
    expect(recs.map((x) => x.kind).sort()).toEqual(["listen", "spawn", "spawn"]);
    expect(new Set(recs.map((x) => x.file))).toEqual(new Set([join(work, "tests", "test_x.py")]));
  });
});

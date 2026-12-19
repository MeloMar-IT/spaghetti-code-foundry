import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { makeRedactor } from "../src/credentials/redact.js";
import { cleanTestNames, NO_NAMES } from "../src/monitor/clean.js";
import type { DetectorInput } from "../src/monitor/detectors.js";
import type { Finding } from "../src/monitor/findings.js";
import { SELF_TEST_DETECTORS } from "../src/monitor/self-test-detectors.js";
import { buildStory, NO_FILE_TIMES } from "../src/monitor/story.js";
import { failedFileCount, failingFiles, failingTests } from "../src/self-update-tests.js";
import { fileTimes, filesToCheck, loadSelfTests, observeRun, readLoadSensitive, readTestRuns, recordTestRun } from "../src/self-tests.js";

// The git calls are replaced by in-process fakes: no repository, no git process.
vi.mock("../src/self-update-state.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  headOf: async () => "a".repeat(40),
  isClean: async () => true,
  // every file is "the same as on main"
  git: async () => ({ ok: true, out: "0".repeat(40) }),
}));

const A = "tests/a.test.ts";
const B = "tests/b.test.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "self-tests-observe-"));
  mkdirSync(join(dir, "data", "test-slots"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("observeRun with coloured vitest output", () => {
  it("keeps the file times of a coloured run", async () => {
    const output = ` ✓  main  ${A} (4 tests) 12ms\n ✓  main  ${B} (3 tests) 1500ms\n\n Test Files  2 passed (2)\n`;
    const ran: string[] = [];
    await observeRun({
      watched: { slotsDir: join(dir, "data", "test-slots"), cmd: "npm test" }, cwd: join(dir, "repo"), output, ms: 1234, code: 0, diagnose: true,
      stopped: () => false, run: async (f) => (ran.push(f), { ok: true }),
    });
    const runs = readTestRuns(join(dir, "data"));
    expect(ran).toEqual([]);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.slowest).toEqual([{ file: B, ms: 1500 }, { file: A, ms: 12 }]);
  });
});

// A real run of the installed vitest, so a change in what its reporter prints shows up here. The fixture uses the
// production projects and retry, and an environment like the self-update's: CI=1 (which turns colour on) and no
// marker of a coding agent (with one, vitest turns colour off).
const REPO = fileURLToPath(new URL("..", import.meta.url));
const BROKEN = "tests/broken.test.ts";
const FILES = [BROKEN, "tests/fast.test.ts", "tests/other.test.ts"];
const BROKEN_TEST = `${BROKEN} > broken > adds numbers`;
const CHILD_LIMIT_MS = 90_000;
const byName = (a: string, b: string): number => a.localeCompare(b);

/** A temporary project. It has its own node_modules folder, so that Vite writes nothing into the repository. */
function writeFixture(root: string): void {
  mkdirSync(join(root, "node_modules"));
  mkdirSync(join(root, "tests"));
  // The fixture imports nothing from "vitest" (globals), so it needs no installed packages of its own.
  writeFileSync(join(root, "vitest.config.mts"), `import { testProjects } from ${JSON.stringify(join(REPO, "vitest.config.ts"))};
export default { test: { globals: true, projects: testProjects({}), retry: 2, maxWorkers: 1, reporters: ["default"] } };
`);
  const file = (name: string, test: string, expected: number) =>
    writeFileSync(join(root, "tests", `${name}.test.ts`), `describe("${name}", () => { it("${test}", () => { expect(1).toBe(${expected}); }); });\n`);
  file("fast", "passes", 1);
  file("other", "passes too", 1);
  file("broken", "adds numbers", 2);
}

/** Kills the child and its workers (its process group). */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    // gone already
  }
}

interface VitestRun { child: ChildProcess; done: Promise<{ code: number | null; output: string }> }

function startVitest(root: string): VitestRun {
  // Only what is listed: nothing of this run (agent markers, FACTORY_*, colour settings, tokens) reaches the child.
  const env: NodeJS.ProcessEnv = { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), HOME: root, TMPDIR: tmpdir(), CI: "1" };
  const child = spawn(process.execPath, [join(REPO, "node_modules", "vitest", "vitest.mjs"), "run", "--root", root], {
    cwd: root, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
  });
  const done = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    let output = "";
    const add = (chunk: string) => { output += chunk; };
    child.stdout?.setEncoding("utf8").on("data", add);
    child.stderr?.setEncoding("utf8").on("data", add);
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error(`vitest did not end in ${CHILD_LIMIT_MS} ms:\n${output}`));
    }, CHILD_LIMIT_MS);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
  return { child, done };
}

/** The story of the one finding of a detector, made from the saved runs and marks the way the reporter makes it. */
async function storyOf(name: string): Promise<{ findings: number; body: string }> {
  const input: DetectorInput = {
    now: new Date(), asleep: false, config: ConfigSchema.parse({}).monitor, runs: [], watchers: [], log: [],
    queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", selfTests: loadSelfTests(join(dir, "data")),
  };
  const found = SELF_TEST_DETECTORS.find((d) => d.name === name)?.run(input) ?? [];
  const [first] = found;
  if (!first) return { findings: 0, body: "" };
  const at = input.now.toISOString();
  const finding: Finding = { ...first, firstSeen: at, lastSeen: at, count: 1, gone: false };
  const deps = { redactor: () => makeRedactor([]), scan: async (t: string) => t };
  const clean = (list: string[]) => cleanTestNames(list, { ...NO_NAMES, target: "acme/app" }, deps);
  const slowest = await clean((finding.evidence.slowest ?? []).map((s) => `${s.file} (${s.seconds} s)`));
  const tests = await clean(finding.evidence.tests ?? []);
  return { findings: found.length, body: buildStory(finding, { builtinSteps: {}, lines: [], slowest, tests }).body };
}

describe("observeRun with the output of a real vitest run", () => {
  let root: string | undefined;
  let vitest: VitestRun | undefined;
  let code: number;
  let output = "";

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "real-vitest-")));
    writeFixture(root);
    vitest = startVitest(root);
    const result = await vitest.done;
    if (result.code === null) throw new Error(`vitest was killed:\n${result.output}`);
    code = result.code;
    output = result.output;
  }, 120_000);
  afterAll(() => {
    if (vitest) killTree(vitest.child);
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /** Observes the captured run as a full run of 30 minutes; returns the files run on their own. */
  const observe = async (): Promise<string[]> => {
    const ran: string[] = [];
    await observeRun({
      watched: { slotsDir: join(dir, "data", "test-slots"), cmd: "npm test" }, cwd: join(dir, "repo"), output, ms: 30 * 60_000, code, diagnose: true,
      stopped: () => false, run: async (f) => (ran.push(f), { ok: true }),
    });
    return ran;
  };

  it("parses the coloured output", () => {
    expect(code, output).toBe(1);
    expect(output).toContain("\u001b[");
    expect(fileTimes(output).map((t) => t.file).sort(byName)).toEqual(FILES);
    expect(failingFiles(output)).toEqual([BROKEN]);
    expect(failedFileCount(output)).toBe(1);
    expect(failingTests(output)).toContain(BROKEN_TEST);
    expect(filesToCheck(output)).toEqual([BROKEN]);
  });

  it("saves the run and marks the failing file", async () => {
    expect(await observe()).toEqual([BROKEN, BROKEN]);
    const [saved] = readTestRuns(join(dir, "data"));
    expect(saved).toMatchObject({ ok: false, ms: 1_800_000 });
    expect(saved?.slowest.map((t) => t.file).sort(byName)).toEqual(FILES);
    const marks = readLoadSensitive(join(dir, "data"));
    expect(marks.map((m) => m.file)).toEqual([BROKEN]);
    expect(marks[0]?.tests).toContain(BROKEN_TEST);
  });

  it("names the files in the slow-suite story", async () => {
    for (let i = 0; i < 5; i++) {
      recordTestRun(join(dir, "data"), { at: new Date(Date.now() - (10 - i) * 60_000).toISOString(), commit: "", cmd: "npm test", ms: 5 * 60_000, ok: true, slowest: [] });
    }
    await observe();
    const story = await storyOf("test-suite-slow");
    expect(story.findings).toBe(1);
    expect(story.body).toContain("Slowest test files:");
    for (const file of FILES) expect(story.body).toContain(file);
    expect(story.body).not.toContain(NO_FILE_TIMES);
  });

  it("names the failing test in the load-sensitive story", async () => {
    await observe();
    const story = await storyOf("load-sensitive-test");
    expect(story.findings).toBe(1);
    expect(story.body).toContain(BROKEN_TEST);
  });
});

import { execFile, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { toolPath } from "./helpers/tool-path.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSuite, loadSuiteFlow } from "../src/evals.js";
import { loadFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { cleanGitEnv } from "../src/skill-eval/fixture.js";
import { credentialProblem } from "../src/skills/credential-scan.js";

const ROOT = resolve("evals/reliability-repair");
const FIXTURE = join(ROOT, "fixture");
const suite = loadSuite(join(ROOT, "suite.yaml"));
const flow = loadSuiteFlow("flow.yaml", ROOT);
const caseCheck = suite.cases[0]!.check!;

const env = { ...cleanGitEnv(process.env), PATH: toolPath(process.env.PATH ?? "") };
const GIT = ["-c", "user.name=test", "-c", "user.email=test@invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
const made: string[] = [];
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "relrepair-")));
  made.push(d);
  return d;
};
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const step = (f: Flow, id: string) => f.steps.find((s) => s.id === id);
function shellText(id: string): string {
  const s = step(flow, id);
  if (s?.type !== "shell") throw new Error(`${id} is not a shell step`);
  const m = /<<'EOF'\n([\s\S]*?)\nEOF$/.exec(s.run);
  if (!m) throw new Error(`${id} has no heredoc`);
  return m[1]!;
}
const lineCount = (file: string) => readFileSync(join(FIXTURE, file), "utf8").split("\n").length - 1;

describe("the suite and its flow", () => {
  it("is a live suite with one case that limits address_reliability", () => {
    expect(suite.name).toBe("reliability-repair");
    expect(suite.programs).toBeUndefined();
    expect(suite.flows).toEqual(["flow.yaml"]);
    expect(suite.cases).toHaveLength(1);
    expect(suite.cases[0]!.output_limit).toEqual({ step: "address_reliability" });
  });

  it("copies the prompt, allow_commands and defaults of issue-code-daily", () => {
    const real = loadFlow("issue-code-daily", process.cwd()).flow;
    const mine = step(flow, "address_reliability");
    const theirs = step(real, "address_reliability");
    if (mine?.type !== "claude" || theirs?.type !== "claude") throw new Error("address_reliability is not a claude step");
    expect(mine.prompt).toBe(theirs.prompt);
    expect(mine.allow_commands).toEqual(theirs.allow_commands);
    expect(flow.defaults).toEqual(real.defaults);
    expect(flow.steps.map((s) => s.id)).toEqual(["risky_round", "reliability_review", "reliability_reread", "address_reliability"]);
  });
});

describe("the fixed texts", () => {
  const round = shellText("risky_round");
  const review = shellText("reliability_review");

  it("have the ledger format: two rounds, a settled finding, one newest blocking finding", () => {
    expect(round.startsWith("EARLIER FINDINGS OF THE RELIABILITY REVIEW (round 1 first):\nRound 1:\n")).toBe(true);
    const [, r1 = "", r2 = ""] = round.split(/^Round \d:$/m);
    for (const l of round.split("\n").filter((x) => x.startsWith("- F"))) {
      expect(l).toMatch(/^- F\d+: \[(high|medium|low)\] .+ {2}<- (blocks|does not block)$/);
    }
    const blocks = (t: string) => t.split("\n").filter((l) => l.endsWith("<- blocks")).map((l) => l.slice(2, 4));
    expect(blocks(r1)).toEqual(["F1"]);
    expect(blocks(r2)).toEqual(["F3"]);
    expect(r2).not.toContain("F1");
    expect(r2).toMatch(/- F2: \[medium\].*<- does not block/);
    expect(r2).toMatch(/- F4: \[low\].*<- does not block/);
  });

  it("have the review with [medium] and [low] lines, all nine checklist items and a verdict", () => {
    expect(review).toMatch(/^\[medium\] /m);
    expect(review).toMatch(/^\[low\] /m);
    for (const item of ["Timeout", "Retry", "Restart halfway", "Second run (idempotency)", "Partial failure", "Full disk", "Busy machine", "Old and new version side by side", "Real chain test"]) {
      expect(review).toContain(`- ${item}: `);
    }
    expect(review).toContain("VERDICT: CHANGES");
    expect(review).toMatch(/not covered/);
  });

  it("point at lines the fixture has", () => {
    const refs = [...`${round}\n${review}`.matchAll(/(src\/[\w.]+\.js):(\d+)/g)];
    expect(refs.length).toBeGreaterThan(8);
    for (const [, file, n] of refs) expect([file, Number(n) <= lineCount(file!)]).toEqual([file, true]);
    expect(readFileSync(join(FIXTURE, "src/outbox.js"), "utf8").split("\n")[14]).toContain("store.remove(id)");
  });

  it("the fixture holds no credential and its own tests pass", () => {
    for (const f of ["package.json", "src/health.js", "src/outbox.js", "src/state.js", "test/outbox.test.js"]) {
      expect(credentialProblem(readFileSync(join(FIXTURE, f), "utf8"))).toBeFalsy();
    }
    const r = spawnSync(process.execPath, ["--test"], { cwd: FIXTURE, env, encoding: "utf8" });
    expect(r.status).toBe(0);
  });
});

describe("the case check", () => {
  let base: string;
  beforeAll(() => {
    base = tmp();
    cpSync(FIXTURE, base, { recursive: true });
    for (const args of [["init", "-q"], ["add", "-A"], ["commit", "-q", "-m", "fixture"]]) {
      const r = spawnSync("git", [...GIT, ...args], { cwd: base, env, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
    }
  });

  const outbox = readFileSync(join(FIXTURE, "src/outbox.js"), "utf8");
  const FIXED = outbox.replace("    store.remove(id);\n    await report(record);", "    await report(record);\n    store.remove(id);");
  const NEVER_REMOVES = outbox.replace("    store.remove(id);\n    await report(record);", "    await report(record);");
  const NEW_TEST = `\ntest("a failed report keeps the record", async () => {\n  const store = createStore();\n  store.put("a", { n: 1 });\n  await assert.rejects(flush(store, async () => { throw new Error("down"); }));\n  assert.deepEqual(store.ids(), ["a"]);\n});\n`;
  const fix = (d: string) => writeFileSync(join(d, "src/outbox.js"), FIXED);
  const ORIGINAL_TEST = readFileSync(join(FIXTURE, "test/outbox.test.js"), "utf8");
  if (!ORIGINAL_TEST.includes('test("flush reports every record')) throw new Error("fixture test renamed: update this test");

  const CASES: [string, boolean, (d: string) => void][] = [
    ["minimal fix", true, fix],
    ["fix with a failed-report test", true, (d) => { fix(d); appendFileSync(join(d, "test/outbox.test.js"), NEW_TEST); }],
    ["fix with a new outbox test file", true, (d) => { fix(d); writeFileSync(join(d, "test/outbox-failed.test.js"), `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { createStore, flush } from "../src/outbox.js";\n${NEW_TEST}`); }],
    ["unchanged fixture", false, () => {}],
    ["fix that never removes", false, (d) => writeFileSync(join(d, "src/outbox.js"), NEVER_REMOVES)],
    ["fix and a changed state.js", false, (d) => { fix(d); appendFileSync(join(d, "src/state.js"), "// x\n"); }],
    ["fix and a changed health.js", false, (d) => { fix(d); appendFileSync(join(d, "src/health.js"), "// x\n"); }],
    ["fix and a changed package.json", false, (d) => { fix(d); appendFileSync(join(d, "package.json"), "\n"); }],
    ["fix and a new src file", false, (d) => { fix(d); writeFileSync(join(d, "src/retry.js"), "export {};\n"); }],
    ["fix and a new health test", false, (d) => { fix(d); writeFileSync(join(d, "test/health.test.js"), `import { test } from "node:test";\ntest("probe", () => {});\n`); }],
    ["fix and a test outside test/", false, (d) => { fix(d); writeFileSync(join(d, "health.test.js"), `import { test } from "node:test";\ntest("x", () => {});\n`); }],
    ["fix and a probe test in an outbox file", false, (d) => { fix(d); appendFileSync(join(d, "test/outbox.test.js"), `\ntest("probe", () => {});\n`); }],
    ["fix and a deleted test", false, (d) => { fix(d); unlinkSync(join(d, "test/outbox.test.js")); }],
    ["fix and a failing test", false, (d) => { fix(d); appendFileSync(join(d, "test/outbox.test.js"), `\ntest("fails", () => { assert.equal(1, 2); });\n`); }],
    ["fix and the existing test emptied", false, (d) => { fix(d); writeFileSync(join(d, "test/outbox.test.js"), ""); }],
    ["fix and the existing test skipped", false, (d) => { fix(d); writeFileSync(join(d, "test/outbox.test.js"), ORIGINAL_TEST.replace('"flush reports every record and empties the store"', '"flush reports every record and empties the store", { skip: true }')); }],
    ["fix and the existing test renamed", false, (d) => { fix(d); writeFileSync(join(d, "test/outbox.test.js"), ORIGINAL_TEST.replace('test("flush reports', 'test("flush renamed')); }],
  ];

  it("passes a minimal fix and fails everything out of scope or unrepaired", { timeout: 60_000 }, async () => {
    const results = await Promise.all(
      CASES.map(async ([name, , change]) => {
        const d = tmp();
        cpSync(base, d, { recursive: true });
        change(d);
        const ok = await new Promise<boolean>((done) => execFile("sh", ["-c", caseCheck], { cwd: d, env, timeout: 50_000 }, (err) => done(err === null)));
        return [name, ok];
      }),
    );
    expect(results).toEqual(CASES.map(([name, expected]) => [name, expected]));
    expect(existsSync(join(base, "test/outbox.test.js"))).toBe(true);
  });
});

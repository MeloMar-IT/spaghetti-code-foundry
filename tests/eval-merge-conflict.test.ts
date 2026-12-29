// test-budget: the case check runs `node --test` in four copies of a repository, and the setup makes one real merge conflict.
import { execFile, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSuite, loadSuiteFlow } from "../src/evals.js";
import { loadFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { cleanGitEnv } from "../src/skill-eval/fixture.js";
import { credentialProblem } from "../src/skills/credential-scan.js";
import { main as pick } from "../tools/conflict-pick.mjs";

const ROOT = resolve("evals/merge-conflict");
const FIXTURE = join(ROOT, "fixture");
const suite = loadSuite(join(ROOT, "suite.yaml"));
const flow = loadSuiteFlow("flow.yaml", ROOT);
const caseCheck = suite.cases[0]!.check!;

const env = { ...cleanGitEnv(process.env), PATH: `${process.env.PATH ?? ""}:${dirname(process.execPath)}` };
const GIT = ["-c", "user.name=test", "-c", "user.email=test@invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
const made: string[] = [];
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "mergeconflict-")));
  made.push(d);
  return d;
};
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => spawnSync("git", [...GIT, ...args], { cwd, env, encoding: "utf8", timeout: 20_000 });

const step = (f: Flow, id: string) => f.steps.find((s) => s.id === id);

describe("the suite and its flow", () => {
  it("is a live suite with one case that has a fake remote and limits resolve_conflicts", () => {
    expect(suite.name).toBe("merge-conflict");
    expect(suite.programs).toBeUndefined();
    expect(suite.flows).toEqual(["flow.yaml"]);
    expect(suite.cases).toHaveLength(1);
    expect(suite.cases[0]!.fake_remote).toBe(true);
    expect(suite.cases[0]!.output_limit).toEqual({ step: "resolve_conflicts" });
  });

  it("copies the conflict prompt, tools, finish_merge and defaults of issue-gitflow", () => {
    const real = loadFlow("issue-gitflow", process.cwd()).flow;
    const mine = step(flow, "resolve_conflicts");
    const theirs = step(real, "resolve_conflicts");
    if (mine?.type !== "claude" || theirs?.type !== "claude") throw new Error("resolve_conflicts is not a claude step");
    expect(mine.prompt).toBe(theirs.prompt);
    expect(mine.allowed_tools).toEqual(theirs.allowed_tools);
    expect(mine.allow_commands).toEqual(theirs.allow_commands);
    const fm = step(flow, "finish_merge");
    const fr = step(real, "finish_merge");
    if (fm?.type !== "shell" || fr?.type !== "shell") throw new Error("finish_merge is not a shell step");
    expect(fm.run).toBe(fr.run);
    expect(flow.defaults).toEqual(real.defaults);
    expect(flow.steps.map((s) => s.id)).toEqual(["pull_ticket", "merge_develop", "resolve_conflicts", "finish_merge"]);
  });

  it("the fixture script holds no credential", () => {
    expect(credentialProblem(readFileSync(join(FIXTURE, "make-conflict.mjs"), "utf8"))).toBeFalsy();
    expect(credentialProblem(readFileSync(join(FIXTURE, "package.json"), "utf8"))).toBeFalsy();
  });
});

describe("the case check", () => {
  let base = "";
  beforeAll(() => {
    base = tmp();
    cpSync(FIXTURE, base, { recursive: true });
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "fixture"]]) {
      const r = git(base, ...args);
      if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr} ${String(r.error)}`);
    }
    const run = tmp();
    const made1 = spawnSync(process.execPath, ["make-conflict.mjs", run], { cwd: base, env, encoding: "utf8", timeout: 30_000 });
    if (made1.status !== 0) throw new Error(`make-conflict failed: ${made1.stderr}`);
    if (!/^CONFLICTS$/m.test(made1.stdout)) throw new Error(`no CONFLICTS line: ${made1.stdout}`);
  });

  const resolveBoth = (d: string) => {
    const list = pick(["list", "src/catalog.mjs"], d);
    const rev = /^revision ([0-9a-f]{16})$/m.exec(list.out)?.[1];
    if (!rev) throw new Error(`no revision: ${list.out}`);
    expect(pick(["src/catalog.mjs", "all", "both", rev], d).code).toBe(0);
  };
  const resolveOurs = (d: string) => {
    const rev = /^revision ([0-9a-f]{16})$/m.exec(pick(["list", "src/catalog.mjs"], d).out)?.[1] ?? "";
    expect(pick(["src/catalog.mjs", "all", "ours", rev], d).code).toBe(0);
  };
  const stage = (d: string) => git(d, "add", "-A");
  const commit = (d: string) => git(d, "commit", "-q", "--no-edit");

  const CASES: [string, boolean, (d: string) => void][] = [
    ["both sides kept, committed", true, (d) => { resolveBoth(d); stage(d); commit(d); }],
    ["one side dropped", false, (d) => { resolveOurs(d); stage(d); commit(d); }],
    ["markers committed", false, (d) => { stage(d); commit(d); }],
    ["resolved and staged, not committed", false, (d) => { resolveBoth(d); stage(d); }],
  ];

  it("passes both changes kept and fails a dropped side, committed markers and an unfinished merge", { timeout: 60_000 }, async () => {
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
  });
});

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { hideValueSource, resetRedactCache } from "../src/credentials/redact.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { liveLogFile } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { ANSWER_DIR, APPROVED_FILE } from "../src/merge-approval.js";
import { resetOutsideGates, supplyOutsideGate, type OutsideGate, type OutsideGateAnswer, type OutsideGateRequest } from "../src/plugins/outside-gates.js";

/** An approval step with `exact_commit` in a real run: the facts come from a shell step, HEAD from a real repository in the workspace. */
const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
let tmp: string;
let runsDir: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "factory-merge-approval-run-"));
  runsDir = join(tmp, "runs");
  mkdirSync(runsDir);
});
afterEach(() => {
  resetOutsideGates();
  rmSync(tmp, { recursive: true, force: true });
});

const config = ConfigSchema.parse({ protected_branches: [] });
const FACTS = (commitExpr: string) =>
  `git init -q . && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x && c=$(git rev-parse HEAD) && ` +
  `printf '{"commit":"%s","base":"%s","files":1,"added":2,"removed":0,"gates":[]}' ${commitExpr} "$c" > "{{run.dir}}/merge-approval-change.json"`;
const flowOf = (facts: string, gate = "{{vars.merge_approval_gate}}") =>
  JSON.stringify({
    name: "t",
    workspace: "empty",
    steps: [
      { id: "facts", type: "shell", run: facts },
      { id: "approve", type: "approval", message: "Merge commit?", outside: { gate, wait_for: "approval", exact_commit: true, every_sec: 5, wait_sec: 10 } },
      { id: "after", type: "shell", run: "echo after" },
    ],
  });
const supply = (gate: OutsideGate) => supplyOutsideGate({ owner: "o", plugin: "acme", gate, report: () => undefined });
const run = (yaml: string, merge_approval_gate = "fake") => runFlow(parseFlow(yaml), { task: "t", repo: tmp, runsDir, claudeBin, config, vars: { github_repo: "acme/app", issue: "5", merge_approval_gate } });
const records = (runDir: string) => (existsSync(join(runDir, ANSWER_DIR)) ? readdirSync(join(runDir, ANSWER_DIR)) : []).map((n) => JSON.parse(readFileSync(join(runDir, ANSWER_DIR, n), "utf8")) as Record<string, unknown>);
const yesFor = (): OutsideGate & { calls: OutsideGateRequest[] } => {
  const calls: OutsideGateRequest[] = [];
  return { name: "fake", calls, ask: (r) => (calls.push({ ...r }), { state: "passed", commit: r.change?.commit, reason: "ok" } as OutsideGateAnswer) };
};
const same = FACTS('"$c"');

describe("an approval of an exact commit in a run (#1722)", () => {
  it("a yes for the commit: the run goes on, the server holds the approval, and the evidence names the record", async () => {
    const gate = yesFor();
    supply(gate);
    const s = await run(flowOf(same));
    expect(s.status).toBe("succeeded");
    const sha = gate.calls[0]!.change!.commit;
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(s.runDir, APPROVED_FILE), "utf8").trim()).toBe(sha);
    expect(s.history.find((h) => h.id === "approve")!.output).toBe(`passed by plugin acme (gate fake) for commit ${sha}: ok`);
    expect(records(s.runDir)).toMatchObject([{ outcome: "yes", commit: sha, answeredCommit: sha, gate: "fake", plugin: "acme", step: "approve" }]);
    const evidence = readFileSync(join(s.runDir, "evidence.jsonl"), "utf8");
    expect(evidence).toMatch(/merge-approval\/answer-[0-9a-f]{16}\.json/);
  });

  it("a no stops the run: no approval, and a record with the outcome no", async () => {
    supply({ name: "fake", ask: () => ({ state: "refused", reason: "not today" }) });
    const s = await run(flowOf(same));
    expect(s.status).toBe("stopped");
    expect(s.reason).toBe("stopped by plugin acme: not today");
    expect(existsSync(join(s.runDir, APPROVED_FILE))).toBe(false);
    expect(records(s.runDir)).toMatchObject([{ outcome: "no", reason: "not today" }]);
  });

  // A yes for another commit (and the wait that follows, on a fake clock) is tested in outside-exact-commit.test.ts: a run would wait for real.

  it("the real chain: the flow's own facts, approval and push steps publish exactly the merge commit the fake connector approved", async () => {
    const remote = join(tmp, "remote.git");
    const remoteDevelop = () => spawnSync("git", ["--git-dir", remote, "rev-parse", "develop"], { encoding: "utf8" }).stdout.trim();
    const g = `git -c user.name=t -c user.email=t@example.invalid`;
    // a story merged into develop and tested, as merge_develop and test_develop leave it
    const setup = [
      `git init -q --bare -b develop "${remote}"`,
      `git init -q -b develop . && git remote add origin "${remote}"`,
      `${g} commit -q --allow-empty -m base && git push -q origin develop`,
      `git checkout -q -b feature/5-x && printf 'one\\ntwo\\n' > f.txt && git add f.txt && ${g} commit -q -m story`,
      `git checkout -q develop && ${g} merge -q --no-ff -m "Merge #5" feature/5-x`,
      `echo feature/5-x > "{{run.dir}}/feature-branch" && git rev-parse HEAD > "{{run.dir}}/develop-tested"`,
    ].join(" && ");
    const real = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
    // the generated steps as they are; only the repository sign-in is not needed for a local remote
    const own = (id: string) => ({ ...real.steps.find((s) => s.id === id)!, repo_access: undefined });
    const flow = JSON.stringify({
      name: "t",
      workspace: "empty",
      vars: { ...real.vars, delete_merged_branches: "no" },
      steps: [
        { id: "setup", type: "shell", run: setup, on_success: "merge_approval_facts" },
        own("merge_approval_facts"),
        own("merge_approval"),
        own("merge_approval_turn"),
        { ...own("push_develop"), routes: [], on_success: "end" },
      ],
    });
    const gate = yesFor();
    let before = "";
    supply({ name: "fake", ask: (r, signal) => ((before = remoteDevelop()), gate.ask(r, signal)) });
    const s = await run(flow);
    expect(s.status, `${s.reason}\n${s.history.at(-1)?.output}`).toBe("succeeded");
    expect(s.history.map((h) => h.id)).toEqual(["setup", "merge_approval_facts", "merge_approval", "merge_approval_turn", "push_develop"]);
    const asked = gate.calls[0]!.change!;
    expect(asked).toMatchObject({ base: before, files: 1, added: 2, removed: 0 });
    expect(asked.commit).toBe(readFileSync(join(s.runDir, "develop-tested"), "utf8").trim());
    expect(remoteDevelop()).toBe(asked.commit);
    expect(asked.commit).not.toBe(before); // nothing was pushed before the yes
    expect(records(s.runDir)).toMatchObject([{ outcome: "yes", commit: asked.commit }]);
  });

  it("facts for another commit than HEAD: the gate is never asked, and the stop is recorded", async () => {
    const gate = yesFor();
    supply(gate);
    const s = await run(flowOf(FACTS('"' + "d".repeat(40) + '"')));
    expect(s.status).toBe("stopped");
    expect(s.reason).toContain("not the commit in the workspace");
    expect(gate.calls).toHaveLength(0);
    expect(records(s.runDir)).toMatchObject([{ outcome: "none", reason: expect.stringContaining("not the commit in the workspace") }]);
  });

  it("an old approval is removed before the gate is asked, and a resume asks again", async () => {
    const gate = { name: "fake", calls: 0, ask: (): OutsideGateAnswer => (gate.calls++, { state: "refused", reason: "no" }) };
    supply(gate);
    const s = await run(flowOf(same));
    expect(s.status).toBe("stopped");
    resetOutsideGates();
    const yes = yesFor();
    supply(yes);
    const r = await resumeRun({ runId: s.runId, runsDir, claudeBin, config });
    expect(r.status).toBe("succeeded");
    expect(yes.calls).toHaveLength(1);
    expect(existsSync(join(s.runDir, APPROVED_FILE))).toBe(true);
  });

  it("a gate name that is not valid stops the run without asking, and the stop is recorded", async () => {
    const gate = yesFor();
    supply(gate);
    const s = await run(flowOf(same), "Bad Name");
    expect(s.status).toBe("stopped");
    expect(s.reason).toContain("gate name is not valid");
    expect(gate.calls).toHaveLength(0);
    expect(records(s.runDir)).toHaveLength(1);
  });

  it("a missing plugin stops the run, with no approval", async () => {
    const s = await run(flowOf(same));
    expect(s.status).toBe("stopped");
    expect(s.reason).toContain("no plugin supplies");
    expect(existsSync(join(s.runDir, APPROVED_FILE))).toBe(false);
  });

  it("a reason that holds a registered secret is not written to the record", async () => {
    // a clearly fake placeholder, registered as a hidden value of this process
    const hidden = "fake-hidden-value-for-the-test-0001";
    resetRedactCache(); // it also forgets the value sources, so it comes before the registration
    hideValueSource("merge-approval-run-test", () => [hidden]);
    supply({ name: "fake", ask: () => ({ state: "refused", reason: `see ${hidden}` }) });
    const s = await run(flowOf(same));
    resetRedactCache();
    expect(JSON.stringify(records(s.runDir))).not.toContain(hidden);
    expect(records(s.runDir)).toHaveLength(1);
  });
});

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approve } from "../src/engine/risky-approval.js";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import type { Flow, Step } from "../src/flow/schema.js";
import { cleanupStory, story } from "./helpers/risky-story.js";

// Executed routes of a recheck after the code changed again (#1130). The steps that decide (commit, risky_approve, the gates,
// risky_back_stop) are the real ones, in a real git repository; the chain tests, the reviews and the merge and push steps are
// stubs with the real control fields (routes, on_success, on_failure, jump_only, max_visits).
// test-budget: more than 20 s — every case is a whole run of real steps in a real git repository: the routes between them are what is tested.
const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const real = loadFlow("issue-gitflow", process.cwd()).flow;
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "risky-recheck-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  cleanupStory();
});

const CONTROL = ["routes", "on_success", "on_failure", "jump_only", "max_visits", "timeout_sec"] as const;
type Loose = Record<string, unknown>;
const of = (id: string) => real.steps.find((s) => s.id === id)! as unknown as Loose;
const control = (id: string): Loose => Object.fromEntries(CONTROL.filter((k) => of(id)[k] !== undefined).map((k) => [k, of(id)[k]]));
/** A step of the real flow, as it is (the repository grant is not needed here), with its next step when it has none. */
const keep = (id: string, next?: string): Step => {
  const s = structuredClone(of(id));
  delete s["repo_access"];
  if (next && s["on_success"] === undefined) s["on_success"] = next;
  return s as unknown as Step;
};
/** A stub with the control fields of the real step. */
const stub = (id: string, run: string, over: Loose = {}): Step => ({ id, type: "shell", run, ...control(id), ...over }) as unknown as Step;
const plain = (id: string, run: string, over: Loose = {}): Step => ({ id, type: "shell", run, ...over }) as unknown as Step;

const report = (status: string, result: string) =>
  JSON.stringify({ version: 1, status, notes: [], blocked: false, areas: [{ name: "core", paths: ["src/"], changed: ["src/story.ts"], more: 0 }], tests: [{ file: "tests/core.test.js", areas: ["core"], result, detail: "" }] });
const CHECK_OK = `printf '%s' '${report("ok", "passed")}' > "{{run.dir}}/risky-check.json"; echo "RISKY: ok"`;
const CHECK_MISSING = `printf '%s' '${report("missing", "failed")}' > "{{run.dir}}/risky-check.json"; echo "RISKY: missing"; echo "NEXT: risky_round"`;
const APPROVE = "echo 'looks fine'; echo 'SEVERITY: none'; echo 'VERDICT: APPROVE'";
const MEDIUM = "echo '[medium] src/c.ts:3 a hang'; echo 'SEVERITY: medium'; echo 'VERDICT: CHANGES'";

const exec = (steps: Step[], dir: string) => {
  const flow = { ...real, steps, workspace: "inplace" } as Flow;
  return runFlow(flow, {
    task: "t", repo: dir, runsDir: join(tmp, "runs"), claudeBin,
    vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "local:x-00000000", issue: "6", test_slots: "0" },
  });
};
type Summary = Awaited<ReturnType<typeof exec>>;
// risky_collect (#1755) is the step between a review and its next step; the cases tell the steps around it
const ids = (s: Summary) => s.history.map((h) => h.id).filter((id) => id !== "risky_collect");
const runDirOf = (s: Summary) => s.runDir;

describe("before the commit: code changed after the approval (fix_fixed_tests)", () => {
  it("commit asks for the recheck, risky_approve goes back to final_guard, and then the commit is made", async () => {
    const st = story();
    st.write("src/work.ts", "work\n");
    const before = st.git("rev-parse", "HEAD");
    const s = await exec([
      plain("start", "echo start", { on_success: "risky_approve" }),
      keep("risky_approve"),
      // fixes the failing tests after the approval, once
      plain("docs", 'if [ ! -f "{{run.dir}}/fixed" ]; then echo fixed > "{{run.dir}}/fixed"; echo "the fix" > src/work.ts; fi; echo docs', { on_success: "final_guard" }),
      plain("final_guard", "echo guard", { on_success: "commit" }),
      keep("commit", "done"),
      plain("done", "echo done", { on_success: "end" }),
      stub("risky_check", CHECK_OK),
      stub("reliability_review", APPROVE),
      keep("risky_collect"),
    ], st.dir);
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual([
      "start", "risky_approve", "docs", "final_guard", "commit", "risky_check", "reliability_review", "risky_approve", "final_guard", "commit", "done",
    ]);
    expect(st.git("rev-list", "--count", `${before}..HEAD`)).toBe("1");
    expect(st.git("show", "HEAD:src/work.ts")).toBe("the fix");
  });

  it("a change to documentation only does not send the run back", async () => {
    const st = story();
    st.write("src/work.ts", "work\n");
    const s = await exec([
      plain("start", "echo start", { on_success: "risky_approve" }),
      keep("risky_approve"),
      plain("docs", 'echo "words" > docs/NEW.md; echo docs', { on_success: "final_guard" }),
      plain("final_guard", "echo guard", { on_success: "commit" }),
      keep("commit", "done"),
      plain("done", "echo done", { on_success: "end" }),
    ], st.dir);
    expect(ids(s)).toEqual(["start", "risky_approve", "docs", "final_guard", "commit", "done"]);
    expect(st.git("show", "--stat", "--format=", "HEAD")).toContain("docs/NEW.md");
  });

  it("a recheck that finds a blocking problem is fixed in the story's rounds, then goes back", async () => {
    const st = story();
    st.write("src/work.ts", "work\n");
    const s = await exec([
      plain("start", "echo start", { on_success: "risky_approve" }),
      keep("risky_approve"),
      plain("docs", 'if [ ! -f "{{run.dir}}/fixed" ]; then echo fixed > "{{run.dir}}/fixed"; echo "the fix" > src/work.ts; fi; echo docs', { on_success: "final_guard" }),
      plain("final_guard", "echo guard", { on_success: "commit" }),
      keep("commit", "done"),
      plain("done", "echo done", { on_success: "end" }),
      // the review of the recheck finds a problem once
      stub("risky_check", CHECK_OK),
      stub("reliability_review", `if [ ! -f "{{run.dir}}/reviewed" ]; then echo 1 > "{{run.dir}}/reviewed"; ${MEDIUM}; else ${APPROVE}; fi`),
      keep("reliability_question"),
      keep("risky_collect"),
      keep("risky_round"),
      stub("address_reliability", 'echo "addressed" > src/work.ts; echo addressed'),
      stub("run_tests_3", "echo tests pass"),
    ], st.dir);
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual([
      "start", "risky_approve", "docs", "final_guard", "commit",
      "risky_check", "reliability_review", "reliability_question", "risky_round", "address_reliability", "run_tests_3", "risky_check", "reliability_review", "risky_approve",
      "final_guard", "commit", "done",
    ]);
    expect(st.git("show", "HEAD:src/work.ts")).toBe("addressed");
  });

  it("the rounds are the story's: a third one fails the run, with nothing committed", async () => {
    const st = story();
    st.write("src/work.ts", "work\n");
    const before = st.git("rev-parse", "HEAD");
    const s = await exec([
      plain("start", "echo start", { on_success: "risky_approve" }),
      keep("risky_approve"),
      plain("docs", 'if [ ! -f "{{run.dir}}/fixed" ]; then echo fixed > "{{run.dir}}/fixed"; echo "the fix" > src/work.ts; fi; echo docs', { on_success: "final_guard" }),
      plain("final_guard", "echo guard", { on_success: "commit" }),
      keep("commit", "done"),
      plain("done", "echo done", { on_success: "end" }),
      stub("risky_check", CHECK_MISSING),
      keep("risky_round"),
      stub("fix_chain", 'echo "x$RANDOM" > src/work.ts; echo fixed chain'),
      stub("run_tests_3", "echo tests pass"),
    ], st.dir);
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/risky_round.*exceeded max_visits \(2\)/);
    expect(st.git("rev-parse", "HEAD")).toBe(before);
  });
});

describe("before develop is pushed: a repair of the merge after the approval (resolve_conflicts, fix_develop)", () => {
  const prepare = (stale: string) => {
    const st = story();
    approve(st.dir, st.runDir);
    st.merge();
    writeFileSync(st.file("risky-stale"), stale);
    const start = plain("start", `cp -R "${st.runDir}/." "{{run.dir}}/"`, { on_success: "risky_gate_develop" });
    // what merge_develop does: a fresh develop with the feature branch merged in
    const merge = stub("merge_develop", 'git checkout -q -B develop origin/develop && git merge --no-ff -q -m "Merge #6" feature/6-x && echo "MERGED"', { on_success: "test_develop" });
    return { st, start, merge };
  };

  it("the merge goes back to the chain tests and the reliability review, then to develop again, and is pushed", async () => {
    const { st, start, merge } = prepare("src/c.ts\n");
    const s = await exec([
      start,
      keep("risky_gate_develop"),
      stub("risky_check", CHECK_OK),
      stub("reliability_review", APPROVE),
      keep("risky_collect"),
      keep("risky_approve"),
      merge,
      plain("test_develop", "echo tests pass", { on_success: "risky_gate_develop" }),
      keep("merge_approval_facts"), // no merge_approval_gate is set: it goes straight on to the push (#1722)
      plain("push_develop", "echo pushed", { on_success: "end" }),
    ], st.dir);
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual([
      "start", "risky_gate_develop", "risky_check", "reliability_review", "risky_approve", "merge_develop", "test_develop", "risky_gate_develop", "merge_approval_facts", "push_develop",
    ]);
    // develop was given up while the merge was checked: the remote develop was never moved by this run
    expect(st.git("--git-dir", st.remote, "rev-parse", "develop")).toBe(readFileSync(st.file("develop-before"), "utf8").trim());
  });

  it("a chain test that fails is fixed in a bounded loop, or the run fails with the work kept on the feature branch", async () => {
    const { st, start, merge } = prepare("src/c.ts\n");
    const s = await exec([
      start,
      keep("risky_gate_develop"),
      stub("risky_check", CHECK_MISSING),
      keep("risky_round"),
      stub("fix_chain", "echo fixed chain"),
      stub("run_tests_3", "echo tests pass"),
      keep("risky_approve"),
      merge,
      plain("test_develop", "echo tests pass", { on_success: "risky_gate_develop" }),
      plain("push_develop", "echo pushed", { on_success: "end" }),
    ], st.dir);
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/risky_round.*exceeded max_visits \(2\)/);
    expect(ids(s)).not.toContain("push_develop");
    expect(st.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/6-x");
    expect(st.git("--git-dir", st.remote, "rev-parse", "develop")).toBe(readFileSync(st.file("develop-before"), "utf8").trim());
  });

});

describe("hotfix: a repair of the merge of main after the approval (resolve_back, fix_back)", () => {
  const prepare = () => {
    const st = story();
    approve(st.dir, st.runDir);
    st.merge();
    writeFileSync(st.file("risky-stale"), "src/c.ts\n");
    return { st, start: plain("start", `cp -R "${st.runDir}/." "{{run.dir}}/"`, { on_success: "risky_gate_back" }) };
  };
  const hotfixDone = plain("hotfix_done", "echo done", { on_success: "end" });
  const pushBack = plain("push_back", "echo pushed", { on_success: "hotfix_done" });

  it("a reliability review that approves lets the merge be pushed", async () => {
    const { st, start } = prepare();
    const s = await exec([
      start, keep("risky_gate_back"), stub("risky_check_back", CHECK_OK), stub("reliability_review_back", APPROVE), keep("risky_approve"), keep("backmerge_approval_facts"), pushBack, hotfixDone,
    ], st.dir);
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(["start", "risky_gate_back", "risky_check_back", "reliability_review_back", "risky_approve", "backmerge_approval_facts", "push_back", "hotfix_done"]);
  });

  it("a blocking finding never pushes: develop stays without the fix", async () => {
    const { st, start } = prepare();
    const s = await exec([
      start, keep("risky_gate_back"), stub("risky_check_back", CHECK_OK), stub("reliability_review_back", MEDIUM), keep("risky_back_stop"), pushBack, hotfixDone,
    ], st.dir);
    expect(ids(s)).toEqual(["start", "risky_gate_back", "risky_check_back", "reliability_review_back", "risky_back_stop", "hotfix_done"]);
    expect(readFileSync(join(runDirOf(s), "develop-behind"), "utf8")).toContain("repaired after the reliability approval");
  });

  it("a failed chain test never pushes", async () => {
    const { st, start } = prepare();
    const s = await exec([
      start, keep("risky_gate_back"), stub("risky_check_back", CHECK_MISSING), stub("reliability_review_back", APPROVE), keep("risky_back_stop"), pushBack, hotfixDone,
    ], st.dir);
    expect(ids(s)).toEqual(["start", "risky_gate_back", "risky_check_back", "risky_back_stop", "hotfix_done"]);
  });

  it("a check that gives no proof (no slot, deadline) never pushes either", async () => {
    const { st, start } = prepare();
    const s = await exec([
      start, keep("risky_gate_back"), stub("risky_check_back", "echo 'risky check: the chain tests could not be checked'; exit 1"), keep("risky_back_stop"), pushBack, hotfixDone,
    ], st.dir);
    expect(ids(s)).toEqual(["start", "risky_gate_back", "risky_check_back", "risky_back_stop", "hotfix_done"]);
  });
});


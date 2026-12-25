import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { ShellStep } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { cleanupStory, story } from "./helpers/risky-story.js";

// The security gate (#1720) on the way to the remotes: each delivery step is run alone in a real repository with a bare remote, and
// pushes only the commit the gate approved (merge-gate/approved). No server, no agent.
// test-budget: every case runs a real generated step (git, a node process or two) in its own repository, about 1 s a case.
afterAll(cleanupStory);

const flow = loadFlow("issue-gitflow", process.cwd()).flow;
const release = loadFlow("release-daily", process.cwd()).flow;
const stepOf = (f: typeof flow, id: string) => f.steps.find((s) => s.id === id) as ShellStep & { routes?: Array<{ if: string; goto: string }> };
const fakeScanner = `node ${resolve("tests/fixtures/fake-sarif-scanner.mjs")}`;
type Story = ReturnType<typeof story>;

const step = (id: string, st: Story, vars: Record<string, string> = {}, env: Record<string, string> = {}) =>
  runShellStepAlone({
    flow, stepId: id, workspace: st.dir, runDir: st.runDir, runId: "r1", env,
    vars: {
      develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "acme/app", issue: "6", test_slots: "0",
      reuse_test_results: "no", delete_merged_branches: "no", close_when_merged: "no", test_cmd: "true", merge_gate_cmds: "scan-a", ...vars,
    },
  });
const head = (st: Story) => st.git("rev-parse", "HEAD");
const remoteRef = (st: Story, ref: string) => st.git("--git-dir", st.remote, "rev-parse", ref);
const approve = (st: Story, sha: string) => {
  mkdirSync(st.file("merge-gate"), { recursive: true });
  writeFileSync(st.file("merge-gate/approved"), `${sha}\n`);
};
// the merge into develop, tested (what test_develop leaves behind)
const develop = (st: Story) => {
  st.merge();
  writeFileSync(st.file("develop-tested"), `${head(st)}\n`);
};
const NOT_THE_COMMIT = "0".repeat(40);

describe.concurrent("push_develop with the gate set", () => {
  it("pushes the commit the gate approved", async () => {
    const st = story({ config: "" });
    develop(st);
    approve(st, head(st));
    const r = await step("push_develop", st);
    expect(r.exitCode, r.output).toBe(0);
    expect(remoteRef(st, "develop")).toBe(head(st));
  });

  it("refuses a commit the gate did not approve, and pushes nothing", async () => {
    const st = story({ config: "" });
    develop(st);
    approve(st, NOT_THE_COMMIT);
    const r = await step("push_develop", st);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("the security gate did not approve this merge result");
    expect(remoteRef(st, "develop")).toBe(readFileSync(st.file("develop-before"), "utf8").trim());
  });

  it("is not stopped by a gate that is off", async () => {
    const st = story({ config: "" });
    develop(st);
    const r = await step("push_develop", st, { merge_gate_cmds: "" });
    expect(r.exitCode, r.output).toBe(0);
    expect(remoteRef(st, "develop")).toBe(head(st));
  });
});

describe.concurrent("test_develop sends a commit the gate did not scan to be scanned (a batch cut down to the commit that passed)", () => {
  it("says MERGE_RESCAN when the tested commit is not the approved one", async () => {
    const st = story({ config: "" });
    st.merge();
    approve(st, NOT_THE_COMMIT);
    const r = await step("test_develop", st);
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toMatch(/^MERGE_RESCAN: /m);
  });

  it("says nothing when the tested commit is the approved one", async () => {
    const st = story({ config: "" });
    st.merge();
    approve(st, head(st));
    const r = await step("test_develop", st);
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).not.toContain("MERGE_RESCAN");
  });

  it("says nothing with the gate off", async () => {
    const st = story({ config: "" });
    st.merge();
    const r = await step("test_develop", st, { merge_gate_cmds: "" });
    expect(r.output).not.toContain("MERGE_RESCAN");
  });
});

describe.concurrent("the hotfix path with the gate set", () => {
  /** What merge_main does: main from the remote, the feature branch merged into it; tested. */
  const hotfix = (st: Story) => {
    st.git("push", "-q", "origin", "develop:main");
    st.git("fetch", "-q", "origin");
    st.git("checkout", "-q", "-B", "main", "origin/main");
    st.git("merge", "--no-ff", "-q", "-m", "Merge #6", "feature/6-x");
    writeFileSync(st.file("hotfix"), "");
    writeFileSync(st.file("main-tested"), `${head(st)}\n`);
  };
  const on = { FACTORY_HOTFIX: "on" };

  it("push_main pushes the approved commit", async () => {
    const st = story({ config: "" });
    hotfix(st);
    approve(st, head(st));
    const r = await step("push_main", st, {}, on);
    expect(r.exitCode, r.output).toBe(0);
    expect(remoteRef(st, "main")).toBe(head(st));
  });

  it("push_main refuses a commit the gate did not approve, and pushes nothing", async () => {
    const st = story({ config: "" });
    hotfix(st);
    const before = remoteRef(st, "main");
    approve(st, NOT_THE_COMMIT);
    const r = await step("push_main", st, {}, on);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("the security gate did not approve this merge result of main");
    expect(remoteRef(st, "main")).toBe(before);
  });

  it("push_back leaves develop behind when the gate did not approve, and pushes nothing", async () => {
    const st = story({ config: "" });
    develop(st);
    writeFileSync(st.file("back-tested"), `${head(st)}\n`);
    approve(st, NOT_THE_COMMIT);
    const r = await step("push_back", st, {}, on);
    expect(r.output).toMatch(/^DEVELOP_BEHIND: the security gate did not approve this merge result of develop, so nothing was pushed$/m);
    expect(remoteRef(st, "develop")).toBe(readFileSync(st.file("develop-before"), "utf8").trim());
  });

  it("push_back pushes the approved commit", async () => {
    const st = story({ config: "" });
    develop(st);
    writeFileSync(st.file("back-tested"), `${head(st)}\n`);
    approve(st, head(st));
    const r = await step("push_back", st, {}, on);
    expect(r.output, r.output).not.toContain("did not approve");
    expect(remoteRef(st, "develop")).toBe(head(st));
  });

  /** A merge result that holds a finding the scanner reports: the story commit adds a marker line. */
  const marked = (st: Story) => {
    st.write("m.txt", "UNSAFE_EVAL_FIXTURE\n");
    st.commit("a finding");
    st.merge();
  };

  it("merged_back_scan_gate: a finding in main merged into develop leaves develop behind, and the run goes on", async () => {
    const st = story({ config: "" });
    marked(st);
    const r = await step("merged_back_scan_gate", st, { merge_gate_cmds: fakeScanner });
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toMatch(/^DEVELOP_BEHIND: the security gate blocked develop with main merged in/m);
    expect(readFileSync(st.file("develop-behind"), "utf8")).toContain("security gate blocked");
    expect(existsSync(st.file("merge-gate/approved"))).toBe(false);
  });

  it("merged_main_scan_gate: a finding in the merge result on main blocks, and approves nothing", async () => {
    const st = story({ config: "" });
    marked(st);
    st.git("update-ref", "refs/remotes/origin/main", "HEAD^1");
    const r = await step("merged_main_scan_gate", st, { merge_gate_cmds: fakeScanner });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("m.txt:1");
    expect(existsSync(st.file("merge-gate/approved"))).toBe(false);
  });

  it("merged_scan_gate approves the commit it scanned, which push_develop then pushes (the real chain)", async () => {
    const st = story({ config: "" });
    st.merge();
    const gate = await step("merged_scan_gate", st, { merge_gate_cmds: fakeScanner });
    expect(gate.exitCode, gate.output).toBe(0);
    expect(readFileSync(st.file("merge-gate/approved"), "utf8").trim()).toBe(head(st));
    writeFileSync(st.file("develop-tested"), `${head(st)}\n`);
    const push = await step("push_develop", st, { merge_gate_cmds: fakeScanner });
    expect(push.exitCode, push.output).toBe(0);
    expect(remoteRef(st, "develop")).toBe(head(st));
  });
});

describe("the wiring", () => {
  const goto = (id: string, text: string) => stepOf(flow, id).routes?.find((r) => new RegExp(r.if, "m").test(text))?.goto;

  it("main and the merge back are scanned, a leftover commit and a repair too", () => {
    expect(stepOf(flow, "merge_main").on_success).toBe("merged_main_scan_gate");
    expect(goto("merge_main", "MERGE_CHANGED")).toBe("merge_scan_gate");
    expect(stepOf(flow, "merged_main_scan_gate").on_success).toBe("test_main");
    for (const id of ["merge_back", "finish_back", "check_merge_back", "commit_back_fix"]) expect(stepOf(flow, id).on_success, id).toBe("merged_back_scan_gate");
    expect(stepOf(flow, "merged_back_scan_gate").on_success).toBe("test_back");
    expect(goto("merged_back_scan_gate", "DEVELOP_BEHIND: x")).toBe("hotfix_done");
  });

  it("a batch cut down by test_develop is scanned before it is pushed", () => {
    expect(goto("test_develop", "MERGE_RESCAN: x")).toBe("batch_scan_gate");
    expect(stepOf(flow, "batch_scan_gate").on_success).toBe("risky_gate_develop");
  });

  it("the SonarQube delivery of release-daily is scanned, and pushed only when the scan approved it", () => {
    const text = (id: string) => String(stepOf(release, id).run);
    expect(release.vars.merge_gate_cmds).toBe("");
    expect(release.vars.merge_gate_level).toBe("error");
    expect(stepOf(release, "sonar_deliver_risky").on_success).toBe("sonar_deliver_scan");
    expect(stepOf(release, "sonar_deliver_scan").on_success).toBe("sonar_deliver_tests");
    // a block ends the delivery (develop stays as it was, the release goes on); it does not fail the release
    expect(stepOf(release, "sonar_deliver_scan").on_failure).toBe("sonar_deliver_end");
    expect(text("sonar_deliver_scan")).toContain("merge-scan-gate.mjs");
    expect(text("sonar_deliver_push")).toContain("merge-gate/approved");
    expect(text("sonar_deliver_tests")).not.toContain("MERGE_RESCAN");
  });
});

describe.concurrent("the SonarQube delivery with the gate set", () => {
  const sonar = (id: string, st: Story, vars: Record<string, string> = {}) =>
    runShellStepAlone({
      flow: release, stepId: id, workspace: st.dir, runDir: st.runDir, runId: "r1",
      vars: { develop_branch: "develop", github_repo: "acme/app", test_slots: "0", reuse_test_results: "no", test_cmd: "true", merge_gate_cmds: "scan-a", ...vars },
    });

  it("sonar_deliver_scan: a finding in the merge of the fixes blocks it, and approves nothing", async () => {
    const st = story({ config: "" });
    st.write("m.txt", "UNSAFE_EVAL_FIXTURE\n");
    st.commit("a finding");
    st.merge();
    const r = await sonar("sonar_deliver_scan", st, { merge_gate_cmds: fakeScanner });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("m.txt:1");
    expect(existsSync(st.file("merge-gate/approved"))).toBe(false);
  });

  it("sonar_deliver_push refuses a commit the scan did not approve, and pushes the approved one", async () => {
    const st = story({ config: "" });
    develop(st);
    const before = readFileSync(st.file("develop-before"), "utf8").trim();
    const refused = await sonar("sonar_deliver_push", st);
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain("the security gate did not approve this merge result");
    expect(remoteRef(st, "develop")).toBe(before);
    approve(st, head(st));
    const pushed = await sonar("sonar_deliver_push", st);
    expect(pushed.output).not.toContain("did not approve");
    expect(remoteRef(st, "develop")).toBe(head(st));
  });
});

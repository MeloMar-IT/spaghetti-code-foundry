import { afterAll, describe, expect, it } from "vitest";
import { cleanupRigs, mergeFlow, mergeRig, SCANNER, stepOf } from "./helpers/merge-rig.js";

// The three steps of blocks/merge.yaml (#1861), each run alone with the fake gh (runShellStepAlone). The routes between them and the whole
// decision are in merge-chain.test.ts.
// test-budget: each case runs a generated shell step in its own repository (git, and one or two node processes), a few tenths of a second.
afterAll(cleanupRigs);

describe("the shape of the block", () => {
  it("has the three shell steps in order, with the repository sign-in only where it is needed", () => {
    expect(mergeFlow.steps.map((s) => s.id)).toEqual(["merge_check", "merge_gate", "merge"]);
    const [check, gate, merge] = [stepOf("merge_check"), stepOf("merge_gate"), stepOf("merge")];
    expect([check.repo_access, check.timeout_sec]).toEqual([true, 300]);
    expect(gate.repo_access).toBeFalsy();
    expect([gate.on_failure, gate.timeout_sec]).toEqual(["fail", 2400]);
    expect([merge.repo_access, merge.timeout_sec]).toEqual([true, 300]);
    expect(merge.on_failure).toBeUndefined();
    expect(merge.routes).toEqual([{ if: "^MERGE_RECHECK:", goto: "merge_check" }]);
    expect(check.max_visits).toBe(5);
    expect(mergeFlow.vars).toMatchObject({ merge_gate_cmds: "", merge_gate_level: "error" });
  });
});

describe.concurrent("merge_check", () => {
  it("passes for a PR approved on its head: writes the head and the base, and fetches the base", async () => {
    const rig = mergeRig();
    const r = await rig.run("merge_check");
    expect(r.exitCode, r.output + r.stderr).toBe(0);
    expect(rig.read("merge-pr-head")).toBe(rig.head());
    expect(rig.read("merge-pr-base")).toBe("main");
    expect(rig.git("rev-parse", "origin/main")).toMatch(/^[0-9a-f]{40}$/);
  });

  it("stops without writing the head or the base when the decision is not APPROVED", async () => {
    const rig = mergeRig();
    rig.pr.reviewDecision = "REVIEW_REQUIRED";
    const r = await rig.run("merge_check");
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("not approved yet");
    expect(rig.has("merge-pr-base")).toBe(false);
    expect(rig.has("merge-pr-head")).toBe(false);
  });

  it("stops when the only approval is on an earlier commit", async () => {
    const rig = mergeRig();
    rig.pr.approvedOn = ["b".repeat(40)];
    const r = await rig.run("merge_check");
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("earlier commit");
    expect(rig.has("merge-pr-base")).toBe(false);
  });

  it("stops when the checkout is not at the head of the PR", async () => {
    const rig = mergeRig();
    rig.pr.headRefOid = "c".repeat(40);
    const r = await rig.run("merge_check");
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("not at the head commit");
    expect(rig.has("merge-pr-base")).toBe(false);
  });

  it("stops for a closed PR, and for a merged one that this run did not check", async () => {
    const closed = mergeRig();
    closed.pr.state = "CLOSED";
    const a = await closed.run("merge_check");
    expect(a.exitCode).toBe(1);
    expect(closed.has("merge-pr-base")).toBe(false);
    const merged = mergeRig();
    merged.pr.state = "MERGED";
    const b = await merged.run("merge_check");
    expect(b.exitCode).toBe(1);
    expect(b.output).toContain("not on a head commit this run checked");
  });

  it("accepts a merged PR when the run files record that head (a resumed run)", async () => {
    const rig = mergeRig();
    rig.pr.state = "MERGED";
    rig.write("merge-pr-head", `${rig.head()}\n`);
    const r = await rig.run("merge_check");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain(`PR already merged on ${rig.head()}`);
  });

  it("stops when the state cannot be read, and when the read hangs", async () => {
    const down = mergeRig();
    const a = await down.run("merge_check", { env: { FAKE_GH_PR_MERGE_STATE: "" } });
    expect(a.exitCode).toBe(1);
    expect(down.has("merge-pr-base")).toBe(false);
    const hung = mergeRig();
    const b = await hung.run("merge_check", { env: { FAKE_GH_HANG: "1" }, timeoutMs: 1500 });
    expect(b.timedOut).toBe(true);
    expect(hung.has("merge-pr-base")).toBe(false);
  });

  it("removes the approval of an earlier check", async () => {
    const rig = mergeRig();
    rig.write("merge-gate/approved", `${"d".repeat(40)}\n`);
    rig.pr.reviewDecision = "CHANGES_REQUESTED";
    await rig.run("merge_check");
    expect(rig.has("merge-gate/approved")).toBe(false);
  });
});

describe.concurrent("merge_gate", () => {
  it("is off with no scanners, a comment line or off, and says so", async () => {
    for (const cmds of ["", "# nothing yet\n", "off", "None"]) {
      const rig = mergeRig();
      const r = await rig.run("merge_gate", { vars: { merge_gate_cmds: cmds } });
      expect(r.exitCode, cmds).toBe(0);
      expect(r.output, cmds).toContain("security gate: off");
    }
  });

  it("blocks for a base the repository does not know", async () => {
    const rig = mergeRig();
    rig.write("merge-pr-base", "nowhere\n");
    const r = await rig.run("merge_gate", { vars: { merge_gate_cmds: "true" } });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("MERGE_GATE: blocked");
  });

  it("blocks when the check wrote no base", async () => {
    const rig = mergeRig();
    const r = await rig.run("merge_gate", { vars: { merge_gate_cmds: "true" } });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("base branch");
  });

  it("blocks whatever merge_gate_cmds says when the repository config could not be read", async () => {
    for (const cmds of ["", SCANNER]) {
      const rig = mergeRig();
      const r = await rig.run("merge_gate", { vars: { merge_gate_cmds: cmds, repo_config_error: "invalid repo config" } });
      expect(r.exitCode, cmds).toBe(1);
      expect(r.output, cmds).toContain("repository config could not be read");
    }
  });

  it("is not skipped by a marker file a step could have written", async () => {
    const rig = mergeRig();
    rig.write("merge-pr-merged", "");
    const r = await rig.run("merge_gate", { vars: { merge_gate_cmds: SCANNER } });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("base branch");
  });
});

describe.concurrent("merge", () => {
  const checked = (rig: ReturnType<typeof mergeRig>) => {
    rig.write("merge-pr-head", `${rig.head()}\n`);
    rig.write("merge-pr-base", "main\n");
  };
  const mergeCall = (rig: ReturnType<typeof mergeRig>) => `gh pr merge feat --repo o/r --squash --delete-branch --match-head-commit ${rig.head()}`;

  it("merges exactly the checked commit when the gate is off", async () => {
    const rig = mergeRig();
    checked(rig);
    const r = await rig.run("merge");
    expect(r.exitCode, r.output + r.stderr).toBe(0);
    expect(rig.merges()).toEqual([mergeCall(rig)]);
    expect(r.output).toContain("merged");
  });

  it("with the gate on, merges only when the approval is the head", async () => {
    const ok = mergeRig();
    checked(ok);
    ok.write("merge-gate/approved", `${ok.head()}\n`);
    const a = await ok.run("merge", { vars: { merge_gate_cmds: SCANNER } });
    expect(a.exitCode, a.output).toBe(0);
    expect(ok.merges()).toEqual([mergeCall(ok)]);

    const none = mergeRig();
    checked(none);
    const b = await none.run("merge", { vars: { merge_gate_cmds: SCANNER } });
    expect(b.exitCode).toBe(1);
    expect(none.merges()).toEqual([]);

    const other = mergeRig();
    checked(other);
    other.write("merge-gate/approved", `${"e".repeat(40)}\n`);
    const c = await other.run("merge", { vars: { merge_gate_cmds: SCANNER } });
    expect(c.exitCode).toBe(1);
    expect(c.output).toContain("did not approve");
    expect(other.merges()).toEqual([]);
  });

  it("reads the approval only from the server's copy when the environment names one", async () => {
    const rig = mergeRig();
    checked(rig);
    // the run folder holds an approval a step could have written; the named copy does not
    rig.write("merge-gate/approved", `${rig.head()}\n`);
    rig.write("server-copy", "");
    const r = await rig.run("merge", { vars: { merge_gate_cmds: SCANNER }, env: { FACTORY_MERGE_APPROVED_FILE: rig.file("server-copy") } });
    expect(r.exitCode).toBe(1);
    expect(rig.merges()).toEqual([]);
    rig.write("server-copy", `${rig.head()}\n`);
    const again = await rig.run("merge", { vars: { merge_gate_cmds: SCANNER }, env: { FACTORY_MERGE_APPROVED_FILE: rig.file("server-copy") } });
    expect(again.exitCode, again.output).toBe(0);
    expect(rig.merges()).toEqual([mergeCall(rig)]);
  });

  it("asks for a new check when the head or the base is not what was checked, and merges nothing", async () => {
    const moved = mergeRig();
    checked(moved);
    moved.pr.headRefOid = "f".repeat(40);
    const a = await moved.run("merge");
    expect(a.exitCode).toBe(0);
    expect(a.output).toMatch(/^MERGE_RECHECK:/m);
    expect(new RegExp(stepOf("merge").routes![0]!.if, "m").test(a.output)).toBe(true);
    expect(moved.merges()).toEqual([]);

    const rebased = mergeRig();
    checked(rebased);
    rebased.pr.baseRefName = "develop";
    const b = await rebased.run("merge");
    expect(b.output).toMatch(/^MERGE_RECHECK:/m);
    expect(rebased.merges()).toEqual([]);
  });

  it("stops when the approval was taken back since the check", async () => {
    const rig = mergeRig();
    checked(rig);
    rig.pr.reviewDecision = "CHANGES_REQUESTED";
    const r = await rig.run("merge");
    expect(r.exitCode).toBe(1);
    expect(rig.merges()).toEqual([]);
  });

  it("recognises a merge that already happened on the checked head, and calls no merge", async () => {
    const rig = mergeRig();
    checked(rig);
    rig.pr.state = "MERGED";
    const r = await rig.run("merge");
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain(`PR already merged on ${rig.head()}`);
    expect(rig.merges()).toEqual([]);
  });

  it("fails for a PR merged on another head, and when no head was checked", async () => {
    const other = mergeRig();
    checked(other);
    other.pr.state = "MERGED";
    other.pr.headRefOid = "a".repeat(40);
    expect((await other.run("merge")).exitCode).toBe(1);
    const unchecked = mergeRig();
    expect((await unchecked.run("merge")).exitCode).toBe(1);
    expect(other.merges()).toEqual([]);
    expect(unchecked.merges()).toEqual([]);
  });
});

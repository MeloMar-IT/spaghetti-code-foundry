import { afterAll, describe, expect, it } from "vitest";
import type { StepHarnessResult } from "../src/flow/step-harness.js";
import { cleanupRigs, mergeFlow, mergeRig, SCANNER, stepOf, type MergeRig } from "./helpers/merge-rig.js";

// The decision of the merge block (#1861) end to end: the real block, the real gate tool (tools/merge-scan-gate.mjs), a real repository
// with a bare origin and a deterministic scanner; only gh is faked. The steps are run in the order the engine would: the next step in the
// block, or the `goto` of a route that matches the output, and a step that is visited more often than its max_visits stops the run.
// test-budget: five chains of two or three steps, the gate scans two commits with a node process each; about 1 s a case.
afterAll(cleanupRigs);

interface Walk {
  trace: string[];
  last: StepHarnessResult | undefined;
  stopped: "failed" | "visit limit" | "done";
}

async function walk(rig: MergeRig, o: { gate?: boolean; start?: string; after?: (id: string, visit: number) => void; env?: Record<string, string> } = {}): Promise<Walk> {
  const order = mergeFlow.steps.map((s) => s.id);
  const visits: Record<string, number> = {};
  const trace: string[] = [];
  let id: string | undefined = o.start ?? order[0];
  let last: StepHarnessResult | undefined;
  while (id !== undefined) {
    visits[id] = (visits[id] ?? 0) + 1;
    const limit = stepOf(id).max_visits;
    if (limit !== undefined && visits[id]! > limit) return { trace, last, stopped: "visit limit" };
    last = await rig.run(id, { vars: o.gate ? { merge_gate_cmds: SCANNER } : {}, env: o.env });
    trace.push(`${id}:${last.exitCode}`);
    if (last.exitCode !== 0) return { trace, last, stopped: "failed" };
    o.after?.(id, visits[id]!);
    const route: { goto: string } | undefined = stepOf(id).routes?.find((r) => new RegExp(r.if, "m").test(last!.output));
    id = route ? route.goto : order[order.indexOf(id) + 1];
  }
  return { trace, last, stopped: "done" };
}

/** The author pushes another commit and the reviewer approves it: what the PR shows now. */
const pushNewHead = (rig: MergeRig): void => {
  rig.commit(`more-${rig.git("rev-list", "--count", "HEAD")}.txt`, "more\n");
  delete rig.pr.headRefOid;
  delete rig.pr.approvedOn;
};

describe.concurrent("the merge block, whole", () => {
  it("merges when the scan passes: the check, the gate and the merge, on the head that was scanned", async () => {
    const rig = mergeRig();
    const w = await walk(rig, { gate: true });
    expect(w.trace, w.last?.output).toEqual(["merge_check:0", "merge_gate:0", "merge:0"]);
    expect(rig.read("merge-gate/approved")).toBe(rig.head());
    expect(rig.merges()).toEqual([`gh pr merge feat --repo o/r --squash --delete-branch --match-head-commit ${rig.head()}`]);
  });

  it("merges with no scanners set, as before", async () => {
    const rig = mergeRig();
    const w = await walk(rig);
    expect(w.stopped).toBe("done");
    expect(rig.merges()).toHaveLength(1);
  });

  it("stops at the gate when the scan blocks, and the PR is not merged", async () => {
    const rig = mergeRig();
    rig.commit("bad.txt", "UNSAFE_EVAL_FIXTURE\n");
    const w = await walk(rig, { gate: true });
    expect(w.trace).toEqual(["merge_check:0", "merge_gate:1"]);
    expect(w.last?.output).toContain("MERGE_GATE: blocked");
    expect(rig.has("merge-gate/approved")).toBe(false);
    expect(rig.merges()).toEqual([]);
  });

  it("checks and scans again when the head moves after the check, and merges the new head", async () => {
    const rig = mergeRig();
    const first = rig.head();
    const w = await walk(rig, { gate: true, after: (id, visit) => { if (id === "merge_gate" && visit === 1) pushNewHead(rig); } });
    expect(w.trace).toEqual(["merge_check:0", "merge_gate:0", "merge:0", "merge_check:0", "merge_gate:0", "merge:0"]);
    expect(rig.head()).not.toBe(first);
    expect(rig.merges()).toEqual([`gh pr merge feat --repo o/r --squash --delete-branch --match-head-commit ${rig.head()}`]);
  });

  it("stops after five checks when the head keeps moving, and merges nothing", async () => {
    const rig = mergeRig();
    const w = await walk(rig, { after: (id) => { if (id === "merge_gate") pushNewHead(rig); } });
    expect(w.stopped).toBe("visit limit");
    expect(w.trace.filter((t) => t === "merge_check:0")).toHaveLength(5);
    expect(rig.merges()).toEqual([]);
  });

  it("recovers a merge whose answer got lost: the retry finds the PR merged and merges nothing again", async () => {
    const rig = mergeRig();
    // the merge happens on GitHub, then the call fails (a lost answer, a failed branch cleanup)
    const first = await walk(rig, { env: { FAKE_GH_FAIL_ON: "pr merge" } });
    expect(first.trace).toEqual(["merge_check:0", "merge_gate:0", "merge:1"]);
    expect(rig.merges()).toHaveLength(1);
    rig.pr.state = "MERGED";
    const again = await walk(rig);
    expect(again.trace, again.last?.output).toEqual(["merge_check:0", "merge_gate:0", "merge:0"]);
    expect(again.last?.output).toContain(`PR already merged on ${rig.head()}`);
    expect(rig.merges()).toHaveLength(1);
  });
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import { branchMerged, compareState } from "../src/github.js";
import { branchSourceState, HandMergeReads, HandMergeRecord, handMergeRevision, handMergeSources, type BranchSource, type HandMergeSource, type HandMergeState } from "../src/queue/hand-merged.js";
import type { BranchMergeState } from "../src/stories/store.js";
import { fakeGithub } from "./helpers/fake-github.js";

type Facts = Parameters<typeof handMergeRevision>[0];
const push = (output: string, ok = true) => ({ id: "push_feature", ok, output });
const facts = (over: Record<string, unknown> = {}) => ({ status: "failed", outputs: {}, history: [], vars: {}, finishedAt: "2026-01-01T00:00:00Z", ...over }) as never as Facts;
const o = { repo: "acme/app", develop: "develop", main: "main" };
const SHA40 = "a".repeat(40);
const SHA64 = "c".repeat(64);
const url = "https://github.com/acme/app/pull/12";
const pr: HandMergeSource = { kind: "pr", pr: 12 };
const branch = (head: string, base = "develop"): HandMergeSource => ({ kind: "branch", head, base });

describe("what to read for a run (#1679)", () => {
  it("reads the recorded pull request of the same repository, then the pushed branch", () => {
    expect(handMergeSources(facts({ outputs: { pull_request: url } }), o)).toEqual([pr]);
    expect(handMergeSources(facts({ outputs: { pull_request: "https://github.com/Acme/App/pull/12" } }), o)).toEqual([pr]);
    expect(handMergeSources(facts({ outputs: { pull_request: url }, history: [push("pushed feature/4-x")] }), o)).toEqual([pr, branch("feature/4-x")]);
  });

  it("takes the pushed commit of the same record as the branch (#1684)", () => {
    const withSha = (sha: string): HandMergeSource => ({ ...branch("feature/4-x"), sha });
    expect(handMergeSources(facts({ history: [push(`pushed feature/4-x\npushed commit ${SHA40}`)] }), o)).toEqual([withSha(SHA40)]);
    expect(handMergeSources(facts({ history: [push(`pushed feature/4-x\npushed commit ${SHA64}`)] }), o)).toEqual([withSha(SHA64)]);
    for (const bad of ["XYZ", "a".repeat(39), "A".repeat(40)]) {
      expect(handMergeSources(facts({ history: [push(`pushed feature/4-x\npushed commit ${bad}`)] }), o)).toEqual([branch("feature/4-x")]);
    }
    const fix = { id: "commit_develop_fix", ok: true, output: `pushed feature/4-x\npushed commit ${"b".repeat(40)}` };
    const flowDef = { steps: [{ id: "push_feature" }, { id: "merge_develop" }, { id: "test_develop" }, { id: "commit_develop_fix" }] };
    const history = [push(`pushed feature/4-x\npushed commit ${SHA40}`), fix];
    expect(handMergeSources(facts({ history, flowDef }), o)).toEqual([withSha("b".repeat(40))]);
  });

  it("ignores a pull request of another repository and a bad URL", () => {
    for (const bad of ["https://github.com/other/app/pull/12", `${url}/files`, "https://example.invalid/acme/app/pull/12", "https://github.com/acme/app/pull/0"]) {
      expect(handMergeSources(facts({ outputs: { pull_request: bad } }), o)).toEqual([]);
    }
  });

  it("takes the base the run was started with, else the current one; a hotfix goes into main", () => {
    const h = [push("pushed hotfix/4-x\nHOTFIX: yes")];
    expect(handMergeSources(facts({ history: h }), o)).toEqual([branch("hotfix/4-x", "main")]);
    expect(handMergeSources(facts({ history: h, vars: { main_branch: "stable" } }), o)).toEqual([branch("hotfix/4-x", "stable")]);
    expect(handMergeSources(facts({ history: [push("pushed feature/4-x")], vars: { develop_branch: "dev" } }), o)).toEqual([branch("feature/4-x", "dev")]);
  });

  it("reads no branch without a usable name or base, or after a failed push", () => {
    expect(handMergeSources(facts({ history: [push("pushed a..b")] }), o)).toEqual([]);
    expect(handMergeSources(facts({ history: [push("pushed develop")] }), o)).toEqual([]);
    expect(handMergeSources(facts({ history: [push("pushed feature/4-x")] }), { repo: o.repo, main: "main" })).toEqual([]);
    expect(handMergeSources(facts({ history: [push("pushed feature/4-x", false)] }), o)).toEqual([]);
  });

  it("reads nothing for a run that works, succeeded, is parked or merged the code itself", () => {
    const outputs = { pull_request: url };
    for (const status of ["succeeded", "running"]) expect(handMergeSources(facts({ status, outputs }), o)).toEqual([]);
    for (const status of ["stopped", "waiting", "cancelled"]) expect(handMergeSources(facts({ status, outputs }), o)).toEqual([pr]);
    expect(handMergeSources(facts({ outputs, parkedAt: "2026-01-01T00:00:00Z" }), o)).toEqual([]);
    expect(handMergeSources(facts({ outputs, history: [{ id: "push_develop", ok: true, output: "done" }] }), o)).toEqual([]);
  });

  it("drops the earlier pull request and push once the run takes up work again", () => {
    const flowDef = { steps: ["plan", "implement", "commit", "push_feature", "merge_develop", "resolve_conflicts"].map((id) => ({ id })) };
    const step = (id: string, ok = true) => ({ id, ok, output: "" });
    const delivered = [step("implement"), step("commit"), push("pushed feature/4-x")];
    const read = (...later: ReturnType<typeof step>[]) => handMergeSources(facts({ flowDef, outputs: { pull_request: url }, history: [...delivered, ...later] }), o);
    const both = [pr, branch("feature/4-x")];
    expect(read(step("merge_develop"), step("resolve_conflicts", false))).toEqual(both); // delivery of the same work
    expect(read(step("plan", false))).toEqual([]); // resumed with a new plan
    expect(read(step("implement", false))).toEqual([]);
    expect(read(step("commit"), step("push_feature", false))).toEqual([]); // new work that could not be pushed
    expect(read(step("commit_develop_fix", false))).toEqual([]);
  });

  it("drops the earlier push once a repair starts, until the repair is pushed (the shipped gitflow)", () => {
    const flowDef = loadFlow("issue-gitflow", process.cwd()).flow;
    const step = (id: string, ok = true, output = "") => ({ id, ok, output, type: flowDef.steps.find((s) => s.id === id)!.type });
    const delivered = [step("commit"), step("push_feature", true, "pushed feature/4-x"), step("merge_develop"), step("test_develop", false)];
    const read = (later: ReturnType<typeof step>[], next?: string) =>
      handMergeSources(facts({ flowDef, history: [...delivered, ...later], state: { next } }), o);
    const same = [branch("feature/4-x")];
    expect(read([step("resolve_conflicts", false)])).toEqual(same);
    expect(read([step("fix_develop", false)])).toEqual([]); // the repair failed before its commit
    expect(read([], "fix_develop")).toEqual([]); // about to start, no record
    expect(read([step("fix_develop"), step("commit_develop_fix", false)])).toEqual([]);
    const pushed = [step("fix_develop"), step("commit_develop_fix", true, "pushed feature/4-x"), step("merge_develop"), step("test_develop", false)];
    expect(read(pushed)).toEqual(same);
    expect(read([...pushed, step("fix_develop", false)])).toEqual([]);
  });

  it("does not take a pull request recorded before a new push", () => {
    const history = [push("pushed feature/4-x"), { id: "open_pr", ok: true, output: url }, push("pushed feature/4-x")];
    expect(handMergeSources(facts({ outputs: { pull_request: url }, history }), o)).toEqual([branch("feature/4-x")]);
    expect(handMergeSources(facts({ outputs: { pull_request: url }, history: history.slice(0, 2) }), o)).toEqual([pr, branch("feature/4-x")]);
  });

  it("gives a resumed or re-pushed run another revision", () => {
    const was = handMergeRevision(facts());
    expect(handMergeRevision(facts())).toBe(was);
    for (const over of [{ status: "running" }, { history: [push("pushed feature/4-x")] }, { finishedAt: "2026-01-02T00:00:00Z" }, { outputs: { pull_request: url } }]) {
      expect(handMergeRevision(facts(over))).not.toBe(was);
    }
  });
});

describe("the capped reads", () => {
  const candidates = (n: number, sources: HandMergeSource[] = [pr]) => Array.from({ length: n }, (_, i) => ({ runId: `r${i + 1}`, sources }));
  const round = async (reads: HandMergeReads, list: ReturnType<typeof candidates>, merged: string[] = []) => {
    const read: string[] = [];
    const found = await reads.next(list, async (_s, c) => { read.push(c.runId); return merged.includes(c.runId) ? "merged" : "not_merged"; });
    return { read, found: found.map((f) => f.candidate.runId) };
  };

  it("makes at most 10 reads and reaches the others in the next checks", async () => {
    const reads = new HandMergeReads();
    const list = candidates(12);
    expect((await round(reads, list)).read).toEqual(list.slice(0, 10).map((c) => c.runId));
    expect((await round(reads, list)).read).toEqual(["r11", "r12", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"]);
  });

  it("a deadline ends the round without marking the runs it did not reach", async () => {
    const reads = new HandMergeReads();
    const list = candidates(3);
    let calls = 0;
    // The fake clock: the deadline passes after the first read.
    const first = await reads.next(list, async () => { calls++; return "not_merged"; }, undefined, () => calls >= 1);
    expect(first).toEqual([]);
    expect(calls).toBe(1);
    const seen: string[] = [];
    await reads.next(list, async (_s, c) => { seen.push(c.runId); return "not_merged"; });
    expect(seen.slice(0, 2)).toEqual(["r2", "r3"]); // never read, so first; r1 was tried and waits
    expect(seen).toHaveLength(3);
  });

  it("counts the pull request and the branch of one run, and stops at a merged one", async () => {
    const reads = new HandMergeReads();
    const list = candidates(6, [pr, branch("feature/4-x")]);
    expect((await round(reads, list)).read).toHaveLength(10);
    const second = await round(reads, list, ["r6"]);
    expect(second.read.slice(0, 3)).toEqual(["r6", "r1", "r1"]);
    expect(second.found).toEqual(["r6"]);
  });

  describe("the pushed commit counts as a read (#1752)", () => {
    const gone: HandMergeSource = { kind: "branch", head: "feature/9-x", base: "develop", sha: SHA40 };
    /** A fake compare: the branch is gone, its commit is not merged. Records every call by runId. */
    const deletedBranches = () => {
      const calls: string[] = [];
      let current = "";
      const compare = async (_b: string, head: string): Promise<BranchMergeState> => { calls.push(`${current}:${head === SHA40 ? "sha" : "name"}`); return head === SHA40 ? "not_merged" : "gone"; };
      const read = (_s: HandMergeSource, c: { runId: string }, more: () => boolean) => { current = c.runId; return branchSourceState(gone, compare, () => 5000, more).then((s) => (s === "merged" ? "merged" as const : s === "unknown" ? "unknown" as const : "not_merged" as const)); };
      return { calls, read };
    };

    it("ten deleted branches cost ten reads in one check", async () => {
      const reads = new HandMergeReads();
      const list = candidates(10, [gone]);
      const f = deletedBranches();
      await reads.next(list, f.read);
      expect(f.calls).toEqual(["r1:name", "r1:sha", "r2:name", "r2:sha", "r3:name", "r3:sha", "r4:name", "r4:sha", "r5:name", "r5:sha"]);
      const g = deletedBranches();
      await reads.next(list, g.read);
      expect(g.calls.slice(0, 4)).toEqual(["r6:name", "r6:sha", "r7:name", "r7:sha"]);
      expect(g.calls).toHaveLength(10);
    });

    it("a fallback read the budget cannot pay waits for the next check", async () => {
      const reads = new HandMergeReads();
      const list = [...candidates(9), { runId: "r10", sources: [gone] }];
      const answers: Record<string, string[]> = {};
      const read = async (s: HandMergeSource, c: { runId: string }, more: () => boolean): Promise<HandMergeState> => {
        (answers[c.runId] ??= []).push(s.kind === "branch" ? String(more()) : "pr");
        return "not_merged";
      };
      await reads.next(list, read);
      // 9 pull request reads and the branch read make 10; the commit read does not fit.
      expect(answers["r10"]).toEqual(["false"]);
      const again: string[] = [];
      await reads.next(list, async (_s, c, more) => { again.push(c.runId); if (c.runId === "r10") expect(more()).toBe(true); return "not_merged"; });
      expect(again[0]).toBe("r10");
    });

    it("more() never takes a round past max, also with several sources", async () => {
      const reads = new HandMergeReads();
      let made = 0;
      const list = [{ runId: "r1", sources: [gone, pr] }];
      const found = await reads.next(list, async (_s, _c, more) => { made++; while (more()) made++; return "not_merged"; }, 2);
      expect(found).toEqual([]);
      expect(made).toBeLessThanOrEqual(2);
      // The run was cut short, so it is not marked as read: it is first at the next check, before a run that was read.
      const other = [{ runId: "r0", sources: [pr] }];
      const fresh = new HandMergeReads();
      await fresh.next(other, async () => "not_merged");
      await fresh.next([...other, ...list], async (_s, _c, more) => { while (more()) { /* spend the budget */ } return "not_merged"; }, 2);
      const seen: string[] = [];
      await fresh.next([...other, ...list], async (_s, c) => { seen.push(c.runId); return "not_merged"; }, 2);
      expect(seen).toEqual(["r1", "r1"]);
    });
  });
});

describe("the record of hand merges", () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "hand-merged-")); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const found = { runId: "r1", rev: "a", source: pr };

  it("is there after a restart, for that revision only", () => {
    const file = join(dir, "record.json");
    new HandMergeRecord(file, () => {}).set("acme/app", found);
    const after = new HandMergeRecord(file, () => {});
    expect(after.get("acme/app", "r1", "a")).toEqual(pr);
    expect(after.get("acme/app", "r1", "b")).toBeUndefined();
    expect(after.get("acme/other", "r1", "a")).toBeUndefined();
  });

  it("drops the oldest entry above 5000", () => {
    const file = join(dir, "full.json");
    const runs = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`acme/app#old${i}`, { rev: "a", source: pr }]));
    writeFileSync(file, JSON.stringify({ version: 1, runs }));
    new HandMergeRecord(file, () => {}).set("acme/app", found);
    const kept = Object.keys((JSON.parse(readFileSync(file, "utf8")) as { runs: object }).runs);
    expect([kept.length, kept[0], kept.at(-1)]).toEqual([5000, "acme/app#old1", "acme/app#r1"]);
  });

  it("keeps a finding in memory when the write fails, and writes it later", () => {
    const file = join(dir, "later", "record.json"); // the folder is not there yet: the write fails
    const logged: string[] = [];
    const record = new HandMergeRecord(file, (m) => logged.push(m));
    record.set("acme/app", found);
    expect(logged.join()).toContain("not saved");
    expect(record.get("acme/app", "r1", "a")).toEqual(pr);
    mkdirSync(join(dir, "later"));
    record.set("acme/app", { ...found, runId: "r2" });
    expect(new HandMergeRecord(file, () => {}).get("acme/app", "r1", "a")).toEqual(pr);
  });

  it("writes a kept finding at the next flush, without a new finding", () => {
    const file = join(dir, "flush", "record.json");
    const record = new HandMergeRecord(file, () => {});
    record.set("acme/app", found); // the folder is not there yet: kept in memory only
    mkdirSync(join(dir, "flush"));
    record.flush();
    expect(new HandMergeRecord(file, () => {}).get("acme/app", "r1", "a")).toEqual(pr);
  });

  it("ignores malformed entries and entries of another version", () => {
    const file = join(dir, "malformed.json");
    writeFileSync(file, JSON.stringify({ version: 1, runs: {
      "acme/app#r1": { rev: "a", source: { kind: "pr" } },
      "acme/app#r2": { rev: "a", source: { kind: "branch", head: "a..b", base: "develop" } },
      "acme/app#r3": { rev: "a", source: { kind: "pr", pr: 12 } },
    } }));
    const record = new HandMergeRecord(file, () => {});
    expect([record.get("acme/app", "r1", "a"), record.get("acme/app", "r2", "a"), record.get("acme/app", "r3", "a")]).toEqual([undefined, undefined, pr]);
    writeFileSync(file, JSON.stringify({ version: 2, runs: { "acme/app#r3": { rev: "a", source: pr } } }));
    expect(new HandMergeRecord(file, () => {}).get("acme/app", "r3", "a")).toBeUndefined();
  });

  it("keeps the pushed commit across a restart, and ignores a bad one (#1684)", () => {
    const file = join(dir, "sha.json");
    const withSha: HandMergeSource = { kind: "branch", head: "feature/4-x", base: "develop", sha: SHA40 };
    new HandMergeRecord(file, () => {}).set("acme/app", { runId: "r1", rev: "a", source: withSha });
    expect(new HandMergeRecord(file, () => {}).get("acme/app", "r1", "a")).toEqual(withSha);
    writeFileSync(file, JSON.stringify({ version: 1, runs: {
      "acme/app#r1": { rev: "a", source: { ...withSha, sha: "nothex" } },
      "acme/app#r2": { rev: "a", source: branch("feature/4-x") },
    } }));
    const record = new HandMergeRecord(file, () => {});
    expect([record.get("acme/app", "r1", "a"), record.get("acme/app", "r2", "a")]).toEqual([undefined, branch("feature/4-x")]);
  });

  it("does not write over a file it cannot read", () => {
    const file = join(dir, "a-folder");
    mkdirSync(file);
    const logged: string[] = [];
    const record = new HandMergeRecord(file, (m) => logged.push(m));
    record.set("acme/app", found);
    expect(logged.join()).toContain("not saved");
    expect(record.get("acme/app", "r1", "a")).toEqual(pr);
  });
});

describe("a branch read before its pushed commit (#1698)", () => {
  const withSha: BranchSource = { kind: "branch", head: "feature/1-x", base: "develop", sha: SHA40 };
  const noSha: BranchSource = { kind: "branch", head: "feature/1-x", base: "develop" };
  /** A fake compare that records [base, head, ms] and answers from a map by head. */
  const fake = (answers: Record<string, BranchMergeState>) => {
    const calls: [string, string, number][] = [];
    return { calls, compare: async (base: string, head: string, ms: number) => { calls.push([base, head, ms]); return answers[head] ?? "unknown"; } };
  };
  const clock = (...values: number[]) => { let i = 0; return () => values[Math.min(i++, values.length - 1)]!; };

  it("a merged branch is final", async () => {
    const f = fake({ "feature/1-x": "merged", [SHA40]: "not_merged" });
    expect(await branchSourceState(withSha, f.compare, () => 5000)).toBe("merged");
    expect(f.calls).toEqual([["develop", "feature/1-x", 5000]]);
  });

  it("a branch that is not merged is final: the commit is not read", async () => {
    const f = fake({ "feature/1-x": "not_merged", [SHA40]: "merged" });
    expect(await branchSourceState(withSha, f.compare, () => 5000)).toBe("not_merged");
    expect(f.calls).toHaveLength(1);
  });

  it("an unknown answer is final", async () => {
    const f = fake({ "feature/1-x": "unknown", [SHA40]: "merged" });
    expect(await branchSourceState(withSha, f.compare, () => 5000)).toBe("unknown");
    expect(f.calls).toHaveLength(1);
  });

  it("a gone branch with a commit reads the commit with the time that is left", async () => {
    const f = fake({ "feature/1-x": "gone", [SHA40]: "merged" });
    expect(await branchSourceState(withSha, f.compare, clock(5000, 1200))).toBe("merged");
    expect(f.calls).toEqual([["develop", "feature/1-x", 5000], ["develop", SHA40, 1200]]);
  });

  it("a gone branch without a commit stays gone", async () => {
    const f = fake({ "feature/1-x": "gone" });
    expect(await branchSourceState(noSha, f.compare, () => 5000)).toBe("gone");
    expect(f.calls).toHaveLength(1);
  });

  it("a gone branch with no time left for the commit is unknown", async () => {
    const f = fake({ "feature/1-x": "gone", [SHA40]: "merged" });
    expect(await branchSourceState(withSha, f.compare, clock(5000, 0))).toBe("unknown");
    expect(f.calls).toHaveLength(1);
  });

  it("a gone branch with an exhausted budget is unknown after one comparison (#1752)", async () => {
    const f = fake({ "feature/1-x": "gone", [SHA40]: "merged" });
    expect(await branchSourceState(withSha, f.compare, () => 5000, () => false)).toBe("unknown");
    expect(f.calls).toHaveLength(1);
  });

  it("asks for another read only when the commit is really read (#1752)", async () => {
    const asks = async (answers: Record<string, BranchMergeState>, s: BranchSource, ms: () => number) => {
      let n = 0;
      await branchSourceState(s, fake(answers).compare, ms, () => { n++; return true; });
      return n;
    };
    expect(await asks({ "feature/1-x": "merged" }, withSha, () => 5000)).toBe(0);
    expect(await asks({ "feature/1-x": "not_merged" }, withSha, () => 5000)).toBe(0);
    expect(await asks({ "feature/1-x": "unknown" }, withSha, () => 5000)).toBe(0);
    expect(await asks({ "feature/1-x": "gone" }, noSha, () => 5000)).toBe(0);
    expect(await asks({ "feature/1-x": "gone" }, withSha, clock(5000, 0))).toBe(0);
    expect(await asks({ "feature/1-x": "gone", [SHA40]: "merged" }, withSha, () => 5000)).toBe(1);
  });

  it("the first read gets a timeout of at least 1", async () => {
    const f = fake({ "feature/1-x": "merged" });
    await branchSourceState(withSha, f.compare, () => -50);
    expect(f.calls[0]![2]).toBe(1);
  });
});

describe("the comparison of a branch with its base", () => {
  let gh: ReturnType<typeof fakeGithub>;
  beforeAll(() => { gh = fakeGithub(); });
  afterAll(() => {
    delete process.env.FAKE_GH_COMPARE;
    gh.restore();
  });

  it("counts only a head with nothing of its own as merged", () => {
    for (const status of ["identical", "behind"]) expect(compareState({ status })).toBe("merged");
    for (const status of ["ahead", "diverged"]) expect(compareState({ status })).toBe("not_merged");
    for (const json of [{}, null, "behind", { status: 1 }]) expect(compareState(json)).toBe("unknown");
  });

  it("asks GitHub with encoded branch names that keep their slashes", async () => {
    process.env.FAKE_GH_COMPARE = JSON.stringify({ status: "behind" });
    await expect(branchMerged("acme/app", "develop", "feature/4-#%x", 20_000)).resolves.toBe("merged");
    expect(gh.ghLog()).toContain("gh api repos/acme/app/compare/develop...feature/4-%23%25x?per_page=1\n");
  });

  it("compares a commit SHA as the head (#1684)", async () => {
    process.env.FAKE_GH_COMPARE = JSON.stringify({ status: "behind" });
    await expect(branchMerged("acme/app", "develop", SHA40, 20_000)).resolves.toBe("merged");
    expect(gh.ghLog()).toContain(`gh api repos/acme/app/compare/develop...${SHA40}?per_page=1\n`);
  });
});

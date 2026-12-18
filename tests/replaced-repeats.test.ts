import { describe, it, expect } from "vitest";
import { replacedRepeats } from "../src/server/next.js";

const run = (runId: string, startedAt: string, over: object = {}) => ({
  runId, startedAt, flow: "epic-questions", status: "failed" as const, repo: "/w", vars: { github_repo: "acme/app" },
  source: "watcher w1 precheck #1", task: "", ...over,
});
const ids = (...runs: ReturnType<typeof run>[]) => [...replacedRepeats(runs)];

describe("replacedRepeats", () => {
  it("replaces a failed background check by a newer one of the same watcher, about any issue", () => {
    expect(ids(run("a", "1"), run("b", "2", { status: "succeeded", source: "watcher w1 precheck #2 #3" }))).toEqual(["a"]);
  });

  it("keeps the newest run, and runs of another watcher, flow or repository", () => {
    expect(ids(run("a", "1", { status: "succeeded" }), run("b", "2"))).toEqual([]);
    for (const other of [{ source: "watcher w2 precheck #1" }, { flow: "release-notes" }, { vars: { github_repo: "acme/other" } }]) {
      expect(ids(run("a", "1"), run("b", "2", other))).toEqual([]);
    }
  });

  it("replaces a one-off run only by the same task", () => {
    const task = (id: string, at: string, t: string) => run(id, at, { source: "", task: t, vars: {} });
    expect(ids(task("a", "1", "check it"), task("b", "2", "check it"))).toEqual(["a"]);
    expect(ids(task("a", "1", "check it"), task("b", "2", "check that"))).toEqual([]);
    expect(ids(task("a", "1", ""), task("b", "2", ""))).toEqual([]);
  });

  it("never hides a run that waits, and leaves runs about an issue alone", () => {
    for (const status of ["waiting", "stopped"]) expect(ids(run("a", "1", { status }), run("b", "2"))).toEqual([]);
    const issue = { vars: { github_repo: "acme/app", issue: "1" } };
    expect(ids(run("a", "1", issue), run("b", "2", issue))).toEqual([]);
  });
});

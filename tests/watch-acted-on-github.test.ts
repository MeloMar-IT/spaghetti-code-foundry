// Acting on GitHub clears the item under Your turn at the next check (#1679): one case per action, with a real watcher,
// a real scheduler (draining: a queued job stays queued) and the fake gh.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { resetIssueListReads } from "../src/queue/issue-list.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { allNext } from "../src/server/next.js";
import type { ApiContext } from "../src/server/server.js";
import { turnFor } from "../src/server/your-turn.js";
import { claudeBin, fakeGithub, oldFlowFor } from "./helpers/fake-github.js";

const T = "claude-factory";
const ASKS = "factory:needs-info";
const WAITING = "factory:waiting-approval";
const FAILED = "factory:failed";
const DONE = "factory:done";
const PR = { pull_request: "https://github.com/acme/app/pull/12" };

const question = { author: { login: "bot" }, body: "**Q1.** Which database? <!-- claude-factory run=r5 -->", createdAt: "2026-01-01T00:00:00Z" };
const said = (body: string) => ({ author: { login: "marcel" }, body, createdAt: "2026-01-01T01:00:00Z" });

/** What one test leaves in the shared fake repository: the fake gh's log and files, the runs, and what the watcher wrote. */
function resetFake(tmp: string): void {
  for (const f of readdirSync(tmp)) if (f.startsWith("gh.log")) rmSync(join(tmp, f), { force: true });
  writeFileSync(join(tmp, "gh.log"), "");
  for (const f of ["runs", "hand-merged.json", "ci-watch.json", "red-base.json", "hold", "hold2"]) rmSync(join(tmp, f), { recursive: true, force: true });
  const home = process.env.FACTORY_HOME ?? tmp;
  for (const f of ["status-comments.json", "issue-states", "issue-lists"]) rmSync(join(home, f), { recursive: true, force: true });
  resetIssueListReads();
}

describe("acting on GitHub clears Your turn at the next check (#1679)", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  const config = ConfigSchema.parse({ protected_branches: ["main"] });
  const newScheduler = () => {
    const s = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => config, claudeBin });
    s.drain();
    return s;
  };
  const ENV = ["FAKE_GH_FAIL_ON", "FAKE_GH_CLOSED_ISSUES", "FAKE_GH_FRESH", "FAKE_GH_FAIL","FAKE_GH_FAIL_TEXT", "FAKE_GH_COMMENTS", "FAKE_GH_COMPARE", "FAKE_GH_PERMISSION", "FAKE_GH_LABEL_FILTER", "FAKE_GH_ISSUES", "FAKE_GH_HOLD", "FAKE_GH_HOLD_ON"];
  // One fake repository for the file (creating it runs git); each test starts from a reset of its state.
  beforeAll(() => { gh = fakeGithub(); });
  beforeEach(() => {
    resetFake(gh.tmp);
    process.env.FAKE_GH_PERMISSION = "write";
    process.env.FAKE_GH_LABEL_FILTER = "1";
    scheduler = newScheduler();
  });
  afterEach(() => {
    for (const k of ENV) delete process.env[k];
  });
  afterAll(() => gh.restore());

  /** A new watcher object is what a restart of the server leaves: nothing in memory. */
  const watcher = () => new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", vars: {}, flow: oldFlowFor({}), status_comment: false }), {
    scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => {},
  });
  const issues = (...list: [number, string[], string?][]) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify(list.map(([number, labels, state]) => ({ number, title: `issue ${number}`, state: state ?? "OPEN", labels: labels.map((name) => ({ name })) })));
  };
  const comments = (...c: unknown[]) => { process.env.FAKE_GH_COMMENTS = JSON.stringify({ comments: c }); };
  const plant = (n: number, status: RunSummary["status"], over: Record<string, unknown> = {}) => {
    const runDir = join(gh.tmp, "runs", `r${n}`);
    mkdirSync(runDir, { recursive: true });
    saveRun({
      runId: `r${n}`, flow: oldFlowFor({}), flowDef: { name: oldFlowFor({}), steps: [] }, task: "t", vars: { github_repo: "acme/app", issue: String(n) }, repo: gh.tmp, status, runDir,
      reason: status === "stopped" ? 'stopped at step "ask_for_info"' : status === "failed" ? "boom" : undefined,
      startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0, history: [],
      state: { next: "ask_for_info", steps: {}, visits: {} },
      ...(status === "waiting" ? { waiting: { stepId: "approve", message: "ready", since: "2026-01-01T00:01:00.000Z" } } : {}),
      ...over,
    } as unknown as RunSummary);
  };
  const ctx = (w: Watcher) => ({
    config: () => ConfigSchema.parse({ watchers: [w.cfg] }), scheduler,
    watchers: { tracked: () => [{ watcher: w.cfg, status: w.status, issues: w.tracked }], statuses: () => [] },
  }) as unknown as ApiContext;
  /** The items of Your turn that name one of these issues or their runs. */
  const items = (w: Watcher, ...ns: number[]) => {
    return turnFor(ctx(w)).all.filter((i) => ns.some((n) => i.next.issue === n || i.next.runId === `r${n}`));
  };
  const tick = async (w: Watcher) => {
    await w.tick();
    expect(w.status.lastError).toBeUndefined();
  };
  const edits = () => gh.ghLog().split("\n").filter((l) => l.startsWith("gh issue edit"));
  const queued = () => scheduler.queue().pending.map((p) => p.runId);

  it("closed: the item of the issue goes, the run keeps its record", async () => {
    plant(5, "failed");
    issues([5, [T, FAILED]]);
    const w = watcher();
    await tick(w);
    expect(items(w, 5)).toHaveLength(1);
    // Closed with its labels kept: GitHub leaves it out of the open list, and names it among the closed ones.
    issues();
    const closed = JSON.stringify([{ number: 5, title: "issue 5", state: "CLOSED", labels: [{ name: T }, { name: FAILED }] }]);
    process.env.FAKE_GH_CLOSED_ISSUES = closed;
    process.env.FAKE_GH_FRESH = closed;
    await tick(w);
    expect(items(w, 5)).toEqual([]);
    expect(allNext(ctx(w)).runs.find((r) => r.runId === "r5")?.kind).toBe("issue_closed");
  });

  it("answered: a question and an approval are resumed and no longer listed", async () => {
    plant(5, "stopped");
    plant(6, "waiting");
    issues([5, [T, ASKS]], [6, [T, WAITING]]);
    comments(question);
    const w = watcher();
    await tick(w);
    expect(items(w, 5, 6)).toHaveLength(2);
    comments(question, said("Use Postgres"));
    await tick(w);
    expect(queued()).toContain("r5");
    expect(items(w, 5)).toEqual([]);
    comments(said("/approve"));
    await tick(w);
    expect(queued()).toContain("r6");
    expect(items(w, 6)).toEqual([]);
  });

  it("build label removed: failed, asking and waiting runs are not listed, also not by themselves", async () => {
    plant(5, "failed");
    plant(6, "stopped");
    plant(7, "waiting");
    issues([5, [T, FAILED]], [6, [T, ASKS]], [7, [T, WAITING]]);
    comments(question);
    const w = watcher();
    await tick(w);
    expect(items(w, 5, 6, 7)).toHaveLength(3);
    issues([5, [FAILED]], [6, [ASKS]], [7, [WAITING]]);
    await tick(w);
    expect(items(w, 5, 6, 7)).toEqual([]);
  });

  it("pull request merged by hand: done label once, no item, also after a restart and a failed label write", async () => {
    plant(5, "failed", { outputs: PR });
    issues([5, [T, FAILED]]);
    gh.setPulls([{ number: 12, state: "open" }]);
    const w = watcher();
    await tick(w);
    expect(items(w, 5)).toHaveLength(1);
    expect(edits()).toEqual([]);

    gh.setPulls([{ number: 12, state: "closed", merged: true }]);
    process.env.FAKE_GH_FAIL = "issue edit";
    await w.tick();
    expect(w.status.lastError).toContain("boom");
    delete process.env.FAKE_GH_FAIL;
    gh.setPulls([]); // the record is kept: no second read is needed
    await tick(w);
    expect(edits().at(-1)).toContain(`--add-label ${DONE}`);
    expect(w.status.lastActions.join("\n")).toContain(`#5 its work was merged on GitHub by hand (pull request #12) → label → ${DONE}; run r5 is kept`);
    expect(w.status.holds).toMatchObject([{ issue: 5, next: { kind: "done", runId: "r5" } }]);
    expect(items(w, 5)).toEqual([]);
    expect(scheduler.get("r5")?.status).toBe("failed");

    issues([5, [T, DONE]]);
    const written = edits().length;
    const restarted = watcher();
    await tick(restarted);
    expect(items(restarted, 5)).toEqual([]);
    expect(edits()).toHaveLength(written);
    expect(queued()).toEqual([]);
  });

  it("a resumed run that fails in new work stays listed, though its earlier pull request is merged", async () => {
    const flowDef = { name: oldFlowFor({}), steps: ["implement", "commit", "push_feature", "test"].map((id) => ({ id, type: "shell", run: "true" })) };
    const delivered = [{ id: "implement", ok: true, output: "" }, { id: "commit", ok: true, output: "" }, { id: "push_feature", ok: true, output: "pushed feature/5-x" }];
    plant(5, "failed", { outputs: PR, flowDef, history: delivered });
    issues([5, [T, FAILED]]);
    gh.setPulls([{ number: 12, state: "closed", merged: true }]);
    const w = watcher();
    await tick(w); // merged: found and recorded
    expect(items(w, 5)).toEqual([]);

    // Resumed: the pull request and the push stay in the run, the new work could not be pushed.
    plant(5, "failed", { outputs: PR, flowDef, history: [...delivered, { id: "implement", ok: true, output: "" }, { id: "commit", ok: true, output: "" }, { id: "push_feature", ok: false, output: "rejected" }] });
    issues([5, [T, FAILED]]);
    process.env.FAKE_GH_COMPARE = JSON.stringify({ status: "behind" });
    const written = edits().length;
    const restarted = watcher();
    await tick(restarted);
    expect(items(restarted, 5)).toHaveLength(1);
    expect(edits()).toHaveLength(written);

    // A repair after the push that failed before its own commit: the merged branch is not all of the work.
    const repair = { name: oldFlowFor({}), steps: [...flowDef.steps, { id: "fix_develop", type: "claude", prompt: "fix" }] };
    plant(5, "failed", { outputs: PR, flowDef: repair, history: [...delivered, { id: "fix_develop", type: "claude", ok: false, output: "" }] });
    await tick(restarted);
    expect(items(restarted, 5)).toHaveLength(1);
    expect(edits()).toHaveLength(written);
  });

  it("branch merged by hand: the run's own base, a closed pull request, a deleted branch and a new failure", async () => {
    const history = [{ id: "push_feature", ok: true, output: "pushed feature/5-x" }];
    plant(5, "failed", { outputs: PR, history, vars: { github_repo: "acme/app", issue: "5", develop_branch: "dev" } });
    issues([5, [T, FAILED]]);
    gh.setPulls([{ number: 12, state: "closed", merged: false }]);
    process.env.FAKE_GH_FAIL_ON = "/compare/";
    const w = watcher();
    await tick(w); // a failed read is no error of the check
    expect(items(w, 5)).toHaveLength(1);
    delete process.env.FAKE_GH_FAIL_ON;
    process.env.FAKE_GH_COMPARE = JSON.stringify({ status: "behind" });
    await tick(w);
    expect(gh.ghLog()).toContain("compare/dev...feature/5-x");
    expect(items(w, 5)).toEqual([]);

    process.env.FAKE_GH_FAIL_ON = "/compare/";
    process.env.FAKE_GH_FAIL_TEXT = "gh: Not Found (HTTP 404)"; // the branch was deleted after the merge
    issues([5, [T, DONE]]);
    const restarted = watcher();
    await tick(restarted);
    expect(items(restarted, 5)).toEqual([]);

    // Resumed, and failed again: what was found before does not speak for this.
    plant(5, "failed", { history: [...history, { id: "test", ok: false, output: "red" }], vars: { github_repo: "acme/app", issue: "5", develop_branch: "dev" } });
    issues([5, [T, FAILED]]);
    await tick(restarted);
    expect(items(restarted, 5)).toHaveLength(1);
  });

  it("writes nothing when work starts while GitHub is read, or the issue has no status label", async () => {
    plant(5, "failed", { outputs: PR });
    plant(6, "failed", { outputs: { pull_request: "https://github.com/acme/app/pull/13" } });
    gh.setPulls([{ number: 12, state: "closed", merged: true }, { number: 13, state: "closed", merged: true }]);
    issues([5, [T, FAILED]]);
    const release = gh.hold("pulls/12");
    const busy = watcher();
    const checking = busy.tick();
    await expect.poll(() => gh.ghLog().includes("pulls/12"), { timeout: 10_000 }).toBe(true);
    scheduler.submit({ kind: "resume", runId: "r5", repo: gh.tmp } as never, {});
    release();
    await checking;
    expect(edits().join("\n")).not.toContain(`--add-label ${DONE}`);
    expect(busy.status.holds?.some((h) => h.next.kind === "done")).toBeFalsy();

    issues([6, [T]]);
    await tick(busy);
    expect(gh.ghLog()).not.toContain("pulls/13");
  });
});

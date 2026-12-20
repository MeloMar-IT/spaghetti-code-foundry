import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveIssueStates } from "../src/issue-states.js";
import { nextStep, type NextKind } from "../src/next-step.js";
import { boardFor } from "../src/server/board.js";
import { sampleClarity } from "../src/server/clarity.js";
import { allNext } from "../src/server/next.js";
import { dismissTurn, turnFor, turnIssues, turnKey } from "../src/server/your-turn.js";
import type { ApiContext } from "../src/server/server.js";
import { ago, cfg, hold, NOW, REPO, run, scenarioCtx, track, type Tracked } from "./helpers/scenarios.js";

// Questions of an issue the Foundry will not build are not items under Your turn (#1677). Unit tests: a stub context.

let home: string;
let before: string | undefined;
beforeEach(() => {
  before = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "unbuilt-"));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (before === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = before;
  rmSync(home, { recursive: true, force: true });
});

const A = { id: "a", github_repo: REPO, flow: "github-issue", label: "la" };
const c = cfg([A, { ...A, id: "b", label: "lb" }]);
const step = (kind: NextKind, n: number, data: Record<string, unknown> = {}) =>
  nextStep(kind, { repo: REPO, issue: n, title: `Story ${n}` }, { watched: true, issueUrl: `https://github.com/${REPO}/issues/${n}`, ...data });
const questions = (n: number) => step("questions", n, { questions: 1 });
/** A watcher that lists the issue only for its waiting label. */
const extra = (kind: NextKind = "questions", i = 0, runId?: string) =>
  track(c, [hold(step(kind, 4, { questions: 1, ...(runId ? { runId } : {}) }), { byLabel: true })], [{ issue: 4, title: "Story 4", extra: true, ...(runId ? { runId } : {}) }], {}, i);
const ordinary = (kind: NextKind = "questions", i = 0, n = 4) => track(c, [hold(step(kind, n, { questions: 1 }))], [{ issue: n, title: `Story ${n}` }], {}, i);
const ctxOf = (tracked: Tracked[], runs: ReturnType<typeof run>[] = [], active?: string[]): ApiContext => scenarioCtx({ config: c, runs, tracked, active });
const items = (ctx: ApiContext) => turnFor(ctx, NOW).data.groups.flatMap((g) => g.items);
const for4 = (ctx: ApiContext) => items(ctx).filter((i) => i.next.issue === 4);
const stopped = (id: string, n: number, over: Record<string, unknown> = {}) =>
  run(id, { status: "stopped", reason: 'stopped at step "ask_for_info"', vars: { github_repo: REPO, issue: String(n) }, ...over });

describe("questions of an issue that will not be built", () => {
  it.each<NextKind>(["questions", "planner_questions", "owner_action", "approve_plan", "approve_split", "approval"])(
    "%s: listed for an ordinary listing, not for one with only a waiting label", (kind) => {
      expect(for4(ctxOf([ordinary(kind)]))).toHaveLength(1);
      expect(for4(ctxOf([extra(kind)]))).toEqual([]);
    });

  it("leaves while the issue is closed and comes back when it is open again", () => {
    const ctx = ctxOf([ordinary()]);
    saveIssueStates(REPO, new Map([[4, "closed"]]));
    expect(for4(ctx)).toEqual([]);
    saveIssueStates(REPO, new Map([[4, "open"]]));
    expect(for4(ctx)).toHaveLength(1);
  });

  it("keeps a record of a closed issue that asks nothing", () => {
    saveIssueStates(REPO, new Map([[4, "closed"]]));
    const failed = track(c, [hold(step("failed", 4, { runId: "r1" }))], [{ issue: 4, title: "Story 4", runId: "r1" }]);
    expect(for4(ctxOf([failed], [run("r1", { vars: { github_repo: REPO, issue: "4" } })]))).toHaveLength(1);
  });

  it("keeps the item while a run of this issue is running, not of another", () => {
    const live = (n: number) => run("rL", { status: "running", finishedAt: undefined, startedAt: ago(0.01), vars: { github_repo: REPO, issue: String(n) } });
    expect(for4(ctxOf([extra()], [live(4)], ["rL"]))).toHaveLength(1);
    expect(for4(ctxOf([extra()], [live(5)], ["rL"]))).toEqual([]);
  });

  it("keeps the item while a job of this issue is queued, in any spelling of the repository", () => {
    const ctx = scenarioCtx({ config: c, runs: [], tracked: [extra()], pendingJobs: [{ runId: "rQ", githubRepo: "Acme/App", issue: "4" }] });
    expect(for4(ctx)).toHaveLength(1);
  });

  it("comes back with its key when the issue is listed normally, also by another watcher", () => {
    for (const tracked of [[ordinary()], [extra(), ordinary("questions", 1)], [ordinary("questions", 1), extra()]]) {
      expect(for4(ctxOf(tracked)).map((i) => turnKey(i.next))).toEqual([`${REPO}#4|questions|`]);
    }
  });

  it("deletes nothing: the Board card stays and the run is no item of its own", () => {
    const ctx = ctxOf([extra("planner_questions", 0, "rA")], [stopped("rA", 4)]);
    expect(items(ctx).filter((i) => i.next.issue === 4 || i.next.runId === "rA")).toEqual([]);
    const cards = boardFor(ctx, NOW).repos.flatMap((r) => r.columns.flatMap((col) => col.cards));
    expect(cards.filter((card) => card.issue === 4)).toHaveLength(1);
    expect(allNext(ctx).issues.filter((r) => r.issue === 4)).toHaveLength(1);
  });

  it("has no question for the stopped run of a closed issue", () => {
    saveIssueStates(REPO, new Map([[7, "closed"]]));
    const ctx = ctxOf([], [stopped("r7", 7, { source: "ui" })]);
    expect(items(ctx)).toEqual([]);
    const [first] = allNext(ctx).runs;
    expect(first?.kind).toBe("issue_closed");
  });

  it("still counts as listed for the monitor", () => {
    const ctx = ctxOf([extra()]);
    expect(for4(ctx)).toEqual([]);
    expect(turnIssues(ctx, NOW)).toContainEqual({ repo: REPO, issue: 4 });
  });

  it("is no clarity miss", () => {
    const state = sampleClarity(ctxOf([extra()]), NOW);
    if (!state) throw new Error("no clarity state was saved");
    expect(Object.keys(state.suspects)).toEqual([]);
  });

  it("keeps a dismissal while the item is hidden", () => {
    const other = ordinary("questions", 1, 5);
    dismissTurn(ctxOf([ordinary(), other]), `${REPO}#4|questions|`, NOW);
    const hidden = ctxOf([extra(), other]);
    const later = new Date(NOW.getTime() + 31 * 86_400_000);
    const five = turnFor(hidden, later).all.find((i) => i.next.issue === 5);
    if (!five) throw new Error("no item for #5");
    dismissTurn(hidden, five.key, later);
    expect(for4(ctxOf([ordinary(), other]))).toEqual([]);
  });
});

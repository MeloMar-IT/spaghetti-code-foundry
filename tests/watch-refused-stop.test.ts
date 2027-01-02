// test-budget: every case runs a real watcher check against the fake gh (about 0.7 s each), as watch-waiting-labels.test.ts does.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { refusedCommandReason } from "../src/agents/command-allow.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { nothingToAnswerMarker } from "../src/queue/blocked-stop.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { StatusComments } from "../src/queue/status-comment.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub, oldFlowFor } from "./helpers/fake-github.js";

const TRIGGER = "claude-factory";
const ASKS = "factory:needs-info";
const FAILED = "factory:failed";

const REASON = refusedCommandReason("fix_findings", "npx foo");
const question = { author: { login: "bot" }, body: "**Q1.** Which database? <!-- claude-factory run=r0 -->", createdAt: "2025-12-31T00:00:00Z" };
const answer = { author: { login: "marcel" }, body: "Use Postgres", createdAt: "2025-12-31T01:00:00Z" };
const defaultsAfter = { author: { login: "marcel" }, body: "/defaults", createdAt: "2026-01-01T02:00:00Z" };
const defaultsBefore = { author: { login: "marcel" }, body: "/defaults", createdAt: "2025-12-31T23:00:00Z" };
const defaultsByFoundry = { author: { login: "bot" }, body: "/defaults\n\n— taken by the Foundry itself <!-- spaghetti-code-foundry auto-defaults -->", createdAt: "2026-01-01T02:00:00Z" };
const note = { author: { login: "bot" }, body: `**Nothing to answer** — x\n\n${nothingToAnswerMarker("r1")}`, createdAt: "2026-01-01T03:00:00Z" };

describe("a run stopped by a refused command", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  let submit: ReturnType<typeof vi.spyOn>;
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 2 });
  // One fake GitHub for the file (a real git repository, expensive to make). Each test starts with an empty log and no stored state.
  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());
  beforeEach(() => {
    writeFileSync(join(gh.tmp, "gh.log"), "");
    const home = process.env.FACTORY_HOME ?? gh.tmp;
    rmSync(join(home, "status-comments.json"), { force: true });
    rmSync(join(home, "issue-states"), { recursive: true, force: true });
    rmSync(join(home, "issue-lists"), { recursive: true, force: true });
    process.env.FAKE_GH_PERMISSION = "write";
    scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => config, claudeBin });
    submit = vi.spyOn(scheduler, "submit").mockReturnValue("queued-1");
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.FAKE_GH_FAIL;
    delete process.env.FAKE_GH_COMMENTS;
    delete process.env.FAKE_GH_PERMISSION;
  });

  const watcher = () => {
    const sc = new StatusComments("acme/app", () => {});
    vi.spyOn(sc, "report").mockResolvedValue(undefined as never);
    return new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", vars: {}, flow: oldFlowFor({}) }), {
      scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => {}, statusComments: sc,
    });
  };
  const issues = (labels: string[]) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 4, title: "issue 4", state: "OPEN", labels: labels.map((name) => ({ name })) }]);
  };
  const comments = (...c: unknown[]) => { process.env.FAKE_GH_COMMENTS = JSON.stringify({ comments: c }); };
  const plant = (reason: string) => {
    const runDir = join(gh.tmp, "runs", "r1");
    mkdirSync(runDir, { recursive: true });
    saveRun({
      runId: "r1", flow: oldFlowFor({}), flowDef: { name: oldFlowFor({}), steps: [] }, task: "t", vars: { github_repo: "acme/app", issue: "4" }, repo: gh.tmp, status: "stopped", runDir, reason,
      startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0, history: [],
      state: { next: "fix_findings", steps: {}, visits: {} },
    } as unknown as RunSummary);
  };
  const log = () => gh.ghLog();
  const notes = () => log().split("comment on #4").length - 1;
  const hold4 = (w: Watcher) => w.status.holds?.find((h) => h.issue === 4);
  const stoppedHold = (w: Watcher) => expect(hold4(w)).toMatchObject({ next: { kind: "stopped", runId: "r1", refusedStep: "fix_findings" } });

  it("with the needs-info label: the label goes to failed, nothing is submitted, no question is posted", async () => {
    plant(REASON); issues([TRIGGER, ASKS]); comments(question, answer);
    const w = watcher();
    await w.tick();
    expect(log()).toContain("issue edit 4");
    expect(log()).toContain(`--add-label ${FAILED}`);
    expect(submit).not.toHaveBeenCalled();
    expect(notes()).toBe(0);
    expect(hold4(w)?.next.kind).not.toBe("questions");
  });

  it("with the failed label: a stopped hold that offers the retry, nothing submitted, no /defaults no note", async () => {
    plant(REASON); issues([TRIGGER, FAILED]); comments(question, answer);
    const w = watcher();
    await w.tick();
    stoppedHold(w);
    expect(submit).not.toHaveBeenCalled();
    expect(log()).not.toContain("issue edit 4");
    expect(notes()).toBe(0);
  });

  it("a command with the word interrupted does not make it an interrupted run", async () => {
    plant(refusedCommandReason("fix_findings", "magick interrupted.png out.png")); issues([TRIGGER, FAILED]); comments();
    const w = watcher();
    await w.tick();
    stoppedHold(w);
    expect(submit).not.toHaveBeenCalled();
  });

  it("a person's /defaults after the stop gets one note over two checks", async () => {
    plant(REASON); issues([TRIGGER, FAILED]); comments(question, answer, defaultsAfter);
    const w = watcher();
    await w.tick();
    expect(notes()).toBe(1);
    expect(log()).toContain("nothing-to-answer");
    expect(log()).not.toContain("npx foo");
    stoppedHold(w);
    comments(question, answer, defaultsAfter, note);
    await w.tick();
    expect(notes()).toBe(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it("a note of an older run on the same issue does not stop the note for this run", async () => {
    const olderNote = { author: { login: "bot" }, body: `**Nothing to answer** — x\n\n${nothingToAnswerMarker("r0")}`, createdAt: "2025-12-30T03:00:00Z" };
    plant(REASON); issues([TRIGGER, FAILED]); comments(olderNote, defaultsAfter);
    const w = watcher();
    await w.tick();
    expect(notes()).toBe(1);
    expect(log()).toContain(nothingToAnswerMarker("r1"));
    stoppedHold(w);
  });

  it("a /defaults from before the stop or from the Foundry gets no note", async () => {
    plant(REASON); issues([TRIGGER, FAILED]); comments(defaultsBefore, defaultsByFoundry);
    const w = watcher();
    await w.tick();
    expect(notes()).toBe(0);
    stoppedHold(w);
  });

  it("a failed note write keeps the hold and is tried again at the next check", async () => {
    plant(REASON); issues([TRIGGER, FAILED]); comments(defaultsAfter);
    process.env.FAKE_GH_FAIL = "issue comment";
    const w = watcher();
    await w.tick();
    stoppedHold(w);
    expect(submit).not.toHaveBeenCalled();
    expect(notes()).toBe(0);
    delete process.env.FAKE_GH_FAIL;
    await w.tick();
    expect(notes()).toBe(1);
    stoppedHold(w);
  });

  it("a note the issue already shows is not written again by a fresh watcher (the answer of the write was lost)", async () => {
    plant(REASON); issues([TRIGGER, FAILED]); comments(defaultsAfter, note);
    const w = watcher();
    await w.tick();
    expect(notes()).toBe(0);
    stoppedHold(w);
  });

  it("comments that cannot be read: still a stopped hold", async () => {
    plant(REASON); issues([TRIGGER, FAILED]); comments(defaultsAfter);
    process.env.FAKE_GH_FAIL = "issue view";
    const w = watcher();
    await w.tick();
    stoppedHold(w);
    expect(submit).not.toHaveBeenCalled();
    expect(notes()).toBe(0);
  });

  describe("a needs-info label on a stop that asks nothing", () => {
    it("without an open question: the run's own stopped hold, no label edit, no submit", async () => {
      plant('stopped at step "review" — needs attention'); issues([TRIGGER, ASKS]); comments();
      const w = watcher();
      await w.tick();
      expect(hold4(w)).toMatchObject({ next: { kind: "stopped", runId: "r1" } });
      expect(hold4(w)?.byLabel).toBeUndefined();
      expect(log()).not.toContain("issue edit 4");
      expect(submit).not.toHaveBeenCalled();
    });

    it("an answered earlier question, then a stop that asks nothing: stopped, not questions", async () => {
      plant('stopped at step "review" — needs attention'); issues([TRIGGER, ASKS]); comments(question, answer);
      const w = watcher();
      await w.tick();
      expect(hold4(w)).toMatchObject({ next: { kind: "stopped", runId: "r1" } });
      expect(submit).not.toHaveBeenCalled();
    });

    it("a /defaults gets the note, once", async () => {
      plant('stopped at step "review" — needs attention'); issues([TRIGGER, ASKS]); comments(defaultsAfter);
      const w = watcher();
      await w.tick();
      await w.tick();
      expect(notes()).toBe(1);
    });

    it("a stop at a question step with an open question keeps the questions hold", async () => {
      plant('stopped at step "ask"'); issues([TRIGGER, ASKS]); comments(question);
      const w = watcher();
      await w.tick();
      expect(hold4(w)).toMatchObject({ byLabel: true, next: { kind: "questions" } });
    });
  });
});

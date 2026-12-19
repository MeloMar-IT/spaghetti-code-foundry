// test-budget: most cases run a watcher check against the fake gh process (a real child per gh call, about 48 s in all); the label-write logging cases after a run are units in tests/watch-label-after-run.test.ts (#1577), and the #1591 cases here add about 3 s for the real write and timeout wiring. Splitting this file is a separate change.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { takeRunDriver } from "../src/engine/run-driver.js";
import { RESTART_INTERRUPTED } from "../src/engine/running.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { recordRepair, repairFile, repairsSince, resetRepairMemory } from "../src/monitor/repair-log.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { inOrder } from "../src/queue/release-trigger.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

const REPO = "acme/app";
const LABELS = { working: "Factory_working", done: "Factory_done", needs_info: "Factory_needs_info", waiting: "Factory_waiting", failed: "Factory_ERROR" };
const FAKES = ["FAKE_GH_CLOSED_ISSUES", "FAKE_QUESTIONS_FOR", "FAKE_GH_COMMENTS", "FAKE_GH_FAIL"];

describe("needs-info label follows the record", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 2 });
  const runsDir = () => join(gh.tmp, "runs");
  beforeEach(() => {
    gh = fakeGithub();
    scheduler = new Scheduler({ runsDir: runsDir(), config: () => config, claudeBin });
    for (const k of FAKES) delete process.env[k];
  });
  afterEach(() => gh.restore());

  const watcher = (extra: Record<string, unknown> = {}) => new Watcher(WatcherSchema.parse({
    id: "go", github_repo: REPO, label: "Factory_go", flow: "issue-deliver", exclude_labels: ["other"],
    status_labels: LABELS, remove_on_done: ["Factory_go"], dependency_done_labels: ["Factory_done"], ...extra,
  }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
  const issues = (dep: "OPEN" | "CLOSED", six: string[]) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([
      { number: 4, title: "issue 4", state: dep, labels: [{ name: "Factory_go" }, { name: "other" }], body: "" },
      { number: 6, title: "issue 6", state: "OPEN", labels: six.map((name) => ({ name })), body: "Depends on #4" },
    ]);
  };
  const ask = { author: { login: "bot" }, body: "questions <!-- claude-factory run=x questions -->", createdAt: "2026-01-01T00:00:00Z" };
  const answered = () => {
    process.env.FAKE_GH_COMMENTS = JSON.stringify({ comments: [ask, { author: { login: "marcel" }, body: "/defaults", createdAt: "2026-01-01T01:00:00Z" }] });
  };
  const edits = (from = 0) => gh.ghLog().split("\n").slice(from).filter((l) => l.includes("issue edit 6 "));
  const settle = async () => { await scheduler.idle(); await new Promise((r) => setTimeout(r, 300)); };

  it("answered, waiting for a dependency: the label goes once, then the story starts", async () => {
    const w = watcher();
    issues("OPEN", ["Factory_go", "Factory_needs_info"]);
    process.env.FAKE_GH_COMMENTS = JSON.stringify({ comments: [ask] });
    await w.tick();
    expect(w.status.holds![0]!.next.kind).toBe("questions");
    expect(edits()).toHaveLength(0);

    answered();
    await w.tick();
    expect(w.status.holds![0]!.next.kind).toBe("dependency");
    const e = edits();
    expect(e).toHaveLength(1);
    expect(e[0]).toContain("--remove-label Factory_needs_info");
    expect(e[0]).not.toContain("--add-label");

    const at = gh.ghLog().split("\n").length;
    issues("OPEN", ["Factory_go"]);
    await w.tick();
    // Still held by the open dependency: the issue is no longer answered, so no needs-info edit and no working edit.
    // (It now wears the queued label, since it waits for its turn; before, it had no label.)
    expect(edits(at).join("\n")).toContain("--add-label factory:waiting");
    expect(edits(at).join("\n")).not.toContain("--add-label Factory_working");
    expect(edits(at).join("\n")).not.toContain("--add-label Factory_needs_info");

    issues("CLOSED", ["Factory_go"]);
    await w.tick();
    await settle();
    expect(scheduler.list().some((s) => s.vars.issue === "6")).toBe(true);
    expect(edits(at).join("\n")).toContain("--add-label Factory_working");
  });

  it("a failing edit is the check's error and the hold stays", async () => {
    const w = watcher();
    issues("OPEN", ["Factory_go", "Factory_needs_info"]);
    answered();
    process.env.FAKE_GH_FAIL = "issue edit";
    await w.tick().catch(() => {});
    expect(w.status.lastError).toMatch(/correcting labels/);
    expect(w.status.holds![0]!.next.kind).toBe("dependency");
    delete process.env.FAKE_GH_FAIL;
    await w.tick();
    expect(edits()).toHaveLength(2);
  });
});

describe("the label follows the job", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 2 });
  const runsDir = () => join(gh.tmp, "runs");
  beforeEach(() => {
    gh = fakeGithub();
    scheduler = new Scheduler({ runsDir: runsDir(), config: () => config, claudeBin });
    for (const k of FAKES) delete process.env[k];
    rmSync(repairFile(), { recursive: true, force: true });
    resetRepairMemory();
  });
  afterEach(() => {
    delete process.env.FAKE_GH_FAIL;
    rmSync(repairFile(), { recursive: true, force: true });
    gh.restore();
  });

  const watcher = (extra: Record<string, unknown> = {}, areaWait?: () => { runId: string; areas: string } | undefined) => new Watcher(WatcherSchema.parse({
    id: "go", github_repo: REPO, label: "Factory_go", flow: "issue-deliver", status_labels: LABELS, exclude_labels: ["other"], ...extra,
  }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {}, ...(areaWait ? { areaWait } : {}) });
  const six = (labels: string[], body = "") => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([
      { number: 4, title: "issue 4", state: "OPEN", labels: [{ name: "other" }], body: "" },
      { number: 6, title: "issue 6", state: "OPEN", labels: ["Factory_go", ...labels].map((name) => ({ name })), body },
    ]);
  };
  const edits = () => gh.ghLog().split("\n").filter((l) => l.includes("issue edit 6 "));
  const logged = () => repairsSince(0).map((e) => `${e.repair} ${e.result} ${e.where}: ${e.what}`);
  const acted = (w: Watcher, text: string) => w.status.lastActions.some((a) => a.includes(text));
  const interrupted = () => {
    const runDir = join(runsDir(), "r6");
    mkdirSync(runDir, { recursive: true });
    saveRun({
      runId: "r6", flow: "issue-deliver", flowDef: { name: "issue-deliver", steps: [] }, task: "t", vars: { github_repo: REPO, issue: "6" }, repo: gh.tmp, status: "failed", reason: "interrupted — resume it to continue", runDir,
      startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} },
    } as unknown as RunSummary);
  };
  /** Ends the queued job so nothing is left running. */
  const drop = () => { for (const p of scheduler.queue().pending) scheduler.cancel(p.runId); };

  it("gives a queued job's issue the queued label, repairs a wrong working label, and turns to working at the start", async () => {
    scheduler.drain();
    six([]);
    const w = watcher();
    await w.tick();
    expect(edits().join("\n")).toContain("--add-label factory:waiting");
    expect(edits().join("\n")).not.toContain("--add-label Factory_working");
    expect(acted(w, "label → factory:waiting")).toBe(true);
    expect(logged()).toEqual([]);

    six(["Factory_working"]);
    await w.tick();
    expect(edits().at(-1)).toContain("--add-label factory:waiting");
    expect(logged()).toEqual([`correct-labels done ${REPO}: label of #6 set to factory:waiting to match its newest run`]);
    expect(acted(w, "(its run waits for its turn)")).toBe(true);

    const before = edits().length;
    scheduler.resume();
    await vi.waitFor(() => expect(acted(w, "(its run started)")).toBe(true));
    expect(edits()[before]).toContain("--add-label Factory_working");
    await scheduler.idle();
    await vi.waitFor(() => expect(edits().length).toBeGreaterThan(before + 1)); // the label of the end comes after it
  });

  for (const labels of [["factory:waiting", "Factory_working"], ["Factory_working", "factory:waiting"], []]) {
    it(`repairs the whole set of status labels of a queued job (${labels.join(" + ") || "none"})`, async () => {
      scheduler.drain();
      six([]);
      const w = watcher();
      await w.tick();
      six(labels);
      await w.tick();
      const last = edits().at(-1)!;
      expect(last).toContain("--add-label factory:waiting");
      expect(last).toContain("--remove-label");
      expect(last).toContain("Factory_working");
      expect(logged()).toHaveLength(1);
      drop();
    });
  }

  it("logs a correction that failed on a queued issue", async () => {
    scheduler.drain();
    six([]);
    const w = watcher();
    await w.tick();
    six(["Factory_working"]);
    process.env.FAKE_GH_FAIL = "issue edit";
    await w.tick().catch(() => {});
    expect(w.status.lastError).toBeTruthy();
    expect(logged()).toEqual([`correct-labels failed ${REPO}: label of #6 could not be set to factory:waiting to match its newest run`]);
    drop();
  });

  it("uses the watcher's own queued label and leaves the approval label alone", async () => {
    scheduler.drain();
    six([]);
    await watcher({ status_labels: { ...LABELS, queued: "Factory_queued" } }).tick();
    expect(edits().join("\n")).toContain("--add-label Factory_queued");
    expect(edits().join("\n")).not.toContain("--add-label Factory_waiting");
    drop();
  });

  for (const [why, body, extra, kind] of [
    ["a dependency", "Depends on #4", {}, "dependency"],
    ["the per-check limit", "", { max_per_tick: 1 }, "starting"],
  ] as const) {
    it(`gives a held run the queued label: ${why}`, async () => {
      interrupted();
      six(["Factory_working"], body);
      if (kind === "starting") {
        // issue 5 goes first and uses the only start of this check
        const all = JSON.parse(process.env.FAKE_GH_ISSUES!) as object[];
        process.env.FAKE_GH_ISSUES = JSON.stringify([...all, { number: 5, title: "issue 5", state: "OPEN", labels: [{ name: "Factory_go" }], body: "" }]);
        scheduler.drain();
      }
      const w = watcher(extra);
      await w.tick();
      expect(edits().at(-1)).toContain("--add-label factory:waiting");
      expect(w.status.holds!.map((h) => h.next.kind)).toContain(kind);
      expect(logged().some((l) => l.includes("label of #6 set to factory:waiting"))).toBe(true);
      expect(acted(w, "(its run waits for its turn)")).toBe(true);
      drop();
    });
  }

  it("keeps the hold of a run paused by a limit and gives it the queued label", async () => {
    interrupted();
    const file = join(runsDir(), "r6", "run.json");
    const run = JSON.parse(readFileSync(file, "utf8")) as RunSummary;
    saveRun({ ...run, status: "stopped", reason: "usage limit reached", finishedAt: new Date().toISOString() });
    six(["Factory_working"]);
    const w = watcher();
    await w.tick();
    expect(edits().at(-1)).toContain("--add-label factory:waiting");
    expect(w.status.holds!.map((h) => h.next.kind)).toContain("usage_limit");
  });

  it("follows a wait for a code area, in and out", async () => {
    interrupted();
    const file = join(runsDir(), "r6", "run.json");
    saveRun({ ...(JSON.parse(readFileSync(file, "utf8")) as RunSummary), status: "running", reason: undefined });
    const driver = takeRunDriver(join(runsDir(), "r6")); // the run is working, in another process
    let wait: { runId: string; areas: string } | undefined = { runId: "r0", areas: "src" };
    const w = watcher({}, () => wait);
    six(["Factory_working"]);
    await w.tick();
    expect(edits().at(-1)).toContain("--add-label factory:waiting");
    wait = undefined;
    six(["factory:waiting"]);
    await w.tick();
    expect(edits().at(-1)).toContain("--add-label Factory_working");
    driver.release();
  });

  it("a new issue held by an open dependency gets the queued label, with no run and no status label", async () => {
    six([], "Depends on #4");
    const w = watcher();
    await w.tick();
    expect(w.status.holds!.map((h) => h.next.kind)).toContain("dependency");
    expect(edits().join("\n")).toContain("--add-label factory:waiting");
    expect(acted(w, "(it waits for its turn)")).toBe(true);
    expect(logged()).toEqual([]);
    expect(scheduler.list().filter((s) => s.vars.issue === "6")).toHaveLength(0);
  });

  it("a new issue held by the per-check limit with a working label left over gets the queued label", async () => {
    six(["Factory_working"]);
    const all = JSON.parse(process.env.FAKE_GH_ISSUES!) as object[];
    process.env.FAKE_GH_ISSUES = JSON.stringify([...all, { number: 5, title: "issue 5", state: "OPEN", labels: [{ name: "Factory_go" }], body: "" }]);
    const w = watcher({ max_per_tick: 1 });
    await w.tick();
    const held = w.status.holds!.find((h) => h.issue === 6);
    expect(held?.next.kind).toBe("starting"); // the per-check limit is shown as "starting" (as in watch-labels-limit)
    expect(edits().at(-1)).toContain("--add-label factory:waiting");
    expect(edits().at(-1)).toContain("--remove-label Factory_working");
    drop();
  });

  it("tells about a start at once, before the run says anything", () => {
    scheduler.drain();
    const started: string[] = [];
    scheduler.onStarted((id) => started.push(id));
    const id = scheduler.submit({ kind: "resume", runId: "missing" });
    expect(started).toEqual([]);
    scheduler.resume();
    expect(started).toEqual([id]);
  });
});

describe("the repair log of a watcher", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 2 });
  const runsDir = () => join(gh.tmp, "runs");
  beforeEach(() => {
    gh = fakeGithub();
    scheduler = new Scheduler({ runsDir: runsDir(), config: () => config, claudeBin });
    for (const k of FAKES) delete process.env[k];
    rmSync(repairFile(), { recursive: true, force: true });
    resetRepairMemory();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.FAKE_GH_FAIL;
    rmSync(repairFile(), { recursive: true, force: true });
    gh.restore();
  });

  const watcher = () => new Watcher(WatcherSchema.parse({ id: "go", github_repo: REPO, label: "Factory_go", flow: "issue-deliver", status_labels: LABELS }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
  /** Issue 6 wears `label`, and its newest run failed. */
  const wrongLabel = (label: string, status: RunSummary["status"] = "failed") => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 6, title: "issue 6", state: "OPEN", labels: [{ name: "Factory_go" }, { name: label }], body: "" }]);
    const runDir = join(runsDir(), "r6");
    mkdirSync(runDir, { recursive: true });
    saveRun({
      runId: "r6", flow: "issue-deliver", flowDef: { name: "issue-deliver", steps: [] }, task: "t", vars: { github_repo: REPO, issue: "6" }, repo: gh.tmp, status, reason: status === "failed" ? "boom" : undefined, runDir,
      startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} },
    } as unknown as RunSummary);
  };
  const logged = () => repairsSince(0).map((e) => `${e.repair} ${e.result} ${e.where}: ${e.what}`);

  // the two places that correct a label without starting work: a working label that is wrong, and any other status label
  for (const label of [LABELS.working, LABELS.needs_info]) {
    it(`logs a corrected label (${label})`, async () => {
      wrongLabel(label);
      await watcher().tick();
      expect(logged()).toEqual([`correct-labels done ${REPO}: label of #6 set to Factory_ERROR to match its newest run`]);
    });

    it(`logs a correction that failed and keeps the error of the check (${label})`, async () => {
      wrongLabel(label);
      process.env.FAKE_GH_FAIL = "issue edit";
      const w = watcher();
      await w.tick().catch(() => {});
      expect(w.status.lastError).toBeTruthy();
      expect(logged()).toEqual([`correct-labels failed ${REPO}: label of #6 could not be set to Factory_ERROR to match its newest run`]);
    });
  }

  it("logs the label set to working when its run is active", async () => {
    wrongLabel(LABELS.needs_info, "running");
    vi.spyOn(scheduler, "isActive").mockReturnValue(true);
    await watcher().tick();
    expect(gh.ghLog()).toContain("--add-label Factory_working");
    expect(logged()).toEqual([`correct-labels done ${REPO}: label of #6 set to Factory_working to match its newest run`]);
  });

  it("writes a repeated occurrence once, also after a restart and when the cache of this process is full", async () => {
    const entry = { repair: "correct-labels" as const, what: "label of #6 set to Factory_ERROR to match its newest run", where: REPO, result: "done" as const, key: "same" };
    expect(recordRepair(entry)).toBe(true);
    resetRepairMemory(); // a restart: this process knows nothing of what was written
    expect(recordRepair(entry)).toBe(false);
    for (let i = 0; i < 600; i++) recordRepair({ ...entry, what: `filler ${i}`, key: `other-${i}` }); // the cache holds 500 keys: the first one is forgotten
    expect(recordRepair(entry)).toBe(false);
    expect(logged().filter((l) => l.endsWith(entry.what))).toHaveLength(1);
  });

  it("corrects the label also when the log cannot be written", async () => {
    mkdirSync(repairFile(), { recursive: true });
    wrongLabel(LABELS.needs_info);
    const w = watcher();
    await w.tick();
    expect(w.status.lastError).toBeUndefined();
    expect(gh.ghLog()).toContain("--add-label Factory_ERROR");
  });

  it("logs a closed dependency once when it lets a story through, and nothing while it holds", async () => {
    const issues = (state: "OPEN" | "CLOSED") => {
      process.env.FAKE_GH_ISSUES = JSON.stringify([
        { number: 4, title: "issue 4", state, labels: [], body: "" },
        { number: 6, title: "issue 6", state: "OPEN", labels: [{ name: "Factory_go" }], body: "Depends on #4" },
      ]);
    };
    const submit = vi.spyOn(scheduler, "submit").mockReturnValue("queued-1");
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
    const w = watcher();
    issues("OPEN");
    await w.tick();
    expect(logged()).toEqual([]);
    issues("CLOSED");
    await w.tick();
    await w.tick();
    expect(submit).toHaveBeenCalled();
    expect(logged()).toEqual([`completed-dependency done ${REPO}: dependency #4 of #6 is closed and counted as done`]);
  });
});

describe("a wrong status label the watcher corrects (#1255)", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 2 });
  const runsDir = () => join(gh.tmp, "runs");
  beforeEach(() => {
    gh = fakeGithub();
    scheduler = new Scheduler({ runsDir: runsDir(), config: () => config, claudeBin });
    for (const k of FAKES) delete process.env[k];
    rmSync(repairFile(), { recursive: true, force: true });
    resetRepairMemory();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of ["FAKE_GH_FAIL", "FAKE_GH_HOLD", "FAKE_GH_HOLD_ON"]) delete process.env[k];
    rmSync(repairFile(), { recursive: true, force: true });
    gh.restore();
  });

  let lines: string[] = [];
  beforeEach(() => {
    lines = [];
  });
  const watcher = (extra: Record<string, unknown> = {}) => new Watcher(WatcherSchema.parse({
    id: "go", github_repo: REPO, label: "Factory_go", flow: "issue-deliver", status_labels: LABELS, remove_on_done: ["Factory_go"], ...extra,
  }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: (m: string) => lines.push(m) });
  const failures = () => lines.filter((l) => l.includes("! #6 label → "));
  const actions = (w: Watcher) => w.status.lastActions.join("\n");
  /** Run r6 of issue 6 ends as succeeded, and the watcher sets the label. */
  const endRun = (w: Watcher) => {
    vi.spyOn(scheduler, "isActive").mockReturnValue(true);
    vi.spyOn(scheduler, "wait").mockResolvedValue({ runId: "r6", status: "succeeded", totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} } } as unknown as RunSummary);
    (w as unknown as { labelWhenDone(n: number, id: string): void }).labelWhenDone(6, "r6");
  };
  /** Issue 6 wears `labels` (and the trigger label); its newest run has `status`. */
  const plant = (labels: string[], status: RunSummary["status"], reason?: string) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 6, title: "issue 6", state: "OPEN", labels: ["Factory_go", ...labels].map((name) => ({ name })), body: "" }]);
    const runDir = join(runsDir(), "r6");
    mkdirSync(runDir, { recursive: true });
    saveRun({
      runId: "r6", flow: "issue-deliver", flowDef: { name: "issue-deliver", steps: [] }, task: "t", vars: { github_repo: REPO, issue: "6" }, repo: gh.tmp, status, reason, runDir,
      startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} },
    } as unknown as RunSummary);
  };
  const edits = () => gh.ghLog().split("\n").filter((l) => l.includes("issue edit 6 "));
  const logged = () => repairsSince(0).map((e) => `${e.repair} ${e.result}`);
  const orders = [[LABELS.done, LABELS.working], [LABELS.working, LABELS.done]];

  for (const labels of orders) {
    it(`${labels.join(", ")} on a succeeded run: done stays, working goes`, async () => {
      plant(labels, "succeeded");
      const w = watcher();
      await w.tick();
      expect(edits()).toHaveLength(1);
      expect(edits()[0]).toContain("--add-label Factory_done");
      expect(edits()[0]).toContain("--remove-label Factory_working");
      expect(edits()[0]).not.toContain("--remove-label Factory_done");
      expect(w.status.lastActions.join("\n")).toContain("label → Factory_done");
    });
    it(`${labels.join(", ")} on a failed run: done stays, working goes, no failed label`, async () => {
      plant(labels, "failed", "boom");
      await watcher().tick();
      expect(edits()).toHaveLength(1);
      expect(edits()[0]).toContain("--add-label Factory_done");
      expect(edits()[0]).toContain("--remove-label Factory_working");
      expect(edits()[0]).not.toContain("--remove-label Factory_done");
      expect(edits()[0]).not.toContain("--add-label Factory_ERROR");
    });
    it(`${labels.join(", ")} on an interrupted run: the label goes to queued, as before`, async () => {
      plant(labels, "cancelled", RESTART_INTERRUPTED);
      vi.spyOn(scheduler, "submit").mockReturnValue("queued-1");
      vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
      await watcher().tick();
      expect(edits().join("\n")).toContain("--add-label factory:waiting");
      expect(edits().join("\n")).not.toContain("--add-label Factory_done");
    });
    it(`${labels.join(", ")} on a run stored as running: working stays authoritative`, async () => {
      plant(labels, "running");
      await watcher().tick();
      expect(edits().join("\n")).toContain("--add-label Factory_working");
      expect(edits().join("\n")).not.toContain("--add-label Factory_done");
    });
  }
  for (const labels of [[LABELS.done, LABELS.failed], [LABELS.failed, LABELS.done]]) {
    it(`${labels.join(", ")} on a failed run: nothing is wrong, no edit`, async () => {
      plant(labels, "failed", "boom");
      await watcher().tick();
      expect(edits()).toHaveLength(0);
    });
  }

  describe("with one_at_a_time and the turn held by another issue", () => {
    /** A job of another issue holds the lock and is active. */
    const lockHeld = () => {
      vi.spyOn(scheduler, "isLocked").mockReturnValue(true);
      vi.spyOn(scheduler, "queue").mockReturnValue({ pending: [], active: [{ runId: "other", githubRepo: REPO, issue: "9", lockKey: "other" }] } as never);
      vi.spyOn(scheduler, "isActive").mockImplementation((id: string) => id === "other");
    };
    it("a working label on a failed run is corrected", async () => {
      plant([LABELS.working], "failed", "boom"); lockHeld();
      const w = watcher({ one_at_a_time: true });
      await w.tick();
      expect(edits()).toHaveLength(1);
      expect(edits()[0]).toContain("--add-label Factory_ERROR");
      expect(w.status.lastActions.join("\n")).toContain("label → Factory_ERROR");
    });
    it("a working label on a run stopped for a restart goes to queued once and stays there (not overwritten with failed)", async () => {
      plant([LABELS.working], "cancelled", RESTART_INTERRUPTED); lockHeld();
      const w = watcher({ one_at_a_time: true });
      await w.tick();
      await w.tick();
      const all = edits().join("\n");
      expect(all).toContain("--add-label factory:waiting");
      expect(all).not.toContain("--add-label Factory_ERROR");
    });
    it("a working label on a run a person cancelled goes to failed, not to queued (#1261)", async () => {
      plant([LABELS.working], "cancelled", "cancelled by a person"); lockHeld();
      const w = watcher({ one_at_a_time: true });
      await w.tick();
      const all = edits().join("\n");
      expect(all).toContain("--add-label Factory_ERROR");
      expect(all).not.toContain("--add-label factory:waiting");
    });
    it("the right label is left alone", async () => {
      plant([LABELS.failed], "failed", "boom"); lockHeld();
      await watcher({ one_at_a_time: true }).tick();
      expect(edits()).toHaveLength(0);
    });
    for (const labels of orders) {
      it(`${labels.join(", ")} on a failed run: done stays, the other label goes`, async () => {
        plant(labels, "failed", "boom"); lockHeld();
        await watcher({ one_at_a_time: true }).tick();
        expect(edits()).toHaveLength(1);
        expect(edits()[0]).toContain("--add-label Factory_done");
        expect(edits()[0]).not.toContain("--remove-label Factory_done");
      });
    }
  });

  it("a failed edit is the check's error and logged; the next check makes it", async () => {
    plant([LABELS.done, LABELS.working], "succeeded");
    process.env.FAKE_GH_FAIL = "issue edit";
    const w = watcher();
    await w.tick().catch(() => {});
    expect(w.status.lastError).toBeTruthy();
    expect(logged()).toEqual(["correct-labels failed"]);
    delete process.env.FAKE_GH_FAIL;
    await w.tick();
    expect(w.status.lastError).toBeUndefined();
    expect(logged()).toEqual(["correct-labels failed", "correct-labels done"]);
    expect(edits().join("\n")).toContain("--add-label Factory_done");
  });

  it("a stalled edit ends in the check's error; after it is released the next check corrects the label", async () => {
    plant([LABELS.done, LABELS.working], "succeeded");
    const release = gh.hold("issue edit 6");
    const w = watcher();
    w.labelFixMs = 1000; // the time limit of the edit itself; the test starts it only once the edit is running
    const tick = w.tick().catch(() => {});
    try {
      await vi.waitFor(() => expect(gh.ghLog()).toContain("issue edit 6"), { timeout: 20_000 });
      await tick;
      expect(w.status.lastError).toBeTruthy();
      expect(logged()).toEqual(["correct-labels failed"]);
    } finally {
      release();
    }
    delete process.env.FAKE_GH_HOLD;
    delete process.env.FAKE_GH_HOLD_ON;
    await w.tick();
    expect(w.status.lastError).toBeUndefined();
    expect(logged()).toEqual(["correct-labels failed", "correct-labels done"]);
  });

  it("a stalled correction with no time limit of its own ends, and the next label edit of the issue goes on (#1384)", async () => {
    plant([LABELS.failed], "running");
    const release = gh.hold("issue edit 6");
    const w = watcher();
    w.labelFixMs = 1000;
    const tick = w.tick().catch(() => {});
    let mark = 0;
    try {
      await vi.waitFor(() => expect(gh.ghLog()).toContain("issue edit 6"), { timeout: 20_000 });
      const started = Date.now();
      await tick;
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(w.status.lastError).toBeTruthy();
      expect(logged()).toEqual(["correct-labels failed"]);
      await expect(inOrder(`labels:${REPO}#6`, async () => "next")).resolves.toBe("next");
      mark = edits().length;
    } finally {
      release();
    }
    delete process.env.FAKE_GH_HOLD;
    delete process.env.FAKE_GH_HOLD_ON;
    await w.tick();
    expect(w.status.lastError).toBeUndefined();
    expect(logged()).toEqual(["correct-labels failed", "correct-labels done"]);
    expect(edits().slice(mark).join("\n")).toContain("--add-label factory:waiting");
  });

  it("a stalled edit after a run ends frees the issue's label order (#1384)", async () => {
    plant([LABELS.working], "succeeded");
    const w = watcher();
    w.labelFixMs = 1000;
    const release = gh.hold("issue edit 6");
    try {
      endRun(w);
      await vi.waitFor(() => expect(gh.ghLog()).toContain("issue edit 6"), { timeout: 20_000 });
      await expect(inOrder(`labels:${REPO}#6`, async () => "next")).resolves.toBe("next");
      await vi.waitFor(() => expect(actions(w)).toContain("#6 → succeeded · $0.000 · label → Factory_done not written (the next check tries again)"), { timeout: 20_000 });
      expect(failures()).toEqual(["[go] ! #6 label → Factory_done: gh did not answer within 1 s; the next check corrects it"]);
      expect(actions(w)).not.toMatch(/label → Factory_done$/m);
    } finally {
      release();
    }
  });

  it("a failed edit after a run ends is logged on its own line, and the next check sets the label (#1591)", async () => {
    plant([LABELS.working], "succeeded");
    const w = watcher();
    process.env.FAKE_GH_FAIL = "issue edit";
    endRun(w);
    await vi.waitFor(() => expect(actions(w)).toContain("label → Factory_done not written"), { timeout: 20_000 });
    expect(failures()).toHaveLength(1);
    expect(failures()[0]).toContain("! #6 label → Factory_done: ");
    expect(failures()[0]).not.toContain("did not answer");
    expect(actions(w)).not.toMatch(/label → Factory_done$/m);
    vi.restoreAllMocks();
    delete process.env.FAKE_GH_FAIL;
    const mark = edits().length;
    await w.tick();
    expect(edits().slice(mark).join("\n")).toContain("--add-label Factory_done");
    expect(logged().at(-1)).toBe("correct-labels done");
  });

  it("an edit after a run ends that works logs no failure line (#1591)", async () => {
    plant([LABELS.working], "succeeded");
    const w = watcher();
    endRun(w);
    await vi.waitFor(() => expect(actions(w)).toMatch(/#6 → succeeded · \$0\.000 · label → Factory_done$/m), { timeout: 20_000 });
    expect(failures()).toEqual([]);
  });

  it("an edit that waited behind another edit while its check was given up writes nothing and logs nothing", async () => {
    plant([LABELS.done, LABELS.working], "succeeded");
    const key = `labels:${REPO}#6`;
    let free!: () => void;
    const blocker = inOrder(key, () => new Promise<void>((r) => { free = r; }));
    const w = watcher();
    // correctLabel queues its edit synchronously; once it is called, the edit waits behind the blocker.
    const queued = vi.spyOn(w as unknown as { correctLabel: (...a: unknown[]) => Promise<void> }, "correctLabel");
    const tick = w.tick().catch(() => {});
    await vi.waitFor(() => expect(queued).toHaveBeenCalled(), { timeout: 20_000 });
    // Give the check up the way its timeout does (watcher.ts: `this.tickToken++`), while the edit still waits.
    (w as unknown as { tickToken: number }).tickToken++;
    free();
    await tick;
    expect(w.status.lastError).toBeTruthy(); // the given-up check reports it, and it writes nothing
    await blocker;
    await inOrder(key, async () => {}); // the waiting edit has run (or skipped) before this one
    expect(edits()).toHaveLength(0);
    expect(logged()).toEqual([]);
    await w.tick();
    expect(edits()).toHaveLength(1);
    expect(logged()).toEqual(["correct-labels done"]);
  });
});

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RESTART_INTERRUPTED } from "../src/engine/running.js";
import { closedMark, noteSeenClosed, seenClosedAfter } from "../src/queue/closed-seen.js";
import { inOrder } from "../src/queue/release-trigger.js";
import type { Watcher } from "../src/queue/watcher.js";
import { setupOverrule, ASKS, TRIGGER, WORKING, decided, said } from "./helpers/overrule-setup.js";

const QUEUED = "factory:waiting";
const FAILED_LABEL = "factory:failed";
const STEPS = [{ id: "pull_ticket" }, { id: "approve" }, { id: "report" }];
const asked = { author: { login: "bot" }, viewerDidAuthor: true, url: "https://github.com/acme/app/issues/4#issuecomment-900", createdAt: "2026-01-01T00:00:00Z", body: "Approve?\n\n<!-- claude-factory run=r1 approval -->" };

describe("closed-seen registry", () => {
  it("knows a close noted after the mark, not before it, and not another issue or repository", () => {
    noteSeenClosed("acme/before", 1);
    const mark = closedMark();
    expect(seenClosedAfter("acme/before", 1, mark)).toBe(false);
    noteSeenClosed("acme/after", 2);
    expect(seenClosedAfter("acme/after", 2, mark)).toBe(true);
    expect(seenClosedAfter("acme/after", 3, mark)).toBe(false);
    expect(seenClosedAfter("acme/other", 2, mark)).toBe(false);
  });

  it("keeps an older check protected when more than 5000 closes make it drop entries", () => {
    const mark = closedMark();
    noteSeenClosed("acme/first", 1);
    for (let i = 0; i < 5001; i++) noteSeenClosed("acme/flood", i);
    expect(seenClosedAfter("acme/first", 1, mark)).toBe(true); // its entry is gone, the mark is older than the drop: it fails closed
    expect(seenClosedAfter("acme/unrelated", 9, mark)).toBe(true);
    expect(seenClosedAfter("acme/unrelated", 9, closedMark())).toBe(false); // a newer check is not affected
  });
});

describe("a watcher check and a cancel + close that land while it runs (#1261)", () => {
  const s = setupOverrule();
  const { t, watcher, issues, comments, plant, log, acts } = s;
  const resumes = () => t.submit.mock.calls.filter((c) => (c[0] as { kind: string }).kind === "resume").length;
  afterEach(() => { delete process.env.FAKE_GH_ISSUE_STATE; });

  /** Closes #4 through the watcher's real close observation; resolves when it was noted newer than `mark`. */
  const closeIssue = async (w: Watcher) => {
    const mark = closedMark();
    process.env.FAKE_GH_ISSUE_STATE = "CLOSED";
    vi.spyOn(t.scheduler, "wait").mockImplementationOnce(async (id: string) => t.scheduler.get(id));
    (w as unknown as { labelWhenDone(n: number, id: string): void }).labelWhenDone(4, "r1");
    await vi.waitFor(() => expect(seenClosedAfter("acme/app", 4, mark)).toBe(true));
  };
  /** Runs a tick that stops at the first call with `on`; `during` runs while it is held. */
  const held = async (w: Watcher, on: string, during: () => Promise<void> | void) => {
    const hold = join(t.gh.tmp, "hold");
    writeFileSync(hold, "");
    process.env.FAKE_GH_HOLD = hold;
    process.env.FAKE_GH_HOLD_ON = on;
    const tick = w.tick();
    try {
      await vi.waitFor(() => expect(log()).toContain(on), { timeout: 15_000 });
      await during();
    } finally {
      rmSync(hold, { force: true });
      await tick;
    }
  };

  it.each(["cancelled by user", 'cancelled during step "baseline_tests"', 'cancelled during step "recover_interrupted"'])("does not resume a run cancelled with %s, also under the working or queued label", async (reason) => {
    for (const label of [WORKING, QUEUED]) {
      plant({ status: "cancelled", reason, flowDef: { name: "f", steps: STEPS } });
      issues([TRIGGER, label]);
      await watcher().tick();
      expect(resumes()).toBe(0);
      expect(log()).toContain(`--add-label ${FAILED_LABEL}`);
      expect(log()).not.toContain(`--add-label ${QUEUED}`);
    }
  });

  it("a real cancel and a close while the check is held: nothing is resumed, now or at the next check", async () => {
    plant({ status: "waiting", waiting: { stepId: "approve", since: "2026-01-01T00:00:00Z" }, flowDef: { name: "f", steps: STEPS } });
    issues([TRIGGER, WORKING]);
    comments(asked, said("/approve"));
    const w = watcher();
    await held(w, `--add-label ${QUEUED}`, async () => {
      expect(t.scheduler.cancel("r1")).toBe(true);
      await closeIssue(w);
    });
    expect(resumes()).toBe(0);
    expect(acts(w)).toContain("#4 was closed meanwhile → run r1 is not resumed");
    await vi.waitFor(() => expect(acts(w)).toContain("#4 (closed) → cancelled · label → none"));
    // The same old list again, the issue open and working: still no resume, and the failed label.
    delete process.env.FAKE_GH_ISSUE_STATE;
    delete process.env.FAKE_GH_HOLD;
    await w.tick();
    expect(resumes()).toBe(0);
    expect(log()).toContain(`--add-label ${FAILED_LABEL}`);
  });

  it("a close while a label correction waits in the issue's label queue: the correction writes nothing", async () => {
    plant({ status: "cancelled", reason: "cancelled by user", flowDef: { name: "f", steps: STEPS } });
    issues([TRIGGER, WORKING]);
    const w = watcher();
    // Holds the issue's label order: the check's correction queues behind it.
    const gate: { open?: () => void } = {};
    const blocker = inOrder("labels:acme/app#4", () => new Promise<void>((r) => { gate.open = r; }));
    const correct = vi.spyOn(w as unknown as { correctLabel(...a: unknown[]): Promise<void> }, "correctLabel");
    const tick = w.tick();
    try {
      // The correction is called only after the check passed its closed-issue guard, so the close comes after the mark.
      await vi.waitFor(() => expect(correct).toHaveBeenCalled(), { timeout: 15_000 });
      noteSeenClosed("acme/app", 4);
    } finally {
      gate.open?.();
      await tick;
      await blocker;
    }
    expect(log().split("\n").filter((l) => l.includes("issue edit 4 ") && l.includes("--add-label"))).toEqual([]);
    expect(resumes()).toBe(0);
  });

  it("a check given up while its queued-label write waits in the label order writes nothing when the order frees", async () => {
    plant({ flowDef: { name: "f", steps: STEPS } });
    issues([TRIGGER, ASKS]);
    comments(decided, said("/overrule Q1 use sqlite"));
    const w = watcher();
    w.checkTimeoutMs = 3000;
    const gate: { open?: () => void } = {};
    const blocker = inOrder("labels:acme/app#4", () => new Promise<void>((r) => { gate.open = r; }));
    try {
      await w.tick(); // the label write waits behind the blocker until the check is given up
    } finally {
      gate.open?.();
      await blocker;
    }
    await inOrder("labels:acme/app#4", async () => undefined); // the queued writes have run (or been refused)
    expect(log()).not.toContain(`--add-label ${QUEUED}`);
    expect(resumes()).toBe(0);
  });

  it("a cancel alone while the check is held: no resume", async () => {
    plant({ status: "waiting", waiting: { stepId: "approve", since: "2026-01-01T00:00:00Z" }, flowDef: { name: "f", steps: STEPS } });
    issues([TRIGGER, WORKING]);
    comments(asked, said("/approve"));
    const w = watcher();
    await held(w, `--add-label ${QUEUED}`, () => { expect(t.scheduler.cancel("r1")).toBe(true); });
    expect(resumes()).toBe(0);
    expect(acts(w)).toContain("#4 run r1 changed meanwhile (cancelled) → not resumed");
  });

  it("a close alone while the check is held: a run stopped for a restart is not resumed", async () => {
    plant({ status: "cancelled", reason: RESTART_INTERRUPTED, flowDef: { name: "f", steps: STEPS } });
    issues([TRIGGER, WORKING]);
    const w = watcher();
    await held(w, `--add-label ${QUEUED}`, () => closeIssue(w));
    expect(resumes()).toBe(0);
    expect(acts(w)).toContain("was closed meanwhile");
  });

  it("control: a run stopped for a restart, nothing changed, is resumed once", async () => {
    plant({ status: "cancelled", reason: RESTART_INTERRUPTED, flowDef: { name: "f", steps: STEPS } });
    issues([TRIGGER, WORKING]);
    const w = watcher();
    await held(w, `--add-label ${QUEUED}`, () => undefined);
    expect(resumes()).toBe(1);
    expect(acts(w)).toContain("#4 was interrupted → resuming run r1");
  });

  it("an issue noted closed after the check took its mark gets no label change and no resume", async () => {
    plant({ status: "cancelled", reason: RESTART_INTERRUPTED, flowDef: { name: "f", steps: STEPS } });
    issues([TRIGGER, WORKING]);
    const w = watcher();
    let at = 0;
    await held(w, "--state open", () => { noteSeenClosed("acme/app", 4); at = log().length; });
    expect(log().slice(at)).not.toContain("issue edit 4 ");
    expect(resumes()).toBe(0);
    expect(acts(w)).toContain("#4 was closed meanwhile → left alone in this check");
  });
});

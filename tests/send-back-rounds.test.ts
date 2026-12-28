import { describe, expect, it } from "vitest";
import type { RunSummary } from "../src/engine/state.js";
import type { EvidenceEvent } from "../src/evidence/schema.js";
import { outcomeFactsOf } from "../src/outcome-facts.js";
import { personWaits, ROUND_CAUSES, sendBackRounds } from "../src/send-back-rounds.js";

let n = 0;
let t = 0;
const ev = (type: string, rest: object = {}): EvidenceEvent => ({ version: 3, id: `e${++n}`, seq: n, runId: "r", time: new Date(Date.UTC(2026, 2, 10) + ++t * 1000).toISOString(), type, ...rest }) as unknown as EvidenceEvent;
const started = (id: string, parent?: string) => ev("step.started", { step: { id, visit: 1, type: "shell", ...(parent ? { parent } : {}) } });
const ended = (id: string) => ev("step.completed", { step: { id, visit: 1, type: "claude" }, durationMs: 1, artifacts: [] });
const resumed = (from: string, by: object = { kind: "system" }) => ev("run.resumed", { from, by });
const stopped = (at?: string) => ev("run.stopped", at ? { at } : {});
const run = (ids: string[], extra: object = {}): RunSummary =>
  ({ runId: "r", flow: "f", status: "succeeded", history: ids.map((id) => ({ id, type: "shell", visit: 1, ok: true, output: "" })), flowDef: { steps: [{ id: "approve", type: "approval" }] }, ...extra }) as unknown as RunSummary;
const EV = { stream: true, read: true, manifest: true, incomplete: false };

describe("sendBackRounds", () => {
  it("counts nothing when the story ran straight through", () => {
    const r = sendBackRounds(run(["implement", "guard", "run_tests", "review_1", "docs"]), []);
    expect(ROUND_CAUSES.map((c) => r![c])).toEqual([0, 0, 0, 0, 0]);
  });

  it("counts several causes, also in a sub-flow", () => {
    const ids = ["implement", "fix_tests", "review_1", "address_review_1", "fix_tests_1", "address_review_2", "fix_fixed_tests", "fix_guard", "build/fix_tests_2"];
    expect(sendBackRounds(run(ids), [])).toEqual({ review: 2, tests: 4, replan: 0, baseline: 0, other: 1 });
  });

  it("counts the one fix step of the git flow as one round, with the cause the list names (#1755)", () => {
    const withList = (output: string | undefined) => {
      const r = run(["implement", "findings_list", "fix_findings", "findings_confirm"]);
      if (output !== undefined) r.history[1].output = output;
      return sendBackRounds(r, []);
    };
    expect(withList("FINDINGS: 2 (1 block)\nROUND_CAUSE: tests\nNEXT: fix")).toEqual({ review: 0, tests: 1, replan: 0, baseline: 0, other: 0 });
    expect(withList("FINDINGS: 1 (0 block)\nROUND_CAUSE: review\nNEXT: fix")).toMatchObject({ review: 1, tests: 0 });
    expect(withList("")).toMatchObject({ review: 1, tests: 0 });
    // rule_fix (#1757) recomputes the cause: its newest line wins, and without one the list's line stands
    const withRule = (rule: string) => {
      const r = run(["implement", "findings_list", "rule_fix", "fix_findings"]);
      r.history = r.history.map((h, i) => (i === 1 ? { ...h, output: "ROUND_CAUSE: tests\nNEXT: fix" } : i === 2 ? { ...h, output: rule } : h));
      return sendBackRounds(r, []);
    };
    expect(withRule("ROUND_CAUSE: review\nNEXT: fix")).toMatchObject({ review: 1, tests: 0 });
    expect(withRule("rule_fix: nothing to do\nNEXT: fix")).toMatchObject({ review: 0, tests: 1 });
    // saved runs of the older flow still count their old steps
    expect(sendBackRounds(run(["implement", "fix_tests", "address_review_1", "fix_findings"]), [])).toMatchObject({ review: 2, tests: 1 });
  });

  it("counts the repair steps of the git flow as failing tests", () => {
    expect(sendBackRounds(run(["implement", "fix_chain", "fix_develop", "fix_back"]), [])).toMatchObject({ tests: 3 });
    expect(sendBackRounds(run(["implement", "fix_develop", "fix_develop_extra"]), [])).toMatchObject({ tests: 2 });
  });

  it("does not count fix steps before the first build, and counts a replan after it", () => {
    expect(sendBackRounds(run(["plan", "fix_tests", "implement"]), [])).toMatchObject({ tests: 0, replan: 0 });
    expect(sendBackRounds(run(["plan", "implement", "plan", "implement"]), [])).toMatchObject({ replan: 1 });
  });

  it("counts a red baseline, which is a story run on its own", () => {
    expect(sendBackRounds(run(["baseline_tests", "baseline_failed"]), [])).toMatchObject({ baseline: 1 });
  });

  it("is undefined for a run that is not a story run, and does not throw on odd input", () => {
    expect(sendBackRounds(run(["plan", "docs"]), [])).toBeUndefined();
    expect(sendBackRounds(null as never, null as never)).toBeUndefined();
    expect(sendBackRounds({ history: "x" } as never, "y" as never)).toBeUndefined();
    expect(sendBackRounds(run(["implement"]), [null, 3] as never)).toMatchObject({ other: 0 });
  });

  it("counts a resume after the build as other, not one before it", () => {
    expect(sendBackRounds(run(["implement"]), [resumed("x"), started("implement"), resumed("x")])).toMatchObject({ other: 1 });
    expect(sendBackRounds(run(["implement"]), [started("implement"), resumed("a"), resumed("b")])).toMatchObject({ other: 2 });
  });

  it("does not count a resume that ends an approval wait", () => {
    expect(sendBackRounds(run(["implement"]), [started("implement"), stopped("approve"), resumed("approve")])).toMatchObject({ other: 0 });
    expect(sendBackRounds(run(["implement"]), [started("implement"), stopped("later"), resumed("later")])).toMatchObject({ other: 1 });
  });

  it("does not count a resume from plan when the replan ran, and counts it when the run failed before planning", () => {
    expect(sendBackRounds(run(["implement", "plan"]), [started("implement"), resumed("plan"), started("plan")])).toMatchObject({ other: 0, replan: 1 });
    expect(sendBackRounds(run(["implement", "baseline_failed"]), [started("implement"), resumed("pull_ticket"), started("baseline_tests")])).toMatchObject({ other: 1, baseline: 1 });
  });

  describe("steps cut off by a restart (#1784)", () => {
    it("counts a started repair that has no record, resumed elsewhere or never resumed", () => {
      expect(sendBackRounds(run(["implement", "review_1"]), [started("implement"), started("fix_tests"), resumed("review_1")])).toMatchObject({ tests: 1, other: 1 });
      expect(sendBackRounds(run(["implement"]), [started("implement"), started("fix_tests")])).toMatchObject({ tests: 1, other: 0 });
    });

    it("does not count a repair twice when the resume ran it again", () => {
      const evs = [started("implement"), started("fix_tests"), resumed("fix_tests"), started("fix_tests"), ended("fix_tests")];
      expect(sendBackRounds(run(["implement", "fix_tests"]), evs)).toMatchObject({ tests: 1 });
    });

    it("does not count a record saved without its end event twice", () => {
      expect(sendBackRounds(run(["implement", "fix_tests"]), [started("implement"), started("fix_tests"), resumed("review_1")])).toMatchObject({ tests: 1 });
    });

    it("counts a repair that the resume named but never ran again", () => {
      expect(sendBackRounds(run(["implement"]), [started("implement"), started("fix_tests"), resumed("fix_tests")])).toMatchObject({ tests: 1 });
      expect(sendBackRounds(run(["implement"]), [started("implement"), started("fix_tests_2", "build"), resumed("build"), started("build")])).toMatchObject({ tests: 1 });
      expect(sendBackRounds(run(["implement"]), [started("implement"), started("fix_tests_2", "build"), resumed("build"), started("build"), started("fix_tests_2", "build"), ev("step.completed", { step: { id: "fix_tests_2", parent: "build", visit: 1, type: "claude" } })])).toMatchObject({ tests: 1 });
    });

    it("keeps the count of a retry (start, failed, start, completed)", () => {
      const failed = ev("step.failed", { step: { id: "fix_tests", visit: 1, type: "claude" } });
      const evs = [started("implement"), started("fix_tests"), failed, started("fix_tests"), ended("fix_tests")];
      expect(sendBackRounds(run(["implement", "fix_tests", "fix_tests"]), evs)).toMatchObject({ tests: 2 });
    });

    it("gives an interrupted fix_findings the cause that was newest when it started", () => {
      const r = run(["implement", "findings_list"]);
      r.history[1].output = "ROUND_CAUSE: tests\nNEXT: fix";
      const evs = [started("implement"), ended("implement"), started("findings_list"), ended("findings_list"), started("fix_findings"), resumed("x")];
      expect(sendBackRounds(r, evs)).toMatchObject({ tests: 1, review: 0 });
    });

    it("gives an interrupted tests-fix the tests cause when a later review fix completed", () => {
      const r = run(["implement", "findings_list", "findings_list", "fix_findings"]);
      r.history[1].output = "ROUND_CAUSE: tests\nNEXT: fix";
      r.history[2].output = "ROUND_CAUSE: review\nNEXT: fix";
      const evs = [
        started("implement"), ended("implement"),
        started("findings_list"), ended("findings_list"),
        started("fix_findings"), // killed: no record, no end
        resumed("findings_list"),
        started("findings_list"), ended("findings_list"),
        started("fix_findings"), ended("fix_findings"),
      ];
      expect(sendBackRounds(r, evs)).toMatchObject({ tests: 1, review: 1, other: 1 });
    });

    it("gives an interrupted fix_findings the cause of the findings list whose end event was lost", () => {
      const r = run(["implement", "findings_list"]);
      r.history[1].output = "ROUND_CAUSE: tests\nNEXT: fix";
      // findings_list was saved, then killed before its end event; the next fix was killed too
      const evs = [started("implement"), ended("implement"), started("findings_list"), resumed("fix_findings"), started("fix_findings")];
      expect(sendBackRounds(r, evs)).toMatchObject({ tests: 1, review: 0 });
    });

    it("does not count a repair before the first build, and ignores odd events", () => {
      expect(sendBackRounds(run(["implement"]), [started("fix_tests"), started("implement")])).toMatchObject({ tests: 0 });
      expect(sendBackRounds(run(["implement"]), [started("implement"), ev("step.started"), null, ev("step.completed", { step: 3 })] as never)).toMatchObject({ tests: 0 });
    });

    it("counts a replan that was cut off, and a resume from plan only when a replan is counted", () => {
      const a = [started("implement"), resumed("plan"), started("plan"), resumed("implement")];
      expect(sendBackRounds(run(["implement"]), a)).toMatchObject({ replan: 1, other: 1 });
      const b = [started("implement"), resumed("plan"), started("plan"), resumed("plan"), started("plan"), ended("plan")];
      expect(sendBackRounds(run(["implement", "plan"]), b)).toMatchObject({ replan: 1, other: 1 });
    });
  });
});

describe("personWaits", () => {
  const none = { approval: false, answer: false, handResume: false, unknown: false };
  it("sees an approval and a denied approval", () => {
    const step = { id: "approve", visit: 1, type: "approval" };
    expect(personWaits(run([]), [ev("step.approved", { step, by: {} })])).toEqual({ ...none, approval: true });
    expect(personWaits(run([]), [ev("step.denied", { step, denial: { kind: "approval", by: {} } })])).toEqual({ ...none, approval: true });
    expect(personWaits(run([]), [ev("step.denied", { step, denial: { kind: "tool" } })])).toEqual(none);
  });

  it("sees a stop right after send_back or ask_for_info, and saved answers", () => {
    expect(personWaits(run([]), [ended("send_back"), stopped()])).toMatchObject({ answer: true });
    expect(personWaits(run([]), [ended("ask_for_info"), stopped()])).toMatchObject({ answer: true });
    expect(personWaits(run([]), [ended("send_back"), ended("review"), stopped()])).toMatchObject({ answer: false });
    expect(personWaits(run([]), [ended("send_back"), started("x")])).toMatchObject({ answer: false });
    expect(personWaits(run([], { answers: [{}] }), [])).toMatchObject({ answer: true });
  });

  it("trusts the healer on the resume event over the actor", () => {
    const wait = (healer: string | undefined, by: object) => personWaits(run([]), [ev("run.resumed", { from: "a", by, ...(healer ? { healer } : {}) })]);
    expect(wait("owner", { kind: "watcher", id: "w" })).toMatchObject({ handResume: true, unknown: false });
    expect(wait("owner", { kind: "system" })).toMatchObject({ handResume: true });
    expect(wait("rule", { kind: "user", id: "u" })).toMatchObject({ handResume: false, unknown: false });
    expect(wait("rule", { kind: "cli" })).toMatchObject({ handResume: false, unknown: false });
  });

  it("says unknown for a resume of older evidence (no healer), unless another wait is known", () => {
    for (const by of [{ kind: "user", id: "u" }, { kind: "cli" }, { kind: "watcher", id: "w" }, {}]) {
      expect(personWaits(run([]), [resumed("a", by)])).toEqual({ ...none, unknown: true });
    }
    expect(personWaits(run([]), [resumed("a"), ev("step.approved", { step: { id: "approve", visit: 1, type: "approval" }, by: {} })])).toMatchObject({ approval: true, unknown: false });
    // the healing record is not used to guess any more
    const healing = { healing: { cases: [{ id: "c", at: "2026-03-10T12:00:00.000Z", cause: "code", failures: 1, owner: { at: "2026-03-10T12:00:00.000Z", last: "2026-03-10T12:00:00.000Z", cause: "code" } }] } };
    expect(personWaits(run([], healing), [resumed("a", { kind: "user", id: "u" })])).toMatchObject({ handResume: false, unknown: true });
  });

  it("does not throw on odd input", () => {
    expect(personWaits(null as never, null as never)).toEqual(none);
  });
});

describe("outcomeFactsOf", () => {
  it("leaves out a stream cut at a line end, and one that ends in another status", () => {
    const steps = [started("implement")];
    const done = ev("run.completed");
    expect("rounds" in outcomeFactsOf(run(["implement"]), [...steps, done], EV)).toBe(true);
    expect("rounds" in outcomeFactsOf(run(["implement"]), steps, EV)).toBe(false);
    expect("rounds" in outcomeFactsOf(run(["implement"]), [...steps, ev("run.failed")], EV)).toBe(false);
    expect("rounds" in outcomeFactsOf(run(["implement"], { status: "failed" }), [...steps, ev("run.failed")], EV)).toBe(true);
    // a stream that ended at an earlier stop, with the end of the last start lost
    expect("rounds" in outcomeFactsOf(run(["implement"]), [...steps, stopped("x"), resumed("x")], EV)).toBe(false);
  });

  it("leaves out a run whose stream is cut after an earlier completion of a resumed run", () => {
    const steps = [started("implement"), ev("run.completed")];
    const resumedTwice = { resumes: 1 };
    // succeeded, resumed by hand, succeeded again: the stream stops after the first completion
    expect("rounds" in outcomeFactsOf(run(["implement"], resumedTwice), steps, EV)).toBe(false);
    // the whole stream has the resume event, and its owner
    const whole = [...steps, ev("run.resumed", { from: "x", by: { kind: "user", id: "u" }, healer: "owner" }), ev("run.completed")];
    expect(outcomeFactsOf(run(["implement"], resumedTwice), whole, EV).person).toMatchObject({ handResume: true });
    // cut right after the last resume: the count matches and an earlier completion is there, but the final execution has no end
    const cut = [...steps, ev("run.resumed", { from: "x", by: { kind: "user", id: "u" }, healer: "rule" }), started("plan")];
    expect("rounds" in outcomeFactsOf(run(["implement", "plan"], resumedTwice), cut, EV)).toBe(false);
    expect("rounds" in outcomeFactsOf(run(["implement", "plan"], resumedTwice), [...cut, ev("run.completed")], EV)).toBe(true);
    // more resume events than the run counted
    expect("rounds" in outcomeFactsOf(run(["implement"]), whole, EV)).toBe(false);
  });

  it("sets rounds and person for a story run only", () => {
    const f = outcomeFactsOf(run(["implement", "fix_tests"]), [started("implement"), ev("run.completed")], EV);
    expect(f.rounds).toMatchObject({ tests: 1 });
    expect(f.person).toEqual({ approval: false, answer: false, handResume: false, unknown: false });
    for (const g of [outcomeFactsOf(run(["implement"]), [], EV), outcomeFactsOf(run(["plan"]), [started("plan"), ev("run.completed")], EV)]) {
      expect("rounds" in g).toBe(false);
      expect("person" in g).toBe(false);
    }
  });

  it("leaves a run out whose evidence is damaged", () => {
    const evs = [started("implement"), ev("run.completed")];
    expect("rounds" in outcomeFactsOf(run(["implement"]), evs, EV, 2)).toBe(false);
    expect("rounds" in outcomeFactsOf(run(["implement"]), evs, { ...EV, incomplete: true })).toBe(false);
  });
});

describe("records matched to their own start (#1956)", () => {
  const T0 = Date.UTC(2026, 2, 10);
  const iso = (ms: number): string => new Date(T0 + ms).toISOString();
  const at = (ms: number, type: string, rest: object = {}) => ev(type, { time: iso(ms), ...rest });
  const startAt = (ms: number, id: string, visit = 1, parent?: string) => at(ms, "step.started", { step: { id, visit, type: "shell", ...(parent ? { parent } : {}) } });
  const endAt = (ms: number, id: string) => at(ms, "step.completed", { step: { id, visit: 1, type: "claude" }, durationMs: 1, artifacts: [] });
  const TESTS = "ROUND_CAUSE: tests\nNEXT: fix";
  const REVIEW = "ROUND_CAUSE: review\nNEXT: fix";
  /** A history record that started 5 ms before the event `e` and ran `durationMs`. */
  const rec = (id: string, e: EvidenceEvent, durationMs: number, output = "", visit = 1) =>
    ({ id, type: "shell", visit, ok: true, output, startedAt: new Date(Date.parse(e.time) - 5).toISOString(), durationMs });
  const h = (id: string, ms: number, durationMs: number, output = "", visit = 1) => ({ id, type: "shell", visit, ok: true, output, startedAt: iso(ms), durationMs });
  const withHistory = (history: object[]): RunSummary => ({ ...run([]), history }) as unknown as RunSummary;
  const plain = { id: "implement", type: "shell", visit: 1, ok: true, output: "" };

  it("matches an interrupted tests fix before a recorded review fix", () => {
    const [l1, f1, l2, f2] = [startAt(100, "findings_list"), startAt(200, "fix_findings"), startAt(400, "findings_list"), startAt(500, "fix_findings")];
    const events = [startAt(0, "implement"), endAt(10, "implement"), l1, endAt(150, "findings_list"), f1, resumed("findings_list"), l2, endAt(450, "findings_list"), f2, resumed("findings_confirm")];
    const history = [plain, rec("findings_list", l1, 50, TESTS), rec("findings_list", l2, 50, REVIEW), rec("fix_findings", f2, 100)];
    expect(sendBackRounds(withHistory(history), events)).toEqual({ review: 1, tests: 1, replan: 0, baseline: 0, other: 2 });
  });

  it("takes the cause from time order when an end event was lost", () => {
    const [l1, f1, l2] = [startAt(100, "findings_list"), startAt(300, "fix_findings"), startAt(500, "findings_list")];
    const events = [startAt(0, "implement"), endAt(10, "implement"), l1, resumed("fix_findings"), f1, resumed("findings_list"), l2, endAt(550, "findings_list")];
    const history = [plain, rec("findings_list", l1, 50, TESTS), rec("findings_list", l2, 50, REVIEW)];
    expect(sendBackRounds(withHistory(history), events)).toEqual({ review: 0, tests: 1, replan: 0, baseline: 0, other: 2 });
  });

  it("gives a lost record of a later finished attempt the cause of its own attempt", () => {
    const [l1, f1, l2, f2] = [startAt(100, "findings_list"), startAt(200, "fix_findings"), startAt(400, "findings_list"), startAt(500, "fix_findings")];
    const events = [startAt(0, "implement"), endAt(10, "implement"), l1, endAt(150, "findings_list"), f1, endAt(250, "fix_findings"), l2, endAt(450, "findings_list"), f2, endAt(550, "fix_findings")];
    const history = [plain, rec("findings_list", l1, 50, TESTS), rec("fix_findings", f1, 50), rec("findings_list", l2, 50, REVIEW)];
    expect(sendBackRounds(withHistory(history), events)).toMatchObject({ review: 1, tests: 1, other: 0 });
  });

  it("does not let a skew match steal the start a record fits exactly (slow save before the start event)", () => {
    const events = [
      startAt(0, "implement"), endAt(10, "implement"), startAt(100, "findings_list"), endAt(200, "findings_list"),
      startAt(1000, "fix_findings"), resumed("findings_list"), startAt(1090, "findings_list"), endAt(1099, "findings_list"),
      startAt(1600, "fix_findings"), resumed("findings_confirm"),
    ];
    const history = [plain, h("findings_list", 100, 100, TESTS), h("findings_list", 1090, 10, REVIEW), h("fix_findings", 1100, 1000)];
    expect(sendBackRounds(withHistory(history), events)).toMatchObject({ review: 1, tests: 1 });
  });

  it("keeps a cause record that shares its millisecond with the fix", () => {
    const events = [startAt(0, "implement"), endAt(10, "implement"), startAt(100, "findings_list"), endAt(110, "findings_list"), startAt(200, "fix_findings"), resumed("findings_confirm")];
    expect(sendBackRounds(withHistory([plain, h("findings_list", 200, 10, TESTS)]), events)).toMatchObject({ tests: 1, review: 0 });
  });

  it("a later list with the same millisecond as the interrupted fix does not give it its cause", () => {
    const events = [startAt(0, "implement"), endAt(10, "implement"), startAt(100, "findings_list"), endAt(150, "findings_list"), startAt(200, "fix_findings"), resumed("findings_list"), startAt(200, "findings_list"), endAt(210, "findings_list")];
    const history = [plain, h("findings_list", 100, 50, TESTS), h("findings_list", 200, 10, REVIEW)];
    expect(sendBackRounds(withHistory(history), events)).toEqual({ review: 0, tests: 1, replan: 0, baseline: 0, other: 1 });
  });

  it("a list whose clock stepped back after the interrupted fix does not give it its cause", () => {
    const events = [startAt(0, "implement"), endAt(10, "implement"), startAt(100, "findings_list"), endAt(150, "findings_list"), startAt(200, "fix_findings"), resumed("findings_list"), startAt(150, "findings_list"), endAt(160, "findings_list")];
    const history = [plain, h("findings_list", 100, 50, TESTS), h("findings_list", 150, 10, REVIEW)];
    expect(sendBackRounds(withHistory(history), events)).toEqual({ review: 0, tests: 1, replan: 0, baseline: 0, other: 1 });
  });

  it("a record outside every window does not hide an attempt", () => {
    const s = startAt(100, "fix_tests");
    const far = { ...rec("fix_tests", s, 50), startedAt: iso(100 + 3_600_000) };
    expect(sendBackRounds(withHistory([plain, far]), [startAt(0, "implement"), s, endAt(150, "fix_tests")])).toMatchObject({ tests: 2 });
    expect(sendBackRounds(withHistory([plain, rec("fix_tests", s, 100)]), [startAt(0, "implement"), s, endAt(150, "fix_tests")])).toMatchObject({ tests: 1 });
  });

  it("matches by the full step id of a sub-flow", () => {
    const sub = startAt(100, "fix_tests_2", 1, "build");
    expect(sendBackRounds(withHistory([plain, rec("build/fix_tests_2", sub, 50)]), [startAt(0, "implement"), sub])).toMatchObject({ tests: 1 });
    // a top-level start of the same name is another step: it does not match the record, so it is counted too
    const top = startAt(100, "fix_tests_2");
    expect(sendBackRounds(withHistory([plain, rec("build/fix_tests_2", top, 50)]), [startAt(0, "implement"), top])).toMatchObject({ tests: 2 });
  });

  it("uses the visit to tell two starts in one window apart", () => {
    const [l1, a, l2, b] = [startAt(100, "findings_list"), startAt(200, "fix_findings", 1), startAt(300, "findings_list"), startAt(400, "fix_findings", 2)];
    const history = [plain, h("findings_list", 100, 50, TESTS), h("findings_list", 300, 50, REVIEW), h("fix_findings", 195, 300, "", 2)];
    // the record is the second visit: the first start is the one the history lacks, and its cause is tests
    expect(sendBackRounds(withHistory(history), [startAt(0, "implement"), l1, a, l2, b])).toMatchObject({ tests: 1, review: 1 });
  });

  it("falls back to the count rule for a start without a usable time", () => {
    const s = startAt(100, "fix_tests");
    const bad = { ...s, time: "not a time" } as EvidenceEvent;
    expect(sendBackRounds(withHistory([plain, rec("fix_tests", s, 100)]), [startAt(0, "implement"), bad])).toMatchObject({ tests: 1 });
  });

  it("does not throw on odd history entries", () => {
    const odd = [plain, null, { id: "fix_tests", startedAt: 5, durationMs: -1 }, { id: "fix_tests", startedAt: "x", durationMs: "y" }, 7];
    const r = sendBackRounds(withHistory(odd as object[]), [startAt(0, "implement"), startAt(100, "fix_tests")]);
    expect(r).toBeDefined();
    expect(r!.tests).toBeGreaterThanOrEqual(2);
  });
});

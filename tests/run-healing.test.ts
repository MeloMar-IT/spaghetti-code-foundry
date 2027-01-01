import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync,mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { holdRunFiles } from "../src/engine/held-run.js";
import { markRunInterrupted } from "../src/engine/running.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { loadRun, saveRun, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { healingReport } from "../src/monitor/healing-history.js";
import { addResume, askedRuns, wholeResumesBy, failureOf, healerOfQueued, healerOfResume, healingDigestLines, healingFigures, healingOf, healingRunOf, noteFailure, noteStart, noteSuccess, type HealingRun, type RunHealing } from "../src/monitor/healing.js";
import { runDigest } from "../src/ops/cli.js";
import { Scheduler } from "../src/queue/scheduler.js";

const NOW = new Date("2026-12-19T12:00:00Z");
const ago = (days: number, hours = 0): string => new Date(NOW.getTime() - days * 86_400_000 + hours * 3_600_000).toISOString();

const fail = (h: RunHealing | undefined, at: string, runId = "r", cause: "code" | "other" = "code", step?: string) => noteFailure(h, { at, runId, cause, ...(step ? { step } : {}) });
const run = (runId: string, healing: RunHealing | undefined, over: Partial<HealingRun> = {}): HealingRun => ({ runId, flow: "go", status: "succeeded", startedAt: ago(3), healing, ...over });
/** One failed run with the given starts, closed unless `open`. */
const oneCase = (runId: string, days: number, starts: ("rule" | "owner")[] = [], open = false): RunHealing => {
  let h: RunHealing | undefined = fail(undefined, ago(days), runId);
  starts.forEach((by, i) => { h = noteStart(h, { at: ago(days, i + 1), by }); });
  return (open ? h : noteSuccess(h, ago(days, 5)))!;
};

describe("the record of a run", () => {
  it("counts failures in one open case and starts only while it is open", () => {
    expect(noteStart(undefined, { at: ago(1), by: "rule" })).toBeUndefined();
    let h = fail(undefined, ago(2), "r", "code", "t");
    h = fail(h, ago(1), "r", "other");
    expect(h.cases).toEqual([{ id: `r@${ago(2)}`, at: ago(2), cause: "code", step: "t", failures: 2, last: { at: ago(1), cause: "other" } }]);
    h = noteStart(h, { at: ago(1, 1), by: "rule" })!;
    h = noteStart(h, { at: ago(1, 2), by: "owner" })!;
    h = noteStart(h, { at: ago(1, 3), by: "owner" })!;
    expect(h.cases[0]).toMatchObject({ rules: 1, owner: { at: ago(1, 2), last: ago(1, 3), cause: "other" } });
    h = noteSuccess(h, ago(0))!;
    expect(noteStart(h, { at: ago(0), by: "rule" })).toBe(h);
    expect(fail(h, ago(0)).cases).toHaveLength(2);
  });

  it("keeps every case of the window and drops only older closed ones", () => {
    let h: RunHealing | undefined = noteSuccess(fail(undefined, ago(60)), ago(59));
    for (let i = 0; i < 12; i++) h = noteSuccess(fail(h, ago(5, i)), ago(5, i));
    expect(h!.cases).toHaveLength(12);
    expect(healingFigures([run("r", h)], new Map(), NOW).windows[0]).toMatchObject({ days: 7, failed: 12, owner: 12 });
  });

  it("reads only well-formed cases", () => {
    for (const bad of ["x", [], null, { cases: "x" }]) expect(healingOf(bad)).toBeUndefined();
    const good = { id: "a@1", at: ago(1), cause: "code", failures: 1 };
    expect(healingOf({ cases: [good, { ...good, cause: "x" }, { ...good, at: "soon" }, { ...good, failures: -1 }, null, { ...good, step: "a b", rules: "2" }] })).toEqual({ cases: [good, good] });
  });

  it("names the failure an end stands for", () => {
    for (const outcome of ["succeeded", "cancelled", "waiting", "stopped"]) expect(failureOf({ outcome }, false)).toBeUndefined();
    expect(failureOf({ outcome: "stopped", problem: { cause: "time-limit", step: "x" } }, false)).toEqual({ cause: "time-limit", step: "x" });
    expect(failureOf({ outcome: "cancelled" }, true)).toEqual({ cause: "interrupted" });
    expect(failureOf({ outcome: "failed", envFailed: true, failedStep: { id: "t", parent: "build" } }, false)).toEqual({ cause: "environment", step: "build/t" });
    expect(failureOf({ outcome: "failed", failedStep: { id: "t" } }, false)).toEqual({ cause: "code", step: "t" });
    expect(failureOf({ outcome: "failed" }, false)).toEqual({ cause: "other" });
    expect(failureOf({ outcome: "failed", problem: { cause: "loop-limit", step: "t" } }, false)).toEqual({ cause: "loop-limit", step: "t" });
    for (const id of ["a b", "x".repeat(101)]) expect(failureOf({ outcome: "failed", failedStep: { id } }, false)).toEqual({ cause: "code" });
  });

  it("says who made a start", () => {
    const base = { decision: false, envRestart: false, person: false };
    expect(healerOfResume({ ...base, decision: true, healer: "rule" })).toBe("owner");
    expect(healerOfResume({ ...base, healer: "rule", person: true })).toBe("rule");
    expect(healerOfResume({ ...base, envRestart: true, person: true })).toBe("rule");
    expect(healerOfResume({ ...base, person: true })).toBe("owner");
    expect(healerOfResume(base)).toBe("rule");
    expect(healerOfQueued(undefined, true)).toBe("rule");
    expect(healerOfQueued("owner", true)).toBe("owner");
    expect(healerOfQueued(undefined, false)).toBeUndefined();
  });
});

describe("the figures", () => {
  const twice = fail(fail(undefined, ago(2), "ro", "code", "run_tests"), ago(2, 1), "ro", "code", "run_tests");
  const ro = noteSuccess(noteStart(noteStart(twice, { at: ago(2, 2), by: "rule" }), { at: ago(2, 3), by: "owner" }), ago(2, 4));
  // a later run of a story goes on with a copy of the open case under the same id
  const copy = (of: RunHealing, by: "rule" | "owner") => noteSuccess(noteStart({ cases: [{ ...of.cases[0]!, failures: 0 }] }, { at: ago(1), by }), ago(1, 1));
  const a = fail(undefined, ago(3), "a");
  const a2 = fail(undefined, ago(3, 1), "a2");
  const runs = [
    run("ra", oneCase("ra", 2, ["rule"])), run("ro", ro), run("rn", oneCase("rn", 2, [], true), { status: "failed" }),
    run("a", a, { status: "failed" }), run("b", copy(a, "owner")), run("a2", a2, { status: "failed" }), run("b2", copy(a2, "rule")),
  ];

  it("counts each case once, by who started it", () => {
    const f = healingFigures(runs, new Map(), NOW);
    expect(f.windows[0]).toEqual({ days: 7, failed: 5, rule: 2, investigator: 0, owner: 2, open: 1, withoutOwnerPercent: 50, afterQuestion: 0 });
    expect(f.causes).toContainEqual({ cause: "A problem in the code (step run_tests)", count: 1 });
    expect(f.unrecorded).toBe(0);
  });

  it("uses the date of the first failure for the window, and counts a success without a start as yours", () => {
    const f = healingFigures([run("x", oneCase("x", 10)), run("y", oneCase("y", 40))], new Map(), NOW);
    expect(f.windows.map((w) => [w.failed, w.owner])).toEqual([[0, 0], [1, 1]]);
    expect(f.windows[0]!.withoutOwnerPercent).toBeUndefined();
  });

  it("counts a repair as after a question only for the case the question was about", () => {
    let h: RunHealing | undefined = oneCase("q", 5, ["owner"]);
    h = noteSuccess(noteStart(fail(h, ago(2), "q"), { at: ago(2, 2), by: "owner" }), ago(2, 3));
    const asked = (at: string, result = "asked") => askedRuns([{ run: "q", result, at }]);
    expect(healingFigures([run("q", h)], asked(ago(2, 1)), NOW).windows[0]!.afterQuestion).toBe(1);
    expect(healingFigures([run("q", h)], asked(ago(2, 4)), NOW).windows[0]!.afterQuestion).toBe(0);
    expect(healingFigures([run("q", h)], asked(ago(2, 1), "nothing-found"), NOW).windows[0]!.afterQuestion).toBe(0);
  });

  it("moves the failures and the success of an unlinked run to the case it could not see", () => {
    const failed = run("a", fail(undefined, ago(3), "a"), { status: "failed", githubRepo: "o/r", issue: "7" });
    let h: RunHealing | undefined = { cases: [], unlinked: { starts: [{ at: ago(2), by: "rule" }] } };
    h = fail(h, ago(2, 1), "b");
    h = noteSuccess(noteStart(h, { at: ago(2, 2), by: "rule" }), ago(2, 3));
    const later = run("b", h, { githubRepo: "o/r", issue: "7" });
    expect(healingFigures([failed, later], new Map(), NOW).windows[0]).toMatchObject({ failed: 1, rule: 1, owner: 0, open: 0 });
    // while the first failure cannot be read, the later run stands alone
    expect(healingFigures([later], new Map(), NOW).windows[0]).toMatchObject({ failed: 1, rule: 1 });
    expect(healingOf({ cases: [], unlinked: h!.unlinked })).toEqual({ cases: [], unlinked: h!.unlinked });
  });

  it("reports failed runs without a record and leaves local tests out", () => {
    const f = healingFigures([run("old", undefined, { status: "failed", finishedAt: ago(2) }), run("t", oneCase("t", 2), { localTest: true })], new Map(), NOW);
    expect(f.unrecorded).toBe(1);
    expect(f.windows[1]!.failed).toBe(0);
  });

  it("keeps the digest part when only older failed runs exist, so their exclusion is said", () => {
    const lines = healingDigestLines(healingFigures([run("old", undefined, { status: "failed", finishedAt: ago(2) })], new Map(), NOW));
    expect(lines).toContain("1 failed runs from older versions have no record and are not counted");
    expect(lines[0]).toBe("last 7 days: 0 failed or stopped — 0 by a fixed rule, 0 by the investigator, 0 by you, 0 still open");
  });

  it("writes the digest lines, with the reason the investigator stays at 0", () => {
    const many = Array.from({ length: 6 }, (_, i) => run(`m${i}`, noteSuccess(fail(undefined, ago(1), `m${i}`, "code", `s${i}`), ago(1))));
    const lines = healingDigestLines(healingFigures(many, new Map(), NOW));
    expect(lines.slice(0, 3)).toEqual([
      "last 7 days: 6 failed or stopped — 0 by a fixed rule, 0 by the investigator, 6 by you, 0 still open; 0% without you",
      "last 30 days: 6 failed or stopped — 0 by a fixed rule, 0 by the investigator, 6 by you, 0 still open; 0% without you",
      "the investigator only asks you questions so far: it repairs nothing by itself yet",
    ]);
    expect(lines.filter((l) => l.startsWith("needed you:"))).toHaveLength(5);
    expect(lines).toContain("and 1 more causes");
    expect(healingDigestLines(healingFigures([], new Map(), NOW))).toEqual([]);
  });
});

describe("who made the resumes (#2163)", () => {
  it("adds one resume to the record", () => {
    expect(addResume(undefined, "rule")).toEqual({ rule: 1, owner: 0 });
    expect(addResume({ rule: 1, owner: 0 }, "owner")).toEqual({ rule: 1, owner: 1 });
  });

  it("starts from zero on a malformed record", () => {
    for (const bad of [{ rule: -1, owner: 0 }, "x", { rule: 1.5, owner: 0 }, null, [1, 2]]) expect(addResume(bad, "owner")).toEqual({ rule: 0, owner: 1 });
  });

  it("trusts the record only when it covers every resume", () => {
    expect(wholeResumesBy({ resumes: 2, resumesBy: { rule: 1, owner: 1 } })).toEqual({ rule: 1, owner: 1 });
    expect(wholeResumesBy({ resumesBy: { rule: 0, owner: 0 } })).toEqual({ rule: 0, owner: 0 });
    expect(wholeResumesBy({ resumes: 2, resumesBy: { rule: 1, owner: 0 } })).toBeUndefined(); // an older version resumed it too
    expect(wholeResumesBy({ resumes: 1, resumesBy: { rule: 1, owner: 1 } })).toBeUndefined();
    expect(wholeResumesBy({ resumes: 1 })).toBeUndefined();
    expect(wholeResumesBy({ resumes: 1.5, resumesBy: { rule: 1, owner: 0 } })).toBeUndefined();
    expect(wholeResumesBy({ resumes: 1, resumesBy: { rule: "1", owner: 0 } })).toBeUndefined();
    expect(wholeResumesBy({ resumes: 0, resumesBy: { rule: -1, owner: 1 } })).toBeUndefined();
    expect(wholeResumesBy({ resumes: 1, resumesBy: "x" })).toBeUndefined();
  });
});

describe("the engine records it", () => {
  let tmp: string;
  let repo: string;
  let runsDir: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "run-healing-"));
    repo = join(tmp, "repo");
    runsDir = join(tmp, "runs");
    mkdirSync(repo);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
  const config = ConfigSchema.parse({ isolate_agents: false, protected_branches: [] });
  const vars = { github_repo: "o/r", issue: "7" };
  const flowOf = (steps: string) => parseFlow(`name: t\nworkspace: inplace\nsteps:\n${steps}`);
  const failing = () => flowOf("  - {id: x, type: shell, run: test -f ok}");
  const gated = () => flowOf("  - {id: x, type: shell, run: test -f ok}\n  - {id: a, type: approval, message: fine}");
  const go = (flow = failing(), o: Record<string, unknown> = {}) => runFlow(flow, { task: "t", repo, runsDir, claudeBin, config, vars, ...o });
  const again = (runId: string, o: Record<string, unknown> = {}) => resumeRun({ runId, runsDir, claudeBin, config, ...o });
  const fix = () => writeFileSync(join(repo, "ok"), "");
  const only = (s: RunSummary) => s.healing!.cases[0]!;
  const report = async (known: RunSummary[] = []) => (await healingReport(runsDir, known.map(healingRunOf), new Date())).windows[0]!;
  const user = () => ({ kind: "user" as const, id: randomUUID() });
  const interrupted = (s: RunSummary) => saveRun({ ...s, status: "running", finishedAt: undefined, pid: 2_147_483_000 });

  it("records a failure, then the person's start and the success", async () => {
    const s = await go();
    expect(s.healing!.cases).toMatchObject([{ cause: "code", step: "x", failures: 1 }]);
    fix();
    const done = await again(s.runId, { actor: { kind: "cli" } });
    expect(done.status).toBe("succeeded");
    expect(only(done)).toMatchObject({ owner: { at: expect.any(String) }, endedAt: expect.any(String) });
    expect(await report()).toMatchObject({ failed: 1, owner: 1 });
  });

  it("records who made each resume in the same save as the count (#2163)", async () => {
    const s = await go();
    await again(s.runId, { healer: "rule" }); // still fails
    expect(loadRun(runsDir, s.runId)).toMatchObject({ resumes: 1, resumesBy: { rule: 1, owner: 0 } });
    fix();
    await again(s.runId, { actor: { kind: "cli" } });
    expect(loadRun(runsDir, s.runId)).toMatchObject({ resumes: 2, resumesBy: { rule: 1, owner: 1 } });
  });

  it.each([
    ["an environment restart", () => ({ envRestart: true })],
    ["a watcher job with a person's account", () => ({ healer: "rule", actor: user() })],
  ])("counts %s as a fixed rule", async (_name, opts) => {
    const s = await go();
    fix();
    const done = await again(s.runId, opts());
    expect(only(done)).toMatchObject({ rules: 1 });
    expect(only(done).owner).toBeUndefined();
    expect(await report()).toMatchObject({ failed: 1, rule: 1 });
  });

  it("counts an approval after a rule start as yours", async () => {
    const s = await go(gated());
    fix();
    expect((await again(s.runId, { envRestart: true })).status).toBe("waiting");
    const done = await again(s.runId, { decision: { approved: true, by: "ui" }, healer: "rule" });
    expect(done.status).toBe("succeeded");
    expect(only(done).owner).toBeDefined();
  });

  it("records a time-limit stop and the person's resume of it", async () => {
    const s = await go(flowOf("  - {id: x, type: shell, timeout_sec: 0.2, run: sleep 5}"), { source: "watcher go issue #7" });
    expect(only(s)).toMatchObject({ cause: "time-limit", step: "x" });
    const next = await again(s.runId, { actor: user() });
    expect(only(next).owner).toBeDefined();
  });

  it("records an interruption in the same save that marks the run, and on a resume that finds it running", async () => {
    fix();
    const s = await go();
    interrupted(s);
    expect(markRunInterrupted(s.runDir, { ownPidDead: true })).toBe(true);
    expect(only(loadRun(runsDir, s.runId)!)).toMatchObject({ cause: "interrupted", failures: 1 });
    const done = await again(s.runId, { from: "x", healer: "rule" });
    expect(only(done)).toMatchObject({ rules: 1, endedAt: expect.any(String) });

    interrupted(done);
    const unmarked = await again(s.runId, { from: "x", healer: "rule" });
    expect(unmarked.healing!.cases).toHaveLength(2);
    expect(unmarked.healing!.cases[1]).toMatchObject({ cause: "interrupted", rules: 1 });
  });

  it("counts the retry after the container service came back as a fixed rule, whoever's account queued it", async () => {
    const s = await go();
    s.reason = "the run container service did not answer";
    saveRun(s);
    fix();
    const done = await again(s.runId, { dependencyRetry: true, actor: { kind: "cli" } });
    expect(done.status).toBe("succeeded");
    expect(only(done)).toMatchObject({ rules: 1, endedAt: expect.any(String) });
    expect(only(done).owner).toBeUndefined();
  });

  it("records nothing for a planned stop, its resume, or a cancel, and keeps the cause of a plain resume", async () => {
    const s = await go(flowOf("  - {id: x, type: shell, run: echo wait, on_success: stop}"));
    expect(s.status).toBe("stopped");
    expect(s.healing).toBeUndefined();
    expect((await again(s.runId)).healing).toBeUndefined();
    expect((await go(failing(), { signal: AbortSignal.abort() })).healing).toBeUndefined();
    const f = await go(failing(), { vars: {} });
    const twice = await again(f.runId);
    expect(only(twice)).toMatchObject({ cause: "code", failures: 2, last: { cause: "code", step: "x" } });
  });

  const refusing = "    allow_commands: [images]\n    prompt: |\n      DENY Bash magick a b\n      SAY REFUSED_COMMAND: magick a b\n";

  it("records a refused command in a top-level step, a parallel step and a sub-flow", async () => {
    const top = await go(flowOf(`  - id: c\n    type: claude\n${refusing}`), { vars: {} });
    expect(only(top)).toMatchObject({ cause: "refused-command", step: "c" });
    const par = await go(flowOf(`  - {id: p, type: parallel, steps: [c, e]}\n  - id: c\n    type: claude\n    jump_only: true\n${refusing}  - {id: e, type: shell, run: echo e, jump_only: true}\n`), { vars: {} });
    expect(par.status).toBe("stopped");
    expect(only(par)).toMatchObject({ cause: "refused-command", step: "c" });
    mkdirSync(join(repo, ".claude-factory", "flows"), { recursive: true });
    writeFileSync(join(repo, ".claude-factory", "flows", "sub.yaml"), `name: sub\nworkspace: inplace\nsteps:\n  - id: c\n    type: claude\n${refusing}`);
    const sub = await go(flowOf("  - {id: s, type: flow, flow: sub}"), { vars: {} });
    expect(only(sub)).toMatchObject({ cause: "refused-command", step: "s/c" });
  });

  it("links a replacement run through the scheduler: the approval and the success count for the first failure", async () => {
    const scheduler = new Scheduler({ runsDir, config: () => config, claudeBin });
    const source = "watcher w issue #7";
    const submit = async (job: Parameters<Scheduler["submit"]>[0]) => {
      const id = scheduler.submit(job, { source });
      await scheduler.wait(id);
      return loadRun(runsDir, id)!;
    };
    const job = { kind: "run" as const, flow: gated(), task: "t", repo, vars };
    const a = await submit(job);
    fix();
    const b = await submit({ ...job, envRestarts: 1 });
    expect(b.status).toBe("waiting");
    expect(only(b)).toMatchObject({ id: only(a).id, rules: 1, failures: 0 });
    scheduler.submit({ kind: "resume", runId: b.runId, decision: { approved: true, by: "ui" } }, { source });
    await scheduler.wait(b.runId);
    const done = loadRun(runsDir, b.runId)!;
    expect(only(done)).toMatchObject({ owner: { at: expect.any(String) }, endedAt: expect.any(String) });
    expect(await report()).toMatchObject({ failed: 1, owner: 1, open: 0 });
    // a run of the story after the success starts clean
    expect((await submit(job)).healing).toBeUndefined();
  });

  it("gives the same figures after the successful run is archived", async () => {
    const a = await go();
    fix();
    const b = await go(failing(), { envRestarts: 1 });
    expect(await report([a, b])).toMatchObject({ failed: 1, rule: 1 });
    mkdirSync(join(tmp, "runs-archive"));
    renameSync(b.runDir, join(tmp, "runs-archive", b.runId));
    expect(await report([a])).toMatchObject({ failed: 1, rule: 1, open: 0 });
  });

  it("says the figures are incomplete when a write into a held run.json stopped halfway", async () => {
    const s = await go();
    const release = holdRunFiles(s.runDir, join(tmp, "locks"), join(tmp, "data"));
    try {
      saveRun(s);
      const file = join(s.runDir, "run.json");
      truncateSync(file, Math.trunc(readFileSync(file).length / 2));
      expect(existsSync(file)).toBe(true);
      const f = await healingReport(runsDir, [], new Date());
      expect(f.unreadable).toBe(1);
      expect(healingDigestLines(f)).toContain("1 run records cannot be read: the figures are incomplete");
    } finally {
      release();
    }
  });

  it("records a failure that its own on_failure: stop ends, and the repair after it counts", async () => {
    const s = await go(flowOf("  - {id: x, type: shell, run: test -f ok, on_failure: stop}"));
    expect(s.status).toBe("stopped");
    expect(only(s)).toMatchObject({ cause: "code", step: "x", failures: 1 });
    fix();
    const done = await again(s.runId, { actor: { kind: "cli" } });
    expect(done.status).toBe("succeeded");
    expect(only(done)).toMatchObject({ owner: { at: expect.any(String) }, endedAt: expect.any(String) });
  });

  it("counts a malformed record or healing record as incomplete, and says so", async () => {
    const dir = join(tmp, "runs");
    const put = (id: string, text: string) => {
      mkdirSync(join(dir, id), { recursive: true });
      writeFileSync(join(dir, id, "run.json"), text);
    };
    const now = new Date();
    put("a1", "{}");
    put("a2", `{"runId":"a2","flow":"go","status":"failed","startedAt":"${ago(1)}"`);
    put("a3", JSON.stringify({ runId: "a3", flow: "go", status: "failed", startedAt: ago(1), finishedAt: ago(1), healing: { cases: [{ id: "x" }] } }));
    const known = [run("k", undefined, { status: "failed", finishedAt: ago(1), healing: { cases: [{ id: "x" }] } })];
    const f = await healingReport(dir, known, now);
    expect(f.unreadable).toBe(4);
    expect(healingDigestLines(f)).toContain("4 run records cannot be read: the figures are incomplete");
  });

  it.each([
    ["a filesystem error", (file: string) => { chmodSync(dirname(file), 0o000); return () => chmodSync(dirname(file), 0o700); }],
    ["a damaged record", (file: string) => { const text = readFileSync(file); truncateSync(file, 10); return () => writeFileSync(file, text); }],
  ])("links a replacement run to a failure that %s hid from it, once the failure can be read", async (_name, hide) => {
    const a = await go();
    const recover = hide(join(a.runDir, "run.json"));
    try {
      fix();
      const b = await go(gated(), { envRestarts: 1, flowId: "t" });
      expect(b.healing).toMatchObject({ cases: [], unlinked: { starts: [{ by: "rule" }] } });
      const done = await again(b.runId, { decision: { approved: true, by: "ui" } });
      expect(done.healing!.unlinked).toMatchObject({ starts: [{ by: "rule" }, { by: "owner" }], endedAt: expect.any(String) });
      expect((await healingReport(runsDir, [], new Date())).unreadable).toBe(1);
    } finally {
      recover();
    }
    const f = await healingReport(runsDir, [], new Date());
    expect(f.unreadable).toBe(0);
    expect(f.windows[0]).toMatchObject({ failed: 1, owner: 1, open: 0 });
  });

  it("sees that a workspace it cannot look into hides runs, and links the repair once it can", async () => {
    const a = await go();
    const workspace = join(tmp, "workspaces", "w1");
    mkdirSync(join(workspace, "runs"), { recursive: true });
    renameSync(a.runDir, join(workspace, "runs", a.runId));
    chmodSync(workspace, 0o000);
    try {
      fix();
      const b = await go(failing(), { envRestarts: 1 });
      expect(b.healing).toMatchObject({ cases: [], unlinked: { starts: [{ by: "rule" }] } });
      expect((await healingReport(runsDir, [], new Date())).unreadable).toBe(1);
    } finally {
      chmodSync(workspace, 0o700);
    }
    const f = await healingReport(runsDir, [], new Date());
    expect(f.unreadable).toBe(0);
    expect(f.windows[0]).toMatchObject({ failed: 1, rule: 1, open: 0 });
  });

  it("opens a new failure when a run resumes whose case was joined into one that could not be read", async () => {
    const a = await go();
    const hidden = dirname(join(a.runDir, "run.json"));
    chmodSync(hidden, 0o000);
    let b: RunSummary;
    try {
      b = await go(failing(), { envRestarts: 1 });
      expect(b.healing).toMatchObject({ cases: [{ failures: 1 }], unlinked: {} });
      fix();
      const c = await go(failing(), { envRestarts: 1 });
      expect(only(c)).toMatchObject({ id: only(b).id, rules: 1, endedAt: expect.any(String) });
    } finally {
      chmodSync(hidden, 0o700);
    }
    const before = await report();
    expect(before).toMatchObject({ failed: 1, rule: 1, open: 0 });
    rmSync(join(repo, "ok"));
    const failedAgain = await again(b.runId, { actor: { kind: "cli" } });
    expect(failedAgain.status).toBe("failed");
    expect(failedAgain.healing!.cases.map((x) => x.endedAt === undefined)).toEqual([false, true]);
    expect(await report()).toMatchObject({ failed: 2,rule: before.rule, owner: before.owner, open: 1 });
  });

  it("puts the part into the digest, only when something failed", async () => {
    const home = join(tmp, "home");
    mkdirSync(home);
    expect(runDigest({ runs: [], home, now: new Date() }).text).not.toContain("Repaired without you");
    const s = await go();
    const healing = await healingReport(runsDir, [healingRunOf(s)], new Date());
    const { text } = runDigest({ runs: [s], home: tmp, now: new Date(), healing });
    expect(text).toContain("## Repaired without you");
    expect(text).toContain("last 30 days: 1 failed or stopped");
  });
});

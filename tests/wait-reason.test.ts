import { describe, expect, it } from "vitest";
import { nextStep, queuedNext, runNextStep } from "../src/next-step.js";
import { bugFirstKind, bugStoryLive, honestHold, runIsLive, stampHolds, waitStarts } from "../src/queue/wait-reason.js";
import { toHold } from "../src/queue/watcher.js";
import { buildTurn } from "../src/your-turn.js";

const REPO = "acme/app";
const q = (pending: object[] = [], active: object[] = []) => ({ pending, active });
const base = { repo: REPO, issue: 3, title: "T" };
const holdOf = (kind: "bug_first" | "held_unknown") => ({ ...toHold(nextStep(kind, base, { watched: true })), seen: "2026-10-01T08:00:00Z", since: "2026-10-01T07:00:00Z" });

describe("queuedNext", () => {
  it("gives each reason its own record", () => {
    expect(queuedNext({ draining: true })).toMatchObject({ kind: "restart", data: { drain: true } });
    expect(queuedNext({ waitingFor: "r0" })).toMatchObject({ kind: "one_at_a_time", data: { blockingRun: "r0" } });
    expect(queuedNext({ limit: "project" }).kind).toBe("user_limit");
    expect(queuedNext({ capped: true }).kind).toBe("capped");
    expect(queuedNext({ behindPriority: true }).kind).toBe("bug_first");
    expect(queuedNext({}).kind).toBe("queued");
  });
  it("keeps the order: drain, lock, limit, cap, bug story", () => {
    expect(queuedNext({ draining: true, waitingFor: "r0", limit: "concurrent", capped: true, behindPriority: true }).kind).toBe("restart");
    expect(queuedNext({ waitingFor: "r0", limit: "concurrent", capped: true, behindPriority: true }).kind).toBe("one_at_a_time");
    expect(queuedNext({ limit: "concurrent", capped: true, behindPriority: true }).kind).toBe("user_limit");
    expect(queuedNext({ capped: true, behindPriority: true }).kind).toBe("capped");
  });
  it("names the working schedule run, after a lock and a limit, before the cap", () => {
    expect(queuedNext({ afterChore: "a1" })).toEqual({ kind: "one_at_a_time", data: { blockingRun: "a1" } });
    expect(queuedNext({ waitingFor: "r0", afterChore: "a1" }).data).toEqual({ blockingRun: "r0" });
    expect(queuedNext({ limit: "budget", afterChore: "a1" }).kind).toBe("user_limit");
    expect(queuedNext({ afterChore: "a1", capped: true }).kind).toBe("one_at_a_time");
  });
  it("words the drain without a new version, and links the blocking run", () => {
    const d = queuedNext({ draining: true });
    const n = nextStep(d.kind, base, d.data);
    expect(n.text.toLowerCase()).toContain("finishes its runs before it restarts");
    expect(n.text).not.toMatch(/new version/);
    const w = queuedNext({ waitingFor: "r0" });
    const lock = nextStep(w.kind, base, w.data);
    expect(lock.where.url).toBe("#/runs/r0");
    expect(lock.afterRun).toBe("r0");
  });
  it("is used by runNextStep", () => {
    const run = { runId: "r1", flow: "f", task: "t", status: "stopped", startedAt: "2026-10-01T08:00:00Z", vars: {}, history: [], state: { next: null, steps: {}, visits: {} } } as never;
    expect(runNextStep(run, { queued: { capped: true } }).kind).toBe("capped");
    expect(runNextStep(run, { queued: { draining: true } }).kind).toBe("restart");
  });
  it("says held, reason unknown as something wrong", () => {
    const n = nextStep("held_unknown", base, {});
    expect(n.who).toBe("Something is wrong");
    expect(n.status).toBe("held, reason unknown");
  });
});

describe("bugStoryLive and bugFirstKind", () => {
  it("is true for a queued or running priority job of the repository, without case", () => {
    expect(bugStoryLive(q([{ priority: true, githubRepo: REPO }]), REPO)).toBe(true);
    expect(bugStoryLive(q([], [{ priority: true, githubRepo: "Acme/App" }]), REPO)).toBe(true);
    expect(bugStoryLive(q([{ priority: true, runRepo: REPO }]), REPO)).toBe(true); // a resume job
  });
  it("is false for another repository, a normal job or nothing", () => {
    expect(bugStoryLive(q([{ priority: true, githubRepo: "acme/other" }]), REPO)).toBe(false);
    expect(bugStoryLive(q([{ githubRepo: REPO }], [{ githubRepo: REPO }]), REPO)).toBe(false);
    expect(bugStoryLive(q(), REPO)).toBe(false);
    expect(bugStoryLive(q([{ priority: true }]), undefined)).toBe(false);
  });
  it("picks the hold kind", () => {
    expect(bugFirstKind(q([{ priority: true, githubRepo: REPO }]), REPO)).toBe("bug_first");
    expect(bugFirstKind(q(), REPO)).toBe("held_unknown");
  });
});

describe("honestHold", () => {
  const live = q([{ priority: true, githubRepo: REPO }]);
  it("turns a bug_first hold without a bug story into held, reason unknown, and keeps its times", () => {
    const h = honestHold(holdOf("bug_first"), q());
    expect(h.next.kind).toBe("held_unknown");
    expect(h.reason).toContain("Held, reason unknown");
    expect(h).toMatchObject({ seen: "2026-10-01T08:00:00Z", since: "2026-10-01T07:00:00Z", issue: 3 });
    expect(h.next.where.url).toBe("#/runs");
  });
  it("leaves a live bug_first hold and other kinds as they are", () => {
    const h = holdOf("bug_first");
    expect(honestHold(h, live)).toBe(h);
    const o = toHold(nextStep("starting", base, {}));
    expect(honestHold(o, q())).toBe(o);
  });
  it("turns held_unknown into bug_first when a bug story is live again", () => {
    expect(honestHold(holdOf("held_unknown"), live).next.kind).toBe("bug_first");
    const still = holdOf("held_unknown");
    expect(honestHold(still, q())).toBe(still);
  });
});

describe("stampHolds and waitStarts", () => {
  const NOW = "2026-10-01T12:00:00Z";
  const OLD = "2026-10-01T06:00:00Z";
  const h = (kind: "dependency" | "starting" | "questions", over: object = {}) => ({ ...toHold(nextStep(kind, base, { blockers: [{ issue: 1 }], questions: 1 })), ...over });
  const stamp = (before: ReturnType<typeof h>[], hold = h("starting"), starts?: Map<number, string>) => {
    stampHolds(before, [hold], NOW, starts);
    return hold;
  };

  it("a new hold starts now; the same hold keeps seen", () => {
    expect(stamp([])).toMatchObject({ seen: NOW, waiting: NOW });
    expect(stamp([h("starting", { seen: OLD, waiting: OLD })])).toMatchObject({ seen: OLD, waiting: OLD });
  });
  it("keeps the wait start when the kind changes, the earliest of several", () => {
    expect(stamp([h("dependency", { seen: OLD })])).toMatchObject({ seen: NOW, waiting: OLD });
    expect(stamp([h("dependency", { seen: NOW }), h("starting", { seen: NOW, waiting: OLD })]).waiting).toBe(OLD);
  });
  it("does not count a wait for a person", () => {
    expect(stamp([h("questions", { seen: OLD, waiting: OLD })]).waiting).toBe(NOW);
  });
  it("carries the start over a queued job", () => {
    const starts = waitStarts([], [{ issue: 3, title: "T", waiting: OLD }]);
    expect(stamp([], h("starting"), starts).waiting).toBe(OLD);
  });
  it("gives a hold without an issue no wait start", () => {
    expect(stamp([], h("starting", { issue: undefined })).waiting).toBeUndefined();
  });
});

describe("runIsLive", () => {
  it("is true for a queued or running run, false otherwise", () => {
    expect(runIsLive(q([{ runId: "h1" }]), "h1")).toBe(true);
    expect(runIsLive(q([], [{ runId: "h1" }]), "h1")).toBe(true);
    expect(runIsLive(q([{ runId: "other" }]), "h1")).toBe(false);
    expect(runIsLive(q(), "h1")).toBe(false);
  });
});

describe("Your turn", () => {
  it("lists a held_unknown record, not the waits that need nothing", () => {
    const sources = (["held_unknown", "bug_first", "capped", "starting"] as const).map((k, i) => ({ key: `${REPO}#${i}`, next: nextStep(k, { ...base, issue: i + 1 }, {}), watcher: "w" }));
    const kinds = buildTurn(sources as never).all.map((i) => i.next.kind);
    expect(kinds).toEqual(["held_unknown"]);
  });
});

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { nextStep } from "../src/next-step.js";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";
import { readUiCss } from "./helpers/ui-css.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let ui: any;
beforeAll(async () => {
  restore = installFakeDom();
  ui = await import("../ui/user/runs.js" as string);
});
afterAll(() => restore());

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const find = (root: FakeElement, tag: string, attrs: Record<string, string> = {}) =>
  root.all(tag).filter((el) => Object.entries(attrs).every(([k, v]) => el.attrs[k] === v));
const one = (root: FakeElement, tag: string, attrs: Record<string, string> = {}) => {
  const [el] = find(root, tag, attrs);
  if (!el) throw new Error(`no ${tag} ${JSON.stringify(attrs)}`);
  return el;
};
const modalRoot = () => (document as any).getElementById("modal-root") as FakeElement;
const toastText = () => (document as any).getElementById("toast").textContent as string;
const refused = (msg: string, status = 409) => Object.assign(new Error(msg), { status });
const iso = (min: number) => new Date(Date.UTC(2026, 0, 1, 12, 0) - min * 60_000).toISOString();

const rec = (kind: any, runId = "r1", d: any = {}) => nextStep(kind, { runId }, d);
const run = (id: string, over: any = {}) => ({ runId: id, flow: `flow-${id}`, task: `task ${id}\nsecond line`, status: "running", startedAt: iso(10), vars: {}, history: [], next: rec("running", id), ...over });
const job = (id: string, over: any = {}) => ({ runId: id, kind: "run", enqueuedAt: iso(5), task: `queued ${id}`, ahead: 0, next: rec("queued", id), ...over });

const failure = { kind: "Code problem", cause: "code", what: "The tests failed", why: "A test did not pass.", tried: "Nothing yet.", options: ["Fix it", "Start again"], byModel: false };

describe("helpers", () => {
  it("firstLine and workText", () => {
    expect(ui.firstLine("a\nb")).toBe("a");
    expect(ui.firstLine(undefined)).toBe("");
    expect(ui.workText("o/r", "7")).toBe("o/r#7");
    expect(ui.workText("o/r")).toBe("o/r");
    expect(ui.workText("", "7")).toBe("");
  });

  it("myRunsEntries: newest first, You first, jobs attached or alone", () => {
    const a = run("a", { startedAt: iso(30) });
    const b = run("b", { startedAt: iso(5) });
    const c = run("c", { startedAt: iso(60), next: rec("approval", "c") });
    const alone = job("j", { enqueuedAt: iso(20) });
    const attached = job("a");
    const out = ui.myRunsEntries([a, b, c], [alone, attached]);
    expect(out.map((e: any) => e.run?.runId ?? `job:${e.job.runId}`)).toEqual(["c", "b", "job:j", "a"]);
    expect(out.find((e: any) => e.run?.runId === "a").job).toBe(attached);
    expect(ui.myRunsEntries(undefined, undefined)).toEqual([]);
  });

  it("runActions per status", () => {
    const k = (status: string, over: any = {}, queued = false) => ui.runActions({ status, state: { next: "a" }, ...over }, queued);
    // Retry needs a step to continue at.
    for (const s of ["failed", "stopped", "cancelled"]) {
      expect(ui.runActions({ status: s }), s).toEqual(s === "stopped" ? ["cancel"] : []);
      expect(ui.runActions({ status: s, state: { next: null } }), s).toEqual(s === "stopped" ? ["cancel"] : []);
    }
    expect(k("waiting")).toEqual(["approve", "reject", "cancel"]);
    expect(k("running")).toEqual(["cancel"]);
    expect(k("failed")).toEqual(["retry"]);
    expect(k("stopped")).toEqual(["retry", "cancel"]);
    expect(k("stopped", { refinement: "s1" })).toEqual([]);
    expect(k("cancelled")).toEqual(["retry"]);
    expect(k("succeeded")).toEqual([]);
    expect(k("queued")).toEqual(["cancel"]);
    expect(k("failed", { refinement: "s1" })).toEqual([]);
    expect(k("failed", {}, true)).toEqual(["cancel"]);
    for (const s of ["failed", "stopped", "cancelled"]) expect(k(s, { next: { kind: "issue_closed" } })).toEqual(s === "stopped" ? ["cancel"] : []);
    expect(k("waiting", { next: { kind: "issue_closed" } })).toEqual(["cancel"]);
    expect(k("failed", { next: { kind: "failed" } })).toEqual(["retry"]);
    expect(k("waiting", {}, true)).toEqual(["cancel"]);
    for (const s of ["failed", "stopped", "cancelled"]) expect(k(s, { next: { kind: "failed", retired: true } })).toEqual(s === "stopped" ? ["cancel"] : []);
    expect(k("waiting", { next: { kind: "approval", retired: true } })).toEqual(["cancel"]);
  });

  it("runCard does not throw without a next record", () => {
    expect(() => ui.runCard({ run: run("x", { next: undefined }), job: null }, () => {})).not.toThrow();
    expect(() => ui.runCard({ run: null, job: job("y", { next: undefined }) }, () => {})).not.toThrow();
  });
});

describe("runCard labels", () => {
  it("labels the task, repository and next text of a run; the link is first in the row", () => {
    const card = ui.runCard({ run: run("a", { vars: { github_repo: "o/r", issue: 7 }, next: { ...rec("running", "a"), title: "Add it" } }), job: null }, () => {});
    expect(find(card, "div", { "data-label": "Task" })[0]!.textContent).toBe("task a");
    expect(one(card, "a", { class: "run-link" }).textContent).toBe("Add it");
    // the task is the title here: it is not said twice
    const same = ui.runCard({ run: run("a"), job: null }, () => {});
    expect(find(same, "div", { "data-label": "Task" })).toHaveLength(0);
    expect(one(same, "a", { class: "run-link" }).textContent).toBe("task a");
    expect(find(card, "div", { "data-label": "Repository" })).toHaveLength(1);
    expect(find(card, "p", { "data-label": "What happens next" })).toHaveLength(1);
    expect(one(card, "a", { class: "run-link" }).attrs.href).toBe("#/runs/a");
  });
  it("labels a queued card the same way and puts Remove last", () => {
    const card = ui.runCard({ run: null, job: job("q", { githubRepo: "o/r", issue: 3, next: { ...rec("queued", "q"), title: "Add it" } }) }, () => {});
    expect(find(card, "div", { "data-label": "Task" })[0]!.textContent).toBe("queued q");
    expect(find(card, "div", { "data-label": "Repository" })).toHaveLength(1);
    expect(find(card, "p", { "data-label": "What happens next" })).toHaveLength(1);
    const buttons = card.all("button");
    expect(buttons[buttons.length - 1]!.textContent).toBe("Remove");
  });
  it("leaves out the label of a part that is not there", () => {
    const card = ui.runCard({ run: run("x", { task: "", next: undefined }), job: null }, () => {});
    expect(card.all("*").filter((e: FakeElement) => e.attrs["data-label"])).toEqual([]);
  });
});

describe("dialogs", () => {
  beforeEach(() => {
    modalRoot().replaceChildren();
    (document as any).listeners.keydown = [];
  });

  it("confirmDialog resolves true, or false for Close and Escape", async () => {
    let p = ui.confirmDialog("T", "text", "Yes please", "No");
    one(modalRoot(), "button", {}).textContent; // exists
    find(modalRoot(), "button").find((b) => b.textContent === "Yes please")!.click();
    expect(await p).toBe(true);
    p = ui.confirmDialog("T", "text", "Yes", "No");
    find(modalRoot(), "button").find((b) => b.attrs["aria-label"] === "Close")!.click();
    expect(await p).toBe(false);
    p = ui.confirmDialog("T", "text", "Yes", "No");
    for (const fn of (document as any).listeners.keydown) fn({ key: "Escape" });
    expect(await p).toBe(false);
  });

  it("decisionDialog keeps the dialog open while the call is out and after a refusal", async () => {
    let fail = true;
    let release!: () => void;
    const send = vi.fn(async () => {
      await new Promise<void>((r) => (release = r));
      if (fail) throw refused("run is not waiting for approval");
    });
    const p = ui.decisionDialog("approve", send);
    const note = one(modalRoot(), "textarea");
    note.value = " ok ";
    one(modalRoot(), "form").fire("submit", { preventDefault() {} });
    await flush();
    expect(send).toHaveBeenCalledWith("ok");
    // nothing closes the dialog while the call is out
    for (const fn of (document as any).listeners.keydown) fn({ key: "Escape" });
    find(modalRoot(), "button").find((b) => b.attrs["aria-label"] === "Close")!.click();
    expect(modalRoot().children).toHaveLength(1);
    expect(one(modalRoot(), "button", { type: "submit" }).disabled).toBe(true);
    release();
    await flush();
    expect(one(modalRoot(), "p", { role: "alert" }).textContent).toBe("run is not waiting for approval");
    expect(one(modalRoot(), "button", { type: "submit" }).disabled).toBe(false);
    expect(one(modalRoot(), "textarea").value).toBe(" ok ");
    fail = false;
    one(modalRoot(), "form").fire("submit", { preventDefault() {} });
    await flush();
    release();
    expect(await p).toBe(true);
    expect(modalRoot().children).toHaveLength(0);
  });
});

describe("renderMyRuns", () => {
  let main: FakeElement;
  let data: { runs: any[]; pending: any[] };
  let a: any;
  let ask: ReturnType<typeof vi.fn>;
  const open = async () => {
    main = document.createElement("div") as unknown as FakeElement;
    return (await ui.renderMyRuns(main, { a, ask })) as () => void;
  };
  beforeEach(() => {
    vi.useFakeTimers();
    data = { runs: [], pending: [] };
    ask = vi.fn(async () => true);
    a = { runs: vi.fn(async () => data.runs), queue: vi.fn(async () => ({ pending: data.pending, active: [] })), cancelRun: vi.fn(async () => ({ cancelled: true })) };
  });

  it("marks a run that is answered on its page as yours and puts it on top", async () => {
    data.runs = [run("r2", { startedAt: iso(1) }), run("q1", { status: "stopped", startedAt: iso(20), next: rec("planner_questions", "q1", { answerHere: true, forUser: true }) })];
    await open();
    const [first] = find(main, "li");
    expect(first!.attrs.class).toContain("who-you");
    expect(first!.textContent).toContain("on the run page");
    expect(one(first!, "a").attrs.href).toBe("#/runs/q1");
  });

  it("read-only preview: the Density switch draws tables, no checkbox, no Remove, and switches back", async () => {
    data.runs = [run("r1", { status: "failed" }), run("r2")];
    data.pending = [job("q1")];
    const store = { getItem: vi.fn(() => "compact" as string | null), setItem: vi.fn() };
    main = document.createElement("div") as unknown as FakeElement;
    const stop = (await ui.renderMyRuns(main, { a, ask, readOnly: true, store })) as () => void;
    expect(find(main, "table").length).toBeGreaterThan(0);
    expect(find(main, "li")).toHaveLength(0);
    expect(find(main, "input", { class: "run-select" }).filter((i) => /^select-r/.test(i.attrs["data-focus"] ?? ""))).toHaveLength(0);
    expect(find(main, "button").some((b) => b.textContent === "Remove")).toBe(false);
    expect(find(main, "div", { "aria-label": "Density" })).toHaveLength(1);
    find(main, "button", { "data-focus": "runs-density-comfortable" })[0]!.click();
    expect(store.setItem).toHaveBeenCalledWith("scf-runs-density", "comfortable");
    expect(find(main, "table")).toHaveLength(0);
    expect(find(main, "li").length).toBeGreaterThan(0);
    stop();
  });

  it("draws one card per run with a real link and no click handler", async () => {
    data.runs = [run("r1", { vars: { github_repo: "o/r", issue: "7" }, next: rec("approval", "r1") }), run("r2", { vars: { github_repo: "o/r" } }), run("r3")];
    await open();
    const items = find(main, "li");
    expect(items).toHaveLength(3);
    for (const li of items) {
      const links = find(li, "a");
      expect(links).toHaveLength(1);
      expect(links[0]!.attrs.href).toMatch(/^#\/runs\/r\d$/);
      expect(links[0]!.attrs.tabindex).toBeUndefined();
      expect(li.listeners.click).toBeUndefined();
    }
    const first = items[0]!;
    expect(first.attrs.class).toContain("who-you");
    expect(first.textContent).toContain(data.runs[0].next.status);
    expect(find(first, "button", { "aria-label": "What does this mean?" })).toHaveLength(0); // rows have no "?"
    expect(find(first, "svg").length).toBeGreaterThan(0);
    expect(first.textContent).not.toContain("flow-r1");
    expect(first.textContent).toContain("task r1");
    expect(first.textContent).not.toContain("second line");
    expect(first.textContent).toContain("o/r#7");
    expect(first.textContent).toContain(data.runs[0].next.text);
    expect(first.textContent).toContain("Updated");
    expect(items[1]!.textContent).toContain("o/r");
    expect(items[1]!.textContent).not.toContain("o/r#");
    expect(items[2]!.textContent).not.toMatch(/o\/r/);
  });

  it("shows queued runs ahead of the user and removes them", async () => {
    data.runs = [run("q2", { status: "queued", next: rec("queued", "q2") })];
    data.pending = [job("q2", { ahead: 2 }), job("q3", { ahead: 1 }), job("q4", { ahead: 0, flow: "named" })];
    await open();
    expect(main.textContent).toContain("2 runs ahead of you");
    expect(main.textContent).toContain("1 run ahead of you");
    expect(main.textContent).not.toContain("0 runs ahead");
    expect(main.textContent).toContain("queued q3");
    expect(main.textContent).toContain("queued q4"); // the task is the title, not the flow name
    expect(main.textContent).not.toContain("named");
    const remove = (id: string) => one(main, "button", { "data-focus": `remove-${id}` });

    ask.mockResolvedValueOnce(false);
    remove("q3").click();
    await flush();
    expect(a.cancelRun).not.toHaveBeenCalled();

    const before = a.runs.mock.calls.length;
    remove("q3").click();
    await flush();
    expect(a.cancelRun).toHaveBeenCalledTimes(1);
    expect(a.cancelRun).toHaveBeenCalledWith("q3");
    expect(a.runs.mock.calls.length).toBe(before + 1);
  });

  it("shows the server's sentence when Remove is refused, or when nothing was cancelled", async () => {
    data.pending = [job("q1")];
    await open();
    a.cancelRun.mockRejectedValueOnce(refused("not allowed", 403));
    one(main, "button", { "data-focus": "remove-q1" }).click();
    await flush();
    expect(one(main, "p", { role: "alert" }).textContent).toBe("not allowed");
    expect(find(main, "li")).toHaveLength(1);
    a.cancelRun.mockResolvedValueOnce({ cancelled: false });
    one(main, "button", { "data-focus": "remove-q1" }).click();
    await flush();
    expect(one(main, "p", { role: "alert" }).textContent).toContain("could not be cancelled");
    expect(find(main, "li")).toHaveLength(1);
  });

  it("says so with no runs and offers Start work", async () => {
    await open();
    expect(main.textContent).toContain(ui.NO_RUNS);
    expect(find(main, "a", { href: "#/start" }).filter((l) => l.textContent === "Start work").length).toBeGreaterThan(0);
    expect(find(main, "li")).toHaveLength(0);
  });

  it("refreshes every 30 s and stops after the cleanup", async () => {
    const cleanup = await open();
    expect(find(main, "li")).toHaveLength(0);
    data.runs = [run("n1")];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(find(main, "li")).toHaveLength(1);
    cleanup();
    const n = a.runs.mock.calls.length;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(a.runs.mock.calls.length).toBe(n);
  });

  it("draws no owner name, even when the data carries one", async () => {
    data.runs = [run("o1", { ownerName: "SENTINEL_OWNER", owner: "u9", totalCostUsd: 2 })];
    await open();
    const text = main.textContent;
    expect(text).not.toContain("SENTINEL_OWNER");
    expect(text.toLowerCase()).not.toContain("owner");
    expect(text).not.toContain("$");
  });

  it("draws no cost, model or agent text", async () => {
    data.runs = [run("c1", { totalCostUsd: 1.2345, workdir: "/srv/w", history: [{ agent: "claude", model: "opus-x", costUsd: 0.5 }] })];
    await open();
    const text = main.textContent.toLowerCase();
    for (const w of ["$", "cost", "model", "claude", "opus", "tok", "/srv/"]) expect(text, w).not.toContain(w);
  });
});

describe("renderMyRun", () => {
  let main: FakeElement;
  let a: any;
  let stream: any;
  let ask: ReturnType<typeof vi.fn>;
  let go: ReturnType<typeof vi.fn>;
  let state: { summary: any; runError: any; pending: any[]; queueError?: any };
  const emit = (type: string, data: unknown) => { for (const fn of stream.listeners[type] ?? []) fn({ data: typeof data === "string" ? data : JSON.stringify(data) }); };
  const open = async (decide?: any) => {
    main = document.createElement("div") as unknown as FakeElement;
    const cleanup = ui.renderMyRun(main, "r1", { a, ask, go, ...(decide ? { decide } : {}) }) as () => void;
    await flush();
    return cleanup;
  };
  const STOP = "Stop this change…";
  // The details inside the panels: not the Technical details of the header and not the sections of the Details tab.
  const plainDetails = () => find(main, "details").filter((d) => !d.attrs["data-part"] && !d.attrs["data-section"]);
  const labels = () => find(one(main, "div", { class: "run-actions" }), "button").map((b) => b.textContent);
  const button = (kind: string) => one(main, "button", { "data-focus": `act-${kind}` });
  const summaryOf = (over: any = {}) => ({
    runId: "r1", flow: "build", task: "Do the thing", status: "running", startedAt: iso(3), vars: { github_repo: "o/r", issue: "7" }, branch: "feature/x",
    history: [], state: { next: "step2" }, next: rec("running"),
    flowDef: { name: "build", steps: [{ id: "step2", type: "agent", description: "Writes the code" }], publish: { enabled: true, version: 3 } }, ...over,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    modalRoot().replaceChildren();
    (document as any).listeners.keydown = [];
    (document as any).getElementById("toast").textContent = "";
    (document as any).activeElement = null;
    state = { summary: summaryOf(), runError: null, pending: [] };
    stream = { listeners: {} as any, addEventListener(t: string, fn: any) { (this.listeners[t] ??= []).push(fn); }, close: vi.fn(), readyState: 1 };
    ask = vi.fn(async () => true);
    go = vi.fn();
    a = {
      run: vi.fn(async () => { if (state.runError) throw state.runError; return state.summary; }),
      queue: vi.fn(async () => { if (state.queueError) throw state.queueError; return { pending: state.pending, active: [] }; }),
      events: vi.fn(() => stream),
      diff: vi.fn(async () => ({ patch: "+a", stat: "1 file" })),
      evidence: vi.fn(async () => ({ runId: "r1", state: "not_available", verification: { status: "absent", verified: false, explanation: "", checks: [], missingOptional: [] }, artifacts: [] })),
      transcript: vi.fn(async () => ({ events: [] })),
      approveRun: vi.fn(async () => ({})),
      rejectRun: vi.fn(async () => ({})),
      resumeRun: vi.fn(async () => ({})),
      cancelRun: vi.fn(async () => ({ cancelled: true })),
      answerRun: vi.fn(async () => ({})),
    };
  });

  const asking = (over: any = {}) => summaryOf({ status: "stopped", questions: "Q1?", canAnswer: true, next: rec("planner_questions", "r1", { answerHere: true }), ...over });
  const form = () => one(main, "form", { class: "run-answer" });
  const box = () => one(main, "textarea");
  const send = async (text: string) => { box().value = text; form().fire("submit", { preventDefault() {} }); await flush(); };

  it("marks a check of a waiting run, reads the run again, and offers no marks when read-only", async () => {
    const checks = [{ id: "plan-1", try: "Open it", expect: "It opens" }];
    state.summary = summaryOf({ status: "waiting", next: rec("approval"), checks, checksRev: "v1" });
    a.markCheck = vi.fn(async () => ({ runId: "r1", checkMarks: { "plan-1": { mark: "works", at: "t" } } }));
    const stop = await open();
    expect(button("approve").textContent).toBe("Approve — 1 check not marked yet");
    const runs = a.run.mock.calls.length;
    one(main, "button", { "data-focus": "check-works-plan-1" }).click();
    await flush();
    expect(a.markCheck).toHaveBeenCalledWith("r1", "plan-1", "works", "v1");
    expect(a.run.mock.calls.length).toBeGreaterThan(runs);
    stop();
  });

  it("shows the checks as words, without marking buttons, when read-only", async () => {
    state.summary = summaryOf({ status: "waiting", next: rec("approval"), checks: [{ id: "plan-1", try: "Open it", expect: "It opens" }] });
    main = document.createElement("div") as unknown as FakeElement;
    const off = ui.renderMyRun(main, "r1", { a, ask, go, readOnly: true }) as () => void;
    await flush();
    expect(find(main, "button", { "data-focus": "check-works-plan-1" })).toHaveLength(0);
    expect(main.textContent).toContain("Try: Open it");
    off();
  });

  it("shows the Skills card from the skill view, without a digest, and none without it", async () => {
    const skillView = {
      lock: "ok", requested: [{ id: "a", version: "1.0.0", by: "plan", state: "selected" }],
      resolved: [{ id: "a", version: "1.0.0", requiredBy: [], integrity: "verified", estimatedTokens: 50 }],
    };
    state.summary = summaryOf({ skillView });
    await open();
    const detailsTab = () => find(main, "button").find((b) => b.attrs["data-tab"] === "details")!.click();
    detailsTab();
    const section = one(main, "details", { "data-section": "skills" });
    expect(section.hidden).toBeFalsy();
    expect(section.textContent).toContain("a@1.0.0");
    expect(section.textContent).not.toContain("Digest");
    // Skills is a section of Details, not part of the page head.
    expect(one(main, "div", { class: "run-header" }).contains(section)).toBe(false);
    state.summary = summaryOf();
    await open();
    detailsTab();
    expect(one(main, "details", { "data-section": "skills" }).hidden).toBe(true);
  });

  it("shows the answer form under the questions", async () => {
    state.summary = asking();
    await open();
    expect(form().hidden).toBe(false);
    expect(one(form(), "label").textContent).toContain("Your answer");
    expect(one(form(), "button").textContent).toBe("Send answer");
    expect(main.textContent).toContain("Q1?");
  });

  it("has no form without canAnswer, questions, with a job, queued, or not found", async () => {
    for (const s of [asking({ canAnswer: undefined }), asking({ questions: undefined }), asking({ status: "queued" })]) {
      state.summary = s;
      await open();
      expect(form().hidden).toBe(true);
    }
    state.summary = asking();
    state.pending = [job("r1")];
    await open();
    expect(form().hidden).toBe(true);
    state.pending = [];
    state.summary = null;
    state.runError = refused("run not found", 404);
    await open();
    expect(form().hidden).toBe(true);
  });

  it("sends the trimmed text, empties the box and shows the next state", async () => {
    state.summary = asking();
    await open();
    box().value = "  use B \n";
    form().fire("submit", { preventDefault() {} });
    state.summary = summaryOf({ status: "running" });
    await flush();
    expect(a.answerRun).toHaveBeenCalledWith("r1", "use B");
    expect(box().value).toBe("");
    expect(toastText()).toBe("Answer sent — continuing");
    expect(form().hidden).toBe(true);
    expect(a.run.mock.calls.length).toBeGreaterThan(1);
  });

  it("sends with Ctrl+Enter and ⌘+Enter, not with Enter", async () => {
    state.summary = asking();
    await open();
    box().value = "x";
    box().fire("keydown", { key: "Enter", preventDefault() {} });
    await flush();
    expect(a.answerRun).not.toHaveBeenCalled();
    box().fire("keydown", { key: "Enter", ctrlKey: true, preventDefault() {} });
    await flush();
    expect(a.answerRun).toHaveBeenCalledTimes(1);
    state.summary = asking();
    emit("update", { summary: state.summary });
    box().value = "y";
    box().fire("keydown", { key: "Enter", metaKey: true, preventDefault() {} });
    await flush();
    expect(a.answerRun).toHaveBeenCalledTimes(2);
  });

  it("asks for text first and does not send an empty box", async () => {
    state.summary = asking();
    await open();
    await send("   ");
    expect(one(form(), "p", { role: "alert" }).textContent).toBe("Write your answer first.");
    expect(a.answerRun).not.toHaveBeenCalled();
    expect(one(form(), "button").disabled).toBeFalsy();
  });

  it("does not send twice while the call is out", async () => {
    state.summary = asking();
    await open();
    let release!: () => void;
    a.answerRun.mockImplementationOnce(() => new Promise((res) => { release = () => res({}); }));
    await send("use B");
    expect(one(form(), "button").disabled).toBe(true);
    form().fire("submit", { preventDefault() {} });
    box().fire("keydown", { key: "Enter", ctrlKey: true, preventDefault() {} });
    await flush();
    expect(a.answerRun).toHaveBeenCalledTimes(1);
    release();
    await flush();
    expect(one(form(), "button").disabled).toBe(false);
  });

  it("shows a refusal in the form and keeps the text", async () => {
    state.summary = asking();
    await open();
    a.answerRun.mockRejectedValueOnce(refused("this run did not stop with questions"));
    await send("use B");
    expect(one(form(), "p", { role: "alert" }).textContent).toBe("this run did not stop with questions");
    expect(box().value).toBe("use B");
    expect(one(form(), "button").disabled).toBe(false);
    form().fire("submit", { preventDefault() {} });
    await flush();
    expect(a.answerRun).toHaveBeenCalledTimes(2);
    a.answerRun.mockRejectedValueOnce(new TypeError("fetch failed"));
    await send("use B");
    expect(one(form(), "p", { role: "alert" }).textContent).toBe("Could not reach the server.");
  });

  it("keeps the box, its text and the focus while the page updates", async () => {
    state.summary = asking();
    await open();
    const el = box();
    el.focus();
    el.value = "typing";
    emit("update", { summary: asking({ flow: "renamed" }) });
    await flush();
    expect(box()).toBe(el);
    expect(el.value).toBe("typing");
    expect((document as any).activeElement).toBe(el);
    expect(main.textContent).toContain("renamed");
  });

  it("brings the form back from the stream and hides it again", async () => {
    state.summary = summaryOf({ status: "running" });
    await open();
    expect(form().hidden).toBe(true);
    const calls = a.run.mock.calls.length;
    emit("update", { summary: asking() });
    expect(form().hidden).toBe(false);
    expect(a.run.mock.calls.length).toBe(calls);
    emit("update", { summary: summaryOf({ status: "running" }) });
    expect(form().hidden).toBe(true);
    expect(one(form(), "p", { role: "alert" }).textContent).toBe("");
  });

  describe("an admin's summary", () => {
    const adminAsking = (over: any = {}) => summaryOf({
      status: "stopped", reason: 'stopped at step "send_back"', history: [{ id: "send_back", output: "Q1?" }], canAnswer: true, next: rec("planner_questions", "r1", { answerHere: true }), ...over,
    });

    it("shows the answer form from the run and from a stream update", async () => {
      state.summary = adminAsking();
      await open();
      expect(form().hidden).toBe(false);
      expect(main.textContent).toContain("Q1?");
      state.summary = summaryOf({ status: "running" });
      await open();
      expect(form().hidden).toBe(true);
      emit("update", { summary: adminAsking() });
      expect(form().hidden).toBe(false);
    });

    it("does not bring the form back from an older summary after sending", async () => {
      const before = adminAsking();
      state.summary = before;
      await open();
      state.summary = summaryOf({ status: "running", answers: [{ at: "a", text: "use B" }] });
      await send("use B");
      expect(form().hidden).toBe(true);
      emit("update", { summary: before });
      expect(form().hidden).toBe(true);
    });
  });

  it("ignores an older update after the answer was sent", async () => {
    const before = asking();
    state.summary = before;
    await open();
    state.summary = summaryOf({ status: "running", answers: [{ at: "a", text: "use B" }] });
    await send("use B");
    expect(form().hidden).toBe(true);
    emit("update", { summary: before });
    expect(form().hidden).toBe(true);
    expect(main.textContent).not.toContain("Q1?");
    emit("update", { summary: asking({ answers: [{ at: "a", text: "use B" }] }) });
    expect(form().hidden).toBe(false);
  });

  it("shows the next question round when the stored answer arrived before the POST resolved", async () => {
    state.summary = asking();
    await open();
    let release!: () => void;
    a.answerRun.mockImplementationOnce(() => new Promise((res) => { release = () => res({}); }));
    await send("use B");
    emit("update", { summary: summaryOf({ status: "running", answers: [{ at: "a", text: "use B" }] }) });
    release();
    state.summary = summaryOf({ status: "running", answers: [{ at: "a", text: "use B" }] });
    await flush();
    emit("update", { summary: asking({ answers: [{ at: "a", text: "use B" }] }) });
    expect(form().hidden).toBe(false);
  });

  it("lists the answers, oldest first, as plain text; also after a cancelled resume", async () => {
    state.summary = asking({ answers: [{ at: "a", text: "first <b>x</b>" }, { at: "b", text: "second" }] });
    await open();
    const given = () => find(one(main, "section", { "aria-label": "Answers given" }), "li").map((li) => li.textContent);
    expect(given()).toEqual(["first <b>x</b>", "second"]);
    state.summary = summaryOf({ status: "cancelled", answers: [{ at: "a", text: "one" }] });
    await open();
    expect(given()).toEqual(["one"]);
    expect(form().hidden).toBe(true);
    button("retry").click();
    await flush();
    expect(a.resumeRun).toHaveBeenCalledWith("r1");
    state.summary = summaryOf({});
    await open();
    expect(main.textContent).not.toContain("Answers given");
  });

  it("draws no cost, model, agent or folder next to the form", async () => {
    state.summary = asking({ answers: [{ at: "a", text: "ok" }] });
    await open();
    expect(main.textContent).not.toMatch(/\$|model|folder|Codex|claude/i);
  });

  it("does not fill Retry while the answer form is shown", async () => {
    state.summary = asking();
    await open();
    expect(button("retry").attrs.class ?? "").not.toContain("primary");
  });

  it("shows the right buttons for each status", async () => {
    const cases: [any, string[]][] = [
      [{ status: "waiting", next: rec("approval") }, ["Approve", "Reject", STOP]],
      [{ status: "running" }, [STOP]],
      [{ status: "failed" }, ["Retry from the failing step"]],
      [{ status: "stopped" }, ["Retry from the failing step", STOP]],
      [{ status: "stopped", refinement: "s1" }, []],
      [{ status: "cancelled" }, ["Retry from the failing step"]],
      [{ status: "succeeded" }, []],
      [{ status: "queued" }, [STOP]],
      [{ status: "failed", refinement: "s1" }, []],
    ];
    for (const [over, want] of cases) {
      state.summary = summaryOf(over);
      await open();
      expect(labels(), over.status).toEqual(want);
    }
  });

  it("shows what it is doing now, the task, branch and version", async () => {
    await open();
    expect(main.textContent).toContain("Now");
    expect(main.textContent).toContain(state.summary.next.action);
    expect(main.textContent).toContain(state.summary.next.why);
    expect(main.textContent).toContain("Current step");
    expect(main.textContent).toContain("Writes the code");
    expect(main.textContent).toContain("Do the thing");
    expect(main.textContent).toContain("Branch");
    expect(main.textContent).toContain("feature/x");
    expect(main.textContent).toContain("Flow version");
    expect(main.textContent).toContain("o/r#7");
    expect(find(main, "button", { "aria-label": "What does this mean?" })).toHaveLength(1);
    expect(one(main, "a", { "aria-label": "Back to My runs" }).attrs.href).toBe("#/runs");
  });

  it("approves and rejects through the real dialog", async () => {
    state.summary = summaryOf({ status: "waiting", next: rec("approval") });
    await open();
    button("approve").click();
    await flush();
    one(modalRoot(), "div", { role: "dialog" });
    one(modalRoot(), "textarea").value = " ok ";
    one(modalRoot(), "form").fire("submit", { preventDefault() {} });
    await flush();
    expect(a.approveRun).toHaveBeenCalledWith("r1", "ok");
    expect(modalRoot().children).toHaveLength(0);
    expect(toastText()).toBe("Approved — continuing");

    button("reject").click();
    await flush();
    one(modalRoot(), "form").fire("submit", { preventDefault() {} });
    await flush();
    expect(a.rejectRun).toHaveBeenCalledWith("r1", "");
    expect(toastText()).toBe("Rejected");
  });

  it("does not replace the button that opens a dialog, and shows only Cancel for a queued failed run", async () => {
    state.summary = summaryOf({ status: "waiting", next: rec("approval") });
    await open();
    const opener = button("approve");
    opener.click();
    await flush();
    expect(opener.parent).toBeDefined();
    expect(find(main, "button", { "data-focus": "act-approve" })[0]).toBe(opener);
    state.summary = summaryOf({ status: "failed", next: { ...rec("failed"), failure } });
    state.pending = [job("r1", { ahead: 1 })];
    await open();
    expect(labels()).toEqual([STOP]);
  });

  it("sends with Ctrl+Enter in the note", async () => {
    state.summary = summaryOf({ status: "waiting", next: rec("approval") });
    await open();
    button("approve").click();
    await flush();
    one(modalRoot(), "textarea").fire("keydown", { key: "Enter", ctrlKey: true, preventDefault() {} });
    await flush();
    expect(a.approveRun).toHaveBeenCalledWith("r1", "");
  });

  it("keeps the dialog and the page usable when Approve is refused", async () => {
    state.summary = summaryOf({ status: "waiting", next: rec("approval") });
    a.approveRun.mockRejectedValueOnce(refused("run is not waiting for approval"));
    await open();
    button("approve").click();
    await flush();
    one(modalRoot(), "textarea").value = "note";
    one(modalRoot(), "form").fire("submit", { preventDefault() {} });
    await flush();
    expect(one(modalRoot(), "p", { role: "alert" }).textContent).toBe("run is not waiting for approval");
    expect(one(modalRoot(), "button", { type: "submit" }).disabled).toBe(false);
    expect(one(modalRoot(), "textarea").value).toBe("note");
    find(modalRoot(), "button").find((b) => b.attrs["aria-label"] === "Close")!.click();
    await flush();
    expect(labels()).toEqual(["Approve", "Reject", STOP]);
    expect(button("approve").disabled).toBe(false);
  });

  it("a retired flow has no Retry and shows the line; without the flag the line is absent", async () => {
    const LINE = "This run's flow is retired — it cannot be resumed.";
    state.summary = summaryOf({ status: "failed", next: { ...rec("failed"), failure, retired: true } });
    await open();
    expect(find(main, "button", { "data-focus": "act-retry" })).toHaveLength(0);
    expect(main.textContent).toContain(LINE);
    state.summary = summaryOf({ status: "failed", next: { ...rec("failed"), failure } });
    await open();
    expect(find(main, "button", { "data-focus": "act-retry" })).toHaveLength(1);
    expect(main.textContent).not.toContain(LINE);
  });

  it("retries with the run id only, and shows a refusal", async () => {
    state.summary = summaryOf({ status: "failed", next: { ...rec("failed"), failure } });
    await open();
    button("retry").click();
    await flush();
    expect(a.resumeRun.mock.calls[0]).toEqual(["r1"]);
    expect(toastText()).toBe("Retrying");
    a.resumeRun.mockRejectedValueOnce(refused("this run belongs to a refinement session"));
    button("retry").click();
    await flush();
    expect(one(main, "p", { role: "alert" }).textContent).toBe("this run belongs to a refinement session");
    expect(button("retry").disabled).toBe(false);
  });

  it("stops the change after a confirmation", async () => {
    await open();
    ask.mockResolvedValueOnce(false);
    button("cancel").click();
    await flush();
    expect(ask.mock.calls[0]![0]).toBe("Stop this change");
    expect(a.cancelRun).not.toHaveBeenCalled();
    const reads = a.run.mock.calls.length;
    button("cancel").click();
    await flush();
    expect(a.cancelRun).toHaveBeenCalledWith("r1");
    expect(a.run.mock.calls.length).toBeGreaterThan(reads);
    expect(toastText()).toBe("Stopped");
  });

  it("treats cancelled:false as a refusal and stays on the page", async () => {
    await open();
    a.cancelRun.mockResolvedValueOnce({ cancelled: false });
    button("cancel").click();
    await flush();
    expect(one(main, "p", { role: "alert" }).textContent).toContain("could not be cancelled");
    expect(go).not.toHaveBeenCalled();
  });

  it("shows a queued run with no run record, and cancelling goes back to the list", async () => {
    state.summary = null;
    state.runError = refused("run not found", 404);
    state.pending = [job("r1", { ahead: 2, flow: "named" })];
    await open();
    expect(main.textContent).toContain("Waiting in the queue");
    expect(main.textContent).toContain(state.pending[0].next.status);
    expect(main.textContent).toContain("2 runs ahead of you");
    expect(labels()).toEqual([STOP]);
    button("cancel").click();
    await flush();
    expect(ask.mock.calls[0]![1]).toContain("leaves the queue");
    expect(a.cancelRun).toHaveBeenCalledWith("r1");
    expect(go).toHaveBeenCalledWith("#/runs");
  });

  it("names the page after the change, and never shows the flow or run ID outside Technical details", async () => {
    state.summary = summaryOf({ issueTitle: "Fix login", criteria: [{ text: "Works on mobile", done: true }, { text: "Has a test", done: false }] });
    const onName = vi.fn();
    main = document.createElement("div") as unknown as FakeElement;
    const stop = ui.renderMyRun(main, "r1", { a, ask, go, onName }) as () => void;
    await flush();
    expect(onName).toHaveBeenCalledTimes(1);
    expect(onName).toHaveBeenCalledWith("Fix login");
    expect(one(main, "h1").textContent).toBe("Fix login");
    const tech = one(main, "details", { "data-part": "tech" });
    expect(tech.open).toBeFalsy();
    expect(tech.textContent).toContain("r1");
    const outside = main.textContent.replace(tech.textContent, "");
    expect(outside).not.toContain("r1");
    expect(outside).not.toContain("build");
    // The criteria are a read-only checklist on Progress.
    const list = one(main, "section", { "aria-label": "Acceptance criteria" });
    expect(find(list, "li").map((li) => li.textContent.trim())).toEqual(["Works on mobile", "Has a test"]);
    expect(find(list, "input")).toHaveLength(0);
    stop();
  });

  it("shows the queued sentence and no phase for a retry that is queued again", async () => {
    state.summary = summaryOf({ status: "failed", next: { ...rec("failed"), failure } });
    state.pending = [job("r1", { ahead: 1 })];
    await open();
    expect(main.textContent).toContain("Waiting in the queue");
    expect(find(main, "li").filter((li) => li.attrs["aria-current"] === "step")).toHaveLength(0);
    state.pending = [];
    state.summary = summaryOf({ status: "running" });
    emit("update", { summary: state.summary });
    await flush();
    expect(find(main, "li").filter((li) => li.attrs["aria-current"] === "step")).toHaveLength(1);
    expect(main.textContent).not.toContain("Waiting in the queue");
  });

  it("says not found, and shows an error for any other failure", async () => {
    state.summary = null;
    state.runError = refused("run not found", 404);
    await open();
    expect(main.textContent).toContain(ui.NOT_FOUND);
    expect(find(main, "a", { href: "#/runs" }).length).toBeGreaterThan(0);
    expect(find(main, "div", { class: "run-actions" })).toHaveLength(0);

    state.runError = refused("boom", 500);
    await open();
    const alert = one(main, "div", { role: "alert" }).textContent;
    expect(alert).toContain("Could not load the run.");
    expect(alert).toContain("boom");

    state.runError = refused("run not found", 404);
    state.queueError = new Error("queue down");
    await open();
    expect(main.textContent).not.toContain(ui.NOT_FOUND);
    expect(one(main, "div", { role: "alert" }).textContent).toContain("queue down");
  });

  it("explains a failed run without raw details", async () => {
    state.summary = summaryOf({ status: "failed", reason: "raw /srv/x exit 1", next: { ...rec("failed"), failure } });
    await open();
    expect(main.textContent).toContain("What happened");
    expect(main.textContent).toContain("Why");
    expect(main.textContent).toContain("Your options");
    expect(main.textContent).not.toContain("Raw details");
    expect(main.textContent).not.toContain("/srv/x");
    expect(plainDetails()).toHaveLength(0);
  });

  it("'Show the failed step' opens Details with Steps, without a transcript request", async () => {
    state.summary = summaryOf({ status: "failed", reason: "raw", next: { ...rec("failed"), failure }, history: [
      { id: "b", type: "claude", visit: 1, ok: false, durationMs: 50, error: "exit 1", output: "secret" },
    ] });
    await open();
    find(main, "button").find((b) => b.textContent === "Show the failed step")!.click();
    await flush();
    const details = find(main, "button").find((b) => b.attrs["data-tab"] && b.textContent === "Details")!;
    expect(details.attrs["aria-selected"]).toBe("true");
    expect((find(main, "details", { "data-section": "steps" })[0] as any).open).toBe(true);
    expect(main.textContent).toContain("exit 1");
    expect(main.textContent).not.toContain("secret");
    expect(a.transcript).not.toHaveBeenCalled();
  });

  it("has Progress, What changed and Details, with Steps, Evidence, Skills and Log inside Details", async () => {
    state.summary = summaryOf({ history: [
      { id: "a", type: "claude", visit: 1, ok: true, durationMs: 1000, output: "secret", agent: "claude", model: "opus-x" },
      { id: "b", type: "shell", visit: 1, ok: false, durationMs: 50, error: "exit 1" },
    ] });
    await open();
    const tabs = find(main, "button").filter((b) => b.attrs["data-tab"]);
    expect(tabs.map((b) => b.textContent)).toEqual(["Progress", "What changed", "Details"]);
    emit("log", { line: "▶ a (shell)" });
    emit("log", "not json");
    tabs[2]!.click();
    expect(find(main, "details", { "data-section": "evidence" })).toHaveLength(1);
    expect(find(main, "details", { "data-section": "log" })).toHaveLength(1);
    expect(one(main, "pre", { class: "log" }).textContent).toContain("▶ a (shell)");

    expect(plainDetails()).toHaveLength(0);
    expect(main.textContent).not.toContain("secret");
    expect(main.textContent).toContain("Agent");
    expect(main.textContent).toContain("Run started");
    expect(main.textContent).toContain("exit 1");
    expect(a.transcript).not.toHaveBeenCalled();

    // Changes loads on the first open, not on later opens or updates, and again on Refresh
    expect(a.diff).not.toHaveBeenCalled();
    tabs[1]!.click();
    await flush();
    expect(a.diff).toHaveBeenCalledTimes(1);
    one(main, "pre", { class: "diff" });
    emit("update", { summary: summaryOf({ history: state.summary.history }) });
    tabs[0]!.click();
    tabs[1]!.click();
    await flush();
    expect(a.diff).toHaveBeenCalledTimes(1);
    const refreshBtn = () => find(main, "button").find((b) => b.attrs["data-focus"] === "diff-refresh")!;
    a.diff.mockResolvedValueOnce({ patch: "" });
    refreshBtn().click();
    await flush();
    expect(a.diff).toHaveBeenCalledTimes(2);
    expect(main.textContent).toContain(ui.NO_CHANGES);
    a.diff.mockRejectedValueOnce(refused("no access", 403));
    refreshBtn().click();
    await flush();
    expect(one(main, "button", { "data-focus": "diff-retry" }).textContent).toBe("Retry");
    expect(main.textContent).toContain("no access");
  });

  it("loads the evidence record when the Details tab opens", async () => {
    await open();
    expect(a.evidence).not.toHaveBeenCalled();
    find(main, "button").filter((b) => b.attrs["data-tab"])[2]!.click();
    await flush();
    expect(a.evidence).toHaveBeenCalledTimes(1);
    expect(a.evidence).toHaveBeenCalledWith("r1");
    expect(main.textContent).toContain("Evidence record");
    expect(main.textContent).toContain("No record");
  });

  describe("the tabs keep their state", () => {
    const tabButtons = () => find(main, "button").filter((b) => b.attrs["data-tab"]);
    const selected = () => tabButtons().filter((b) => b.attrs["aria-selected"] === "true").map((b) => b.textContent);
    const failed = { status: "failed", reason: "x", next: { ...rec("failed"), failure } };

    it("keeps the selected tab over a stream update and a refresh", async () => {
      await open();
      expect(selected()).toEqual(["Progress"]);
      tabButtons()[2]!.click();
      emit("update", { summary: summaryOf({ task: "changed" }) });
      expect(selected()).toEqual(["Details"]);
      emit("update", { summary: summaryOf({ task: "changed again" }) });
      expect(selected()).toEqual(["Details"]);
    });

    it("opens What changed when the address names it, and a failed run stays there", async () => {
      main = document.createElement("div") as unknown as FakeElement;
      const off = ui.renderMyRun(main, "r1", { a, ask, go, tab: "changes" }) as () => void;
      await flush();
      expect(selected()).toEqual(["What changed"]);
      emit("update", { summary: summaryOf(failed) });
      expect(selected()).toEqual(["What changed"]);
      off();
    });

    it("opens Details once when the run fails, and not after the reader picked a tab", async () => {
      await open();
      emit("update", { summary: summaryOf(failed) });
      expect(selected()).toEqual(["Details"]);
      tabButtons()[0]!.click();
      emit("update", { summary: summaryOf({ ...failed, task: "again" }) });
      expect(selected()).toEqual(["Progress"]);
    });

    it("keeps the answer text over a switch to Details and back, and over an update", async () => {
      state.summary = asking();
      await open();
      box().value = "half an answ";
      tabButtons()[2]!.click();
      tabButtons()[0]!.click();
      emit("update", { summary: asking({ task: "changed" }) });
      expect(box().value).toBe("half an answ");
    });

    it("has the form and the answers given in the Progress panel", async () => {
      state.summary = asking({ answers: [{ at: "2026-01-01T00:00:00Z", text: "first" }] });
      await open();
      const overview = find(main, "div").find((d) => d.attrs.role === "tabpanel")!;
      expect(overview.contains(form())).toBe(true);
      expect(overview.textContent).toContain("Answers given");
      expect(overview.textContent).toContain("Q1?");
    });
  });

  it("draws no cost, model, agent, folder or admin control on any tab", async () => {
    state.summary = summaryOf({
      totalCostUsd: 1.5, workdir: "/srv/w", runDir: "/srv/d",
      history: [{ id: "a", type: "claude", visit: 1, ok: true, durationMs: 10, agent: "claude", model: "opus-x", costUsd: 0.5, tokens: { input: 1000, output: 1000 } }],
    });
    state.summary.flowDef.steps = [{ id: "step2", type: "agent" }];
    await open();
    const texts: string[] = [main.textContent];
    for (const b of find(main, "button").filter((x) => x.attrs["data-tab"])) {
      b.click();
      await flush();
      texts.push(main.textContent);
    }
    for (const t of texts) {
      for (const w of ["$", "Cost", "claude", "opus", "tok", "/srv/", "Open flow", "Retry from step", "Workspace", "ranscript"]) expect(t, w).not.toContain(w);
    }
    expect(find(main, "select")).toHaveLength(0);
  });

  it("does not replace the page while a dialog is open", async () => {
    state.summary = summaryOf({ status: "waiting", next: rec("approval") });
    await open();
    button("approve").click();
    await flush();
    state.summary = summaryOf({ flow: "renamed", status: "waiting", next: rec("approval") });
    emit("update", { summary: state.summary });
    expect(main.textContent).not.toContain("renamed");
    find(modalRoot(), "button").find((b) => b.attrs["aria-label"] === "Close")!.click();
    await flush();
    expect(main.textContent).toContain("renamed");
  });

  it("ignores an older answer that arrives after a newer update", async () => {
    let release!: (s: any) => void;
    let first = true;
    a.run.mockImplementation(() => (first ? ((first = false), new Promise((r) => (release = r))) : Promise.resolve(state.summary)));
    await open();
    emit("update", { summary: summaryOf({ flow: "fresh" }) });
    release(summaryOf({ flow: "stale" }));
    await flush();
    expect(main.textContent).toContain("fresh");
    expect(main.textContent).not.toContain("stale");
  });

  it("closes the stream, stops the timer and draws nothing after the cleanup", async () => {
    state.pending = [job("r1")];
    const cleanup = await open();
    cleanup();
    expect(stream.close).toHaveBeenCalled();
    const n = a.queue.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.queue.mock.calls.length).toBe(n);
  });

  it("shows one banner when the stream is lost for good", async () => {
    await open();
    stream.readyState = 2;
    stream.onerror();
    expect(main.textContent).toContain("Lost connection to the run stream");
    expect(toastText()).toBe("");
  });
});

describe("ui/style.css", () => {
  const css = readUiCss();
  const rule = (sel: string) => css.split("\n").find((l) => l.startsWith(`${sel} {`)) ?? "";
  it("lets the answer form shrink and its text wrap", () => {
    expect(rule(".run-answer")).not.toMatch(/(^|[^-])width:/);
    expect(rule(".run-answer[hidden]")).toContain("display: none");
    expect(rule(".run-answers li")).toContain("overflow-wrap: anywhere");
  });
  it("is one column of cards, wraps the buttons and scrolls the log and diff", () => {
    expect(rule(".run-cards")).not.toBe("");
    expect(rule(".run-cards")).not.toContain("grid-template-columns");
    expect(rule(".run-actions")).toContain("flex-wrap: wrap");
    expect(rule(".log")).toContain("overflow: auto");
    expect(rule("pre.diff")).toContain("overflow: auto");
  });
});

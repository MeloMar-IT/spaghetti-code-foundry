import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DECIDED_HEADING } from "../src/next-step.js";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let mod: any;
let out: any;
beforeAll(async () => {
  restore = installFakeDom();
  mod = await import("../ui/run-tabs.js" as string);
  out = await import("../ui/run-output.js" as string);
});
afterAll(() => restore());

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
const el = (tag = "div") => document.createElement(tag) as unknown as FakeElement;
const tabsOf = (t: any) => t.el.all("button") as FakeElement[];
const panelsOf = (t: any) => (t.el.all("div") as FakeElement[]).filter((d) => d.attrs.role === "tabpanel");

function make(initial = "a") {
  const calls = { build: { a: 0, b: 0, c: 0 }, update: { a: [] as unknown[][], b: [] as unknown[][], c: [] as unknown[][] }, show: { a: 0, b: 0, c: 0 } };
  const def = (id: "a" | "b" | "c") => ({
    id, label: id.toUpperCase(),
    build: () => { calls.build[id]++; return el(); },
    update: (s: unknown, prev: unknown) => { calls.update[id].push([s, prev]); },
    onShow: () => { calls.show[id]++; },
  });
  const tabs = mod.createTabs([def("a"), def("b"), def("c")], { initial });
  return { tabs, calls };
}

describe("createTabs", () => {
  it("builds the initial tab once and the others when first shown", () => {
    const { tabs, calls } = make();
    expect(calls.build).toEqual({ a: 1, b: 0, c: 0 });
    tabs.show("b");
    tabs.show("b");
    tabs.show("a");
    expect(calls.build).toEqual({ a: 1, b: 1, c: 0 });
    expect(calls.show.b).toBe(2);
  });

  it("updates built panels only, and gives a late panel the last summary once", () => {
    const { tabs, calls } = make();
    tabs.update({ n: 1 }, undefined);
    tabs.update({ n: 2 }, { n: 1 });
    expect(calls.update.b).toHaveLength(0);
    tabs.show("b");
    expect(calls.update.b).toEqual([[{ n: 2 }, undefined]]);
    expect(calls.update.a).toHaveLength(2);
  });

  it("keeps the selected tab across updates", () => {
    const { tabs } = make();
    tabs.show("c", { byUser: true });
    for (let i = 0; i < 3; i++) tabs.update({ i }, { i: i - 1 });
    expect(tabs.current()).toBe("c");
    expect(tabsOf(tabs).map((b) => b.attrs["aria-selected"])).toEqual(["false", "false", "true"]);
    expect(panelsOf(tabs).map((p) => p.hidden)).toEqual([true, true, false]);
  });

  it("has the roles, the pairs, the roving tabindex and the data-tab ids in order", () => {
    const { tabs } = make();
    const list = (tabs.el.all("div") as FakeElement[]).find((d) => d.attrs.role === "tablist")!;
    expect(list).toBeTruthy();
    const buttons = tabsOf(tabs);
    expect(buttons.map((b) => b.attrs.role)).toEqual(["tab", "tab", "tab"]);
    expect(buttons.map((b) => b.attrs["data-tab"])).toEqual(["a", "b", "c"]);
    expect(buttons.map((b) => b.attrs.tabindex)).toEqual(["0", "-1", "-1"]);
    panelsOf(tabs).forEach((p, i) => {
      expect(p.attrs["aria-labelledby"]).toBe(buttons[i]!.attrs.id);
      expect(buttons[i]!.attrs["aria-controls"]).toBe(p.attrs.id);
    });
  });

  it("moves with the arrow keys, wraps, jumps with Home and End, and ignores other keys", () => {
    const { tabs } = make();
    const key = (i: number, k: string) => tabsOf(tabs)[i]!.fire("keydown", { key: k, preventDefault() {} });
    key(0, "ArrowLeft");
    expect(tabs.current()).toBe("c");
    expect(document.activeElement).toBe(tabsOf(tabs)[2]);
    key(2, "ArrowRight");
    expect(tabs.current()).toBe("a");
    key(0, "ArrowRight");
    expect(tabs.current()).toBe("b");
    key(1, "End");
    expect(tabs.current()).toBe("c");
    key(2, "Home");
    expect(tabs.current()).toBe("a");
    key(0, "x");
    expect(tabs.current()).toBe("a");
  });

  it("picked() is true after a click or a key and false after a programmatic show", () => {
    const one = make();
    one.tabs.show("b");
    expect(one.tabs.picked()).toBe(false);
    tabsOf(one.tabs)[2]!.click();
    expect(one.tabs.picked()).toBe(true);
    const two = make();
    tabsOf(two.tabs)[0]!.fire("keydown", { key: "ArrowRight", preventDefault() {} });
    expect(two.tabs.picked()).toBe(true);
  });

  it("does not throw for an unknown id and moves the focus out of a hidden panel", () => {
    const { tabs } = make();
    expect(() => tabs.show("nope")).not.toThrow();
    expect(tabs.current()).toBe("a");
    const inside = el("textarea");
    panelsOf(tabs)[0]!.append(inside);
    inside.focus();
    tabs.show("b");
    expect(document.activeElement).toBe(tabsOf(tabs)[1]);
  });
});

describe("focus and caret of a panel", () => {
  it("come back when the panel is shown again, also after a click took the focus away", () => {
    const { tabs } = make();
    const box = el("textarea") as any;
    box.selectionStart = 2;
    box.selectionEnd = 4;
    const set = vi.fn();
    box.setSelectionRange = set;
    panelsOf(tabs)[0]!.append(box);
    box.focus();
    panelsOf(tabs)[0]!.fire("focusin", { target: box });
    tabsOf(tabs)[1]!.focus();
    tabsOf(tabs)[1]!.click();
    expect(tabs.current()).toBe("b");
    tabsOf(tabs)[0]!.click();
    expect(document.activeElement).toBe(box);
    expect(set).toHaveBeenCalledWith(2, 4);
  });
  it("stay on the tab button for a key move", () => {
    const { tabs } = make();
    const box = el("textarea");
    panelsOf(tabs)[1]!.append(box);
    tabs.show("b");
    box.focus();
    tabs.show("a");
    tabsOf(tabs)[0]!.fire("keydown", { key: "ArrowRight", preventDefault() {} });
    expect(document.activeElement).toBe(tabsOf(tabs)[1]);
  });
});

describe("showFailedOnce", () => {
  const failing = { status: "failed", next: { failure: { tried: "t" } } };
  const running = { status: "running" };
  const tabsFor = () => make("a").tabs;
  const withSteps = () => mod.createTabs([{ id: "overview", label: "O", build: () => el() }, { id: "steps", label: "S", build: () => el() }], { initial: "overview" });

  it("opens Steps when a run fails, once", () => {
    const t = withSteps();
    mod.showFailedOnce(t, failing, running);
    expect(t.current()).toBe("steps");
    t.show("overview");
    mod.showFailedOnce(t, failing, failing);
    expect(t.current()).toBe("overview");
  });
  it("does not open Steps after the reader picked a tab", () => {
    const t = withSteps();
    tabsOf(t)[0]!.click();
    mod.showFailedOnce(t, failing, running);
    expect(t.current()).toBe("overview");
    expect(tabsFor().current()).toBe("a");
  });
  it("does nothing for a failed run without a failure record", () => {
    const t = withSteps();
    mod.showFailedOnce(t, { status: "failed" }, running);
    expect(t.current()).toBe("overview");
  });
});

describe("tab aliases", () => {
  const withAlias = (initial?: string) => {
    const reveal = vi.fn();
    const defs = [
      { id: "progress", label: "P", aliases: ["overview"], build: () => el() },
      { id: "details", label: "D", aliases: ["steps", "log"], build: () => el(), reveal },
    ];
    return { tabs: mod.createTabs(defs, initial ? { initial } : {}), reveal };
  };
  it("selects the tab that holds an old id and reveals the part", () => {
    const { tabs, reveal } = withAlias();
    tabs.show("log");
    expect(tabs.current()).toBe("details");
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(reveal).toHaveBeenCalledWith("log");
    tabs.show("overview");
    expect(tabs.current()).toBe("progress");
  });
  it("maps an old initial id, and does nothing for an unknown id", () => {
    expect(withAlias("overview").tabs.current()).toBe("progress");
    const { tabs, reveal } = withAlias("steps");
    expect(tabs.current()).toBe("details");
    expect(reveal).toHaveBeenCalledWith("steps");
    tabs.show("nope");
    expect(tabs.current()).toBe("details");
  });
  it("a failed run opens Details with Steps open, once", () => {
    const dp = mod.detailsPanel({ steps: { el: el(), update() {} }, evidence: { build: () => el(), update() {} }, skills: () => null, log: { el: el(), restore() {} } });
    const t = mod.createTabs([{ id: "progress", label: "P", aliases: ["overview"], build: () => el() }, { id: "details", label: "D", aliases: ["steps"], ...dp }]);
    const failing = { status: "failed", next: { failure: { tried: "t" } } };
    mod.showFailedOnce(t, failing, { status: "running" });
    expect(t.current()).toBe("details");
    expect(t.el.all("details").find((d: FakeElement) => d.attrs["data-section"] === "steps").open).toBe(true);
    t.show("progress");
    mod.showFailedOnce(t, failing, failing);
    expect(t.current()).toBe("progress");
  });
});

describe("detailsPanel", () => {
  const make2 = (skill: unknown = null) => {
    const log = { el: el(), restore: vi.fn() };
    const evidence = { build: vi.fn(() => el()), update: vi.fn() };
    const steps = { el: el(), update: vi.fn() };
    const skills = vi.fn(() => skill);
    const p = mod.detailsPanel({ steps, evidence, skills, log });
    const node = p.build();
    const sec = (k: string) => node.all("details").find((d: FakeElement) => d.attrs["data-section"] === k) as FakeElement;
    return { p, node, sec, log, evidence, steps, skills };
  };
  it("has the sections in order, only Steps open, and Skills hidden without a skill view", () => {
    const { p, node, sec } = make2();
    p.update({ status: "running" });
    expect(node.all("details").map((d: FakeElement) => d.attrs["data-section"])).toEqual(["steps", "evidence", "skills", "log"]);
    expect(node.all("summary").map((s: FakeElement) => s.textContent)).toEqual(["Steps", "Evidence", "Skills", "Log"]);
    expect(["steps", "evidence", "skills", "log"].map((k) => !!(sec(k) as any).open)).toEqual([true, false, false, false]);
    expect(sec("skills").hidden).toBe(true);
  });
  it("shows Skills when there is a view, and builds it again only when the view changes", () => {
    const { p, sec, skills } = make2(el());
    p.update({ skillView: { a: 1 } });
    expect(sec("skills").hidden).toBe(false);
    p.update({ skillView: { a: 1 } });
    expect(skills).toHaveBeenCalledTimes(1);
    p.update({ skillView: { a: 2 } });
    expect(skills).toHaveBeenCalledTimes(2);
  });
  it("gives updates to the steps and the evidence", () => {
    const { p, evidence, steps } = make2();
    const s = { status: "running" };
    p.update(s, undefined);
    expect(steps.update).toHaveBeenCalledWith(s);
    expect(evidence.update).toHaveBeenCalledWith(s, undefined);
  });
  it("reveal opens a section; Log restores its scroll", () => {
    const { p, sec, log } = make2();
    p.reveal("evidence");
    expect((sec("evidence") as any).open).toBe(true);
    expect(log.restore).not.toHaveBeenCalled();
    p.reveal("log");
    expect((sec("log") as any).open).toBe(true);
    expect(log.restore).toHaveBeenCalledTimes(1);
    expect(() => p.reveal("details")).not.toThrow();
  });
  it("onShow restores the log only while it is open", () => {
    const { p, sec, log } = make2();
    p.onShow();
    expect(log.restore).not.toHaveBeenCalled();
    (sec("log") as any).open = true;
    p.onShow();
    expect(log.restore).toHaveBeenCalledTimes(1);
    sec("log").fire("toggle");
    expect(log.restore).toHaveBeenCalledTimes(2);
  });
});

const USER_RUN = {
  status: "stopped", questions: "Which db?",
  answers: [{ at: "2026-01-01T10:00:00Z", text: "pg" }, { at: "2026-01-01T11:00:00Z", text: "yes" }],
  history: [{ id: "ask", type: "agent", visit: 1, ok: true, durationMs: 5 }],
};

describe("evidenceItems", () => {
  it("lists the questions and the answers of a stopped run", () => {
    const items = mod.evidenceItems(USER_RUN);
    expect(items.map((i: any) => i.kind)).toEqual(["question", "answer", "answer"]);
    expect(items[1]).toMatchObject({ text: "pg", at: "2026-01-01T10:00:00Z" });
  });
  it("orders a failed run: checks, link, tried; cuts an error to its first line; skips agent steps", () => {
    const s = {
      status: "failed",
      history: [
        { id: "ag", type: "claude", ok: true, durationMs: 1, output: "x" },
        { id: "t", type: "shell", ok: false, durationMs: 1200, error: "exit 1\nmore lines" },
        { id: "ok", type: "approval", ok: true, durationMs: 40 },
      ],
      next: { where: { url: "https://github.com/o/r/issues/7", label: "o/r#7" }, failure: { tried: "It ran twice." } },
    };
    const items = mod.evidenceItems(s);
    expect(items.map((i: any) => i.kind)).toEqual(["check", "check", "link", "tried"]);
    expect(items[0]).toMatchObject({ id: "t", ok: false, error: "exit 1" });
    expect(items[1]).toMatchObject({ id: "ok", ok: true });
    expect(items[2]).toMatchObject({ href: "https://github.com/o/r/issues/7", label: "o/r#7" });
    expect(items[3].text).toBe("It ran twice.");
  });
  it("leaves the decided section out of the questions", () => {
    expect(mod.DECIDED_HEADING).toBe(DECIDED_HEADING);
    const output = "**Q1. Ship it?**\n\n**Decided by the Foundry**\n\n> **Q2. Which store?**\n> (a) file\n\n**Decision:** file";
    const s = { status: "stopped", reason: 'stopped at step "ask_for_info"', history: [{ id: "ask_for_info", type: "claude", ok: true, durationMs: 1, output }] };
    expect(mod.withQuestions(s).questions).toBe("**Q1. Ship it?**");
  });
  it("keeps an administrator's questions after the answered run went on", () => {
    const s = { status: "failed", answers: [{ at: "t", text: "pg" }], history: [{ id: "ask_for_info", type: "claude", ok: true, durationMs: 1, output: "Which db?" }, { id: "build", type: "shell", ok: false, durationMs: 1 }] };
    expect(mod.evidenceItems(mod.withQuestions(s))[0]).toMatchObject({ kind: "question", text: "Which db?" });
    expect(mod.withQuestions({ ...s, answers: undefined }).questions).toBeUndefined();
  });
  it("is empty for an empty run", () => {
    expect(mod.evidenceItems({})).toEqual([]);
  });
  it("reads no output, cost, tokens or agent", () => {
    const items = mod.evidenceItems({ ...USER_RUN, history: [{ id: "s", type: "shell", ok: true, durationMs: 3, output: "o", costUsd: 1, tokens: {}, agent: "a" }] });
    for (const i of items) for (const k of ["output", "costUsd", "tokens", "agent"]) expect(i).not.toHaveProperty(k);
  });
  it("gives no link for a same-page address", () => {
    expect(mod.evidenceItems({ next: { where: { url: "#/runs/r1", label: "run" } } })).toEqual([]);
  });
});

describe("evidencePanel", () => {
  it("says so when there is nothing", () => {
    const p = mod.evidencePanel();
    const node = p.build();
    p.update({});
    expect(node.textContent).toBe("No evidence recorded yet.");
  });
  it("keeps the same nodes for the same summary", () => {
    const p = mod.evidencePanel();
    const node = p.build();
    p.update(USER_RUN);
    const before = [...node.all("li")];
    expect(before).toHaveLength(3);
    p.update({ ...USER_RUN });
    expect(node.all("li").every((n: FakeElement, i: number) => n === before[i])).toBe(true);
  });
  it("places the record first, forwards updates to it and still says there is nothing", () => {
    const rec = el("section");
    const record = { build: vi.fn(() => rec), update: vi.fn() };
    const p = mod.evidencePanel({ record });
    const node = p.build();
    expect(node.children[0]).toBe(rec);
    const prev = { finishedAt: undefined };
    p.update({}, prev);
    expect(record.update).toHaveBeenCalledWith({}, prev);
    expect(node.textContent).toContain("No evidence recorded yet.");
    p.update(USER_RUN);
    expect(node.children[0]).toBe(rec);
    expect(node.all("li")).toHaveLength(3);
  });
  it("places the sources after the record and gives both every update", () => {
    const rec = el("section");
    const src = el("section");
    const record = { build: vi.fn(() => rec), update: vi.fn() };
    const sources = { build: vi.fn(() => src), update: vi.fn() };
    const p = mod.evidencePanel({ record, sources });
    const node = p.build();
    expect(node.children[0]).toBe(rec);
    expect(node.children[1]).toBe(src);
    const prev = { finishedAt: undefined };
    p.update({}, prev);
    expect(sources.update).toHaveBeenCalledWith({}, prev);
    expect(record.update).toHaveBeenCalledWith({}, prev);
  });
  it("places the test times after the sources and gives them every update", () => {
    const parts = ["record", "sources", "tests"].map(() => {
      const node = el("section");
      return { node, part: { build: vi.fn(() => node), update: vi.fn() } };
    });
    const [record, sources, tests] = parts.map((x) => x.part);
    const p = mod.evidencePanel({ record, sources, tests });
    const node = p.build();
    parts.forEach((x, i) => expect(node.children[i]).toBe(x.node));
    const prev = { finishedAt: undefined };
    p.update({}, prev);
    expect(tests!.update).toHaveBeenCalledWith({}, prev);
  });
  it("shows the questions of an administrator's stopped run, read from the step that asked", () => {
    const p = mod.evidencePanel();
    const node = p.build();
    p.update({ status: "stopped", reason: 'stopped at step "ask_for_info"', history: [{ id: "ask_for_info", type: "claude", ok: true, durationMs: 1, output: "What size?" }] });
    expect(node.textContent).toContain("What size?");
  });
});

describe("stepCountText", () => {
  const steps = (n: number) => ({ flowDef: { steps: Array.from({ length: n }, (_, i) => ({ id: `s${i}` })) } });
  it("counts done and failed", () => {
    const history = [{ id: "s0", ok: true }, { id: "s1", ok: true }, { id: "s2", ok: true }, { id: "s3", ok: false }];
    expect(mod.stepCountText({ ...steps(5), history })).toBe("3 of 5 steps done, 1 failed");
    expect(mod.stepCountText({ ...steps(1), history: [{ id: "s0", ok: true }] })).toBe("1 of 1 step done");
  });
  it("counts a retried step by its last visit and ignores records with a parent", () => {
    const history = [{ id: "s0", ok: false }, { id: "s0", ok: true }, { id: "x", ok: false, parent: "s1" }];
    expect(mod.stepCountText({ ...steps(2), history })).toBe("1 of 2 steps done");
  });
  it("is empty without a flow and without history", () => {
    expect(mod.stepCountText({})).toBe("");
  });
});

describe("progressPanel", () => {
  const RUN = { runId: "r1", flow: "build", task: "Do it\nin full", status: "stopped", questions: "Q?", workdir: "/w", flowDef: { steps: [{ id: "a" }], publish: { enabled: true, version: 3 } }, history: [] };
  it("shows the task and the questions, and no run, flow, version, step count or workspace", () => {
    for (const admin of [false, true]) {
      const p = mod.progressPanel({ admin });
      const node = p.build();
      p.update(RUN);
      for (const t of ["Do it\nin full", "Q?"]) expect(node.textContent).toContain(t);
      for (const t of ["r1", "build", "Flow version", "Workspace", "step done", "Run", "Flow"]) expect(node.textContent).not.toContain(t);
    }
  });
  it("keeps `extra`, its value and the focus over updates", () => {
    const extra = el();
    const box = el("textarea");
    extra.append(box);
    const p = mod.progressPanel({ extra });
    const node = p.build();
    p.update(RUN);
    box.value = "typing";
    box.focus();
    const card = node.children[1];
    const kids = [...card.children];
    for (let i = 0; i < 3; i++) p.update({ ...RUN }, RUN);
    expect(node.children).toContain(extra);
    expect(box.value).toBe("typing");
    expect(document.activeElement).toBe(box);
    expect(card.children.every((c: FakeElement, i: number) => c === kids[i])).toBe(true);
  });
  it("lists the acceptance criteria with done and not-done marks, drops bad entries, and hides without any", () => {
    const p = mod.progressPanel();
    const node = p.build();
    const box = node.all("section").find((x: FakeElement) => x.attrs["aria-label"] === "Acceptance criteria")!;
    p.update(RUN);
    expect(box.hidden).toBe(true);
    p.update({ ...RUN, criteria: [{ text: "First", done: true }, { text: "Second", done: false }, { text: "", done: true }, { text: 5 }, null] });
    expect(box.hidden).toBe(false);
    const items = box.all("li");
    expect(items.map((li: FakeElement) => li.textContent)).toEqual([" First", " Second"]);
    expect(items.map((li: FakeElement) => li.all("svg")[0]!.attrs["aria-label"])).toEqual(["Done", "Not done yet"]);
    p.update({ ...RUN, criteria: [] });
    expect(box.hidden).toBe(true);
  });
  it("does not throw for an empty summary", () => {
    const p = mod.progressPanel();
    p.build();
    expect(() => p.update({})).not.toThrow();
  });
  it("shows the questions of an administrator's stopped run", () => {
    const p = mod.progressPanel({ admin: true });
    const node = p.build();
    p.update({ status: "stopped", reason: 'stopped at step "send_back"', history: [{ id: "send_back", type: "claude", ok: true, output: "Which one?" }] });
    expect(node.textContent).toContain("Which one?");
  });
});

describe("decided questions", () => {
  const good = (over: Record<string, unknown> = {}) => ({
    id: "0123456789abcdef", issue: 7, at: "2026-10-25T10:00:00.000Z", source: "planner", outcome: "went_on",
    questions: [{ n: 2, title: "Which db?", text: "**Q2. Which db?**\nfull text", decision: "pg" }], ...over,
  });
  const RUN = { runId: "r1", flow: "f", status: "succeeded", history: [], decidedQuestions: [good()] };

  it("keeps only well-formed rounds, newest first", () => {
    const a = good({ id: "aaaaaaaaaaaaaaaa", issue: 1 });
    const b = good({ id: "bbbbbbbbbbbbbbbb", issue: 2 });
    const badQs = [{ n: 1, title: "t", text: "x", decision: "d" }];
    const malformed = [
      null, "x", good({ id: "nope" }), good({ issue: "7" }), good({ issue: 0 }), good({ at: "never" }), good({ source: "me" }), good({ outcome: "done" }),
      good({ questions: "x" }), good({ questions: [{ ...badQs[0], n: -1 }] }), good({ questions: [{ ...badQs[0], n: 1.5 }] }), good({ questions: [{ ...badQs[0], title: 5 }] }),
    ];
    expect(mod.decidedItems({ decidedQuestions: [a, ...malformed, b] })).toEqual([b, a]);
    expect(mod.decidedItems({})).toEqual([]);
    expect(mod.decidedItems({ decidedQuestions: "x" })).toEqual([]);
  });
  it("shows the card to an administrator, with the full text in details", () => {
    const p = mod.progressPanel({ admin: true });
    const node = p.build();
    p.update(RUN);
    expect(node.textContent).toContain("Decided by the Foundry");
    expect(node.textContent).toContain("#7 · ");
    expect(node.textContent).toContain("decided everything, went on");
    expect(node.textContent).toContain("Q2: Which db? — pg");
    const d = node.all("details")[0]!;
    expect(d.textContent).toContain("full text");
  });
  it("shows text as text", () => {
    const p = mod.progressPanel({ admin: true });
    const node = p.build();
    p.update({ ...RUN, decidedQuestions: [good({ questions: [{ n: 1, title: "<img src=x onerror=1>", text: "<b>x</b>", decision: "ok" }] })] });
    expect(node.textContent).toContain("<img src=x onerror=1>");
    expect(node.all("img")).toHaveLength(0);
    expect(node.all("b").map((b: FakeElement) => b.textContent)).not.toContain("x");
  });
  it("shows nothing to a user, and hides the card without rounds", () => {
    const user = mod.progressPanel({ admin: false });
    const u = user.build();
    user.update(RUN);
    expect(u.textContent).not.toContain("Decided by the Foundry");
    const admin = mod.progressPanel({ admin: true });
    const a = admin.build();
    admin.update({ ...RUN, decidedQuestions: [] });
    expect(a.textContent).not.toContain("Decided by the Foundry");
    expect((a.all("div") as FakeElement[]).find((d) => d.attrs["data-part"] === "decided")!.hidden).toBe(true);
  });
});

describe("changesPanel", () => {
  const view = (d: any, o?: any) => { const n = el(); n.append(d.patch ? "diff" : (o?.none ?? "none")); return n; };
  it("loads once, not on updates, again on Refresh, and when the run finishes", async () => {
    const load = vi.fn(async () => ({ patch: "x" }));
    const p = mod.changesPanel({ load, view });
    const node = p.build();
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    const running = { status: "running" };
    for (let i = 0; i < 3; i++) p.update(running, running);
    p.update({ status: "waiting", finishedAt: "t1" }, running);
    expect(load).toHaveBeenCalledTimes(2);
    p.update({ status: "running" }, { status: "waiting", finishedAt: "t1" });
    p.update({ status: "succeeded", finishedAt: "t2" }, { status: "running" });
    expect(load).toHaveBeenCalledTimes(3);
    await flush();
    node.all("button")[0]!.click();
    await flush();
    expect(load).toHaveBeenCalledTimes(4);
  });
  it("keeps the opened file node over updates", async () => {
    const file = el("details");
    const p = mod.changesPanel({ load: async () => ({ patch: "x" }), view: () => { const n = el(); n.append(file); return n; } });
    const node = p.build();
    await flush();
    p.update({ status: "running" }, { status: "running" });
    expect(node.all("details")[0]).toBe(file);
  });
  it("shows the node of onError for a rejected load", async () => {
    const p = mod.changesPanel({ load: async () => { throw new Error("no access"); }, view, onError: (e: Error) => { const n = el("p"); n.append(e.message); return n; } });
    const node = p.build();
    await flush();
    expect(node.textContent).toContain("no access");
  });
});

describe("noStepsText", () => {
  it("tells a running run from an old one", () => {
    expect(mod.noStepsText({ status: "running" })).toBe(mod.NO_STEPS);
    expect(mod.noStepsText({ status: "succeeded" })).toBe(mod.NO_STEPS_OLD);
  });
});

describe("createLog restore in a tab set", () => {
  it("is called on show", () => {
    const log = out.createLog();
    const spy = vi.spyOn(log, "restore");
    const t = mod.createTabs([{ id: "a", label: "A", build: () => el() }, { id: "log", label: "Logs", build: () => log.el, onShow: () => log.restore() }], { initial: "a" });
    t.show("log");
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("deployedModel", () => {
  const item = (name: string, deployed: boolean | null | string, reason = "r") => ({ name, deployed, reason });
  it("groups the lines: deployed, not yet, and one unknown line each", () => {
    const m = mod.deployedModel({ commit: "a".repeat(40), environments: [item("staging", true), item("prod", false), item("qa", null, "no sign-in"), item("dev", true), item("eu", null, "late")] });
    expect(m.lines).toEqual([
      { tone: "ok", text: "Deployed to staging, dev" },
      { tone: "sem-neutral", text: "Not deployed yet: prod" },
      { tone: "muted", text: "Unknown for qa: no sign-in" },
      { tone: "muted", text: "Unknown for eu: late" },
    ]);
  });
  it("is hidden without a commit, without environments or for a bad shape; a bad item is skipped", () => {
    for (const v of [undefined, {}, { commit: null, environments: [item("a", true)] }, { commit: "a", environments: [] }, { commit: "a", environments: [{ name: 1, deployed: true, reason: "" }] }]) {
      expect(mod.deployedModel(v).show).toBe(false);
    }
    expect(mod.deployedModel({ commit: "a", environments: [item("a", true), item("b", "yes")] }).lines).toHaveLength(1);
  });
});

describe("the preview of a run (#1791)", () => {
  const base = { environment: "preview", branch: "feature/1", startedAt: "2030-01-01T00:00:00.000Z", runId: "r1" };
  it("links only a ready preview with an https:// address; a queued one says it starts; a failed one gives its reason", () => {
    expect(mod.previewLine({ ...base, state: "ready", url: "https://pr-1.example.invalid" })).toEqual({ tone: "ok", text: "Preview ready", url: "https://pr-1.example.invalid" });
    expect(mod.previewLine({ ...base, state: "queued" })).toEqual({ tone: "sem-neutral", text: "Preview starting" });
    expect(mod.previewLine({ ...base, state: "slow", reason: "too slow" })).toEqual({ tone: "muted", text: "Preview not ready: too slow" });
    expect(mod.previewLine({ ...base, state: "ready", url: "http://pr-1.example.invalid" })?.url).toBeUndefined();
    expect(mod.previewLine({ ...base, state: "ready", url: "javascript:alert(1)" })).not.toHaveProperty("url");
    expect(mod.previewLine(undefined)).toBeNull();
    expect(mod.previewLine({ state: 3 })).toBeNull();
  });
  it("puts the check line after the deployed line, and after the preview line; a not-deployed environment gets none (#1934)", () => {
    const check = { state: "failed", failing: "/health", paths: [], skipped: 0 };
    const view = {
      commit: "a".repeat(40),
      environments: [{ name: "staging", deployed: true, reason: "r", check }, { name: "prod", deployed: false, reason: "r", check }],
      preview: { ...base, state: "queued" },
      previewCheck: { state: "passed", paths: [], skipped: 0 },
    };
    const m = mod.deployedModel(view);
    expect(m.lines.map((l: { text: string }) => l.text)).toEqual([
      "Deployed to staging", "Checks failed on staging: /health", "Not deployed yet: prod", "Preview starting", "Checks passed on the preview",
    ]);
    expect(m.lines[1].tone).toBe("fail");
    expect(m.proofs.map((p: { where: string }) => p.where)).toEqual(["staging", "the preview"]);
  });
  it("shows the section for a run with no commit and no environments when it has a preview", () => {
    const m = mod.deployedModel({ commit: null, environments: [], preview: { ...base, state: "queued" } });
    expect(m.show).toBe(true);
    expect(m.lines).toEqual([{ tone: "sem-neutral", text: "Preview starting" }]);
    expect(mod.deployedModel({ commit: null, environments: [] }).show).toBe(false);
  });
});

describe("deployedSection", () => {
  const built = async (load: () => Promise<unknown>) => {
    const section = mod.deployedSection({ load });
    const node = section.build();
    await flush();
    return { section, node };
  };
  it("shows a hotfix run as deployed to prod, with the title", async () => {
    const { node } = await built(async () => ({ commit: "a".repeat(40), environments: [{ name: "prod", deployed: true, reason: "r" }] }));
    expect(node.hidden).toBe(false);
    expect(node.all("h3")[0].textContent).toBe("Environments");
    expect(node.textContent).toContain("Deployed to prod");
  });
  it("shows Unknown for an environment it could not tell", async () => {
    const { node } = await built(async () => ({ commit: "a".repeat(40), environments: [{ name: "qa", deployed: null, reason: "the check failed" }] }));
    expect(node.textContent).toContain("Unknown for qa: the check failed");
  });
  it("shows the check line and its Proof list, with a link only for a github.com artifact (#1934)", async () => {
    const check = {
      state: "failed", failing: "/health", checkedAt: "2030-01-01T00:00:00.000Z", skipped: 0,
      paths: [{ path: "/health", url: "https://app.example.invalid/health", status: 503, ms: 12 }],
      workflow: { file: "smoke.yml", state: "failed", artifacts: [{ id: 1, name: "report", bytes: 4, url: "https://github.com/acme/app/actions/runs/1/artifacts/1" }, { id: 2, name: "other", bytes: 4, url: "https://evil.example.invalid/" }] },
    };
    const { node } = await built(async () => ({ commit: "a".repeat(40), environments: [{ name: "staging", deployed: true, reason: "r", check }] }));
    expect(node.textContent).toContain("Deployed to staging");
    expect(node.textContent).toContain("Checks failed on staging: /health");
    expect(node.textContent).toContain("https://app.example.invalid/health — 503 · 12 ms");
    expect(node.textContent).toContain("Smoke workflow smoke.yml: failed");
    expect(node.all("a").map((a: any) => a.getAttribute("href"))).toEqual(["https://github.com/acme/app/actions/runs/1/artifacts/1"]);
  });
  it("shows the error with a Retry on a load error, and Retry loads again", async () => {
    let fail = true;
    const load = vi.fn(async () => {
      if (fail) throw new Error("GitHub is down");
      return { commit: "a".repeat(40), environments: [{ name: "prod", deployed: true, reason: "r" }] };
    });
    const { node } = await built(load);
    expect(node.hidden).toBe(false);
    expect(node.textContent).toContain("Could not load the environments.");
    const retry = node.all("button").find((b: any) => b.textContent === "Retry");
    expect(retry).toBeDefined();
    fail = false;
    retry.click();
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(node.hidden).toBe(false);
    expect(node.textContent).toContain("Deployed to prod");
    expect(node.textContent).not.toContain("Could not load the environments.");
  });
  it("stays hidden for a run without a commit", async () => {
    expect((await built(async () => ({ commit: null, environments: [{ name: "a", deployed: null, reason: "r" }] }))).node.hidden).toBe(true);
  });
  describe("refresh of an open page", () => {
    const view = (deployed: boolean, readAt: string) => ({ commit: "a".repeat(40), readAt, environments: [{ name: "prod", deployed, reason: "r" }] });
    const REFRESH = 1000;
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

    it("shows a rollback after the run finished, and when the answer was read", async () => {
      const answers = [view(true, "2026-01-01T10:00:00Z"), view(false, "2026-01-01T10:05:00Z")];
      const load = vi.fn(async () => answers[Math.min(load.mock.calls.length - 1, 1)]);
      const section = mod.deployedSection({ load, refreshMs: REFRESH });
      const node = section.build();
      await vi.advanceTimersByTimeAsync(0);
      expect(node.textContent).toContain("Deployed to prod");
      expect(node.textContent).toContain("Read from GitHub");
      await vi.advanceTimersByTimeAsync(REFRESH);
      expect(load).toHaveBeenCalledTimes(2);
      expect(node.textContent).toContain("Not deployed yet: prod");
      expect(node.textContent).not.toContain("Deployed to prod");
    });
    it("does not read while the tab is hidden, and stops when the section left the page", async () => {
      const load = vi.fn(async () => view(true, "2026-01-01T10:00:00Z"));
      const node = mod.deployedSection({ load, refreshMs: REFRESH }).build();
      await vi.advanceTimersByTimeAsync(0);
      vi.stubGlobal("document", { ...document, visibilityState: "hidden" });
      await vi.advanceTimersByTimeAsync(REFRESH * 3);
      expect(load).toHaveBeenCalledTimes(1);
      vi.stubGlobal("document", { ...document, visibilityState: "visible" });
      await vi.advanceTimersByTimeAsync(REFRESH);
      expect(load).toHaveBeenCalledTimes(2);
      node.isConnected = false;
      await vi.advanceTimersByTimeAsync(REFRESH * 3);
      expect(load).toHaveBeenCalledTimes(2);
    });
  });
  it("reloads when the run finishes, and not on other updates", async () => {
    const load = vi.fn(async () => ({ commit: null, environments: [] }));
    const { section } = await built(load);
    section.update({ status: "running" }, { status: "running" });
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    section.update({ finishedAt: "t" }, {});
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("evidencePanel: deployed", () => {
  it("places the section after the tests and gives it every update", () => {
    const testsNode = el();
    const deployedNode = el("section");
    const tests = { build: () => testsNode, update: vi.fn() };
    const deployed = { build: () => deployedNode, update: vi.fn() };
    const p = mod.evidencePanel({ tests, deployed });
    const kids = p.build().children;
    expect(kids.indexOf(deployedNode)).toBe(kids.indexOf(testsNode) + 1);
    const s = { history: [] };
    p.update(s);
    expect(deployed.update).toHaveBeenCalledWith(s, undefined);
  });
});

describe("progressPanel: request", () => {
  it("places the request box after the criteria and gives it every summary", () => {
    const request = { el: el(), update: vi.fn() };
    const p = mod.progressPanel({ request });
    const node = p.build();
    expect(node.children).toContain(request.el);
    const s = { task: "t", planPoints: [] };
    p.update(s);
    expect(request.update).toHaveBeenCalledWith(s);
  });
});

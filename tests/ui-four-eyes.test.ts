import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { nextStep } from "../src/next-step.js";
import { OWN_CHANGE } from "../src/server/four-eyes.js";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
// The four-eyes rule (#1703) in the pages: the server sends `approveRefused`, the pages hide or grey out Approve and say why.

let restore: () => void;
let rh: any;
let runs: any;
let turnAct: any;
let model: any;
let view: any;
beforeAll(async () => {
  restore = installFakeDom();
  rh = await import("../ui/run-header.js" as string);
  runs = await import("../ui/runs.js" as string);
  turnAct = await import("../ui/turn-act.js" as string);
  model = await import("../ui/simple-model.js" as string);
  view = await import("../ui/simple.js" as string);
});
afterAll(() => restore());

const walk = (el: FakeElement): FakeElement[] => el.children.flatMap((c) => (c instanceof FakeElement ? [c, ...walk(c)] : []));
const buttons = (el: FakeElement) => el.all("button");
const labels = (el: FakeElement) => buttons(el).map((b) => b.textContent);
const parts = (el: FakeElement, name: string) => [el, ...walk(el)].filter((e) => e.attrs["data-part"] === name);
const waiting = (over: Record<string, unknown> = {}) => ({
  runId: "r1", flow: "walk", status: "waiting", task: "Do the thing", startedAt: "2026-01-01T11:00:00Z",
  vars: { github_repo: "o/r", issue: 7 }, state: { next: "b" }, history: [], next: nextStep("approval", { repo: "o/r", runId: "r1" }), ...over,
});
const approve = (el: FakeElement) => el.all("button").find((b) => b.attrs["data-focus"] === "act-approve");

describe("the run header", () => {
  it("user: Approve is greyed out with the reason as its title and a line below, and is not the main button", () => {
    const head = rh.createRunHeader({ admin: false, onAction: vi.fn() });
    head.update(waiting({ approveRefused: OWN_CHANGE }), {});
    const b = approve(head.el)!;
    expect(b.attrs.disabled).toBeDefined();
    expect(b.attrs.title).toBe(OWN_CHANGE);
    expect(b.attrs.class ?? "").not.toContain("primary");
    expect(parts(head.el, "approve-refused").map((e) => e.textContent)).toEqual([OWN_CHANGE]);
  });

  it("user: without the field Approve is enabled and the main button", () => {
    const head = rh.createRunHeader({ admin: false, onAction: vi.fn() });
    head.update(waiting(), {});
    const b = approve(head.el)!;
    expect(b.attrs.disabled).toBeUndefined();
    expect(b.attrs.class).toContain("primary");
    expect(parts(head.el, "approve-refused")).toHaveLength(0);
  });

  it("admin: the Approve of the run page is greyed out with the title; Reject stays", () => {
    const head = rh.createRunHeader({ admin: true, actions: runs.actions });
    head.update(waiting({ approveRefused: OWN_CHANGE }), {});
    const b = approve(head.el)!;
    expect(b.attrs.disabled).toBeDefined();
    expect(b.attrs.title).toBe(OWN_CHANGE);
    expect(labels(head.el)).toContain("✘ Reject");
  });

  it("an update that drops the reason enables Approve again", () => {
    const head = rh.createRunHeader({ admin: false, onAction: vi.fn() });
    head.update(waiting({ approveRefused: OWN_CHANGE }), {});
    head.update(waiting(), {});
    expect(approve(head.el)!.attrs.disabled).toBeUndefined();
    expect(parts(head.el, "approve-refused")).toHaveLength(0);
  });
});

describe("Your turn", () => {
  const it0 = { key: "k1", repo: "o/a", acts: ["approve", "reject"] };

  it("the proposal panel has no Approve, shows the reason and keeps Reject", () => {
    const panel = turnAct.proposalPanel(it0, { stamp: "s", digest: "d", proposal: { text: "the plan" }, approveRefused: OWN_CHANGE }, { onAct: vi.fn(), close: vi.fn() });
    expect(labels(panel)).toEqual(["Reject", "Cancel"]);
    expect(parts(panel, "approve-refused").map((e) => e.textContent)).toEqual([OWN_CHANGE]);
    const plain = turnAct.proposalPanel(it0, { stamp: "s", digest: "d", proposal: { text: "the plan" } }, { onAct: vi.fn(), close: vi.fn() });
    expect(labels(plain)).toEqual(["Approve", "Reject", "Cancel"]);
  });

  it("the repository change has no Run it… but shows the reason", () => {
    const change = { repo: "o/a", branch: "develop", commands: ["git rm x"], mine: true };
    const refused = turnAct.changeSection(it0, { stamp: "s", digest: "d", change, approveRefused: OWN_CHANGE }, vi.fn());
    expect(labels(refused)).toEqual([]);
    expect(parts(refused, "approve-refused")[0]!.textContent).toContain(OWN_CHANGE);
    const plain = turnAct.changeSection(it0, { stamp: "s", digest: "d", change }, vi.fn());
    expect(labels(plain)).toEqual(["Run it…"]);
  });
});

describe("the Simple view", () => {
  it("the model copies the reason onto the card", () => {
    const run = { ...waiting({ approveRefused: OWN_CHANGE }), next: nextStep("approve_plan", { runId: "r1", repo: "o/a", title: "T" } as any) };
    expect(model.cardOf({ run, job: null }).approveRefused).toBe(OWN_CHANGE);
    expect(model.cardOf({ run: { ...run, approveRefused: undefined }, job: null }).approveRefused).toBeUndefined();
  });

  it("the check card has no yes button but shows the reason (from the detail or from the card)", async () => {
    const repo = { id: "r1", url: "https://github.com/o/app", github: "o/app" };
    const draw = (id: string, detail: any, extra: Record<string, unknown>) => {
      const run = { ...waiting({ runId: id, vars: { github_repo: "o/app", issue: "12" }, ...extra }), next: nextStep("approve_plan", { runId: id, repo: "o/app", title: "T" } as any) };
      const m = model.projectModel(repo, [repo], [run], []);
      const answer = { detail: vi.fn(async () => detail), act: vi.fn(), done: vi.fn() };
      const turns = [{ key: `m-${id}`, kind: "approve_plan", runId: id, acts: ["approve", "reject"] }];
      const root = new FakeElement("div");
      root.append(...view.projectView(m, { turns, answer }));
      return root;
    };
    const yes = (r: FakeElement) => r.all("button").some((b) => (b.attrs["data-focus"] ?? "").startsWith("simple-check-yes-"));
    const base = { stamp: "s", digest: "d", acts: ["approve", "reject"], kind: "approve_plan", text: "", proposal: { text: "plan" } };
    // the card paints itself once its detail has loaded: wait for that paint, not for a fixed time
    const fromDetail = draw("fe1", { ...base, approveRefused: OWN_CHANGE }, {});
    await vi.waitFor(() => expect(parts(fromDetail, "approve-refused").map((e) => e.textContent)).toEqual([OWN_CHANGE]));
    expect(yes(fromDetail)).toBe(false);
    const fromCard = draw("fe2", base, { approveRefused: OWN_CHANGE });
    await vi.waitFor(() => expect(parts(fromCard, "approve-refused")).toHaveLength(1));
    expect(yes(fromCard)).toBe(false);
    const plain = draw("fe3", base, {});
    await vi.waitFor(() => expect(yes(plain)).toBe(true));
    expect(parts(plain, "approve-refused")).toHaveLength(0);
  });

  it("the final approval has no yes button but shows the reason; with no reason it has the button", () => {
    const message = "Make this version final?\nThese finished changes go to main:\n- #1 Build me";
    const mk = (id: string, extra: Record<string, unknown>) => {
      const run = { ...waiting({ runId: id, ...extra }), next: nextStep("approval", { runId: id, repo: "o/a", title: "Final" } as any, { message, final: true }), waiting: { message } };
      const card = model.cardOf({ run, job: null });
      const root = new FakeElement("div");
      root.append(...view.projectView({ id: "p", name: "p", todo: [card], groups: { planned: [], building: [], check: [card], done: [] }, state: "", repo: { id: "r", url: "https://github.com/o/a" } }, { turns: [], answer: undefined, onDecide: vi.fn() }));
      return root;
    };
    const refused = mk("f1", { approveRefused: OWN_CHANGE });
    expect(parts(refused, "approve-refused").map((e) => e.textContent)).toEqual([OWN_CHANGE]);
    expect(refused.all("button").some((b) => (b.attrs["data-focus"] ?? "").startsWith("simple-todo-"))).toBe(false);
    const plain = mk("f2", {});
    expect(plain.all("button").some((b) => (b.attrs["data-focus"] ?? "").startsWith("simple-todo-"))).toBe(true);
  });
});

describe("Settings wiring", () => {
  it("the Approvals card is saved and restored in every place the Controller card is", () => {
    const src = readFileSync("ui/admin.js", "utf8");
    const count = (needle: string) => src.split(needle).length - 1;
    expect(count("approvalsCard.inputs()")).toBe(1);
    expect(count("approvalsCard.check()")).toBe(1);
    expect(count("approvals: approvalsCard.values()")).toBe(1);
    expect(count("approvalsCard.restore()")).toBe(2);
    expect(count("approvalsCard.card")).toBe(2);
  });
});

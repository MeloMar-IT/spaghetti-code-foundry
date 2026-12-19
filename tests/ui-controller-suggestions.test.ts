import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
// The suggestion cards of a watcher page. The API is a fake; work is awaited through `settled()`.
let restore: () => void;
let mod: any;
beforeAll(async () => {
  restore = installFakeDom();
  mod = await import("../ui/controller-suggestions.js" as string);
});
afterAll(() => restore());

const button = (el: FakeElement, text: string) => el.all("button").find((b) => b.textContent === text);
const toastText = () => (document as any).getElementById("toast").textContent as string;
const SHOWN = "c".repeat(64);
const suggestion = (over: object = {}) => ({
  id: "s1", at: "2026-01-01T00:00:00.000Z", repoId: "r1", watcherId: "w1", path: "every", value: '"30m"',
  reason: "runs are late", effect: "checks every 30 minutes instead", lines: ['every: "1h" -> "30m"'], why: "needs an admin", ...over,
});

let calls: { list: unknown[]; preview: unknown[]; approve: unknown[]; dismiss: unknown[] };
let list: any[];
let listError: Error | undefined;
let previewError: Error | undefined;
let approved: number;
let approveWarning: string | undefined;
let answers: boolean[];
let ui: { settled: () => Promise<void> };
const a = () => ({
  controllerSuggestions: async (...args: unknown[]) => {
    calls.list.push(args);
    if (listError) throw listError;
    return list;
  },
  previewControllerSuggestion: async (...args: unknown[]) => {
    calls.preview.push(args);
    if (previewError) throw previewError;
    return { shown: SHOWN, changed: ["every"], lines: ['every: "1h" -> "30m"'], problems: [] };
  },
  approveControllerSuggestion: async (...args: unknown[]) => {
    calls.approve.push(args);
    return { outcome: { status: "applied", lines: [], ...(approveWarning ? { warning: approveWarning } : {}) }, watcher: null };
  },
  dismissControllerSuggestion: async (...args: unknown[]) => {
    calls.dismiss.push(args);
    return { ok: true };
  },
});
const ask = async () => answers.shift() ?? false;
const draw = async () => {
  const box = new FakeElement("div");
  ui = mod.renderSuggestions(box, { a: a(), repoId: "r1", watcher: { id: "w1" }, onApproved: () => void approved++, ask });
  await ui.settled();
  return box;
};

beforeEach(() => {
  calls = { list: [], preview: [], approve: [], dismiss: [] };
  list = [suggestion()];
  listError = undefined;
  previewError = undefined;
  approved = 0;
  approveWarning = undefined;
  answers = [];
  (document as any).getElementById("toast").textContent = "";
});

describe("suggestions card", () => {
  it("shows nothing when there is no suggestion", async () => {
    list = [];
    const box = await draw();
    expect(box.textContent).not.toContain("Suggestions");
    expect(calls.list).toEqual([[{ repo: "r1", watcher: "w1" }]]);
  });

  it("asks for all watchers (up to 100) without a watcher and links each card to its watcher", async () => {
    const box = new FakeElement("div");
    const all = mod.renderSuggestions(box, { a: a(), ask });
    await all.settled();
    expect(calls.list).toEqual([[{ repo: undefined, limit: 100 }]]);
    expect(box.all("a").some((l) => l.attrs.href === "#/watchers/w1")).toBe(true);
  });

  it("draws no buttons in read-only view", async () => {
    const box = new FakeElement("div");
    await mod.renderSuggestions(box, { a: a(), readOnly: true, ask }).settled();
    expect(box.textContent).toContain("Why: runs are late");
    expect(button(box, "Approve")).toBeUndefined();
    expect(button(box, "Dismiss")).toBeUndefined();
  });

  it("shows the empty text when it is given, and nothing otherwise", async () => {
    list = [];
    const box = new FakeElement("div");
    await mod.renderSuggestions(box, { a: a(), empty: "None wait.", ask }).settled();
    expect(box.textContent).toContain("None wait.");
    const plain = new FakeElement("div");
    await mod.renderSuggestions(plain, { a: a(), ask }).settled();
    expect(plain.textContent).toBe("");
  });

  it("shows the setting, the reason, the expected effect, the change and both buttons", async () => {
    const box = await draw();
    expect(box.textContent).toContain("Suggestions");
    expect(box.textContent).toContain("every");
    expect(box.textContent).toContain("Why: runs are late");
    expect(box.textContent).toContain("Expected effect: checks every 30 minutes instead");
    expect(box.textContent).toContain('every: "1h" -> "30m"');
    expect(button(box, "Approve")).toBeDefined();
    expect(button(box, "Dismiss")).toBeDefined();
  });

  it("saves nothing when the preview is cancelled", async () => {
    const box = await draw();
    answers = [false];
    button(box, "Approve")!.click();
    await ui.settled();
    expect(calls.preview).toEqual([["s1"]]);
    expect(calls.approve).toEqual([]);
    expect(approved).toBe(0);
  });

  it("approves with the shown of the preview after the confirmation", async () => {
    const box = await draw();
    answers = [true];
    button(box, "Approve")!.click();
    await ui.settled();
    expect(calls.approve).toEqual([["s1", SHOWN]]);
    expect(approved).toBe(1);
    expect(toastText()).toContain("Approved and saved");
  });

  it("approves, then loads the list again so the approved card goes away", async () => {
    const box = await draw();
    answers = [true];
    list = [];
    button(box, "Approve")!.click();
    await ui.settled();
    expect(calls.list).toHaveLength(2);
    expect(button(box, "Approve")).toBeUndefined();
    expect(approved).toBe(1);
    expect(toastText()).toContain("Approved and saved");
  });

  it("after an approval, a failed list reload shows the error state, not the approved card", async () => {
    const box = await draw();
    answers = [true];
    listError = new Error("down");
    button(box, "Approve")!.click();
    await ui.settled();
    expect(box.textContent).toContain("Could not load the suggestions.");
    expect(button(box, "Retry")).toBeDefined();
    expect(button(box, "Approve")).toBeUndefined();
    expect(approved).toBe(1);
  });

  it("shows the warning of an approval that was saved with one", async () => {
    const box = await draw();
    approveWarning = "the change is saved, but its audit lines could not be written";
    answers = [true];
    button(box, "Approve")!.click();
    await ui.settled();
    expect(toastText()).toContain("Approved and saved, with a warning");
    expect(toastText()).toContain("audit lines could not be written");
    expect(approved).toBe(1);
  });

  it("shows an error and does not approve when the preview fails", async () => {
    const box = await draw();
    previewError = new Error("the change is refused");
    answers = [true];
    button(box, "Approve")!.click();
    await ui.settled();
    expect(toastText()).toContain("the change is refused");
    expect(calls.approve).toEqual([]);
  });

  it("dismisses after the confirmation and loads the list again", async () => {
    const box = await draw();
    answers = [true];
    button(box, "Dismiss")!.click();
    await ui.settled();
    expect(calls.dismiss).toEqual([["s1", ""]]);
    expect(calls.list).toHaveLength(2);
  });

  it("does not dismiss when the person says no", async () => {
    const box = await draw();
    answers = [false];
    button(box, "Dismiss")!.click();
    await ui.settled();
    expect(calls.dismiss).toEqual([]);
  });

  it("shows an error state with Retry when the list cannot be loaded", async () => {
    listError = new Error("down");
    const box = await draw();
    expect(box.textContent).toContain("Suggestions");
    listError = undefined;
    button(box, "Retry")!.click();
    await ui.settled();
    expect(calls.list).toHaveLength(2);
    expect(box.textContent).toContain("Expected effect");
  });
});

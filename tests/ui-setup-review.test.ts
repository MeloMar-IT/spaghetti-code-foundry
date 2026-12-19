import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
// "Check my setup": the list of findings and the fix through the preview. The API is a fake; work is awaited through `settled()`.
let restore: () => void;
let mod: any;
beforeAll(async () => {
  restore = installFakeDom();
  mod = await import("../ui/setup-review.js" as string);
});
afterAll(() => restore());

const root = () => (document as any).getElementById("modal-root") as FakeElement;
const button = (el: FakeElement, text: string) => el.all("button").find((b) => b.textContent === text);
const toastText = () => (document as any).getElementById("toast").textContent as string;

const PATCH = { vars: { test_cmd: "npx vitest --watch", quick_test_cmd: "off", test_lanes: "no" } };
const finding = (over: object = {}) => ({ path: "vars.test_cmd", level: "wrong", message: "the Foundry cannot read this command", by: "rules", fix: { patch: PATCH, text: "Set quick_test_cmd to off" }, ...over });
const preview = (over: object = {}) => ({ ok: true, shown: "a".repeat(64), diff: [{ path: "vars", old: '"x"', new: '"y"' }], problems: [], ...over });

let calls: { review: unknown[]; preview: unknown[]; save: unknown[] };
let review: any;
let previewAnswer: any;
let reviewError: Error | undefined;
let fixed: number;
let saveError: Error | undefined;
let ui: { settled: () => Promise<void> };
const a = () => ({
  reviewRepoWatcher: async (...args: unknown[]) => {
    calls.review.push(args);
    if (reviewError) throw reviewError;
    return review;
  },
  previewRepoWatcherChange: async (...args: unknown[]) => {
    calls.preview.push(args);
    return previewAnswer;
  },
  saveRepoWatcher: async (...args: unknown[]) => {
    calls.save.push(args);
    if (saveError) throw saveError;
    return {};
  },
});
const draw = () => {
  const box = new FakeElement("div");
  ui = mod.renderSetupReview(box, { a: a(), repoId: "r1", watcher: { id: "w1" }, onFixed: () => void fixed++ });
  return box;
};
// the dialog opens after the preview call answered: let the microtasks run (no timer)
const dialog = async () => {
  for (let i = 0; i < 20 && !button(root(), "Cancel"); i++) await Promise.resolve();
};
const check = async (box: FakeElement) => {
  button(box, "Check my setup")!.click();
  await ui.settled();
};

beforeEach(() => {
  calls = { review: [], preview: [], save: [] };
  review = { findings: [finding()], by: "rules", costUsd: 0 };
  previewAnswer = preview();
  reviewError = undefined;
  saveError = undefined;
  fixed = 0;
  root().replaceChildren();
  (document as any).getElementById("toast").textContent = "";
});

describe("Check my setup", () => {
  it("lists the findings, with Preview fix only where there is a fix", async () => {
    review = { findings: [finding(), finding({ path: "every", level: "risky", message: "very short", by: "ai", fix: undefined })], by: "ai", costUsd: 0.02 };
    const box = draw();
    await check(box);
    expect(calls.review).toEqual([["r1", "w1"]]);
    expect(box.textContent).toContain("Wrong");
    expect(box.textContent).toContain("Risky");
    expect(box.textContent).toContain("the Foundry cannot read this command");
    expect(box.all("button").filter((b) => b.textContent === "Preview fix")).toHaveLength(1);
    expect(button(box, "Check my setup")!.disabled).toBe(false);
  });

  it("says so when nothing is found, and when only the rules ran", async () => {
    review = { findings: [], by: "rules", fallback: "ai-failed", costUsd: 0 };
    const box = draw();
    await check(box);
    expect(box.textContent).toContain("No wrong or risky values found.");
    expect(box.textContent).toContain("Only the rules were checked: the AI review did not run.");
  });

  it("previews the fix, and saves it with the preview's shown value and the default reason", async () => {
    const box = draw();
    await check(box);
    button(box, "Preview fix")!.click();
    await dialog();
    button(root(), "Apply fix")!.click();
    await ui.settled();
    expect(calls.preview).toEqual([["r1", "w1", PATCH]]);
    expect(calls.save).toEqual([["r1", "w1", PATCH, "a".repeat(64), "Fix from Check my setup"]]);
    expect(fixed).toBe(1);
    expect(toastText()).toBe("Fix saved");
  });

  it("passes a reason that was typed", async () => {
    const box = draw();
    await check(box);
    button(box, "Preview fix")!.click();
    await dialog();
    root().all("input")[0]!.value = "quick tests broke";
    button(root(), "Apply fix")!.click();
    await ui.settled();
    expect((calls.save[0] as unknown[])[4]).toBe("quick tests broke");
  });

  it.each([
    ["a late save, which may have been written, reloads", { late: true }, 1],
    ["a refused save does not reload", { status: 400 }, 0],
  ])("%s", async (_name, props, reloads) => {
    saveError = Object.assign(new Error("save failed"), props);
    const box = draw();
    await check(box);
    button(box, "Preview fix")!.click();
    await dialog();
    button(root(), "Apply fix")!.click();
    await ui.settled();
    expect(fixed).toBe(reloads);
    expect(toastText()).toBe("save failed");
  });

  it("saves nothing when the person cancels", async () => {
    const box = draw();
    await check(box);
    button(box, "Preview fix")!.click();
    await dialog();
    button(root(), "Cancel")!.click();
    await ui.settled();
    expect(calls.save).toEqual([]);
    expect(fixed).toBe(0);
  });

  it("saves nothing when the preview is not ok, and shows the problem", async () => {
    previewAnswer = preview({ ok: false, problems: [{ path: "vars.test_cmd", message: "not allowed" }] });
    const box = draw();
    await check(box);
    button(box, "Preview fix")!.click();
    await ui.settled();
    expect(calls.save).toEqual([]);
    expect(toastText()).toContain("not allowed");
  });

  it("shows the error of a review that failed, and enables the button again", async () => {
    reviewError = new Error("down");
    const box = draw();
    await check(box);
    expect(toastText()).toBe("down");
    expect(button(box, "Check my setup")!.disabled).toBe(false);
  });
});

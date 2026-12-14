import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let mn: any;
beforeAll(async () => {
  restore = installFakeDom();
  mn = await import("../ui/mail-notify.js" as string);
});
afterAll(() => restore());
beforeEach(() => {
  vi.useFakeTimers();
  (document as any).visibilityState = "visible";
  (document as any).getElementById("modal-root").replaceChildren();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const flush = () => vi.advanceTimersByTimeAsync(0);
const state = (over: any = {}) => ({ available: true, needs: false, done: false, ...over });
const modalRoot = () => (document as any).getElementById("modal-root") as FakeElement;
const labelOf = (box: FakeElement) => box.parent?.textContent ?? "";

function fakeApi(start: any = state()) {
  const a: any = {
    current: start,
    failPut: null as Error | null,
    puts: [] as any[],
    mailNotify: vi.fn(async () => a.current),
    setMailNotify: vi.fn(async (change: any) => {
      a.puts.push(change);
      if (a.failPut) throw a.failPut;
      a.current = { ...a.current, ...change };
      return a.current;
    }),
  };
  return a;
}
const menu = () => {
  const box = new FakeElement("span");
  const out = new FakeElement("button");
  out.textContent = "Sign out";
  box.append(out);
  return box;
};
const shown = (box: FakeElement) => box.all("button").some((b) => b.textContent === "E-mail notifications");

describe("the E-mail notifications button", () => {
  it("is shown only when e-mail is available, in both directions, without a reload", async () => {
    const a = fakeApi(state({ available: false }));
    const box = menu();
    const stop = mn.mountMailNotify(box, { a });
    await flush();
    expect(shown(box)).toBe(false);
    a.current = state();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(shown(box)).toBe(true);
    expect(box.all("button")[0]!.textContent).toBe("E-mail notifications"); // before "Sign out"
    a.current = state({ available: false });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(shown(box)).toBe(false);
    stop();
  });

  it("removes its timer and button with the disposer, and ignores a late answer", async () => {
    const a = fakeApi();
    let answer: (v: any) => void = () => {};
    a.mailNotify = vi.fn(() => new Promise((r) => (answer = r)));
    const box = menu();
    const stop = mn.mountMailNotify(box, { a });
    stop();
    answer(state());
    await flush();
    expect(shown(box)).toBe(false);
    const calls = a.mailNotify.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(a.mailNotify.mock.calls.length).toBe(calls);
  });
});

describe("the E-mail notifications dialog", () => {
  it("has a label on each switch and no autofocus", async () => {
    void mn.mailNotifyDialog(fakeApi());
    await flush();
    const boxes = modalRoot().all("input");
    expect(boxes).toHaveLength(2);
    expect(labelOf(boxes[0]!)).toContain("needs me");
    expect(labelOf(boxes[1]!)).toContain("finishes");
    for (const b of boxes) expect(b.attrs.autofocus).toBeUndefined();
  });

  it("sends the change, and puts the box back with the error when the change fails", async () => {
    const a = fakeApi();
    void mn.mailNotifyDialog(a);
    await flush();
    const needs = modalRoot().all("input")[0]!;
    needs.checked = true;
    needs.fire("change");
    await flush();
    expect(a.puts).toEqual([{ needs: true }]);
    expect(needs.checked).toBe(true);
    a.failPut = new Error("not saved: nope");
    needs.checked = false;
    needs.fire("change");
    await flush();
    expect(needs.checked).toBe(true);
    expect(modalRoot().textContent).toContain("not saved: nope");
  });

  it("says that e-mail is not set up and disables the switches when it is gone", async () => {
    void mn.mailNotifyDialog(fakeApi(state({ available: false })));
    await flush();
    expect(modalRoot().textContent).toContain("E-mail is not set up");
    expect(modalRoot().all("input").every((b) => b.disabled)).toBe(true);
  });
});

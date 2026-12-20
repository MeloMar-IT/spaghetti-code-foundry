import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
// "Recent changes" of watchers: the list, the Undo dialog, and what happens after a failed or late undo. The API is a fake.
// Work is awaited through the component's own `settled()` handle, never through a timer.
let restore: () => void;
let mod: any;
beforeAll(async () => {
  restore = installFakeDom();
  mod = await import("../ui/setting-backups.js" as string);
});
afterAll(() => restore());

const change = (over: object = {}) => ({
  id: "b1", at: "2026-12-01T10:00:00.000Z", by: { id: "u1", name: "Ann" }, actor: "person", reason: "testing", action: "change", repoId: "r1", watcherId: "w1",
  changes: [{ path: "every", old: '"5m"', new: '"10m"' }, { path: "task" }], canUndo: true, ...over,
});
const root = () => (document as any).getElementById("modal-root") as FakeElement;
const button = (el: FakeElement, text: string) => el.all("button").find((b) => b.textContent === text);
const toastText = () => (document as any).getElementById("toast").textContent as string;

let lists: any[][];
let calls: { list: unknown[]; undo: [string, string][] };
let undoError: (Error & { status?: number }) | undefined;
let listError: Error | undefined;
let ui: { settled: () => Promise<void> };
const settled = () => ui.settled();
const api = () => ({
  settingBackups: async (q: unknown) => {
    calls.list.push(q);
    if (listError) throw listError;
    return lists.shift() ?? [];
  },
  undoSettingBackup: async (id: string, reason: string) => {
    calls.undo.push([id, reason]);
    if (undoError) throw undoError;
    return {};
  },
});

beforeEach(() => {
  lists = [];
  calls = { list: [], undo: [] };
  undoError = undefined;
  listError = undefined;
  root().replaceChildren();
  (document as any).getElementById("toast").textContent = "";
});

const draw = async (opts: object = {}) => {
  const box = new FakeElement("div");
  ui = await mod.renderRecentChanges(box, { a: api(), ...opts });
  return box;
};

describe("Recent changes", () => {
  it("shows who, when, why and what changed, with Undo only where it can be undone", async () => {
    lists = [[change(), change({ id: "b2", action: "add", canUndo: false, cannotUndo: "the watcher changed after this change; undo the newer change first", reason: undefined })]];
    const box = await draw({ watcher: "w1" });
    expect(box.textContent).toContain("Recent changes");
    expect(box.textContent).toContain("Ann");
    expect(box.textContent).toContain("testing");
    expect(box.textContent).toContain("every: \"5m\" → \"10m\"");
    expect(box.textContent).toContain("task: changed");
    expect(box.textContent).toContain("the watcher changed after this change");
    expect(box.all("button").filter((b) => b.textContent === "Undo")).toHaveLength(1);
    expect(calls.list).toEqual([{ watcher: "w1", repo: undefined, limit: 20 }]);
  });

  it("says so when nothing is kept, and shows no Undo button on a read-only screen", async () => {
    expect((await draw()).textContent).toContain("No changes kept yet.");
    lists = [[change()]];
    expect(button(await draw({ readOnly: true }), "Undo")).toBeUndefined();
  });

  it("asks first, with a labelled Why field, and undoes with the typed reason", async () => {
    lists = [[change()]];
    let undone = 0;
    const box = await draw({ onUndone: () => void undone++ });
    button(box, "Undo")!.click(); // the dialog opens at once; the undo waits for the answer, so it is not awaited here
    expect(root().textContent).toContain("goes back to its value before this change");
    const labels = root().all("label");
    expect(labels).toHaveLength(1);
    expect(labels[0]!.textContent).toContain("Why (optional)");
    const field = labels[0]!.all("input")[0]!;
    expect(field.attrs.maxlength).toBe("200");
    field.value = "  by mistake ";
    button(root(), "Undo")!.click();
    await settled();
    expect(calls.undo).toEqual([["b1", "by mistake"]]);
    expect(undone).toBe(1);
    expect(toastText()).toBe("Undone");
  });

  it("shows the warning of an undo that could not be confirmed on disk", async () => {
    const box = new FakeElement("div");
    ui = await mod.renderConfigChanges(box, {
      a: { configBackups: async () => [change()], undoConfigBackup: async () => ({ warning: "it could not be confirmed on disk" }) },
    });
    button(box, "Undo")!.click();
    button(root(), "Undo")!.click();
    await settled();
    expect(toastText()).toBe("Undone, but it could not be confirmed on disk");
  });

  it("calls nothing when the person cancels", async () => {
    lists = [[change()]];
    const box = await draw();
    button(box, "Undo")!.click();
    button(root(), "Cancel")!.click();
    await settled();
    expect(calls.undo).toEqual([]);
    expect(calls.list).toHaveLength(1);
  });

  it("reads the list again after a refused undo, before it offers the button again", async () => {
    lists = [[change()], [change({ canUndo: false, cannotUndo: "this change was undone already" })]];
    undoError = Object.assign(new Error("this change was undone already"), { status: 409 });
    const box = await draw();
    button(box, "Undo")!.click();
    button(root(), "Undo")!.click();
    await settled();
    expect(toastText()).toBe("this change was undone already");
    expect(calls.list).toHaveLength(2);
    expect(button(box, "Undo")).toBeUndefined();
    expect(box.textContent).toContain("this change was undone already");
  });

  it("tells a late undo may have been done, and reads the list again", async () => {
    lists = [[change()], []];
    undoError = Object.assign(new Error("signal timed out"), { name: "TimeoutError" });
    const box = await draw();
    button(box, "Undo")!.click();
    button(root(), "Undo")!.click();
    await settled();
    expect(toastText()).toContain("may have been done");
    expect(calls.list).toHaveLength(2);
    expect(button(box, "Undo")).toBeUndefined();
  });

  it("shows a failed load with Retry, which loads again", async () => {
    listError = Object.assign(new Error("down"), { status: 500 });
    const box = await draw();
    expect(box.textContent).toContain("Could not load the recent changes.");
    const retry = button(box, "Retry")!;
    expect(retry).toBeDefined();
    listError = undefined;
    lists = [[change()]];
    retry.click();
    await settled();
    expect(button(box, "Undo")).toBeDefined();
  });
});

describe("Recent changes of the settings", () => {
  const entry = change({ action: "reset", watcherId: undefined, changes: [{ path: "concurrency", old: "1", new: "2" }] });
  const settingsApi = (undone: unknown[]) => ({
    configBackups: async (q: unknown) => {
      calls.list.push(q);
      return [entry, change({ id: "b2", canUndo: false, cannotUndo: "this change was undone already" })];
    },
    undoConfigBackup: async (...args: unknown[]) => void undone.push(args),
  });

  it("lists the changes and undoes one after the dialog", async () => {
    const undone: unknown[] = [];
    let after = 0;
    const box = new FakeElement("div");
    ui = await mod.renderConfigChanges(box, { a: settingsApi(undone), onUndone: () => void after++ });
    expect(box.textContent).toContain("Reset");
    expect(box.textContent).toContain("concurrency: 1 → 2");
    expect(box.all("button").filter((b) => b.textContent === "Undo")).toHaveLength(1);
    expect(calls.list).toEqual([{ limit: 20 }]);
    button(box, "Undo")!.click();
    expect(root().textContent).toContain("concurrency: 2 → 1");
    button(root(), "Undo")!.click();
    await settled();
    expect(undone).toEqual([["b1", ""]]);
    expect(after).toBe(1);
  });

  it("offers no Undo on a read-only screen", async () => {
    const box = new FakeElement("div");
    ui = await mod.renderConfigChanges(box, { a: settingsApi([]), readOnly: true });
    expect(button(box, "Undo")).toBeUndefined();
  });
});

describe("the Why field", () => {
  it("is a labelled input that reads trimmed", () => {
    const why = mod.reasonField();
    const label = why.node;
    expect(label.localName ?? label.tag).toBe("label");
    expect(label.textContent).toContain("Why (optional)");
    label.all("input")[0]!.value = "  because ";
    expect(why.value()).toBe("because");
  });
});

describe("the reason of a confirmed change", () => {
  it("is read from the dialog and sent with the save; a refused preview throws before asking", async () => {
    const preview = await import("../ui/watcher-preview.js" as string);
    const saved: unknown[][] = [];
    const a = {
      previewRepoWatcherChange: async () => ({ ok: true, action: "change", after: {}, diff: [], problems: [], shown: "s".repeat(64) }),
      saveRepoWatcher: async (...args: unknown[]) => void saved.push(args),
    };
    const typeAndConfirm = async ({ body }: { body: FakeElement }) => {
      body.all("input")[0]!.value = " paused for now ";
      return true;
    };
    expect(await preview.toggleWatcher(a, "r1", { id: "w", enabled: true }, typeAndConfirm)).toBe(true);
    expect(saved).toEqual([["r1", "w", { enabled: false }, "s".repeat(64), "paused for now"]]);
    expect(await preview.toggleWatcher(a, "r1", { id: "w", enabled: true }, async () => false)).toBe(false);
    expect(saved).toHaveLength(1);
    await expect(preview.confirmChange({ ok: false, problems: [{ path: "id", message: "taken" }] }, async () => true)).rejects.toThrow("id: taken");
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let ui: any;
beforeAll(async () => {
  restore = installFakeDom();
  ui = await import("../ui/trends.js" as string);
});
afterAll(() => restore());

const NUMS = { steps: 10, failed: 0, failedPct: 0, medianMs: 10_000 };
const trend = (step: string, over: object = {}) => ({ flow: "story", step, now: NUMS, before: NUMS, failed: "same", median: "same", ...over });
const outcome = (over: object = {}) => ({
  change: { id: "c1", at: "2026-12-01T10:00:00.000Z", repo: "o/r", watcherId: "w1", paths: ["max_per_tick"] },
  verdict: "unclear", why: "too few steps: before 0 of 10", final: false, days: 3,
  before: { failedPct: 0, medianMs: 0, slotWaitMs: 0 }, after: { failedPct: 0, medianMs: 0, slotWaitMs: 0 }, ...over,
});
const data = (over: object = {}) => ({
  days: 7, from: "", to: "", steps: [], stepsIncomplete: false, changes: [], findings: { open: 0, needsYou: 0 }, ...over,
});
const suggestion = { id: "s1", repoId: "r1", watcherId: "w1", path: "every", reason: "late", effect: "faster", lines: [], why: "needs an admin" };
const fake = (over: Record<string, unknown> = {}) => {
  const calls: unknown[] = [];
  return {
    calls,
    a: {
      controllerSuggestions: async () => [],
      monitorTrends: async (d: number) => { calls.push(d); return data({ days: d }); },
      ...over,
    },
  };
};
const draw = async (d: object, opts: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => {
  const f = fake(over);
  const main = new FakeElement("div");
  await ui.renderTrends(main, { data: d, a: f.a, ...opts });
  return { main, f };
};
const button = (el: FakeElement, text: string) => el.all("button").find((b) => b.textContent === text);
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};
const flush = () => new Promise((r) => setImmediate(r));
// The API of one approval: the suggestion is in the first list only. `secondList` holds the second answer back.
const approval = (monitorTrends: (d: number) => Promise<unknown>, secondList?: Promise<void>) => {
  let lists = 0;
  return {
    controllerSuggestions: async () => {
      lists++;
      if (lists === 1) return [suggestion];
      if (lists === 2) await secondList;
      return [];
    },
    previewControllerSuggestion: async () => ({ shown: "x", lines: [], problems: [] }),
    approveControllerSuggestion: async () => ({ outcome: { status: "applied" } }),
    monitorTrends,
  };
};
const approveOpts = { ask: async () => true };

describe("words", () => {
  it("trendWords", () => {
    expect(ui.trendWords({ failed: "worse", median: "same" })).toBe("failed share worse");
    expect(ui.trendWords({ failed: "same", median: "better" })).toBe("median better");
    expect(ui.trendWords({ failed: "worse", median: "better" })).toBe("failed share worse, median better");
    expect(ui.trendWords({ failed: "same", median: "same" })).toBe("same");
    expect(ui.trendWords({ failed: "few", median: "few" })).toBe("too few runs");
    expect(ui.trendWords({ failed: "unclear", median: "unclear" })).toBe("unclear: measures are incomplete");
  });
  it("outcomeText adds so far while the period is open", () => {
    expect(ui.outcomeText({ verdict: "better", final: true })).toBe("better");
    expect(ui.outcomeText({ verdict: "unclear", final: false })).toBe("unclear so far");
  });
});

describe("the real API call", () => {
  it("sends the trends request with a timeout signal and the period", async () => {
    const realFetch = globalThis.fetch;
    const seen: { url: string; signal: unknown }[] = [];
    (globalThis as any).fetch = async (url: string, init: { signal?: unknown }) => {
      seen.push({ url, signal: init.signal });
      return { ok: true, status: 200, statusText: "x", headers: { get: () => null }, json: async () => ({}) };
    };
    try {
      const { api } = await import("../ui/api.js" as string);
      await api.monitorTrends(14);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("/api/monitor/trends?days=14");
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("Trends page", () => {
  it("draws the three sections with a plain sentence for each empty one", async () => {
    const { main } = await draw(data());
    for (const t of ["Waiting for you", "Setting changes", "Steps", "No suggestions wait for you.", "No problem of the monitor waits for you.", "No setting changes in the last 30 days.", "No step measures in the last 7 days."]) {
      expect(main.textContent).toContain(t);
    }
  });

  it("shows the waiting count with a link to Problems, or that the findings cannot be read", async () => {
    const a = await draw(data({ findings: { open: 3, needsYou: 2 } }));
    expect(a.main.textContent).toContain("2 problems of the monitor wait for you.");
    expect(a.main.all("a").some((l) => l.attrs.href === "#/problems")).toBe(true);
    const b = await draw(data({ findings: null }));
    expect(b.main.textContent).toContain("The findings of the monitor cannot be read.");
  });

  it("shows a setting change row, and the text for an unreadable history", async () => {
    const a = await draw(data({ changes: [outcome()] }));
    expect(a.main.textContent).toContain("unclear so far");
    expect(a.main.textContent).toContain("too few steps");
    expect(a.main.all("a").some((l) => l.attrs.href === "#/watchers/w1")).toBe(true);
    const b = await draw(data({ changes: null }));
    expect(b.main.textContent).toContain("The setting history cannot be read.");
  });

  it("keeps worse rows in the table and puts same and few rows under Other steps", async () => {
    const steps = [trend("bad", { failed: "worse" }), trend("calm"), trend("rare", { failed: "few", median: "few" })];
    const { main } = await draw(data({ steps }));
    const details = main.all("details");
    expect(details).toHaveLength(1);
    expect(details[0]!.textContent).toContain("Other steps (2)");
    expect(details[0]!.textContent).toContain("story/calm");
    expect(details[0]!.textContent).not.toContain("story/bad");
    expect(main.textContent).toContain("failed share worse");
  });

  it("notes lost step measures", async () => {
    const { main } = await draw(data({ stepsIncomplete: true }));
    expect(main.textContent).toContain("Some step measures are lost or cannot be read");
  });

  it("has a labelled Period select that loads the other period", async () => {
    // The reload is awaited through a deferred promise: no polling, and a regression fails by the test timeout, not by a leaked timer.
    let onCall!: (days: number) => void;
    const requested = new Promise<number>((resolve) => { onCall = resolve; });
    const { main } = await draw(data(), {}, { monitorTrends: async (d: number) => { onCall(d); return data({ days: d }); } });
    const sel = main.all("select")[0]!;
    const id = sel.getAttribute("id");
    expect(id).toBeTruthy();
    expect(main.all("label").some((l) => l.attrs.for === id && l.textContent.includes("Period"))).toBe(true);
    sel.fire("change", { target: { value: "30" } });
    expect(await requested).toBe(30);
  });

  it("shows the suggestion cards with Approve and Dismiss, and none of them in read-only view", async () => {
    const over = { controllerSuggestions: async () => [suggestion] };
    const full = await draw(data(), {}, over);
    expect(button(full.main, "Approve")).toBeDefined();
    expect(full.main.all("a").some((l) => l.attrs.href === "#/watchers/w1")).toBe(true);
    const ro = await draw(data(), { readOnly: true }, over);
    expect(ro.main.textContent).toContain("every");
    expect(button(ro.main, "Approve")).toBeUndefined();
    expect(button(ro.main, "Dismiss")).toBeUndefined();
  });

  it("keeps a warning with Retry when the trends cannot be refreshed after an approval", async () => {
    const requested = deferred();
    const { main } = await draw(data(), approveOpts, approval(async () => { requested.resolve(); throw new Error("down"); }));
    button(main, "Approve")!.click();
    await requested.promise;
    await flush();
    expect(main.textContent).toContain("Approved and saved, but the page could not be refreshed");
    expect(main.textContent).toContain("down");
    expect(button(main, "Retry")).toBeDefined();
    expect(button(main, "Approve")).toBeUndefined();
  });

  it("Retry on that warning redraws the page and the warning goes away", async () => {
    const failed = deferred();
    const retried = deferred();
    let trends = 0;
    const { main } = await draw(data(), approveOpts, approval(async () => {
      if (++trends === 1) { failed.resolve(); throw new Error("down"); }
      retried.resolve();
      return data();
    }));
    button(main, "Approve")!.click();
    await failed.promise;
    await flush();
    button(main, "Retry")!.click();
    await retried.promise;
    await flush();
    expect(main.textContent).not.toContain("could not be refreshed");
    expect(main.textContent).toContain("Waiting for you");
  });

  it("keeps a newer period when the list reload after an approval is still running", async () => {
    const list = deferred();
    const first = deferred();
    const newer = deferred();
    const asked: number[] = [];
    const { main } = await draw(data(), approveOpts, approval(async (d) => {
      asked.push(d);
      (d === 7 ? first : newer).resolve();
      return data({ days: d });
    }, list.promise));
    button(main, "Approve")!.click();
    await first.promise; // the refresh does not wait for the list
    await flush();
    main.all("select")[0]!.fire("change", { target: { value: "30" } });
    await newer.promise;
    await flush();
    list.resolve();
    await flush();
    expect(asked).toEqual([7, 30]);
    expect(main.textContent).toContain("The last 30 days against");
  });

  it("shows the error state with Retry when the trends cannot be loaded", async () => {
    const f = fake({ monitorTrends: async () => { throw new Error("down"); } });
    const main = new FakeElement("div");
    await ui.renderTrends(main, { a: f.a });
    expect(main.textContent).toContain("The trends could not be loaded.");
    expect(button(main, "Retry")).toBeDefined();
  });
});

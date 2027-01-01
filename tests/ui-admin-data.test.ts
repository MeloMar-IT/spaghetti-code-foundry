import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { splitDocument } from "../website/lib/docs.mjs";
import { sizeText } from "../src/data/inventory.js";
import { dataChoices, DEFAULT_SELECTION, KEEPS, selectedSize, type Selection } from "../src/data/selection.js";
import { daysAgo, dataSelectionAnswer, DRAINED, entry, inventory, NOW } from "./helpers/data-selection.js";
import { installFakeDom, type FakeElement } from "./helpers/fake-dom.js";

// The helpers and the "Move or back up" card of Settings (#1040), on the fake DOM. No server, no timers.

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let ui: any;
beforeAll(async () => {
  restore = installFakeDom();
  ui = await import("../ui/admin-data.js" as string);
});
afterAll(() => restore());

const inv = () => inventory(
  { "config.yaml": [1, 100], "queue.json": [1, 10], "runs/*/workspace": [1, 2048] },
  [entry("telemetry/events-*.jsonl", 2, 1000), { id: "audit.jsonl", bytes: 900, oldest: daysAgo(9), newest: daysAgo(0) }, entry("runs/*", 120, 50)],
);

describe("the helpers", () => {
  it("adds up and warns exactly as the server does", () => {
    for (const drain of [DRAINED, { queued: 2, running: 1, drained: false, unknown: false }, { queued: 0, running: 0, drained: false, unknown: true }]) {
      const choices = dataChoices(inv(), { now: NOW, drain });
      for (const keep of KEEPS) {
        for (const [state, rebuildable] of [[true, false], [false, true], [true, true]] as const) {
          const history = Object.fromEntries(Object.keys(DEFAULT_SELECTION.history).map((t) => [t, keep])) as Selection["history"];
          const s: Selection = { version: 1, history, state, rebuildable };
          const { warnings, stateIncluded: _, ...size } = selectedSize(choices, s);
          expect(ui.totalOf(choices, s)).toEqual(size);
          expect(ui.warningsOf(choices, s)).toEqual(warnings);
        }
      }
    }
    for (const bytes of [0, 1023, 1024, 5 * 1024 ** 3]) expect(ui.sizeText(bytes)).toBe(sizeText(bytes));
  });

  it("names an option with its count and size", () => {
    expect(ui.optionText(ui.keepLabel("30d"), { count: 12, bytes: 40 * 1024 ** 2, estimated: true })).toBe("Last 30 days — 12, 40.0 MB (about)");
  });
});

describe("the user guide link", () => {
  it("points at the section the website builds from the user guide", () => {
    const md = readFileSync(new URL("../docs/USER_GUIDE.md", import.meta.url), "utf8");
    const anchor = splitDocument(md, { base: "/guide/" }).anchors.get("choose-what-a-move-or-backup-takes-along");
    expect(`https://spaghetti-code-foundry.com${anchor}`).toBe(ui.EXPORT_GUIDE_HREF);
  });
});

describe("the Settings card", () => {
  const realFetch = globalThis.fetch;
  let answers: Array<{ status?: number; body?: unknown }>;
  let calls: { key: string; body?: any }[];
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const card = async (body: unknown = dataSelectionAnswer(inv()), o?: object) => {
    answers.push({ body });
    const el = ui.dataSelectionPanel(o) as FakeElement;
    await flush();
    await flush();
    return el;
  };
  const named = (el: FakeElement, name: string) => [...el.all("select"), ...el.all("input")].find((c) => c.attrs.name === name)!;
  const alerts = (el: FakeElement) => el.all("p").filter((p) => p.attrs.role === "alert").map((p) => p.textContent);
  const total = (el: FakeElement) => el.all("p").find((p) => p.textContent.startsWith("Total:"))!.textContent;
  const choose = (control: FakeElement, value: string | boolean) => {
    if (typeof value === "boolean") control.checked = value;
    else control.value = value;
    control.fire("change", { target: control });
  };
  const saveButton = (el: FakeElement) => el.all("button").find((b) => b.textContent === "Save the choice")!;

  beforeEach(() => {
    answers = [];
    calls = [];
    (globalThis as any).fetch = async (url: string, init: any = {}) => {
      calls.push({ key: `${init.method ?? "GET"} ${url}`, body: init.body ? JSON.parse(init.body) : undefined });
      const a = answers.shift() ?? { body: {} };
      const status = a.status ?? 200;
      return { ok: status < 400, status, statusText: "x", headers: { get: () => null }, json: async () => a.body };
    };
    return () => void ((globalThis as any).fetch = realFetch);
  });

  it("shows a loading state, then every choice with its count and size", async () => {
    answers.push({ body: dataSelectionAnswer(inv()) });
    const el = ui.dataSelectionPanel() as FakeElement;
    expect(el.textContent).toContain("Counting the data folder…");
    await flush();
    await flush();
    expect(el.all("select").map((s) => s.attrs.name)).toEqual(["history-runs", "history-audit", "history-usage", "history-telemetry", "history-digests", "history-findings"]);
    expect(named(el, "history-telemetry").all("option").map((o) => o.textContent)).toEqual([
      "None — 0, 0 B", "Last 7 days — 1, 1000 B", "Last 30 days — 1, 1000 B", "Last 90 days — 1, 1000 B", "All — 1, 1000 B",
    ]);
    for (const text of ["Always included", "1, 100 B", "Take state along", "1, 10 B", "Take run workspaces and caches along", "1, 2.0 KB", "Never taken", "Set up again on the new computer:"]) {
      expect(el.textContent).toContain(text);
    }
    expect(alerts(el)).toEqual([]);
    expect(calls.map((c) => c.key)).toEqual(["GET /api/admin/data/selection"]);
  });

  it("names the export command and links to the user guide", async () => {
    const el = await card();
    expect(el.textContent).toContain("scf data export --out");
    expect(el.textContent).toContain("scf data import");
    expect(el.textContent).not.toContain("later version");
    expect(el.textContent).not.toContain("Nothing is exported yet");
    const links = el.all("a");
    expect(links).toHaveLength(1);
    expect(links[0]!.attrs.href).toBe(ui.EXPORT_GUIDE_HREF);
    expect(links[0]!.attrs.target).toBe("_blank");
    expect(String(links[0]!.attrs.rel)).toContain("noopener");
  });

  it("keeps the link while loading, on an error and when read-only", async () => {
    answers.push({ body: dataSelectionAnswer(inv()) });
    const loading = ui.dataSelectionPanel() as FakeElement;
    expect(loading.all("a").map((a) => a.attrs.href)).toEqual([ui.EXPORT_GUIDE_HREF]);
    await flush();
    await flush();
    answers.push({ status: 500, body: { error: "broken" } });
    const failed = ui.dataSelectionPanel() as FakeElement;
    await flush();
    await flush();
    expect(failed.all("a").map((a) => a.attrs.href)).toContain(ui.EXPORT_GUIDE_HREF);
    const readOnly = await card(undefined, { readOnly: true });
    expect(readOnly.all("a").map((a) => a.attrs.href)).toEqual([ui.EXPORT_GUIDE_HREF]);
  });

  it("updates the total at once, and warns when workspaces are taken", async () => {
    const el = await card();
    const before = total(el);
    choose(named(el, "history-telemetry"), "7d");
    expect(total(el)).not.toBe(before);
    choose(named(el, "rebuildable"), true);
    expect(alerts(el)).toEqual(["Run workspaces and caches are rebuilt by the Foundry; taking them adds 2.0 KB."]);
    choose(named(el, "rebuildable"), false);
    expect(alerts(el)).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("says that state is left out while the Foundry is not drained", async () => {
    const el = await card(dataSelectionAnswer(inv(), { queued: 1, running: 0, drained: false, unknown: false }));
    expect(el.textContent).toContain("State is left out until the Foundry is drained: 1 queued, 0 running.");
    choose(named(el, "state"), false);
    expect(el.textContent).not.toContain("State is left out");
  });

  it("shows a partial count and a saved choice that cannot be used", async () => {
    const el = await card({ ...dataSelectionAnswer(inventory({}, [], { complete: false })), problem: "the saved choice cannot be used: the file is not valid JSON" });
    expect(alerts(el)).toEqual([
      "The saved choice cannot be used: the file is not valid JSON. The defaults are shown.",
      "Some parts of the data folder could not be read. The real sizes may be larger.",
    ]);
  });

  it("saves the choice and says so, until it changes again", async () => {
    const el = await card();
    choose(named(el, "history-telemetry"), "7d");
    saveButton(el).click();
    await flush();
    await flush();
    expect(calls[1]).toEqual({ key: "PUT /api/admin/data/selection", body: { selection: { ...DEFAULT_SELECTION, history: { ...DEFAULT_SELECTION.history, telemetry: "7d" } } } });
    expect(el.textContent).toContain("Saved.");
    choose(named(el, "history-audit"), "none");
    expect(el.textContent).not.toContain("Saved.");
  });

  it("says why a save failed", async () => {
    const el = await card();
    answers.push({ status: 500, body: { error: "the choice could not be saved" } });
    saveButton(el).click();
    await flush();
    await flush();
    expect(alerts(el).join()).toContain("The choice was not saved. the choice could not be saved");
  });

  it("has no save button and no open controls when it is read-only", async () => {
    const el = await card(dataSelectionAnswer(inv()), { readOnly: true });
    expect(saveButton(el)).toBeUndefined();
    expect(el.all("select").every((s) => "disabled" in s.attrs)).toBe(true);
    expect(named(el, "state").disabled).toBe(true);
  });

  it("shows an error with Retry, and loads again", async () => {
    answers.push({ status: 500, body: { error: "boom" } });
    const el = ui.dataSelectionPanel() as FakeElement;
    await flush();
    await flush();
    expect(el.textContent).toContain("The choices could not be loaded.");
    answers.push({ body: dataSelectionAnswer(inv()) });
    el.all("button").find((b) => b.textContent === "Retry")!.click();
    await flush();
    await flush();
    expect(el.all("select")).toHaveLength(6);
  });

  it("names what an import still misses, and starts anyway only when asked", async () => {
    answers.push({ body: { paused: { host: "oldmac", todo: [] } } });
    const el = ui.importPausedNotice() as FakeElement;
    await flush();
    await flush();
    const button = (text: string) => el.all("button").find((b) => b.textContent === text)!;
    answers.push({ status: 409, body: { error: "not started", canOverride: true, missing: [{ id: "git", name: "Git", how: "Install Git" }] } });
    button("Start watchers and schedules").click();
    await flush();
    await flush();
    expect(el.textContent).toContain("Git: Install Git");
    expect(calls.at(-1)!.body).toBeUndefined();
    answers.push({ body: { confirmed: true } });
    button("Start anyway").click();
    await flush();
    await flush();
    expect(calls.at(-1)!.body).toEqual({ override: true });
    expect(el.textContent).toContain("have started");
  });
});

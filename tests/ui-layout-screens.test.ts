import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

// Hearth's arrangements and the layout shell: the same data and actions, no added access. Unit tests only.

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let hearth: any;
let shell: any;
let ops: any;
beforeAll(async () => {
  restore = installFakeDom();
  const screens = await import("../ui/layout-screens.js" as string);
  hearth = { WORDS: screens.WORDS, hearthToday: (m: unknown) => screens.layoutHome("hearth", m), hearthAdmin: (d: unknown) => screens.layoutAdmin("hearth", d) };
  shell = await import("../ui/layout-shell.js" as string);
  ops = await import("../ui/operations.js" as string);
});
afterAll(() => restore());

const all = (node: any): any[] => [node, ...(node?.children ?? []).flatMap(all)];
const attr = (node: any, name: string) => all(node).map((n) => n.getAttribute?.(name)).filter(Boolean);
const words = (node: any): string => node.textContent;
const counter = (key: string, count: number) => ({ key, label: key, count, href: `#/home?list=${key}` });
const decision = (id: string, title: string) => ({ id, title, sentence: "The plan waits for your OK.", cause: "x", action: { label: "Check the plan", href: `#/repos/${id}`, external: false } });
const model = (over: Record<string, unknown> = {}) => ({
  summary: "1 thing needs you", list: "", listTitle: "", lists: {},
  counters: [counter("check", 1), counter("building", 1), counter("ready", 0), counter("published-week", 2)],
  attention: [decision("a", "Customer portal")], building: [{ id: "b", title: "Workshop booking", line: "Making the change.", href: "#/repos/r2" }], ...over,
});

describe("Hearth Today", () => {
  it("keeps all four counters reachable and both kinds of work with their actions", () => {
    const node = hearth.hearthToday(model());
    const links = attr(node, "href");
    for (const key of ["check", "building", "ready", "published-week"]) expect(links).toContain(`#/home?list=${key}`);
    expect(links.filter((l) => l === "#/repos/a")).toHaveLength(2); // the next decision, and its row
    expect(links).toContain("#/repos/r2");
    expect(links).toContain("#/help");
    const focus = attr(node, "data-focus");
    expect(new Set(focus).size).toBe(focus.length);
  });

  it("says when nothing needs the person and offers a new change, without inventing a decision", () => {
    const node = hearth.hearthToday(model({ attention: [], building: [] }));
    expect(words(node)).toContain(hearth.WORDS.clear);
    expect(words(node)).toContain(hearth.WORDS.noChanges);
    expect(words(node)).not.toContain("Your next good decision.");
    expect(attr(node, "href")).toContain("#/start");
  });
});

describe("Hearth Administration overview", () => {
  const base = { tiles: [], tabs: [{ label: "Overview", href: "#/operations" }, { label: "Audit", href: "#/audit" }], problems: { title: "t", text: "x" } };
  it("marks the page it is on among the destinations it was given", () => {
    const node = hearth.hearthAdmin({ ...base, rows: [] });
    expect(attr(node, "aria-current")).toEqual(["page"]);
    expect(attr(node, "href")).toContain("#/audit");
  });
  it("tells an unreadable list from an empty one", () => {
    expect(words(hearth.hearthAdmin({ ...base, rows: null }))).toContain("could not be loaded");
    expect(words(hearth.hearthAdmin({ ...base, rows: [] }))).toContain("No repositories yet.");
  });
  it("takes state, time and owner from the newest run of each repository only", () => {
    const rows = ops.repoActivity(
      [{ id: "1", github: "o/a", account: { name: "Ann" } }, { id: "2", github: "o/b" }],
      [{ vars: { github_repo: "o/a" }, status: "failed", startedAt: "2026-01-01" }, { vars: { github_repo: "o/a" }, status: "waiting", startedAt: "2026-02-01" }],
      (t: string) => t,
    );
    expect(rows).toEqual([
      { name: "o/a", state: "Waiting for approval", lastRun: "2026-02-01", owner: "Ann" },
      { name: "o/b", state: "No runs yet", lastRun: "—", owner: "Unknown account" },
    ]);
  });
  it("never reports no problems when the health check could not be read", () => {
    expect(ops.problemsSummary(null).title).toBe("Problems are not known");
    expect(ops.problemsSummary({ unreadable: true }).title).toBe("Problems are not known");
    expect(ops.problemsSummary(undefined).title).toBe("No open problems");
    expect(ops.problemsSummary({ open: 2, total: 3 }).title).toBe("2 problems need a look");
  });
});

describe("the view switch", () => {
  const labels = (user: unknown) => shell.viewButtons(user).children.map((b: any) => b.textContent);
  it("lists only the views of the account", () => {
    expect(labels({ role: "user", view: "simple" })).toEqual(["Simple", "Advanced"]);
    expect(labels({ role: "admin", view: "admin" })).toEqual(["Simple", "Advanced", "Admin"]);
  });
  it("knows a layout only by its name", () => {
    const el: any = new FakeElement("html");
    expect(shell.currentLayout(el)).toBe("");
    el.setAttribute("data-layout", "nope");
    expect(shell.currentLayout(el)).toBe("");
    el.setAttribute("data-layout", "hearth");
    expect(shell.currentLayout(el)).toBe("hearth");
  });
});

describe("redrawing for a new layout", () => {
  const run = async (over: Record<string, unknown>) => {
    const calls: string[] = [];
    const result = await shell.redrawPage({ getElementById: () => ({ children: [] }) },
      { unsaved: () => false, typed: () => false, unsent: async () => false, note: () => calls.push("note"), redraw: () => calls.push("redraw"), ...over });
    return [result, calls];
  };
  it("redraws only when no work can be lost", async () => {
    expect(await run({})).toEqual(["redrawn", ["redraw"]]);
    for (const key of ["unsaved", "typed"]) expect(await run({ [key]: () => true })).toEqual(["kept", ["note"]]);
    expect(await run({ unsent: async () => true })).toEqual(["kept", ["note"]]);
    expect(await run({ unsent: async () => { throw new Error("x"); } })).toEqual(["kept", ["note"]]);
  });
});

describe("the ten arrangements", () => {
  it("draws every layout's Today and Administration with its own blocks, keeping the decision's action", async () => {
    const screens = await import("../ui/layout-screens.js" as string);
    const prefs = await import("../ui/prefs.js" as string);
    expect(Object.keys(screens.DEFS)).toEqual(prefs.LAYOUTS);
    const shapes = new Set<string>();
    for (const layout of prefs.LAYOUTS) {
      const today = screens.layoutHome(layout, model());
      expect(attr(today, "href"), layout).toContain("#/repos/a");
      for (const key of ["check", "building", "ready", "published-week"]) expect(attr(today, "href"), `${layout} ${key}`).toContain(`#/home?list=${key}`);
      const admin = screens.layoutAdmin(layout, { tiles: [], tabs: [{ label: "Overview", href: "#/operations" }], rows: [], problems: { title: "t", text: "x" } });
      expect(attr(admin, "href"), layout).toContain("#/operations");
      shapes.add(JSON.stringify([screens.DEFS[layout].home, screens.DEFS[layout].admin]));
    }
    expect(shapes.size).toBeGreaterThanOrEqual(8);
  });
});

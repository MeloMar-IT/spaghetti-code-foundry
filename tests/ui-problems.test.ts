import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let ui: any;
beforeAll(async () => {
  restore = installFakeDom();
  ui = await import("../ui/problems.js" as string);
});
afterAll(() => restore());

const realFetch = globalThis.fetch;
const iso = (h: number) => new Date(2026, 9, 1, h, 0, 0).toISOString();
const wait = () => new Promise((r) => setTimeout(r, 20));
let sent: { method: string; url: string }[];
let bodies: any[];
let state: any;
let fails: Record<string, string>;
let answers: Record<string, object>;
let failStatus: Record<string, number>;
let details: any;
let config: any;
let putVersions: (string | undefined)[];
/** The `x-config-version` of the answer to `METHOD url`. */
let versionOf: Record<string, string>;

const finding = (n: number, over: Record<string, unknown> = {}) => ({
  id: String(n).padStart(16, "0"), detector: "restart-loop", summary: `sentence ${n}`, severity: "critical", firstSeen: iso(9), lastSeen: iso(10), count: 3, gone: false, state: "seen", ...over,
});
const story = (issue = 12, over: Record<string, unknown> = {}) => ({ issue, url: `https://github.com/o/a/issues/${issue}`, state: "open", ...over });
const S = (key: string, label: string, over: Record<string, unknown> = {}) => ({
  key, label, help: `Help for ${label}.`, kind: "number", integer: true, min: 1, max: 100, default: 5, optional: false, effect: "now", effectText: "at once", control: "problems.js", value: 5, stored: false, ...over,
});
const settings = () => [
  S("monitor.restart_loop.resumes", "Resumes before a restart loop", { max: 49 }),
  S("monitor.restart_loop.within_minutes", "Restart loop window (minutes)", { max: 1440, default: 10, value: 10 }),
  S("monitor.report_to", "Repository for bug stories", { kind: "text", integer: undefined, min: undefined, max: undefined, default: undefined, optional: true, value: "o/a", stored: true }),
  S("monitor.report_limits.per_day", "Bug stories per day", { max: 50, default: 3, value: 3 }),
  S("monitor.report_limits.per_check", "Bug stories per check", { max: 3, default: 1, value: 1 }),
  S("monitor.cooldown_minutes", "Quiet time after start (minutes)", { min: 0, max: 1440, default: 10, value: 10 }),
  S("monitor.fix_wait_days", "Days to wait for a fix", { max: 365, default: 7, value: 7 }),
  S("monitor.breaker.new_findings", "Breaker: new findings", { default: 5, value: 5 }),
  S("monitor.breaker.within_minutes", "Breaker: within minutes", { default: 60, value: 60 }),
  S("monitor.breaker.failed_fixes", "Breaker: failed fixes", { default: 3, value: 3 }),
];
const base = () => ({
  state: "on", reportTo: true, running: true, lastCheck: iso(11), perDay: 3, madeToday: 1, breaker: { open: false },
  findings: [], mutes: [],
  detectors: [
    { name: "restart-loop", repair: "auto", key: "restart_loop", description: "Runs restart again and again.", thresholds: { resumes: 5, within_minutes: 10 }, lastFound: iso(8) },
    { name: "self-update", repair: "ask", key: "self_update", description: "A self-update failed." },
    { name: "repeated-tool-denial", key: "repeated_tool_denial", description: "A tool was refused again and again.", slo: { owner: "repository owner", threshold: "the same tool refused 3 times in one repository", window: "last 24 hours", action: "Add the tool to allowed_tools of the step." } },
  ],
  repairs: [{ name: "correct-labels", repair: "auto", description: "Fixes labels.", where: "src/queue/watcher.ts" }],
  settings: settings(),
});

beforeEach(() => {
  sent = [];
  bodies = [];
  fails = {};
  answers = {};
  failStatus = {};
  state = base();
  details = { evidence: ["Flows: issue-gitflow"], stories: [{ issue: 12, url: "https://github.com/o/a/issues/12", current: true }, { issue: 9, url: "http://x/9", current: false }], runs: [{ id: "run-1", status: "failed", startedAt: iso(9) }] };
  config = { monitor: { restart_loop: { resumes: 5, within_minutes: 10 }, report_to: "o/a" }, other: 1 };
  putVersions = [];
  versionOf = {};
  (globalThis as any).fetch = async (url: string, init: { method: string; body?: string; headers?: Record<string, string> }) => {
    sent.push({ method: init.method, url });
    bodies.push(init.body ? JSON.parse(init.body) : undefined);
    if (init.method === "PUT" || init.method === "POST") putVersions.push(init.headers?.["x-config-version"]);
    const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: "x", headers: { get: (n: string) => (n === "x-config-version" ? (versionOf[`${init.method} ${url}`] ?? null) : null) }, json: async () => body });
    const failed = Object.keys(fails).find((k) => `${init.method} ${url}` === k);
    if (failed) return reply({ error: fails[failed] }, failStatus[failed] ?? 409);
    if (url === "/api/monitor") return reply(state);
    if (url.startsWith("/api/monitor/findings/")) return reply(details);
    if (url === "/api/monitor/story") return reply({ story: { made: true, issue: 31, url: "https://github.com/o/a/issues/31" } });
    if (url === "/api/config") return reply(config);
    return reply(answers[`${init.method} ${url}`] ?? {});
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as any).confirm;
});

const draw = async () => {
  const main = new FakeElement("div");
  await ui.renderProblems(main);
  return main;
};
const drawDetail = async (id: string) => {
  const main = new FakeElement("div");
  await ui.renderProblemDetail(main, id);
  return main;
};
const id = (n: number) => String(n).padStart(16, "0");
/** The buttons of one group of the problem page ("Bug-fix change" or "Mute"), or undefined when it is not drawn. */
const groupLabels = (main: FakeElement, title: string) => {
  const g = main.all("section").find((s) => s.all("h2")[0]?.textContent === title);
  return g ? g.all("button").map((b) => b.textContent) : undefined;
};
const button = (el: FakeElement, text: string) => el.all("button").find((b) => b.textContent === text);
const modalRoot = () => (globalThis as any).document.getElementById("modal-root") as FakeElement;
const rowOf = (main: FakeElement, text: string) => main.all("tr").find((r) => r.textContent.includes(text))!;
const labels = (row: FakeElement) => row.all("button").map((b) => b.textContent);
const disabled = (b: FakeElement | undefined) => b?.attrs.disabled !== undefined;

describe("Repaired without you", () => {
  const week = { days: 7, failed: 2, rule: 1, investigator: 0, owner: 1, open: 0, withoutOwnerPercent: 50, afterQuestion: 0 };
  const healing = (month: Record<string, unknown> = {}) => ({
    windows: [week, { ...week, days: 30, failed: 4, open: 2, afterQuestion: 1, ...month }],
    causes: [{ cause: "A problem in the code (step run_tests)", count: 1 }], unrecorded: 3, unreadable: 0,
  });

  it("shows the table of both periods, the investigator sentence and what needed you", async () => {
    state.healing = healing();
    const main = await draw();
    expect(rowOf(main, "last 7 days").all("td").map((c) => c.textContent)).toEqual(["last 7 days", "2", "1", "0", "1", "0", "50%"]);
    expect(rowOf(main, "last 30 days").all("td").map((c) => c.textContent)).toEqual(["last 30 days", "4", "1", "0", "1", "2", "50%"]);
    expect(main.textContent).toContain("The investigator only asks you questions so far");
    expect(main.textContent).toContain("1 of your repairs came after a question from the investigator.");
    expect(main.textContent).toContain("A problem in the code (step run_tests): 1");
    expect(main.textContent).toContain("3 failed runs from older versions");
  });

  it("says why the figures are incomplete", async () => {
    state.healing = { ...healing(), incompatible: 1, stillReading: true };
    const text = (await draw()).textContent;
    expect(text).toContain("1 run was finished by an older version: the figures are incomplete.");
    expect(text).toContain("The run history is still being read");
  });

  it("says when nothing failed, and draws nothing without figures", async () => {
    state.healing = healing({ failed: 0, afterQuestion: 0 });
    expect((await draw()).textContent).toContain("No failed or stopped runs in the last 30 days.");
    delete state.healing;
    expect((await draw()).textContent).not.toContain("Repaired without you");
  });
});

describe("the switch for the whole monitor (monitor.enabled)", () => {
  const enabled = (value: boolean) => S("monitor.enabled", "Monitor on", { kind: "boolean", default: true, value, stored: !value });

  it("asks before turning off; cancel saves nothing", async () => {
    state.settings = [...settings(), enabled(true)];
    const main = await draw();
    expect(button(main, "Switch bug-fix changes off")).toBeDefined();
    sent = [];
    bodies = [];
    button(main, "Turn the monitor off")!.click();
    await wait();
    expect(modalRoot().textContent).toContain("This is a risky setting");
    button(modalRoot(), "Cancel")!.click();
    await wait();
    expect(sent.filter((s) => s.method !== "GET")).toEqual([]);

    button(main, "Turn the monitor off")!.click();
    await wait();
    button(modalRoot(), "Turn off")!.click();
    await wait();
    expect(bodies[sent.findIndex((s) => s.method === "PUT")]).toMatchObject({ monitor: { enabled: false } });
  });

  it("turns it on again by going back to the default", async () => {
    state.settings = [...settings(), enabled(false)];
    const main = await draw();
    sent = [];
    button(main, "Turn the monitor on")!.click();
    await wait();
    expect(sent.some((s) => s.method !== "GET" && s.url.includes("reset"))).toBe(true);
  });
});

describe("monitorSentence", () => {
  const s = (over: Record<string, unknown> = {}) => ui.monitorSentence({ ...base(), ...over });
  it("says on, with the last check, the count, the limit and the breaker", () => {
    const t = s();
    expect(t).toContain("The monitor is running; bug-fix changes are on;");
    expect(t).toContain("it made 1 bug-fix change today (on its own at most 3 a day)");
    expect(t).toContain("the circuit breaker is closed");
    expect(t).toContain("it last checked at");
  });
  it("says when no repository is set", () => {
    expect(s({ reportTo: false })).toContain("bug-fix changes are on, but no repository is set");
  });
  it("says quiet, off, unreadable and the circuit breaker with its reason", () => {
    expect(s({ state: "quiet", until: iso(12) })).toContain("quiet until");
    expect(s({ state: "off", since: iso(12) })).toContain("bug-fix changes are off since");
    expect(s({ state: "unreadable" })).toContain("monitor-guard.json cannot be read");
    const b = s({ state: "breaker", since: iso(12), breaker: { open: true, why: "7 new findings within 60 minutes" } });
    expect(b).toContain("the circuit breaker is open (7 new findings within 60 minutes)");
  });
  it("keeps all the facts when the monitor is not running, and says when it never checked", () => {
    const t = s({ running: false });
    expect(t).toContain("The monitor is not running;");
    expect(t).toContain("(since the server started)");
    expect(t).toContain("1 bug-fix change today (on its own at most 3 a day)");
    expect(t).toContain("circuit breaker is closed");
    expect(s({ lastCheck: undefined })).toContain("it has not checked since the server started");
  });
  it("allows the count to be above the limit", () => {
    expect(s({ madeToday: 4 })).toContain("it made 4 bug-fix changes today (on its own at most 3 a day)");
  });
});

describe("words", () => {
  it("stateText names all eight states and both kinds of muted", () => {
    const t = (state: string, over: Record<string, unknown> = {}) => ui.stateText({ state, story: story(12), ...over });
    expect(t("seen", { story: undefined })).toBe("seen, no change yet");
    expect(t("waiting")).toBe("bug-fix change #12 is waiting");
    expect(t("building")).toBe("bug-fix change #12 is being built");
    expect(t("fixed-watching")).toBe("fixed, watching");
    expect(t("came-back")).toBe("came back");
    expect(t("needs-you")).toBe("needs you");
    expect(t("gone")).toBe("gone");
    expect(t("muted", { mute: { id: "m", kind: "finding", reason: "noise" } })).toBe("muted for good: noise");
    expect(t("muted")).toBe("muted (the change was closed as not planned)");
  });
  it("storyButton covers the four cases", () => {
    expect(ui.storyButton(base())).toEqual({ label: "Make a bug-fix change now", enabled: true });
    expect(ui.storyButton({ ...base(), running: false })).toEqual({ label: "Make a bug-fix change now (the monitor is not running)", enabled: false });
    expect(ui.storyButton({ ...base(), state: "off" }).label).toBe("Make a bug-fix change now (the monitor is off)");
    expect(ui.storyButton({ ...base(), state: "unreadable" }).label).toBe("Make a bug-fix change now (the monitor is off)");
    expect(ui.storyButton({ ...base(), reportTo: false })).toEqual({ label: "Make a bug-fix change now (no repository is set)", enabled: false });
  });
  it("settingProblem names the field and the range", () => {
    const d = S("k", "Resumes", { max: 49 });
    const p = (over: Record<string, unknown>, v: unknown) => ui.settingProblem({ ...d, ...over }, v);
    expect(p({}, 7)).toBe("");
    expect(p({}, 0)).toBe('"Resumes" must be from 1 to 49.');
    expect(p({}, 50)).toBe('"Resumes" must be from 1 to 49.');
    expect(p({}, 2.5)).toBe('"Resumes" must be a whole number from 1 to 49.');
    expect(p({}, undefined)).toBe('"Resumes" needs a number from 1 to 49.');
    expect(p({ optional: true }, undefined)).toBe("");
    expect(p({}, NaN)).toContain("needs a number");
    expect(p({ max: undefined }, 0)).toBe('"Resumes" must be at least 1.');
    expect(p({ min: undefined }, 99)).toBe('"Resumes" must be at most 49.');
    expect(p({ min: undefined, max: undefined, exclusiveMin: 0, integer: false }, 0)).toBe('"Resumes" must be more than 0.');
    expect(p({ kind: "text" }, "x")).toBe("");
  });
});

describe("the page", () => {
  const withFindings = () => {
    state.findings = [
      finding(1),
      finding(2, { state: "waiting", story: story(12) }),
      finding(3, { state: "needs-you", needsYou: true, story: story(13, { state: "closed" }) }),
      finding(4, { state: "muted", mute: { id: "m1", kind: "finding", reason: "noise" } }),
      finding(5, { state: "muted", detector: "slow-step", mute: { id: "m2", kind: "detector", reason: "known" } }),
      finding(6, { state: "muted", story: story(14, { state: "not_planned" }) }),
      finding(7, { state: "gone", gone: true }),
      finding(8, { state: "fixed-watching", story: story(15, { state: "closed" }) }),
    ];
  };

  it("draws the sentence and the rows in server order, each linking to its page, without a button", async () => {
    withFindings();
    const main = await draw();
    expect(main.textContent).toContain("The monitor is running; bug-fix changes are on;");
    const table = main.all("table")[0]!;
    const rows = table.all("tr").slice(1);
    expect(rows.map((r) => /sentence (\d)/.exec(r.textContent)![1])).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
    expect(table.all("button")).toHaveLength(0);
    expect(table.all("a").map((a) => a.attrs.href).filter((x) => x.startsWith("#/problems/"))).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => `#/problems/${id(n)}`));
    expect(rowOf(main, "sentence 2").textContent).toContain("seen in 3 checks");
  });

  it("the page groups the buttons by state: Bug story and Mute", async () => {
    withFindings();
    const g = async (n: number) => {
      const main = await drawDetail(id(n));
      return [groupLabels(main, "Bug-fix change"), groupLabels(main, "Mute")];
    };
    expect(await g(1)).toEqual([["Make a bug-fix change now"], ["Mute", "This is not a problem"]]);
    expect(await g(2)).toEqual([undefined, ["Mute", "This is not a problem"]]);
    expect(await g(3)).toEqual([["Try again"], ["Mute", "This is not a problem"]]);
    expect(await g(4)).toEqual([undefined, ["End mute"]]);
    expect(await g(5)).toEqual([undefined, ["End mute of detector slow-step"]]);
    expect(await g(6)).toEqual([undefined, undefined]);
    expect(await g(7)).toEqual([undefined, undefined]);
    expect(await g(8)).toEqual([undefined, ["Mute", "This is not a problem"]]);
  });

  it("says when there are no findings, without a stray \"null\" from the absent warning", async () => {
    const t = (await draw()).textContent;
    expect(t).toContain("No findings.");
    expect(t).not.toContain("null");
  });

  it("warns instead of saying no findings when the file cannot be read", async () => {
    state.findingsUnreadable = true;
    const t = (await draw()).textContent;
    expect(t).toContain("cannot be read");
    expect(t).not.toContain("No findings.");
  });

  it("the switch button sends off or on and reloads", async () => {
    let main = await draw();
    sent = [];
    button(main, "Switch bug-fix changes off")!.click();
    await wait();
    expect(sent[0]).toEqual({ method: "POST", url: "/api/monitor/off" });
    expect(sent.some((s) => s.url === "/api/monitor")).toBe(true);
    state = { ...base(), state: "off", since: iso(12) };
    main = await draw();
    sent = [];
    button(main, "Switch bug-fix changes on")!.click();
    await wait();
    expect(sent[0]!.url).toBe("/api/monitor/on");
  });

  it("the page loads the finding once and shows evidence, story links and run links", async () => {
    withFindings();
    const main = await drawDetail(id(2));
    expect(sent.filter((s) => s.url.startsWith("/api/monitor/findings/"))).toEqual([{ method: "GET", url: `/api/monitor/findings/${id(2)}` }]);
    const text = main.textContent;
    expect(main.all("h1")[0]!.textContent).toBe("sentence 2");
    expect(text).toContain("restart-loop");
    expect(text).toContain("seen in 3 checks");
    expect(text).toContain("Flows: issue-gitflow");
    expect(main.all("a").some((a) => a.attrs.href === "https://github.com/o/a/issues/12")).toBe(true);
    expect(main.all("a").some((a) => a.attrs.href === "http://x/9")).toBe(false);
    expect(text).toContain("#9 (earlier)");
    expect(main.all("a").some((a) => a.attrs.href === "#/runs/run-1")).toBe(true);
  });

  it("the page says what is missing", async () => {
    withFindings();
    details = { evidence: [], stories: [], runs: [] };
    const main = await drawDetail(id(1));
    for (const t of ["No evidence was recorded.", "No bug-fix change yet.", "No run yet."]) expect(main.textContent).toContain(t);
  });

  it("Make a bug-fix change now posts the finding and loads both again; it is disabled when the monitor is off", async () => {
    withFindings();
    const main = await drawDetail(id(1));
    sent = [];
    bodies = [];
    button(main, "Make a bug-fix change now")!.click();
    await wait();
    expect(sent[0]).toEqual({ method: "POST", url: "/api/monitor/story" });
    expect(bodies[0]).toEqual({ finding: "0000000000000001" });
    expect(sent.some((s) => s.url === "/api/monitor")).toBe(true);
    expect(sent.some((s) => s.url === `/api/monitor/findings/${id(1)}`)).toBe(true);
    state.state = "off";
    state.since = iso(12);
    const off = await drawDetail(id(1));
    expect(disabled(button(off, "Make a bug-fix change now (the monitor is off)"))).toBe(true);
  });

  it("a refused story does not break the page", async () => {
    withFindings();
    fails["POST /api/monitor/story"] = "this finding is muted";
    const main = await drawDetail(id(1));
    sent = [];
    button(main, "Make a bug-fix change now")!.click();
    await wait();
    expect(sent.some((s) => s.url === "/api/monitor")).toBe(true);
  });

  it("This is not a problem sends the finding and a reason without hours; an empty reason sends nothing", async () => {
    withFindings();
    const main = await drawDetail(id(1));
    button(main, "This is not a problem")!.click();
    expect(modalRoot().textContent).toContain("The monitor still records it, but never makes a bug-fix change for it.");
    expect(modalRoot().all("select")).toHaveLength(0);
    sent = [];
    bodies = [];
    button(modalRoot(), "This is not a problem")!.click();
    await wait();
    expect(modalRoot().textContent).toContain("Give a reason.");
    expect(sent).toEqual([]);
    modalRoot().all("input")[0]!.value = "  by design  ";
    button(modalRoot(), "This is not a problem")!.click();
    await wait();
    expect(sent[0]).toEqual({ method: "POST", url: "/api/monitor/mutes" });
    expect(bodies[0]).toEqual({ finding: "0000000000000001", reason: "by design" });
  });

  it("Mute, End mute and Try again send their calls", async () => {
    withFindings();
    sent = [];
    button(await drawDetail(id(3)), "Try again")!.click();
    await wait();
    expect(sent.find((s) => s.method === "POST")).toEqual({ method: "POST", url: "/api/monitor/retry" });
    sent = [];
    button(await drawDetail(id(4)), "End mute")!.click();
    await wait();
    expect(sent.find((s) => s.method === "DELETE")).toEqual({ method: "DELETE", url: "/api/monitor/mutes/m1" });
    sent = [];
    button(await drawDetail(id(2)), "Mute")!.click();
    modalRoot().all("input")[0]!.value = "noise";
    button(modalRoot(), "Mute")!.click();
    await wait();
    expect(sent.find((s) => s.method === "POST")).toEqual({ method: "POST", url: "/api/monitor/mutes" });
  });

  it("the detectors table shows the repair class, and nothing for an older server", async () => {
    const main = await draw();
    const d = main.all("table").at(-1)!;
    expect(d.all("th").map((x) => x.textContent)).toContain("Repair");
    expect(rowOf(d, "restart-loop").textContent).toContain("fixes alone");
    expect(rowOf(d, "self-update").textContent).toContain("asks you first");
    expect(rowOf(d, "repeated-tool-denial").textContent).not.toContain("undefined");
  });

  it("the page lists the automatic repairs, and leaves them out when there are none", async () => {
    const main = await draw();
    const t = main.all("table").find((x) => x.textContent.includes("correct-labels"))!;
    expect(t.textContent).toContain("Fixes labels.");
    expect(t.textContent).toContain("fixes alone");
    state.repairs = [];
    const none = await draw();
    expect(none.textContent).not.toContain("Automatic repairs");
    expect(none.textContent).not.toContain("null");
  });

  it("the detectors table shows description, inputs with values, none and the last found", async () => {
    const main = await draw();
    const d = main.all("table").at(-1)!;
    const r = rowOf(d, "restart-loop");
    expect(r.textContent).toContain("Runs restart again and again.");
    expect(r.all("input").map((i) => i.value)).toEqual(["5", "10"]);
    const first = r.all("input")[0]!;
    expect([first.attrs.min, first.attrs.max, first.attrs.step]).toEqual(["1", "49", "1"]);
    expect(r.textContent).toContain("Help for Resumes before a restart loop. Default: 5. Allowed: 1 to 49. Takes effect at once.");
    expect(r.textContent).toContain(new Date(iso(8)).toLocaleString());
    expect(rowOf(d, "self-update").textContent).toContain("none");
    expect(rowOf(d, "self-update").textContent).toContain("nothing in the last 30 days");
  });

  it("the detectors table shows owner, threshold, window and next action of an SLO detector, and empty cells for the others", async () => {
    const main = await draw();
    const d = main.all("table").at(-1)!;
    const heads = d.all("th").map((t) => t.textContent);
    for (const h of ["Owner", "Threshold", "Window", "Next action"]) expect(heads).toContain(h);
    const slo = rowOf(d, "repeated-tool-denial");
    for (const t of ["repository owner", "the same tool refused 3 times in one repository", "last 24 hours", "Add the tool to allowed_tools of the step."]) expect(slo.textContent).toContain(t);
    const cells = rowOf(d, "restart-loop").all("td").map((c) => c.textContent);
    expect(cells[2]).toBe(""); // owner
    expect(cells[4]).toBe(""); // window
    expect(cells[5]).toBe(""); // next action
    expect(rowOf(d, "restart-loop").all("input").map((i) => i.value)).toEqual(["5", "10"]);
  });

  it("Save reads the config and sends only the changed threshold; an empty input sends nothing", async () => {
    const main = await draw();
    const r = rowOf(main.all("table").at(-1)!, "restart-loop");
    r.all("input")[0]!.value = "8";
    sent = [];
    bodies = [];
    button(r, "Save")!.click();
    await wait();
    expect(sent.slice(0, 2)).toEqual([{ method: "GET", url: "/api/config" }, { method: "PUT", url: "/api/config" }]);
    expect(bodies[1]).toEqual({ monitor: { restart_loop: { resumes: 8, within_minutes: 10 }, report_to: "o/a" }, other: 1 });
    const again = rowOf((await draw()).all("table").at(-1)!, "restart-loop");
    again.all("input")[1]!.value = "";
    sent = [];
    button(again, "Save")!.click();
    await wait();
    expect(again.textContent).toContain('"Restart loop window (minutes)" needs a number from 1 to 1440.');
    expect(again.all("input")[1]!.attrs["aria-invalid"]).toBe("true");
    expect(sent).toEqual([]);
  });

  it("a value out of range or a fraction is refused with the field and the range", async () => {
    const r = rowOf((await draw()).all("table").at(-1)!, "restart-loop");
    r.all("input")[0]!.value = "50";
    sent = [];
    button(r, "Save")!.click();
    await wait();
    expect(r.textContent).toContain('"Resumes before a restart loop" must be from 1 to 49.');
    expect(r.all("input")[0]!.attrs["aria-invalid"]).toBe("true");
    r.all("input")[0]!.value = "2.5";
    button(r, "Save")!.click();
    await wait();
    expect(r.textContent).toContain("must be a whole number from 1 to 49");
    expect(sent).toEqual([]);
  });

  it("Back to default posts the reset with the drawn version, then reloads; it is disabled when the key is not in the file", async () => {
    state.settings[0].value = 7;
    state.settings[0].stored = true;
    versionOf = { "GET /api/monitor": "v1" };
    const r = rowOf((await draw()).all("table").at(-1)!, "restart-loop");
    const back = button(r, "Back to default (5)")!;
    expect(disabled(back)).toBe(false);
    expect(disabled(button(r, "Back to default (10)"))).toBe(true);
    sent = [];
    bodies = [];
    putVersions = [];
    back.click();
    await wait();
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual(["POST /api/settings/reset", "GET /api/monitor"]);
    expect(bodies[0]).toEqual({ key: "monitor.restart_loop.resumes" });
    expect(putVersions).toEqual(["v1"]);
  });

  it("Back to default says so when the change is not confirmed on disk", async () => {
    state.settings[0].stored = true;
    answers["POST /api/settings/reset"] = { key: "monitor.restart_loop.resumes", removed: true, warning: "it could not be confirmed on disk: after a power cut the old settings may come back" };
    const r = rowOf((await draw()).all("table").at(-1)!, "restart-loop");
    button(r, "Back to default (5)")!.click();
    await wait();
    const toastText = document.getElementById("toast")!.textContent;
    expect(toastText).toContain("but it could not be confirmed on disk: after a power cut the old settings may come back");
    expect(toastText).not.toBe("");
  });

  it("a refused reset shows its message and does not reload", async () => {
    state.settings[0].stored = true;
    fails["POST /api/settings/reset"] = "the settings changed since you loaded them";
    const r = rowOf((await draw()).all("table").at(-1)!, "restart-loop");
    sent = [];
    button(r, "Back to default (5)")!.click();
    await wait();
    expect(r.textContent).toContain("the settings changed since you loaded them");
    expect(sent.map((s) => s.method)).toEqual(["POST"]);
  });

  describe("the Monitor settings section", () => {
    const section = async () => {
      const main = await draw();
      return { main, sec: main.all("section").find((s) => s.all("h2")[0]?.textContent === "Monitor settings")! };
    };
    const field = (sec: FakeElement, label: string) => sec.all("div").find((d) => (d.attrs.class ?? "").split(" ").includes("scf-field") && d.all("label")[0]?.textContent === label)!.all("input")[0]!;
    const forms = (sec: FakeElement) => sec.all("button").filter((b) => b.textContent === "Save");

    it("has Bug-fix changes with the warning, and the Circuit breaker", async () => {
      const { sec } = await section();
      expect(sec.all("h3").map((x) => x.textContent)).toEqual(["Bug-fix changes", "Circuit breaker"]);
      expect(sec.textContent).toContain("written as GitHub issues to this repository");
      expect(sec.all("input")).toHaveLength(8);
    });

    it("saves a limit, refuses a value out of range, and checks report_to", async () => {
      const { sec } = await section();
      sent = [];
      bodies = [];
      field(sec, "Bug stories per day").value = "4";
      forms(sec)[0]!.click();
      await wait();
      expect(bodies[1].monitor.report_limits.per_day).toBe(4);
      expect(sent[1]).toEqual({ method: "PUT", url: "/api/config" });
      const again = (await section()).sec;
      sent = [];
      field(again, "Bug stories per check").value = "4";
      forms(again)[0]!.click();
      await wait();
      expect(again.textContent).toContain('"Bug stories per check" must be from 1 to 3.');
      field(again, "Bug stories per check").value = "1";
      field(again, "Repository for bug stories").value = "nope";
      forms(again)[0]!.click();
      await wait();
      expect(again.textContent).toContain('"Repository for bug stories" must be owner/repo.');
      expect(sent).toEqual([]);
    });

    it("an emptied report_to is sent without the key; Back to default (not set) posts the reset", async () => {
      const { sec } = await section();
      field(sec, "Repository for bug stories").value = "";
      sent = [];
      bodies = [];
      forms(sec)[0]!.click();
      await wait();
      expect(bodies[1].monitor).not.toHaveProperty("report_to");
      sent = [];
      bodies = [];
      button(sec, "Back to default (not set)")!.click();
      await wait();
      expect(bodies[0]).toEqual({ key: "monitor.report_to" });
    });

    it("saves the breaker", async () => {
      const { sec } = await section();
      field(sec, "Breaker: failed fixes").value = "4";
      bodies = [];
      forms(sec)[1]!.click();
      await wait();
      expect(bodies[1].monitor.breaker).toEqual({ new_findings: 5, within_minutes: 60, failed_fixes: 4 });
    });

    it("an answer without settings draws no section and the detectors say none", async () => {
      delete state.settings;
      const { main, sec } = await section();
      expect(sec).toBeUndefined();
      expect(rowOf(main.all("table").at(-1)!, "restart-loop").textContent).toContain("none");
    });
  });

  it("a stale Save sends the version the page was drawn with, and shows the refusal", async () => {
    versionOf = { "GET /api/monitor": "v1", "GET /api/config": "v2" };
    fails["PUT /api/config"] = "the settings changed since you loaded them — reload first";
    const r = rowOf((await draw()).all("table").at(-1)!, "restart-loop");
    button(r, "Save")!.click();
    await wait();
    expect(putVersions).toEqual(["v1"]);
    expect(r.textContent).toContain("reload first");
  });

  it("a server error on Save is shown in the row", async () => {
    fails["PUT /api/config"] = 'invalid config: "resumes" must be at most 49';
    const r = rowOf((await draw()).all("table").at(-1)!, "restart-loop");
    button(r, "Save")!.click();
    await wait();
    expect(r.textContent).toContain('"resumes" must be at most 49');
  });

  it("draws 100 of 150 findings and Show 50 more draws the rest", async () => {
    state.findings = Array.from({ length: 150 }, (_, i) => finding(i + 1000));
    const main = await draw();
    const rows = () => main.all("table")[0]!.all("tr").length - 1;
    expect(rows()).toBe(100);
    button(main, "Show 50 more")!.click();
    expect(rows()).toBe(150);
  });

  it("shows the error when the monitor cannot be read", async () => {
    fails["GET /api/monitor"] = "no";
    expect((await draw()).textContent).toContain("no");
  });
});

describe("the pages", () => {
  it("the admin page links to Problems and the user page does not", async () => {
    const ia = (await import("../ui/ia.js" as string)) as { subnavFor: (r: string, d: string) => { href: string; label: string }[] };
    expect(ia.subnavFor("admin", "administration")).toContainEqual({ id: "problems", href: "#/problems", label: "Problems", section: "operations" });
    expect(readFileSync("ui/user/index.html", "utf8")).not.toContain("#/problems");
  });
});

describe("states", () => {
  const cls = (main: FakeElement, name: string) => main.all("div").filter((d) => (d.attrs.class ?? "").split(" ").includes(name));
  const stale = (main: FakeElement) => main.all("p").filter((p) => (p.attrs.class ?? "").includes("stale-note"));
  const dialog = (text: string) => modalRoot().all("button").find((b) => b.textContent === text);
  const down = () => {
    const inner = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: string, init: any) =>
      url === "/api/monitor" ? { ok: false, status: 500, statusText: "x", json: async () => ({ error: "broken" }) } : inner(url, init);
    return inner;
  };
  const withMute = () => {
    state.findings = [finding(1), finding(4, { state: "muted", mute: { id: "m1", kind: "finding", reason: "noise" } })];
  };
  const withAll = () => {
    state.findings = [finding(21)];
  };

  it("draws a skeleton on the first load", async () => {
    const inner = (globalThis as any).fetch;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    (globalThis as any).fetch = async (url: string, init: any) => {
      if (url === "/api/monitor") await gate;
      return inner(url, init);
    };
    const main = new FakeElement("div");
    const done = ui.renderProblems(main);
    await wait();
    expect(main.all("div").some((d) => d.attrs["aria-busy"] === "true")).toBe(true);
    release();
    await done;
    expect(main.all("div").some((d) => d.attrs["aria-busy"] === "true")).toBe(false);
  });

  it("a failed first load shows an error with Retry, and Retry draws the page", async () => {
    const inner = down();
    const main = await draw();
    const err = cls(main, "state-error")[0]!;
    expect(err.textContent).toContain("The problems could not be loaded.");
    (globalThis as any).fetch = inner;
    button(err, "Retry")!.click();
    await wait();
    expect(cls(main, "state-error")).toHaveLength(0);
    expect(main.textContent).toContain("Detectors");
  });

  it("a failed reload keeps the table and shows a failed stale note; Retry redraws", async () => {
    withMute();
    const main = await draw();
    const inner = down();
    main.all("button").find((b) => b.attrs["aria-label"] === "Reload")!.click();
    await wait();
    expect(rowOf(main, "sentence 4")).toBeDefined();
    expect(stale(main)).toHaveLength(1);
    expect(stale(main)[0]!.attrs.class).toContain("failed");
    (globalThis as any).fetch = inner;
    button(stale(main)[0]!, "Retry")!.click();
    await wait();
    expect(stale(main)).toHaveLength(0);
  });

  it("a slow older reload does not overwrite a newer one", async () => {
    withMute();
    const main = await draw();
    const inner = (globalThis as any).fetch;
    const waiting: (() => void)[] = [];
    let n = 0;
    (globalThis as any).fetch = async (url: string, init: any) => {
      if (url !== "/api/monitor") return inner(url, init);
      const mine = ++n;
      if (mine === 1) await new Promise<void>((r) => waiting.push(r));
      return { ok: true, status: 200, statusText: "x", json: async () => ({ ...state, findings: [finding(mine === 1 ? 9 : 2)] }) };
    };
    const reload = main.all("button").find((b) => b.attrs["aria-label"] === "Reload")!;
    reload.click();
    await wait();
    reload.click();
    await wait();
    waiting.forEach((r) => r());
    await wait();
    expect(main.textContent).toContain("sentence 2");
    expect(main.textContent).not.toContain("sentence 9");
  });

  describe("the problem page", () => {
    const ID = "0000000000000021";
    const FAIL = `GET /api/monitor/findings/${ID}`;

    it("draws a skeleton on the first load", async () => {
      withAll();
      const inner = (globalThis as any).fetch;
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      (globalThis as any).fetch = async (url: string, init: any) => {
        if (url.startsWith("/api/monitor")) await gate;
        return inner(url, init);
      };
      const main = new FakeElement("div");
      const done = ui.renderProblemDetail(main, ID);
      await wait();
      expect(main.all("div").some((d) => d.attrs["aria-busy"] === "true")).toBe(true);
      release();
      await done;
      expect(main.all("div").some((d) => d.attrs["aria-busy"] === "true")).toBe(false);
    });

    it("an unknown id shows the server's sentence and a link back, without Retry", async () => {
      withAll();
      fails[FAIL] = "unknown finding";
      failStatus[FAIL] = 404;
      const main = await drawDetail(ID);
      const err = cls(main, "state-error")[0]!;
      expect(err.textContent).toContain("unknown finding");
      expect(button(err, "Retry")).toBeUndefined();
      expect(err.all("a").find((a) => a.attrs.href === "#/problems")!.textContent).toBe("Back to Problems");
    });

    it("a server error shows Retry and the link, and Retry draws the page", async () => {
      withAll();
      fails[FAIL] = "broken";
      failStatus[FAIL] = 500;
      const main = await drawDetail(ID);
      const err = cls(main, "state-error")[0]!;
      expect(err.textContent).toContain("The problem could not be loaded.");
      expect(err.all("a").some((a) => a.attrs.href === "#/problems")).toBe(true);
      delete fails[FAIL];
      button(err, "Retry")!.click();
      await wait();
      expect(cls(main, "state-error")).toHaveLength(0);
      expect(main.textContent).toContain("Flows: issue-gitflow");
    });

    it("a failed reload keeps the page and shows a failed stale note; Retry redraws", async () => {
      withAll();
      const main = await drawDetail(ID);
      const inner = down();
      button(main, "Mute")!.click();
      modalRoot().all("input")[0]!.value = "noise";
      button(modalRoot(), "Mute")!.click();
      await wait();
      expect(main.textContent).toContain("Flows: issue-gitflow");
      expect(stale(main)).toHaveLength(1);
      expect(stale(main)[0]!.attrs.class).toContain("failed");
      (globalThis as any).fetch = inner;
      button(stale(main)[0]!, "Retry")!.click();
      await wait();
      expect(stale(main)).toHaveLength(0);
    });

    it("the finding missing from the list shows its evidence, a notice and no buttons", async () => {
      state.findings = [];
      const main = await drawDetail(ID);
      expect(main.textContent).toContain("Flows: issue-gitflow");
      expect(main.textContent).toContain("is not in the list of the monitor any more");
      expect(main.all("a").some((a) => a.attrs.href === "#/problems")).toBe(true);
      expect(main.all("button")).toHaveLength(0);
    });
  });

  it("the unreadable switch goes through the dialog", async () => {
    state = { ...base(), state: "unreadable" };
    const main = await draw();
    sent = [];
    button(main, "Switch bug-fix changes on")!.click();
    await wait();
    dialog("Cancel")!.click();
    await wait();
    expect(sent).toEqual([]);
    button(main, "Switch bug-fix changes on")!.click();
    await wait();
    dialog("Switch on")!.click();
    await wait();
    expect(sent[0]!.url).toBe("/api/monitor/on");
  });

  it("no findings is the shared empty state", async () => {
    const main = await draw();
    expect(cls(main, "empty")[0]!.textContent).toBe("No findings.");
  });
});

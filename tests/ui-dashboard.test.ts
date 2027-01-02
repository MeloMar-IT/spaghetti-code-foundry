// test-budget: the file predates this change; alone it takes about 60 s here, 95% of it transforming the dashboard modules; the four new cases take milliseconds.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OUTCOME_DEFINITIONS } from "../src/outcomes.js";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let ui: any;
beforeAll(async () => {
  restore = installFakeDom();
  ui = await import("../ui/dashboard.js" as string);
});
afterAll(() => restore());

describe("byUserCard", () => {
  const cells = (card: FakeElement) => card.all("tr").slice(1).map((r) => r.all("td").map((x) => x.textContent));

  it("shows the six columns, one row per account, with limits as value / limit", () => {
    const card = ui.byUserCard([
      { owner: "u1", name: "Ann", runs: 3, costUsd: 1.5, today: { runs: 2, costUsd: 0.4 }, active: 1, limits: { maxRunsPerDay: 5, maxConcurrent: 2, dailyBudgetUsd: 1 }, atLimit: [] },
      { owner: "u2", name: "Bob", runs: 1, costUsd: 0.25, today: { runs: 2, costUsd: 0.4 }, active: 1, limits: {}, atLimit: [] },
    ]) as FakeElement;
    expect(card.all("h3")[0]!.textContent).toBe("By user");
    expect(card.all("th").map((x) => x.textContent)).toEqual(["Name", "Runs", "Cost", "Runs today", "Active now", "Cost today"]);
    expect(cells(card)).toEqual([["Ann", "3", "$1.50", "2 / 5", "1 / 2", "$0.40 / $1.00"], ["Bob", "1", "$0.25", "2", "1", "$0.40"]]);
  });

  it("marks an account at a limit and names the limit in the title", () => {
    const card = ui.byUserCard([
      { owner: "u1", name: "Ann", runs: 1, costUsd: 0, today: { runs: 5, costUsd: 0 }, active: 0, limits: { maxRunsPerDay: 5 }, atLimit: ["maxRunsPerDay"] },
      { owner: "u2", name: "Bob", runs: 1, costUsd: 0, today: { runs: 1, costUsd: 0 }, active: 0, limits: { maxRunsPerDay: 5 }, atLimit: [] },
    ]) as FakeElement;
    const rows = card.all("tr").slice(1);
    expect(rows[0]!.attrs.class).toContain("at-limit");
    expect(rows[0]!.all("td")[0]!.textContent).toContain("at limit");
    expect(rows[0]!.all("span")[0]!.attrs.title).toContain("Runs per day");
    expect(rows[1]!.attrs.class ?? "").not.toContain("at-limit");
    expect(rows[1]!.textContent).not.toContain("at limit");
  });

  it("keeps the digits of a small daily budget", () => {
    const card = ui.byUserCard([{ owner: "u1", name: "Ann", runs: 1, costUsd: 0, today: { runs: 0, costUsd: 0 }, active: 0, limits: { dailyBudgetUsd: 0.001 }, atLimit: [] }]) as FakeElement;
    expect(cells(card)[0]![5]).toBe("$0.00 / $0.001");
  });

  it("keeps a tiny daily budget readable", () => {
    const card = ui.byUserCard([{ owner: "u1", name: "Ann", runs: 1, costUsd: 0, today: { runs: 0, costUsd: 0 }, active: 0, limits: { dailyBudgetUsd: 1e-7 }, atLimit: [] }]) as FakeElement;
    expect(cells(card)[0]![5]).toBe("$0.00 / $0.0000001");
  });

  it("shows zeros for an old answer without today, active or limits", () => {
    const card = ui.byUserCard([{ owner: "u1", name: "Ann", runs: 3, costUsd: 1.5 }]) as FakeElement;
    expect(cells(card)).toEqual([["Ann", "3", "$1.50", "0", "0", "$0.00"]]);
  });

  it("shows 'deleted user' for an account that is gone and 'no owner' as sent", () => {
    const card = ui.byUserCard([
      { owner: "ghost", name: "deleted account", runs: 1, costUsd: 0.5 },
      { owner: "", name: "no owner", runs: 2, costUsd: 0 },
    ]) as FakeElement;
    expect(card.textContent).toContain("deleted user");
    expect(card.textContent).not.toContain("deleted account");
    expect(card.textContent).toContain("no owner");
  });

  it("shows 'No runs yet.' for an empty list", () => {
    const card = ui.byUserCard([]) as FakeElement;
    expect(card.textContent).toContain("No runs yet.");
    expect(card.all("table")).toHaveLength(0);
  });
});

describe("byRepoCard", () => {
  it("shows runs and cost over 30 days plus today's runs and cost", () => {
    const card = ui.byRepoCard([{ repo: "acme/app", runs: 4, costUsd: 2, today: { runs: 1, costUsd: 0.5 } }]) as FakeElement;
    expect(card.all("th").map((x) => x.textContent)).toEqual(["Repository", "Runs", "Cost", "Runs today", "Cost today"]);
    expect(card.all("tr").slice(1).map((r) => r.all("td").map((x) => x.textContent))).toEqual([["acme/app", "4", "$2.00", "1", "$0.50"]]);
  });

  it("shows zeros for an old answer and 'No runs yet.' for an empty list", () => {
    const old = ui.byRepoCard([{ repo: "a/b", runs: 1, costUsd: 1 }]) as FakeElement;
    expect(old.all("tr")[1]!.all("td").map((x) => x.textContent)).toEqual(["a/b", "1", "$1.00", "0", "$0.00"]);
    expect((ui.byRepoCard([]) as FakeElement).textContent).toContain("No runs yet.");
  });
});

describe("testTimesCard", () => {
  const file = (name: string, slower = false) => ({ file: name, median: 2.44, latest: slower ? 125 : 24.4, samples: 4, slower });
  const repo = (name: string, ...files: unknown[]) => ({ repo: name, reports: 4, files });

  it("shows a visible heading and a table for each repository", () => {
    const card = ui.testTimesCard({ repos: [repo("acme/app", file("a.test.ts")), repo("bob/tool", file("b.test.ts"))], unreadable: 0 }) as FakeElement;
    expect(card.all("h3")[0]!.textContent).toBe("Slowest test files (7 days)");
    expect(card.all("h4").map((x) => x.textContent)).toEqual(["acme/app", "bob/tool"]);
    expect(card.all("h4").some((x) => (x.attrs.class ?? "").includes("sr-only"))).toBe(false);
    expect(card.all("table")).toHaveLength(2);
    expect(card.all("th").map((x) => x.textContent).slice(0, 4)).toEqual(["File", "Median", "Latest", "Runs"]);
    expect(card.all("tr")[1]!.all("td").map((x) => x.textContent)).toEqual(["a.test.ts", "2.4 s", "24 s", "4"]);
  });

  it("marks only a file that got slower", () => {
    const card = ui.testTimesCard({ repos: [repo("acme/app", file("a.test.ts", true), file("b.test.ts"))], unreadable: 0 }) as FakeElement;
    const rows = card.all("tr").slice(1);
    expect(rows[0]!.textContent).toContain("got slower");
    expect(rows[0]!.textContent).toContain("2 min 5 s");
    expect(rows[1]!.textContent).not.toContain("got slower");
  });

  it("has an empty state and counts unreadable reports", () => {
    const text = (unreadable: number) => (ui.testTimesCard({ repos: [], unreadable }) as FakeElement).textContent;
    expect(text(0)).toContain("No test times in the last 7 days.");
    expect(text(0)).not.toContain("could not be read");
    expect((ui.testTimesCard({ repos: [], unreadable: 0 }) as FakeElement).all("table")).toHaveLength(0);
    expect(text(1)).toContain("1 report could not be read.");
    expect(text(2)).toContain("2 reports could not be read.");
  });

  it("writes times in plain words", () => {
    expect([0, 0.004, 2.44, 9.97, 24.4, 59.7, 125].map((s) => ui.secondsText(s))).toEqual(["0.0 s", "0.004 s", "2.4 s", "10 s", "24 s", "1 min 0 s", "2 min 5 s"]);
  });
});

describe("states", () => {
  const realFetch = globalThis.fetch;
  const wait = () => new Promise((r) => setTimeout(r, 10));
  const stats = {
    totals: { runs: 3, succeeded: 2, failed: 1, costUsd: 4 }, byDay: [{ day: "2026-10-01", costUsd: 1, runs: 1 }],
    byFlow: [], byRepo: [{ repo: "acme/app", runs: 1, costUsd: 1 }], byUser: [], failingSteps: [], loops: [],
  };
  const info = { spentToday: 1, dailyBudget: 5, costLimits: true };
  const evals = [{ suite: "suite-a", startedAt: "2026-10-01T09:00:00.000Z", summary: [{ variant: "v1", runs: 2, passRate: 1, avgCostUsd: 0.1, avgTokens: 1000, avgMinutes: 2, avgFixLoops: 0 }, { variant: "v2", runs: 4, passRate: 0.5, qualityRate: 1, skills: { runs: 4, selectionRate: 1, contextRate: 0.75, activationRate: 0.5 }, controls: { runs: 4, okRate: 0.5, policyConformanceRate: 1, evidenceCompletenessRate: 0.75 }, avgCostUsd: 0.1, avgTokens: 1000, avgMinutes: 2, avgFixLoops: 0 }] }];
  const URLS = ["/api/stats", "/api/info", "/api/evals", "/api/watchers", "/api/runs", "/api/clarity", "/api/outcomes", "/api/test-times"];
  const NAMES: Record<string, string> = {
    "/api/stats": "the statistics", "/api/info": "today's spending", "/api/evals": "evals", "/api/watchers": "the watchers", "/api/runs": "the runs", "/api/clarity": "your turn in numbers",
    "/api/outcomes": "the outcomes", "/api/test-times": "the test times",
  };
  const outcomes = { values: { repos: ["acme/app"], flows: [] }, definitions: OUTCOME_DEFINITIONS, measures: OUTCOME_DEFINITIONS.map((d) => ({ id: d.id, value: null, detail: {}, counted: 0, excluded: 1 })) };
  const testTimes = { repos: [{ repo: "acme/app", reports: 3, files: [{ file: "tests/slow.test.ts", median: 2, latest: 5, samples: 3, slower: true }] }], reports: 3, unreadable: 0 };
  let hits: string[];
  let held: Promise<void> | undefined;
  const install = (fail: string[]) => {
    hits = [];
    (globalThis as any).fetch = async (url: string) => {
      const path = url.split("?")[0]!;
      hits.push(path);
      if (held) await held;
      const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: "x", json: async () => body });
      if (fail.includes(path)) return reply({ error: "boom" }, 500);
      const body: Record<string, unknown> = {
        "/api/stats": stats, "/api/info": info, "/api/evals": evals,
        "/api/watchers": [{ id: "w1", source: "issues", github_repo: "o/a", label: "go", enabled: true, state: { name: "running" }, status: { id: "w1", lastActions: [] } }],
        "/api/runs": [], "/api/clarity": null, "/api/outcomes": outcomes, "/api/test-times": testTimes,
        "/api/reliability/rounds": { status: "ok", start: null, now: { from: "a", to: "b", counted: 0, perStory: null, rework: null }, proposals: [] },
      };
      return reply(body[path]);
    };
  };
  const render = async (fail: string[] = []) => {
    install(fail);
    const main = new FakeElement("div");
    await ui.renderDashboard(main);
    return main;
  };
  const errors = (main: FakeElement) => main.all("div").filter((d) => (d.attrs.class ?? "").split(" ").includes("state-error"));
  const heading = (main: FakeElement, text: string) => main.all("h3").some((x) => x.textContent === text);
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  it("mounts one overview page: toolbar head, summary, sections", async () => {
    const main = await render();
    expect(main.children).toHaveLength(1);
    const root = main.children[0] as FakeElement;
    expect(root.getAttribute("class")).toBe("page page-overview");
    expect(root.all("h1").map((x) => x.textContent)).toEqual(["Dashboard"]);
    expect(root.children.map((c) => (c as FakeElement).getAttribute("class"))).toEqual(["toolbar page-head", "page-summary", "page-sections"]);
  });

  it("partNote names the part, is an alert and calls Retry", () => {
    let retried = 0;
    const note = ui.partNote("evals", Object.assign(new Error("boom"), { status: 500 }), () => retried++) as FakeElement;
    expect(note.textContent).toContain("Could not load evals.");
    expect(note.textContent).toContain("The rest of the dashboard is shown.");
    expect(note.attrs.role).toBe("alert");
    note.all("button").find((b) => b.textContent === "Retry")!.click();
    expect(retried).toBe(1);
  });

  it("draws a skeleton while it loads", async () => {
    install([]);
    let release!: () => void;
    held = new Promise<void>((r) => (release = r));
    const main = new FakeElement("div");
    const done = ui.renderDashboard(main);
    await wait();
    expect(main.all("div").some((d) => d.attrs["aria-busy"] === "true")).toBe(true);
    held = undefined;
    release();
    await done;
    expect(main.all("div").some((d) => d.attrs["aria-busy"] === "true")).toBe(false);
  });

  it("with everything loaded it has no error and says when it was updated", async () => {
    const main = await render();
    expect(errors(main)).toHaveLength(0);
    expect(main.all("p").some((p) => (p.attrs.class ?? "") === "stale-note" && p.textContent.startsWith("Updated"))).toBe(true);
  });

  it("shows skill rates of an evaluation variant, and a dash for one without", async () => {
    const main = await render();
    expect(main.all("th").some((t) => t.textContent === "Skills")).toBe(true);
    expect(main.all("th").some((t) => t.textContent === "Quality")).toBe(true);
    const cells = main.all("td").map((t) => t.textContent);
    expect(cells).toContain("selection 100% · context 75% · activation 50%");
    expect(main.all("th").some((t) => t.textContent === "Controls")).toBe(true);
    expect(cells).toContain("ok 50% · policy 100% · evidence 75%");
    expect(cells).toContain("—");
  });

  it.each(URLS)("when %s fails, its part is named and the rest is shown", async (url) => {
    const main = await render([url]);
    const notes = errors(main);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.textContent).toContain(`Could not load ${NAMES[url]}.`);
    expect(notes[0]!.all("button").some((b) => b.textContent === "Retry")).toBe(true);
    if (url === "/api/evals") expect(main.textContent).toContain("By repository");
    else if (url === "/api/stats") expect(heading(main, "Evaluations")).toBe(true);
    else expect(heading(main, "Cost per day")).toBe(true);
    if (url === "/api/watchers") expect(heading(main, "Waiting — what happens next")).toBe(true);
    if (url === "/api/evals") expect(main.textContent).not.toContain("No evaluations yet.");
  });

  it("shows a dash in the tiles of a part that failed", async () => {
    const main = await render(["/api/stats"]);
    const values = main.all("div").filter((d) => d.attrs.class === "tile-value").map((d) => d.textContent);
    expect(values).toEqual(["$1.00", "—", "—", "0"]);
  });

  it("when all eight calls fail, every part is named and each note has Retry", async () => {
    const main = await render(URLS);
    const notes = errors(main);
    expect(notes).toHaveLength(8);
    for (const url of URLS) expect(notes.some((n) => n.textContent.includes(`Could not load ${NAMES[url]}.`))).toBe(true);
    expect(notes.every((n) => n.all("button").some((b) => b.textContent === "Retry"))).toBe(true);
  });

  it("shows the test times, and Retry on their note loads them", async () => {
    const main = await render(["/api/test-times"]);
    expect(heading(main, "Slowest test files (7 days)")).toBe(false);
    install([]);
    errors(main)[0]!.all("button").find((b) => b.textContent === "Retry")!.click();
    await wait();
    expect(hits.filter((u) => u === "/api/test-times")).toHaveLength(1);
    expect(errors(main)).toHaveLength(0);
    expect(heading(main, "Slowest test files (7 days)")).toBe(true);
    expect(main.textContent).toContain("tests/slow.test.ts");
  });

  it("Retry on a note asks the API again and the note goes", async () => {
    const main = await render(["/api/evals"]);
    install([]);
    errors(main)[0]!.all("button").find((b) => b.textContent === "Retry")!.click();
    await wait();
    expect(hits.filter((u) => u === "/api/evals")).toHaveLength(1);
    expect(errors(main)).toHaveLength(0);
    expect(main.textContent).toContain("suite-a");
  });
});

describe("roundsCard", () => {
  const w = (perStory: number | null, rework: number | null, counted: number, extra = {}) => ({ from: "2026-12-01T00:00:00.000Z", to: "2026-12-15T00:00:00.000Z", perStory, rework, counted, ...extra });
  const before = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-15T00:00:00.000Z", counted: 10, rounds: 8, perStory: 0.8 };
  const text = (card: FakeElement) => card.textContent;

  it("shows the start and now rows, and the target line for a person", () => {
    const card = ui.roundsCard({ status: "ok", start: w(1.2, 3, 10), now: w(0.6, 2, 8), proposals: [] }) as FakeElement;
    expect(card.all("h3")[0]!.textContent).toBe("Send-back rounds");
    const rows = card.all("tr").slice(1).map((r) => r.all("td").map((x) => x.textContent));
    expect(rows[0]).toEqual(["At the start (2026-12-01 – 2026-12-15)", "1.2", "3", "10", ""]);
    expect(rows[1]).toEqual(["Now (last 14 days)", "0.6", "2", "8", ""]);
    expect(text(card)).toContain("A person checks this.");
  });

  it("says not measured yet for no start", () => {
    expect(text(ui.roundsCard({ status: "ok", start: null, now: w(null, null, 0), proposals: [] }))).toContain("not measured yet");
  });

  it("says a rule waits for the learned rule while it has no effect time", () => {
    const card = ui.roundsCard({ status: "ok", start: null, now: w(1, 0, 1), proposals: [{ id: "r", label: "Review findings", cause: "review", kind: "rule", at: "2026-12-15T06:00:00.000Z", before }] }) as FakeElement;
    expect(text(card)).toContain("waiting for the learned rule");
  });

  it("says when the proposals are unavailable", () => {
    expect(text(ui.roundsCard({ status: "unavailable", start: null, now: w(null, null, 0), proposals: [] }))).toContain("Proposals unavailable");
  });

  it("shows a rule, a linked check story and a proposal that did not help", () => {
    const card = ui.roundsCard({
      status: "ok", start: null, now: w(1, 0, 1),
      proposals: [
        { id: "r", label: "Review findings", cause: "review", kind: "rule", at: "2026-12-15T06:00:00.000Z", before, effectiveAt: "2026-12-15T06:00:00.000Z" },
        { id: "t", label: "Failing tests", cause: "tests", kind: "check", at: "2026-12-08T06:00:00.000Z", before, story: { repo: "a/b", issue: 4, url: "https://example.invalid/4" }, after: { ...before, perStory: 0.9 }, result: "not_helped" },
      ],
    }) as FakeElement;
    const rows = card.all("tr").slice(4).map((r) => r.all("td").map((x) => x.textContent));
    expect(rows[0]).toEqual(["Review findings", "Rule (learned review rules)", "2026-12-15", "0.8", "—", "measuring until 2026-12-29"]);
    expect(rows[1]).toEqual(["Failing tests", "Check change #4", "2026-12-08", "0.8", "0.9", "did not help"]);
    expect(card.all("a").find((a) => a.textContent === "Check change #4")!.attrs.href).toBe("https://example.invalid/4");
  });
});

describe("deliveryCard", () => {
  const measures = (over: Record<string, unknown> = {}) => ({
    days: 7, deploys: 4, enough: true,
    leadTime: { medianMs: 2 * 3_600_000, p90Ms: 5 * 3_600_000, count: 3, notMatched: 0, noStart: 0 },
    deployFrequency: { perDay: 0.57, count: 4 },
    changeFailureRate: { value: 0.25, failed: 1, count: 4 },
    timeToRestore: { medianMs: 1_800_000, count: 1, open: 0 },
    since: null, partial: false, unreadable: false, ...over,
  });
  const answer = (m: unknown, leftOut = "Nothing is left out.") => ({ window: { days: 7 }, repos: [{ repo: "acme/app", environment: "production", measures: m, leftOut }], leftOut: "Nothing is left out." });
  const rows = (card: FakeElement) => card.all("tr").slice(1).map((r) => r.all("td").map((x) => x.textContent));

  it("shows the four values with their counts from 3 deploys on", () => {
    const card = ui.deliveryCard(answer(measures()), answer(measures({ days: 30 }))) as FakeElement;
    expect(card.all("h3")[0]!.textContent).toBe("Delivery measures");
    expect(card.all("th").map((x) => x.textContent)).toEqual(["Repository", "Window", "Lead time (median · 90th)", "Deploys per day", "Change failure rate", "Time to restore"]);
    expect(rows(card)[0]).toEqual(["acme/app", "7 days", "2 h · 5 h (3)", "0.57 (4)", "25% (1 of 4)", "30 min (1)"]);
    expect(rows(card)).toHaveLength(2);
    expect(card.textContent).toContain("Nothing is left out.");
  });

  it("says not enough data below 3 final deploys, and shows the sentence of what is left out", () => {
    const few = measures({ deploys: 2, enough: false });
    const card = ui.deliveryCard(answer(few, "1 story has no known first-commit time."), answer(few, "1 story has no known first-commit time.")) as FakeElement;
    expect(rows(card)[0]).toEqual(["acme/app", "7 days", "not enough data (2 of 3 deploys)"]);
    expect(card.textContent).toContain("1 story has no known first-commit time.");
    expect(card.textContent).not.toContain("25%");
  });

  it("shows the empty state when no repository has a production environment", () => {
    const empty = { window: { days: 7 }, repos: [], leftOut: "Nothing is left out." };
    expect((ui.deliveryCard(empty, empty) as FakeElement).textContent).toContain("No repository has an environment marked production: true yet.");
  });

  it("keeps the 7-day row and its omission note when the 30-day answer is missing", () => {
    const week = answer(measures(), "1 story has no known first-commit time.");
    const card = ui.deliveryCard(week, undefined) as FakeElement;
    expect(rows(card)).toEqual([["acme/app", "7 days", "2 h · 5 h (3)", "0.57 (4)", "25% (1 of 4)", "30 min (1)"]]);
    expect(card.textContent).toContain("7 days, acme/app: 1 story has no known first-commit time.");
    expect(card.textContent).not.toContain("No repository has an environment marked production");
  });
});

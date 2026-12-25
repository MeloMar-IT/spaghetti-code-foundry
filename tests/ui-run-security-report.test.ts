import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let mod: any;
beforeAll(async () => {
  restore = installFakeDom();
  mod = await import("../ui/run-security-report.js" as string);
});
afterAll(() => restore());

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const story = (n: number, over: any = {}): any => ({
  issue: n, commit: "a".repeat(40), title: `Story ${n}`, runId: "20260101-101010-abcd", evidence: "verified", evidenceNote: "", complete: true,
  checks: [{ step: "merge_scan_gate", kind: "gate", result: "passed", level: "error", newBelow: 1, onBase: 2, scanners: ["semgrep"], findings: [{ level: "error", tool: "t", rule: "r1", file: "a.ts", line: 3, message: "bad" }], truncated: false }],
  acceptances: [{ fingerprint: "f".repeat(64), commit: "a".repeat(40), at: "2026-01-31T12:00:00.000Z", reason: "checked", applied: true, byYou: true }],
  acceptancesDropped: 0, notIncluded: "Fast scans inside the test steps are not part of this report", problems: [], missing: [], findingsTruncated: false, ...over,
});
const view = (stories: any[], over: any = {}): any => ({
  runId: "r1", state: "ready",
  report: { complete: true, missing: [], stories, sbom: { file: "sbom.cdx.json", sha256: "c".repeat(64) }, provenance: { file: "provenance.intoto.json", signed: true }, ...over },
});

describe("securityReportModel", () => {
  it("makes a row with the run, the check, the printed finding and the acceptance", () => {
    const m = mod.securityReportModel(view([story(7)]));
    expect(m).toMatchObject({ show: true, complete: true, total: 1, shown: 1 });
    expect(m.stories[0]).toMatchObject({ title: "#7 Story 7", run: "Run 20260101-101010-abcd", evidence: "verified", complete: true });
    expect(m.stories[0].checks[0]).toContain("merge_scan_gate: passed");
    expect(m.stories[0].findings[0]).toContain("r1 — a.ts:3: bad");
    expect(m.stories[0].acceptances[0]).toContain("by you: checked");
    expect(m.lines.join(" ")).toContain("not recorded by this Foundry");
  });

  it("is hidden when there is no report, and says so when it cannot be read", () => {
    for (const v of [undefined, { state: "none" }, { state: "ready" }]) expect(mod.securityReportModel(v)).toEqual({ show: false });
    expect(mod.securityReportModel({ state: "unreadable" })).toMatchObject({ show: true, text: expect.stringContaining("cannot be read") });
  });

  it("shows what is missing and an incomplete mark, and a story with no run", () => {
    const m = mod.securityReportModel(view([story(1, { runId: null, complete: false, checks: [], problems: ["missing: no finished run of this story was found"] })], { complete: false, missing: ["story #1: no-run"], sbom: { file: "sbom.cdx.json", missing: true } }));
    expect(m.complete).toBe(false);
    expect(m.missing).toEqual(["change #1: no-run"]);
    expect(m.stories[0].run).toBe("No run found");
    expect(m.lines[0]).toContain("missing");
  });

  it("shows the first 100 stories, and all on request", () => {
    const v = view(Array.from({ length: 250 }, (_v, i) => story(i + 1)));
    const m = mod.securityReportModel(v);
    expect([m.stories.length, m.shown, m.total]).toEqual([100, 100, 250]);
    expect(mod.securityReportModel(v, true).stories).toHaveLength(250);
  });
});

describe("securityReportSection", () => {
  const built = async (v: any) => {
    const load = vi.fn(async () => v);
    const section = mod.securityReportSection({ load });
    const node = section.build();
    await flush();
    return { section, node, load };
  };

  it("stays hidden before the load and with no report", async () => {
    expect(mod.securityReportSection({ load: () => new Promise(() => {}) }).build().hidden).toBe(true);
    expect((await built({ state: "none" })).node.hidden).toBe(true);
  });

  it("shows that loading failed, with a button that loads again", async () => {
    let fail = true;
    const load = vi.fn(async () => {
      if (fail) throw new Error("no");
      return view([story(1)]);
    });
    const node = mod.securityReportSection({ load }).build();
    await flush();
    expect(node.hidden).toBe(false);
    expect(node.textContent).toContain("could not be loaded");
    fail = false;
    node.all("button")[0].click();
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(node.textContent).toContain("Complete: every change has verified evidence.");
  });

  it("draws the report as text, an HTML-like title included", async () => {
    const { node } = await built(view([story(7, { title: "<img src=x onerror=alert(1)>" })]));
    expect(node.hidden).toBe(false);
    expect(node.all("h3")[0].textContent).toBe("Security report");
    expect(node.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(node.all("img")).toHaveLength(0);
    expect(node.textContent).toContain("Complete: every change has verified evidence.");
  });

  it("loads again when the run finishes", async () => {
    const { section, load } = await built(view([story(1)]));
    section.update({ finishedAt: "2026-01-31T12:00:00.000Z" }, {});
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
  });
});

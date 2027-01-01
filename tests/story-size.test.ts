import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Comment } from "../src/github.js";
import { briefsOfRuns, planOfRun, planPartOfComment, sizeCommand, type SizeDeps } from "../src/story-size.js";
import { INT64_MAX, isMechanical, isOver, parseSizeLine, storySize } from "../tools/story-size.mjs";

const LIMITS = { smallFiles: 3, smallLines: 150, normalFiles: 8, normalLines: 400, maxFiles: 15, maxLines: 800 };
const sizeOf = (line: string, l = LIMITS) => storySize(parseSizeLine(line), l);

describe("parseSizeLine", () => {
  it("reads the numbers of the last SIZE: line", () => {
    expect(parseSizeLine("x\nSIZE: 3 files, 120 lines\ny")).toEqual({ found: true, files: "3", lines: "120" });
    expect(parseSizeLine("SIZE: 1 files, 1 lines\nSIZE: 4 files, 9 lines")).toEqual({ found: true, files: "4", lines: "9" });
    expect(parseSizeLine("SIZE: 4 files,12 lines")).toMatchObject({ lines: "12" });
    expect(parseSizeLine("SIZE: 4 files, 12 lines\r\n")).toMatchObject({ files: "4", lines: "12" });
  });
  it("ignores an indented line and reports what is missing", () => {
    expect(parseSizeLine(" SIZE: 3 files, 1 lines")).toEqual({ found: false });
    expect(parseSizeLine("SIZE: 120 lines")).toEqual({ found: true });
    expect(parseSizeLine("SIZE: 16 files")).toEqual({ found: true, files: "16" });
    expect(parseSizeLine("SIZE: many files")).toEqual({ found: true });
  });
  it("stays fast on a very long line", () => {
    const long = "SIZE: " + " ".repeat(300_000) + "lines " + "lines ".repeat(50_000);
    expect(parseSizeLine(long)).toEqual({ found: true });
  });
});

describe("isOver", () => {
  it("compares like [ -gt ]: a value it cannot read is not over", () => {
    expect(isOver("16", 15)).toBe(true);
    expect(isOver("15", 15)).toBe(false);
    expect(isOver("16", " 15 ")).toBe(true);
    expect(isOver("16", "+15")).toBe(true);
    expect(isOver("1", "-5")).toBe(true);
    expect(isOver("16", "")).toBe(false);
    expect(isOver("16", "abc")).toBe(false);
    expect(isOver(undefined, 15)).toBe(false);
    expect(isOver(String(INT64_MAX + 1n), 15)).toBe(false);
  });
});

describe("storySize", () => {
  it("gives the size at every limit", () => {
    const table: Array<[string, string]> = [
      ["3 files, 150 lines", "small"], ["4 files, 10 lines", "normal"], ["3 files, 151 lines", "normal"],
      ["8 files, 400 lines", "normal"], ["9 files, 1 lines", "large"], ["1 files, 401 lines", "large"],
      ["15 files, 800 lines", "large"], ["16 files, 1 lines", "split"], ["1 files, 801 lines", "split"],
      ["12 files, 20 lines", "large"], ["2 files, 700 lines", "large"],
    ];
    for (const [line, want] of table) expect(sizeOf(`SIZE: ${line}`).size, line).toBe(want);
  });
  it("splits on one number over the limit even when the other is missing", () => {
    expect(sizeOf("SIZE: 16 files").size).toBe("split");
    expect(sizeOf("SIZE: about, 900 lines").size).toBe("split");
    expect(sizeOf("SIZE: 900 lines").size).toBe("unknown"); // like the gate: a line count needs a "," or a space before it
  });
  it("says unknown, with a reason, when a number is missing", () => {
    expect(sizeOf("SIZE: 3 files")).toEqual({ size: "unknown", reason: "the SIZE: line has no line count" });
    expect(sizeOf("SIZE: about, 30 lines")).toEqual({ size: "unknown", reason: "the SIZE: line has no file count" });
    expect(sizeOf("SIZE: many")).toEqual({ size: "unknown", reason: "the SIZE: line has no numbers" });
    expect(sizeOf("nothing")).toEqual({ size: "unknown", reason: "the plan has no SIZE: line" });
    expect(sizeOf(`SIZE: ${INT64_MAX + 1n} files, 3 lines`).size).toBe("unknown");
  });
});

describe("isMechanical", () => {
  it("reads the MECHANICAL line, or the note of a plan comment", () => {
    expect(isMechanical("a\nMECHANICAL: yes — moves")).toBe(true);
    expect(isMechanical("MECHANICAL: yesterday")).toBe(false);
    expect(isMechanical(" MECHANICAL: yes")).toBe(false);
    expect(isMechanical("**Size:** over the size limit, but mechanical — built as one change")).toBe(true);
  });
});

const plan = (...lines: string[]) => ["## Goal", "x", ...lines, "PLAN_STATUS: READY"].join("\n");
const rec = (id: string, output: string) => ({ id, type: "claude" as const, visit: 1, ok: true, output });
const run = (runId: string, history: Array<ReturnType<typeof rec>>, vars: Record<string, string> = {}) => ({ runId, vars, history });
type FakeRun = ReturnType<typeof run>;

interface Setup {
  runs?: Array<{ runId: string; startedAt: string; githubRepo?: string; issue?: string }>;
  full?: FakeRun[];
  files?: Record<string, string>;
  comments?: Comment[];
  small?: Partial<{ small_files: number }>;
  repoLimits?: { maxFiles?: number; maxCodeLines?: number };
  logins?: string[];
}
const deps = (s: Setup = {}): SizeDeps & { read: string[] } => {
  const read: string[] = [];
  return {
    read,
    runs: () => (s.runs ?? []).map((r) => ({ ...r, dirName: r.runId })),
    loadRun: (id) => (s.full ?? []).find((r) => r.runId === id),
    readFile: (p) => s.files?.[p],
    issueComments: async (repo) => {
      read.push(repo);
      return s.comments ?? [];
    },
    settings: () => ({ small_files: 3, small_lines: 150, normal_files: 8, normal_lines: 400, ...s.small }),
    repoLimits: () => s.repoLimits ?? {},
    defaultLimits: () => ({ maxFiles: 15, maxCodeLines: 800 }),
    foundryLogins: () => s.logins ?? [],
  };
};
const go = async (positionals: string[], o: { repo?: string; json?: boolean }, d: SizeDeps) => {
  const lines: string[] = [];
  const code = await sizeCommand(positionals, o, d, (l) => lines.push(l));
  return { code, lines };
};
const FILE = { "./plan.md": "SIZE: 3 files, 120 lines" };

describe("scf size: a plan file", () => {
  it("prints the size and the limits", async () => {
    const r = await go(["./plan.md"], {}, deps({ files: FILE }));
    expect(r).toEqual({ code: 0, lines: ["small — 3 files, 120 lines (limits: small 3/150, normal 8/400, large 15/800)"] });
  });
  it("prints JSON", async () => {
    const r = await go(["./plan.md"], { json: true }, deps({ files: { "./plan.md": "SIZE: 2 files, 900 lines" } }));
    expect(JSON.parse(r.lines[0] ?? "")).toEqual({
      size: "split", files: 2, lines: 900, mechanical: false, source: "file ./plan.md",
      limits: { small: { files: 3, lines: 150 }, normal: { files: 8, lines: 400 }, large: { files: 15, lines: 800 } },
    });
  });
  it("keeps the size of the numbers for a mechanical plan and says so", async () => {
    const files = { "./plan.md": "SIZE: 40 files, 3000 lines\nMECHANICAL: yes — moves" };
    expect((await go(["./plan.md"], {}, deps({ files }))).lines[0]).toContain("split — 40 files, 3000 lines, mechanical (");
    expect(JSON.parse((await go(["./plan.md"], { json: true }, deps({ files }))).lines[0] ?? "")).toMatchObject({ size: "split", mechanical: true });
  });
  it("uses the settings", async () => {
    const files = { "./plan.md": "SIZE: 5 files, 100 lines" };
    expect((await go(["./plan.md"], {}, deps({ files }))).lines[0]).toMatch(/^normal/);
    expect((await go(["./plan.md"], {}, deps({ files, small: { small_files: 5 } }))).lines[0]).toMatch(/^small/);
  });
  it("says unknown with exit 2 for a damaged SIZE: line", async () => {
    const r = await go(["./plan.md"], {}, deps({ files: { "./plan.md": "SIZE: a few" } }));
    expect(r).toEqual({ code: 2, lines: ["unknown — the SIZE: line has no numbers"] });
    const j = await go(["./plan.md"], { json: true }, deps({ files: { "./plan.md": "SIZE: a few" } }));
    expect(JSON.parse(j.lines[0] ?? "")).toMatchObject({ size: "unknown", files: null, lines: null, reason: "the SIZE: line has no numbers" });
  });
  it("throws on a usage error, a bad --repo and an unknown target", async () => {
    await expect(go([], {}, deps())).rejects.toThrow(/usage: scf size/);
    await expect(go(["./plan.md"], { repo: "not a repo" }, deps({ files: FILE }))).rejects.toThrow(/--repo/);
    await expect(go(["nothing-here"], {}, deps())).rejects.toThrow(/not an issue number, a run id or a plan file/);
  });
});

describe("planOfRun", () => {
  it("takes a READY revision that is newer than the draft, else the draft", () => {
    const draft = plan("SIZE: 1 files, 1 lines");
    const rev = plan("SIZE: 2 files, 2 lines");
    expect(planOfRun(run("r", [rec("plan", draft), rec("revise_plan", rev)]))).toBe(rev);
    expect(planOfRun(run("r", [rec("revise_plan", rev), rec("plan", draft)]))).toBe(draft);
    expect(planOfRun(run("r", [rec("plan", draft), rec("revise_plan", "SIZE: 9 files, 9 lines\nPLAN_STATUS: TOO_BIG")]))).toBe(draft);
    expect(planOfRun(run("r", []))).toBeUndefined();
  });
  it("takes a READY fitted plan that is newer than the draft and the revision, and ignores an older or unfinished one", () => {
    const draft = plan("SIZE: 30 files, 3000 lines");
    const rev = plan("SIZE: 31 files, 3100 lines");
    const fit = plan("SIZE: 18 files, 1000 lines");
    expect(planOfRun(run("r", [rec("plan", draft), rec("fit_plan", fit)]))).toBe(fit);
    expect(planOfRun(run("r", [rec("plan", draft), rec("revise_plan", rev), rec("fit_plan", fit)]))).toBe(fit);
    expect(planOfRun(run("r", [rec("fit_plan", fit), rec("plan", draft)]))).toBe(draft);
    expect(planOfRun(run("r", [rec("plan", draft), rec("revise_plan", rev), rec("fit_plan", fit), rec("revise_plan", rev)]))).toBe(rev);
    expect(planOfRun(run("r", [rec("plan", draft), rec("fit_plan", "SIZE: 1 files, 1 lines\nPLAN_STATUS: NEEDS_INFO")]))).toBe(draft);
  });
});

describe("scf size: a run and an issue", () => {
  it("uses the limits of the run", async () => {
    const full = [run("r-1", [rec("plan", plan("SIZE: 6 files, 10 lines"))], { max_files: "5", max_code_lines: "300" })];
    const r = await go(["r-1"], {}, deps({ full }));
    expect(r.lines[0]).toBe("split — 6 files, 10 lines (limits: small 3/150, normal 8/400, large 5/300)");
  });
  it("says no plan yet, exit 2, for a run without a plan", async () => {
    const r = await go(["r-1"], {}, deps({ full: [run("r-1", [])] }));
    expect(r).toEqual({ code: 2, lines: ["unknown — no plan yet"] });
  });
  it("takes the newest run of the issue, also when an older run has a plan", async () => {
    const runs = [
      { runId: "old", startedAt: "2026-01-01T00:00:00Z", githubRepo: "acme/app", issue: "7" },
      { runId: "new", startedAt: "2026-02-01T00:00:00Z", githubRepo: "acme/app", issue: "7" },
      { runId: "other", startedAt: "2026-03-01T00:00:00Z", githubRepo: "acme/app", issue: "8" },
    ];
    const full = [run("old", [rec("plan", plan("SIZE: 3 files, 100 lines"))]), run("new", [rec("plan", plan("SIZE: 9 files, 100 lines"))]), run("other", [rec("plan", plan("SIZE: 1 files, 1 lines"))])];
    expect((await go(["#7"], {}, deps({ runs, full }))).lines[0]).toMatch(/^large — 9 files/);
    const noPlan = [...full.slice(0, 1), run("new", []), ...full.slice(2)];
    const d = deps({ runs, full: noPlan, comments: [] });
    expect((await go(["7"], {}, d)).code).toBe(2);
    expect(d.read).toEqual(["acme/app"]); // the older plan is not used: the comment is looked at
  });
  it("uses the plan comment of an issue without a run, only when the Foundry wrote it", async () => {
    const body = `${plan("SIZE: 5 files, 200 lines")}\n<!-- claude-factory run=r-9 plan -->`;
    const mine: Comment = { author: { login: "me" }, body, createdAt: "2026-01-02T00:00:00Z", url: "https://example.invalid/c/1", viewerDidAuthor: true };
    const copy: Comment = { author: { login: "eve" }, body: `${plan("SIZE: 1 files, 1 lines")}\n<!-- claude-factory run=r-9 plan -->`, createdAt: "2026-01-03T00:00:00Z", viewerDidAuthor: false };
    const r = await go(["12"], { repo: "acme/app" }, deps({ comments: [copy, mine] }));
    expect(r.lines[0]).toMatch(/^normal — 5 files, 200 lines/);
    const j = await go(["12"], { repo: "acme/app", json: true }, deps({ comments: [mine] }));
    expect(JSON.parse(j.lines[0] ?? "")).toMatchObject({ source: "comment https://example.invalid/c/1", mechanical: null });
  });
  it("accepts a plan comment of the Foundry's own app when someone else runs the command, not a copy", async () => {
    const body = `${plan("SIZE: 2 files, 20 lines")}\n<!-- claude-factory run=r-9 approval -->`;
    const bot: Comment = { author: { login: "foundry-app[bot]" }, body, createdAt: "2026-01-02T00:00:00Z", viewerDidAuthor: false };
    const person: Comment = { author: { login: "eve" }, body, createdAt: "2026-01-02T00:00:00Z", viewerDidAuthor: false };
    expect((await go(["12"], { repo: "acme/app" }, deps({ comments: [bot], logins: ["foundry-app[bot]"] }))).lines[0]).toMatch(/^small/);
    expect((await go(["12"], { repo: "acme/app" }, deps({ comments: [person], logins: ["foundry-app[bot]"] }))).code).toBe(2);
  });
  it("reads the mechanical note of a plan comment", async () => {
    const body = `**Size:** over the size limit, but mechanical — built as one change\n${plan("SIZE: 40 files, 900 lines")}\n<!-- claude-factory run=r-9 plan -->`;
    const c: Comment = { author: { login: "me" }, body, createdAt: "2026-01-02T00:00:00Z", viewerDidAuthor: true };
    expect(JSON.parse((await go(["12"], { repo: "acme/app", json: true }, deps({ comments: [c] }))).lines[0] ?? "")).toMatchObject({ size: "split", mechanical: true });
  });
  it("checks the repositories of an issue over all its runs, not only the newest 50", async () => {
    const runs = Array.from({ length: 50 }, (_, i) => ({ runId: `new-${i}`, startedAt: `2026-02-${String(10 + (i % 10)).padStart(2, "0")}T00:00:${String(i % 60).padStart(2, "0")}Z`, githubRepo: "acme/app", issue: "7" }));
    runs.push({ runId: "old", startedAt: "2026-01-01T00:00:00Z", githubRepo: "acme/other", issue: "7" });
    await expect(go(["7"], {}, deps({ runs }))).rejects.toThrow(/--repo/);
  });
  it("asks for --repo when an issue has no run and no repository is known", async () => {
    const r = await go(["12"], {}, deps());
    expect(r.code).toBe(2);
    expect(r.lines[0]).toContain("--repo");
  });
  it("reads no comment for a local repository", async () => {
    const d = deps();
    const r = await go(["12"], { repo: "local:shop-0123abcd" }, d);
    expect(r).toEqual({ code: 2, lines: ["unknown — no plan yet"] });
    expect(d.read).toEqual([]);
  });
  it("needs --repo when the same issue number has runs in two repositories", async () => {
    const runs = [
      { runId: "a", startedAt: "2026-01-01T00:00:00Z", githubRepo: "acme/app", issue: "7" },
      { runId: "b", startedAt: "2026-01-02T00:00:00Z", githubRepo: "acme/other", issue: "7" },
    ];
    await expect(go(["7"], {}, deps({ runs }))).rejects.toThrow(/--repo/);
    expect((await go(["7"], { repo: "acme/app" }, deps({ runs, full: [run("a", [rec("plan", plan("SIZE: 1 files, 1 lines"))])] }))).code).toBe(0);
  });
  it("uses the limits of the repository's watchers for a plan comment", async () => {
    const body = `${plan("SIZE: 6 files, 10 lines")}\n<!-- claude-factory run=r-9 plan -->`;
    const c: Comment = { author: { login: "me" }, body, createdAt: "2026-01-02T00:00:00Z", viewerDidAuthor: true };
    const r = await go(["12"], { repo: "acme/app" }, deps({ comments: [c], repoLimits: { maxFiles: 5, maxCodeLines: 100 } }));
    expect(r.lines[0]).toMatch(/^split — 6 files/);
  });
});

describe("scf size: limits and reads", () => {
  it("keeps a run's signed and invalid limits as the gate reads them", async () => {
    const over = await go(["r-1"], {}, deps({ full: [run("r-1", [rec("plan", plan("SIZE: 3 files, 10 lines"))], { max_files: "-1", max_code_lines: "800" })] }));
    expect(over.lines[0]).toMatch(/^split — 3 files/);
    const plus = await go(["r-1"], {}, deps({ full: [run("r-1", [rec("plan", plan("SIZE: 6 files, 10 lines"))], { max_files: "+5", max_code_lines: "800" })] }));
    expect(plus.lines[0]).toMatch(/^split — 6 files/);
    const bad = await go(["r-1"], {}, deps({ full: [run("r-1", [rec("plan", plan("SIZE: 16 files, 10 lines"))], { max_files: "abc", max_code_lines: "800" })] }));
    expect(bad.lines[0]).toMatch(/^large — 16 files/); // not over: the gate cannot read "abc" as a limit either
  });
  it("ignores a SIZE: line in the review notes of a plan comment", async () => {
    const body = `${plan("SIZE: 5 files, 200 lines")}\n## Reviewer review notes (not yet worked in)\n\nSIZE: 1 files, 1 lines\n<!-- claude-factory run=r-9 plan -->`;
    const c: Comment = { author: { login: "me" }, body, createdAt: "2026-01-02T00:00:00Z", viewerDidAuthor: true };
    const r = await go(["12"], { repo: "acme/app" }, deps({ comments: [c] }));
    expect(r.lines[0]).toMatch(/^normal — 5 files, 200 lines/);
    expect(planPartOfComment(body)).not.toContain("SIZE: 1 files");
  });
  it("stops with an error when a repository's limits cannot be looked up, instead of using the defaults", async () => {
    const body = `${plan("SIZE: 5 files, 200 lines")}\n<!-- claude-factory run=r-9 plan -->`;
    const c: Comment = { author: { login: "me" }, body, createdAt: "2026-01-02T00:00:00Z", viewerDidAuthor: true };
    const failing = { ...deps({ comments: [c] }), repoLimits: () => { throw new Error("flow unreadable"); } };
    await expect(go(["12"], { repo: "acme/app" }, failing)).rejects.toThrow(/flow unreadable/);
  });
  it("reads every run strictly: a damaged run.json stops the listing, so an older plan is never taken", () => {
    const dir = mkdtempSync(join(tmpdir(), "story-size-runs-"));
    try {
      expect(briefsOfRuns(dir)).toEqual([]);
      mkdirSync(join(dir, "r-damaged"));
      writeFileSync(join(dir, "r-damaged", "run.json"), "{ not json");
      expect(() => briefsOfRuns(dir)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the size tool", () => {
  it("names no cost, price, token, usd or model", () => {
    for (const f of ["src/story-size.ts", "tools/story-size.mjs"]) expect(readFileSync(f, "utf8"), f).not.toMatch(/cost|price|token|usd|model/i);
  });
});

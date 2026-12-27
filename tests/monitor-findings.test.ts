import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixState } from "../src/monitor/fix.js";
import { dayOf, episodeOf, loadFindings, MAX_FINDINGS, mergeFindings, readFindings, saveFindings, type FindingInput } from "../src/monitor/findings.js";

const HOUR = 3_600_000;
const T0 = new Date("2026-10-01T12:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const input = (fingerprint: string, over: Partial<FindingInput> = {}): FindingInput => ({
  detector: "d", fingerprint, severity: "major", summary: "s", evidence: {}, about: "foundry", ...over,
});

describe("mergeFindings", () => {
  it("a new finding, then the same one again (count 2, firstSeen kept)", () => {
    const a = mergeFindings([], [input("x")], T0);
    expect(a.fresh).toHaveLength(1);
    expect(a.findings[0]).toMatchObject({ count: 1, firstSeen: T0.toISOString(), lastSeen: T0.toISOString(), gone: false });
    const b = mergeFindings(a.findings, [input("x")], at(HOUR));
    expect(b.fresh).toHaveLength(0);
    expect(b.findings[0]).toMatchObject({ count: 2, firstSeen: T0.toISOString(), lastSeen: at(HOUR).toISOString() });
  });

  it("is gone after 24 hours without a sighting, and not before", () => {
    const a = mergeFindings([], [input("x")], T0).findings;
    const early = mergeFindings(a, [], at(24 * HOUR - 1));
    expect(early.findings[0]!.gone).toBe(false);
    const late = mergeFindings(a, [], at(24 * HOUR));
    expect(late.findings[0]!.gone).toBe(true);
    expect(late.gone).toHaveLength(1);
    // it is reported as gone once
    expect(mergeFindings(late.findings, [], at(25 * HOUR)).gone).toHaveLength(0);
  });

  it("a resolved fingerprint that is not found is gone at once; others and found ones stay open", () => {
    const a = mergeFindings([], [input("orphan-lock|area|a/b"), input("orphan-lock|area|c/d"), input("orphan-lock|area|e/f")], T0).findings;
    const withReport = a.map((f) => (f.fingerprint.endsWith("a/b") ? { ...f, report: { repo: "o/r", issue: 1, url: "u", at: T0.toISOString(), seen: 1 } } : f));
    const resolved = new Set(["orphan-lock|area|a/b", "orphan-lock|area|e/f"]);
    const m = mergeFindings(withReport, [input("orphan-lock|area|e/f")], at(HOUR), resolved);
    const by = (fp: string) => m.findings.find((f) => f.fingerprint === fp)!;
    expect(by("orphan-lock|area|a/b")).toMatchObject({ gone: true, streak: 0, missedAt: at(HOUR).toISOString() });
    expect(by("orphan-lock|area|c/d").gone).toBe(false);
    expect(by("orphan-lock|area|e/f").gone).toBe(false);
    expect(m.gone.map((f) => f.fingerprint)).toEqual(["orphan-lock|area|a/b"]);
    // without the set nothing changes
    expect(mergeFindings(withReport, [], at(HOUR)).findings.every((f) => !f.gone)).toBe(true);
  });

  it("a gone finding that is seen again is reopened as new", () => {
    const a = mergeFindings([], [input("x")], T0).findings;
    const gone = mergeFindings(a, [], at(25 * HOUR)).findings;
    const back = mergeFindings(gone, [input("x")], at(30 * HOUR));
    expect(back.fresh).toHaveLength(1);
    expect(back.findings).toHaveLength(1);
    expect(back.findings[0]).toMatchObject({ count: 1, gone: false, firstSeen: at(30 * HOUR).toISOString() });
  });

  it("a person's verdict and its item end when the cause changes or the finding comes back after it was gone (#1358)", () => {
    const signIn = input("same-step-failing|sign-in", { evidence: { lines: ["sign-in expired"] } });
    const other = input("same-step-failing|sign-in", { evidence: { lines: ["tests failed in the build"] } });
    const verdict = { at: T0.toISOString(), for: "acme/app", episode: episodeOf(signIn), verdict: "person" as const, todo: "Sign in again." };
    const asked = { ...mergeFindings([], [signIn], T0).findings[0]!, investigation: verdict, needsYou: T0.toISOString() };
    // the same cause next check: the verdict and its item stay
    const same = mergeFindings([asked], [signIn], at(HOUR)).findings[0]!;
    expect(same).toMatchObject({ needsYou: T0.toISOString(), investigation: verdict });
    // a changed cause under the same fingerprint: neither stays, so the reporter asks again
    const changed = mergeFindings([asked], [other], at(HOUR)).findings[0]!;
    expect(changed.investigation).toBeUndefined();
    expect(changed.needsYou).toBeUndefined();
    // gone for a day, then back with the old cause: the old verdict does not come back either
    const gone = mergeFindings([asked], [], at(25 * HOUR)).findings;
    const back = mergeFindings(gone, [signIn], at(30 * HOUR)).findings[0]!;
    expect(back.gone).toBe(false);
    expect(back.investigation).toBeUndefined();
    expect(back.needsYou).toBeUndefined();
  });

  it("prunes gone findings after 30 days", () => {
    const a = mergeFindings([], [input("x")], T0).findings;
    const gone = mergeFindings(a, [], at(25 * HOUR)).findings;
    expect(mergeFindings(gone, [], at(29 * 24 * HOUR)).findings).toHaveLength(1);
    expect(mergeFindings(gone, [], at(31 * 24 * HOUR)).findings).toHaveLength(0);
  });

  it("keeps at most 500: gone ones go first", () => {
    const old = mergeFindings([], Array.from({ length: 5 }, (_, i) => input(`gone${i}`)), T0).findings;
    const gone = mergeFindings(old, [], at(25 * HOUR)).findings;
    const many = Array.from({ length: 500 }, (_, i) => input(`f${i}`));
    const r = mergeFindings(gone, many, at(26 * HOUR));
    expect(r.findings).toHaveLength(500);
    expect(r.findings.some((f) => f.gone)).toBe(false);
    expect(r.dropped).toBe(5);
  });

  it("announces only what it stored when the cap drops findings", () => {
    const r = mergeFindings([], Array.from({ length: 510 }, (_, i) => input(`f${i}`)), T0);
    expect(r.findings).toHaveLength(500);
    expect(r.fresh).toHaveLength(500);
    expect(r.fresh.every((f) => r.findings.includes(f))).toBe(true);
  });

  it("with 510 open findings the 10 with the oldest lastSeen go", () => {
    const first = mergeFindings([], Array.from({ length: 10 }, (_, i) => input(`old${i}`)), T0).findings;
    const r = mergeFindings(first, Array.from({ length: 500 }, (_, i) => input(`new${i}`)), at(HOUR));
    expect(r.findings).toHaveLength(500);
    expect(r.dropped).toBe(10);
    expect(r.findings.some((f) => f.fingerprint.startsWith("old"))).toBe(false);
  });
});

describe("bug story state in findings", () => {
  const report = { repo: "a/b", issue: 5, url: "u", at: T0.toISOString(), seen: 1 };
  const day = (n: number) => new Date(2026, 9, 1 + n, 12);
  const base = () => mergeFindings([], [input("x")], T0).findings;

  it("days holds distinct local days, at most 3 (the latest)", () => {
    let f = mergeFindings([], [input("x")], day(0)).findings;
    f = mergeFindings(f, [input("x")], new Date(day(0).getTime() + HOUR)).findings;
    expect(f[0]!.days).toEqual([dayOf(day(0))]);
    for (const n of [1, 2, 3]) f = mergeFindings(f, [input("x")], day(n)).findings;
    expect(f[0]!.days).toEqual([dayOf(day(1)), dayOf(day(2)), dayOf(day(3))]);
  });

  it("report, due and days survive a re-sighting and a gone, reopened finding", () => {
    const f = [{ ...base()[0]!, report, due: T0.toISOString() }];
    const again = mergeFindings(f, [input("x")], at(HOUR)).findings[0]!;
    expect(again).toMatchObject({ report, due: T0.toISOString() });
    const gone = mergeFindings(f, [], at(25 * HOUR)).findings;
    const back = mergeFindings(gone, [input("x")], at(26 * HOUR)).findings[0]!;
    expect(back).toMatchObject({ report, due: T0.toISOString(), count: 1 });
    expect(back.days!.length).toBeGreaterThanOrEqual(1);
  });

  it("the fields of a shared story are kept; a bad one is dropped and the story stays", () => {
    const shared = { ...report, cause: "a|b|c|d", shares: "x", noNote: true };
    expect(mergeFindings([{ ...base()[0]!, report: shared }], [input("x")], at(HOUR)).findings[0]!.report).toEqual(shared);
    const dir = mkdtempSync(join(tmpdir(), "monitor-findings-"));
    try {
      const file = join(dir, "f.json");
      const bad = { ...report, cause: "", shares: 5, noNote: "yes" };
      const long = { ...report, shares: "x".repeat(1001) };
      writeFileSync(file, JSON.stringify({ version: 1, findings: [shared, bad, long].map((r, i) => ({ ...base()[0]!, fingerprint: `f${i}`, report: r })) }));
      expect(loadFindings(file).findings.map((x) => x.report)).toEqual([shared, report, report]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skipped survives a re-sighting; one that is not a list of short strings is dropped on load", () => {
    const f = [{ ...base()[0]!, skipped: ["off"] }];
    expect(mergeFindings(f, [input("x")], at(HOUR)).findings[0]!.skipped).toEqual(["off"]);
    const dir = mkdtempSync(join(tmpdir(), "monitor-findings-"));
    try {
      const file = join(dir, "f.json");
      const good = base()[0]!;
      writeFileSync(file, JSON.stringify({ version: 1, findings: [{ ...good, skipped: ["off"] }, { ...good, fingerprint: "m", skipped: "off" }, { ...good, fingerprint: "n", skipped: [5] }, { ...good, fingerprint: "o", skipped: ["x".repeat(41)] }] }));
      const r = loadFindings(file).findings;
      expect(r.map((x) => x.skipped)).toEqual([["off"], undefined, undefined, undefined]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fixFailed, quietStart and earlier are carried; quietStart is dropped when a gone finding comes back; bad ones are dropped on load", () => {
    const extra = { fixFailed: { count: 2, at: T0.toISOString() }, quietStart: true, earlier: [{ repo: "a/b", issue: 3 }] };
    const f = [{ ...base()[0]!, ...extra }];
    expect(mergeFindings(f, [input("x")], at(HOUR)).findings[0]).toMatchObject(extra);
    const gone = mergeFindings(f, [], at(25 * HOUR)).findings;
    const back = mergeFindings(gone, [input("x")], at(26 * HOUR)).findings[0]!;
    expect(back.quietStart).toBeUndefined();
    expect(back).toMatchObject({ fixFailed: extra.fixFailed, earlier: extra.earlier });
    const dir = mkdtempSync(join(tmpdir(), "monitor-findings-"));
    try {
      const file = join(dir, "f.json");
      const good = base()[0]!;
      writeFileSync(file, JSON.stringify({ version: 1, findings: [{ ...good, ...extra }, { ...good, fingerprint: "m", fixFailed: { count: 0, at: "x" }, earlier: "no", quietStart: "yes" }, { ...good, fingerprint: "n", earlier: [{ repo: 1 }] }] }));
      const r = loadFindings(file).findings;
      expect(r[0]).toMatchObject(extra);
      expect(r.slice(1).map((x) => [x.fixFailed, x.earlier, x.quietStart])).toEqual([[undefined, undefined, undefined], [undefined, undefined, undefined]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the counted runs of fixFailed over a load, and drops a malformed list only", () => {
    const at0 = T0.toISOString();
    const fixFailed = { count: 2, at: at0, from: at0, runs: [{ run: "r1", at: at0 }] };
    const dir = mkdtempSync(join(tmpdir(), "monitor-findings-"));
    try {
      const file = join(dir, "f.json");
      const good = base()[0]!;
      writeFileSync(file, JSON.stringify({ version: 1, findings: [{ ...good, fixFailed }, { ...good, fingerprint: "m", fixFailed: { count: 1, at: at0, from: "x", runs: [{ run: 1 }] } }] }));
      expect(loadFindings(file).findings.map((f) => f.fixFailed)).toEqual([fixFailed, { count: 1, at: at0 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps more than 1,000 counted runs of fixFailed over a save and a load, with and without from", () => {
    const runs = Array.from({ length: 1001 }, (_, i) => ({ run: `r${i}`, at: at(i * 1000).toISOString() }));
    const last = runs[1000]!.at;
    const list = [
      { ...base()[0]!, fixFailed: { count: 1001, at: last, runs } },
      { ...base()[0]!, fingerprint: "m", fixFailed: { count: 1001, at: last, from: T0.toISOString(), runs } },
    ];
    const dir = mkdtempSync(join(tmpdir(), "monitor-findings-"));
    try {
      const file = join(dir, "f.json");
      saveFindings(list, file);
      const loaded = loadFindings(file).findings;
      expect(loaded.map((f) => f.fixFailed)).toEqual(list.map((f) => f.fixFailed));
      expect(loaded.map((f) => f.fixFailed!.runs!.length)).toEqual([1001, 1001]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a malformed counted list drops its from too", () => {
    const at0 = T0.toISOString();
    const dir = mkdtempSync(join(tmpdir(), "monitor-findings-"));
    try {
      const file = join(dir, "f.json");
      const good = base()[0]!;
      const findings = [[{ run: "r1", at: at0 }, { run: 5 }], "no"].map((runs, i) => ({ ...good, fingerprint: `b${i}`, fixFailed: { count: 2, at: at0, from: at0, runs } }));
      writeFileSync(file, JSON.stringify({ version: 1, findings }));
      expect(loadFindings(file).findings.map((f) => f.fixFailed)).toEqual([{ count: 2, at: at0 }, { count: 2, at: at0 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a stored finding with a report that is not seen gets missedAt; one without is unchanged", () => {
    const withReport = { ...base()[0]!, report };
    const plain = { ...mergeFindings([], [input("y")], T0).findings[0]! };
    const r = mergeFindings([withReport, plain], [], at(HOUR)).findings;
    expect(r.find((f) => f.fingerprint === "x")!.missedAt).toBe(at(HOUR).toISOString());
    expect(r.find((f) => f.fingerprint === "y")).toEqual({ ...plain, streak: 0 });
    expect(r.find((f) => f.fingerprint === "y")!.missedAt).toBeUndefined();
  });

  it("the streak counts checks in a row and a missed check resets it", () => {
    let f = mergeFindings([], [input("x")], T0).findings;
    expect(f[0]!.streak).toBe(1);
    f = mergeFindings(f, [input("x")], at(HOUR)).findings;
    expect(f[0]).toMatchObject({ streak: 2, count: 2 });
    f = mergeFindings(f, [], at(2 * HOUR)).findings;
    expect(f[0]).toMatchObject({ streak: 0, count: 2 });
    f = mergeFindings(f, [input("x")], at(3 * HOUR)).findings;
    expect(f[0]).toMatchObject({ streak: 1, count: 3 });
  });

  it("keeps a gone finding with a report or an owed story after 30 days, so a long outage loses nothing", () => {
    const gone = (extra: object, fp: string) => ({ ...mergeFindings([], [input(fp)], T0).findings[0]!, gone: true, ...extra });
    const r = mergeFindings([gone({ report }, "r"), gone({ due: T0.toISOString() }, "d"), gone({}, "p")], [], at(45 * 24 * HOUR)).findings;
    expect(r.map((f) => f.fingerprint).sort()).toEqual(["d", "r"]);
  });

  it("the cap drops what has neither a report nor a due first", () => {
    const mk = (fp: string, extra: object, gone = true) => ({ ...mergeFindings([], [input(fp)], T0).findings[0]!, gone, ...extra });
    const stored = [mk("r", { report }), mk("d", { due: T0.toISOString() }), mk("o", {}, false), ...Array.from({ length: 500 }, (_, i) => mk(`g${i}`, {}))];
    const r = mergeFindings(stored, [], at(HOUR));
    expect(r.findings).toHaveLength(502); // 500 plain ones, and the two that hold a story
    const names = r.findings.map((f) => f.fingerprint);
    expect(names).toEqual(expect.arrayContaining(["r", "d", "o"]));
    expect(r.dropped).toBe(1);
  });

  it("findings with a story do not crowd out new findings, and new findings do not evict them", () => {
    const mk = (i: number) => ({ ...mergeFindings([], [input(`r${i}`)], T0).findings[0]!, gone: true, report });
    const stories = Array.from({ length: 500 }, (_, i) => mk(i));
    const fresh = Array.from({ length: 10 }, (_, i) => input(`n${i}`));
    const r = mergeFindings(stories, fresh, at(HOUR));
    expect(r.findings.filter((f) => f.fingerprint.startsWith("r"))).toHaveLength(500);
    expect(r.findings.filter((f) => f.fingerprint.startsWith("n"))).toHaveLength(10);
    expect(r.dropped).toBe(0);
  });

  it("only archived findings with a story go when there are more than 1,000 of them, never an owed one", () => {
    const mk = (i: number, extra: object) => ({ ...mergeFindings([], [input(`r${i}`)], new Date(T0.getTime() + i)).findings[0]!, gone: true, report, ...extra });
    const stored = [...Array.from({ length: 1001 }, (_, i) => mk(i, {})), mk(2000, { due: T0.toISOString() })];
    const r = mergeFindings(stored, [], at(HOUR));
    expect(r.findings).toHaveLength(1000);
    expect(r.findings.some((f) => f.fingerprint === "r2000")).toBe(true);
    expect(r.findings.some((f) => f.fingerprint === "r0")).toBe(false);
  });

  describe("the fix state of a story", () => {
    const withFile = (list: unknown[], check: (file: string) => void) => {
      const dir = mkdtempSync(join(tmpdir(), "monitor-findings-"));
      try {
        const file = join(dir, "f.json");
        writeFileSync(file, JSON.stringify({ version: 1, findings: list }));
        check(file);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const sha = "c".repeat(40);
    const T = T0.toISOString();
    const fix = { fixCommit: sha, clockAt: T, clockWhy: "update", workedMs: 5, seenAfter: T, fixedAt: T, fixNote: "due", notedAt: T };

    it("a report with valid fix fields loads and survives a re-sighting", () => {
      withFile([{ ...base()[0]!, report: { ...report, closedAt: T, ...fix } }], (file) => {
        const r = loadFindings(file).findings[0]!;
        expect(r.report).toMatchObject(fix);
        expect(mergeFindings([r], [input("x")], at(HOUR)).findings[0]!.report).toMatchObject(fix);
      });
    });

    it("a report with a malformed field is reduced to the reference the count needs (#2001)", () => {
      const bad = [{ fixCommit: "abc" }, { fixCommit: sha.toUpperCase() }, { clockAt: "x" }, { workedMs: -1 }, { workedMs: "5" }, { clockWhy: "never" }, { fixNote: "yes" }, { notedAt: 5 }, { seenAfter: "no" }, { fixedAt: {} }];
      withFile(bad.map((b, i) => ({ ...base()[0]!, fingerprint: `f${i}`, report: { ...report, ...b } })), (file) => {
        const r = loadFindings(file);
        expect(r.broken).toBe(false);
        expect(r.findings).toHaveLength(bad.length);
        for (const f of r.findings) expect(f.report).toEqual({ repo: report.repo, issue: report.issue, url: report.url, at: report.at, seen: report.seen });
      });
    });

    it("a reduced report keeps a bad seen as 0 and a bad link as empty, and survives a save and a load", () => {
      withFile([{ ...base()[0]!, report: { ...report, seen: "x", url: 5, lookedAt: "x" } }], (file) => {
        const first = loadFindings(file).findings;
        expect(first[0]!.report).toEqual({ repo: report.repo, issue: report.issue, url: "", at: report.at, seen: 0 });
        saveFindings(first, file);
        expect(loadFindings(file).findings[0]!.report).toEqual(first[0]!.report);
      });
    });

    it("keeps the place a story held (#2021) on a full and on a reduced report, and drops a malformed one alone", () => {
      const rs = `rs-${"a".repeat(24)}`;
      withFile([{ ...base()[0]!, report: { ...report, reservation: rs } }], (file) => {
        const first = loadFindings(file).findings;
        expect(first[0]!.report?.reservation).toBe(rs);
        saveFindings(first, file);
        expect(loadFindings(file).findings[0]!.report?.reservation).toBe(rs);
      });
      withFile([{ ...base()[0]!, report: { ...report, reservation: "nope", fixCommit: sha } }], (file) => {
        const r = loadFindings(file).findings[0]!.report!;
        expect(r.fixCommit).toBe(sha);
        expect(r).not.toHaveProperty("reservation");
      });
      withFile([{ ...base()[0]!, report: { ...report, reservation: rs, lookedAt: "x" } }], (file) => {
        expect(loadFindings(file).findings[0]!.report).toEqual({ repo: report.repo, issue: report.issue, url: report.url, at: report.at, seen: report.seen, reservation: rs });
      });
    });

    it("earlier loads with and without url and closedAt; a malformed one is dropped, the entry stays", () => {
      const earlier = [{ repo: "a/b", issue: 3 }, { repo: "a/b", issue: 4, url: "https://github.com/a/b/issues/4", closedAt: T }, { repo: "a/b", issue: 5, url: 7, closedAt: "x" }];
      withFile([{ ...base()[0]!, earlier }], (file) => {
        expect(loadFindings(file).findings[0]!.earlier).toEqual([{ repo: "a/b", issue: 3 }, earlier[1], { repo: "a/b", issue: 5 }]);
      });
    });

    it("a file written by the version before loads unchanged, and its closed story is waiting", () => {
      const old = { ...base()[0]!, report: { ...report, closedAt: T }, earlier: [{ repo: "a/b", issue: 2 }] };
      withFile([old], (file) => {
        const r = loadFindings(file).findings[0]!;
        expect(r.report).toEqual(old.report);
        expect(r.earlier).toEqual(old.earlier);
        expect(fixState(r.report!)).toBe("waiting");
      });
    });
  });

  it("a file without the new fields loads; malformed ones are dropped and the file stays", () => {
    const dir = mkdtempSync(join(tmpdir(), "monitor-findings-"));
    try {
      const file = join(dir, "f.json");
      const good = base()[0]!;
      const old = { ...good };
      delete (old as { days?: string[] }).days;
      writeFileSync(file, JSON.stringify({ version: 1, findings: [old, { ...good, fingerprint: "m", days: "x", due: 5, report: { issue: "no" }, missedAt: {} }] }));
      const r = loadFindings(file);
      expect(r.broken).toBe(false);
      expect(r.findings).toHaveLength(2);
      const m = r.findings.find((f) => f.fingerprint === "m")!;
      expect(m.days).toBeUndefined();
      expect(m.due).toBeUndefined();
      expect(m.report).toBeUndefined();
      expect(m.missedAt).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the findings file", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "monitor-findings-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("carries a stored investigation to the next check, and reads back only its well-formed fields", () => {
    const file = join(dir, "f.json");
    const first = mergeFindings([], [input("x")], T0).findings[0]!;
    const investigation = { at: T0.toISOString(), for: "acme/app", episode: episodeOf(input("x")), verdict: "person" as const, todo: "Sign in again." };
    const merged = mergeFindings([{ ...first, investigation }], [input("x")], at(HOUR)).findings[0]!;
    expect(merged.investigation).toEqual(investigation);
    saveFindings([{ ...merged, investigation: { ...investigation, todo: "x".repeat(301), where: [1] as unknown as string[] } }], file);
    expect(loadFindings(file).findings[0]!.investigation).toEqual({ at: T0.toISOString(), for: "acme/app", episode: investigation.episode, verdict: "person" });
    saveFindings([{ ...merged, investigation: { ...investigation, verdict: "other" as "bug" } }], file);
    expect(loadFindings(file).findings[0]!.investigation).toBeUndefined();
  });

  it("a person verdict stored without an episode (from before #1358) takes its item with it, so a later change is asked again (save, load, merge)", () => {
    const file = join(dir, "f.json");
    const first = mergeFindings([], [input("x", { evidence: { lines: ["sign-in expired"] } })], T0).findings[0]!;
    const legacy = { ...first, needsYou: T0.toISOString(), investigation: { at: T0.toISOString(), for: "acme/app", verdict: "person" as const, todo: "Sign in again." } };
    saveFindings([legacy as unknown as typeof first], file);
    const loaded = loadFindings(file).findings[0]!;
    expect(loaded.investigation).toBeUndefined();
    expect(loaded.needsYou).toBeUndefined();
    // the same file read again: nothing is left to exclude the finding
    expect(loadFindings(file).findings[0]!.needsYou).toBeUndefined();
    // a changed cause, and the finding back after it was gone: no stale item is carried
    const changed = mergeFindings([loaded], [input("x", { evidence: { lines: ["tests failed in the build"] } })], at(HOUR)).findings[0]!;
    expect(changed.needsYou).toBeUndefined();
    const gone = mergeFindings([loaded], [], at(25 * HOUR)).findings;
    const back = mergeFindings(gone, [input("x", { evidence: { lines: ["sign-in expired"] } })], at(30 * HOUR)).findings[0]!;
    expect(back.needsYou).toBeUndefined();
    expect(back.investigation).toBeUndefined();
  });

  it("a stored non-person verdict without an episode keeps the needs-you flag it has (only a person's item is tied to its verdict)", () => {
    const file = join(dir, "f.json");
    const first = mergeFindings([], [input("x")], T0).findings[0]!;
    saveFindings([{ ...first, needsYou: T0.toISOString(), investigation: { at: T0.toISOString(), verdict: "bug" as const, cause: "x" } } as unknown as typeof first], file);
    expect(loadFindings(file).findings[0]!.needsYou).toBe(T0.toISOString());
  });

  it("a missing file loads as empty and leaves nothing behind", () => {
    const file = join(dir, "f.json");
    expect(loadFindings(file)).toEqual({ findings: [], broken: false });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a broken file loads as empty and its bytes are kept in .broken", () => {
    for (const bytes of ["{not json", JSON.stringify({ findings: [{ nope: 1 }] })]) {
      const file = join(dir, "f.json");
      writeFileSync(file, bytes);
      expect(loadFindings(file)).toEqual({ findings: [], broken: true });
      expect(existsSync(file)).toBe(false);
      expect(readFileSync(`${file}.broken`, "utf8")).toBe(bytes);
    }
  });

  it("readFindings on a broken file says broken and leaves the file alone", () => {
    const file = join(dir, "f.json");
    writeFileSync(file, "{not json");
    expect(readFindings(file)).toEqual({ findings: [], broken: true });
    expect(readFileSync(file, "utf8")).toBe("{not json");
    expect(existsSync(`${file}.broken`)).toBe(false);
    expect(readFindings(join(dir, "missing.json"))).toEqual({ findings: [], broken: false });
  });

  it("keeps autoDemote on an open finding, drops it when the finding is gone and reopened, and holds it against the cap", () => {
    const a = mergeFindings([], [input("x", { severity: "critical" })], T0);
    a.fresh[0]!.autoDemote = { at: T0.toISOString(), left: [] };
    const b = mergeFindings(a.findings, [input("x", { severity: "critical" })], at(HOUR));
    expect(b.findings[0]!.autoDemote).toEqual({ at: T0.toISOString(), left: [] });
    const missed = mergeFindings(b.findings, [], at(2 * HOUR));
    expect(missed.findings[0]!.autoDemote).toBeDefined();
    const gone = mergeFindings(b.findings, [], at(30 * HOUR));
    const back = mergeFindings(gone.findings, [input("x", { severity: "critical" })], at(31 * HOUR));
    expect(back.fresh).toHaveLength(1);
    expect(back.findings[0]!.autoDemote).toBeUndefined();
    // over the cap, the marked open finding is kept even though it was seen longest ago
    const many = Array.from({ length: MAX_FINDINGS + 5 }, (_, i) => input(`p${i}`));
    const full = mergeFindings(a.findings, many, at(HOUR));
    expect(full.findings.find((f) => f.fingerprint === "x")?.autoDemote).toBeDefined();
  });

  it("drops a malformed autoDemote when reading", () => {
    const file = join(dir, "f.json");
    const { findings } = mergeFindings([], [input("x"), input("y")], T0);
    saveFindings([{ ...findings[0]!, autoDemote: { at: T0.toISOString(), left: ["flows:f"] } }, { ...findings[1]!, autoDemote: { at: "nope", left: [1] } as never }], file);
    const read = readFindings(file).findings;
    expect(read.find((f) => f.fingerprint === "x")!.autoDemote).toEqual({ at: T0.toISOString(), left: ["flows:f"] });
    expect(read.find((f) => f.fingerprint === "y")!.autoDemote).toBeUndefined();
  });

  it("save then load gives the same data, and no .tmp file is left", () => {
    const file = join(dir, "sub", "f.json");
    const { findings } = mergeFindings([], [input("x", { evidence: { counts: { n: 2 }, lines: ["l"] } })], T0);
    saveFindings(findings, file);
    expect(loadFindings(file)).toEqual({ findings, broken: false });
    expect(readdirSync(join(dir, "sub")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

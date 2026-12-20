import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { attemptLine, attemptsFile, attemptsOf, changedFiles, fixCommitsOf, lostFixCommits, recoverEarlierCommits, triedBeforeLines, withChanged, withEarlierCommits, type Attempt } from "../src/monitor/attempts.js";
import { keepEarlier } from "../src/monitor/breaker.js";
import { joinStory } from "../src/monitor/cause.js";
import type { Names } from "../src/monitor/clean.js";
import { forgetFix } from "../src/monitor/fix.js";
import { loadFindings, saveFindings, type EarlierStory, type Finding } from "../src/monitor/findings.js";
import { FixRunReads, READ_COOLDOWN_MS } from "../src/monitor/fix-reads.js";

const TARGET = "acme/app";
const SHA = "a".repeat(40);
const NAMES: Names = { target: TARGET, users: [], emails: [], repos: [], watchers: [], complete: true };
const WITH_USER: Names = { ...NAMES, users: ["Marvin Gardenia"] };
const story = (issue: number, over: Record<string, unknown> = {}) => ({ repo: TARGET, issue, url: `https://github.com/${TARGET}/issues/${issue}`, at: "2026-12-01T00:00:00.000Z", seen: 1, closedAt: "2026-12-02T00:00:00.000Z", ...over });
type Hist = Pick<Finding, "earlier" | "report">;
const hist = (h: Record<string, unknown>) => h as unknown as Hist;

describe("attemptsOf", () => {
  it("lists the earlier stories oldest first, at most 2, and puts the current closed story last", () => {
    const f = hist({ earlier: [story(5), story(6), story(7)], report: story(8, { seenAfter: "2026-12-05T00:00:00.000Z" }) });
    expect(attemptsOf(f, TARGET).map((a) => a.issue)).toEqual([7, 8]);
  });

  it("skips stories of another repository, open ones and muted ones, and the same story twice", () => {
    const f = hist({
      earlier: [story(1, { repo: "other/app" }), story(2, { closedAt: undefined }), story(3)],
      report: story(3, { attempt: { title: "Newer entry wins" }, changed: ["src/a.ts"] }),
    });
    expect(attemptsOf(f, TARGET)).toEqual([expect.objectContaining({ issue: 3, title: "Newer entry wins", changed: ["src/a.ts"] })]);
    expect(attemptsOf(hist({ report: story(4, { muted: true }) }), TARGET)).toEqual([]);
    expect(attemptsOf(hist({}), TARGET)).toEqual([]);
  });

  it("carries the clock and the time the problem came back", () => {
    const [a] = attemptsOf(hist({ report: story(9, { clockAt: "2026-12-03T00:00:00.000Z", clockWhy: "update", seenAfter: "2026-12-04T00:00:00.000Z" }) }), TARGET);
    expect(a).toMatchObject({ watchingSince: "2026-12-03T00:00:00.000Z", clockWhy: "update", cameBack: "2026-12-04T00:00:00.000Z" });
  });
});

describe("what is shown", () => {
  const full: Attempt = {
    issue: 12, title: "Stop the restart loop", cause: "The run is resumed at once.", changed: ["src/a.ts", "src/b.ts"],
    closedAt: "2026-12-10T08:00:00.000Z", watchingSince: "2026-12-10T09:00:00.000Z", clockWhy: "restart", cameBack: "2026-12-11T10:00:00.000Z",
  };

  it("attemptsFile has every field", () => {
    const text = attemptsFile([full], NAMES);
    for (const part of ["Story #12", "Title: Stop the restart loop", "The run is resumed at once.", "src/a.ts, src/b.ts", "Closed: 2026-12-10", "Watching the fix since: 2026-12-10 (the server restarted)", "came back: 2026-12-11"]) {
      expect(text.toLowerCase()).toContain(part.toLowerCase());
    }
    expect(attemptsFile([{ issue: 3 }], NAMES)).toContain("(not known)");
  });

  it("triedBeforeLines names the story, the files and the day it came back", () => {
    expect(triedBeforeLines([full], NAMES)).toEqual(['Story #12 ("Stop the restart loop") was closed on 2026-12-10; its fix changed `src/a.ts`, `src/b.ts`; the problem came back on 2026-12-11.']);
  });

  it("makes a stored title plain: no hidden comment, mention or markup", () => {
    const [line] = triedBeforeLines([{ issue: 1, title: "Fix <!-- x --> for @someone `now`" }], NAMES);
    expect(line).not.toContain("<!--");
    expect(line).not.toContain("@someone");
    expect(line).not.toContain("`now`");
  });

  it("leaves out an unsafe path, and a path or title that holds a name of this install", () => {
    const a: Attempt = { issue: 2, title: "Gardenia hotfix for the loop", changed: ["../etc/passwd", "/abs/path.ts", "src/ok.ts", "src/marvin.ts", "a b.ts"] };
    const [line] = triedBeforeLines([a], WITH_USER);
    expect(line).toContain("`src/ok.ts`");
    for (const bad of ["passwd", "/abs", "marvin", "a b", "Gardenia"]) expect(line).not.toContain(bad);
    // A name registered only now: the same stored title was fine before.
    expect(triedBeforeLines([a], NAMES)[0]).toContain("Gardenia hotfix");
    expect(attemptsFile([a], WITH_USER)).not.toMatch(/gardenia|marvin|passwd/i);
  });

  it("says when the files are not known", () => {
    expect(triedBeforeLines([{ issue: 4, title: "A title that is long enough" }], NAMES)[0]).toContain("not known");
  });

  it("attemptLine is at most 200 characters and says so when nothing is known", () => {
    expect(attemptLine(full, NAMES)).toBe('"Stop the restart loop" — changed 2 files (src/a.ts, src/b.ts) — came back 2026-12-11');
    expect(attemptLine({ issue: 1, title: "x".repeat(500), changed: Array.from({ length: 10 }, (_, i) => `src/dir/file-number-${i}.ts`), cameBack: full.cameBack }, NAMES).length).toBeLessThanOrEqual(200);
    expect(attemptLine({ issue: 1 }, NAMES)).toBe("no record of what it tried");
    expect(attemptLine({ issue: 1, title: "Gardenia" }, WITH_USER)).toBe("no record of what it tried");
  });
});

describe("changedFiles", () => {
  it("reads bare paths from numstat, binary files too, at most 10", async () => {
    let args: string[] = [];
    const out = ["3\t1\tsrc/a.ts", "-\t-\tassets/logo.png", ...Array.from({ length: 12 }, (_, i) => `1\t0\tsrc/f${i}.ts`), ""].join("\0");
    const files = await changedFiles(SHA, "/repo", async (a) => ((args = a), out));
    expect(files).toHaveLength(10);
    expect(files!.slice(0, 2)).toEqual(["src/a.ts", "assets/logo.png"]);
    // The commit is checked, and the call has no shell string.
    expect(args).toEqual(["diff", "--numstat", "-z", "--no-renames", `${SHA}^1`, SHA]);
  });

  it("drops a path that is not a plain relative path", async () => {
    const out = ["1\t1\ttab\tname.ts", "1\t1\t../outside.ts", "1\t1\t/abs.ts", "1\t1\tsrc/{a => b}.ts", "1\t1\ta b.ts", "1\t1\tline\nbreak.ts", "1\t1\tsrc/ok.ts", ""].join("\0");
    expect(await changedFiles(SHA, "/repo", async () => out)).toEqual(["src/ok.ts"]);
  });

  it("takes nothing from a record in the rename format (rename detection is off)", async () => {
    expect(await changedFiles(SHA, "/repo", async () => "1\t0\t\0src/old.ts\0src/new.ts\0")).toEqual([]);
  });

  it("lists the old and the new path of a rename-only commit of a real repository (#1430)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "monitor-rename-"));
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null" };
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8" }).trim();
    try {
      git("init", "-q", "-b", "main");
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "src", "old.ts"), "export const a = 1;\n");
      git("add", "-A");
      git("commit", "-q", "-m", "one");
      git("mv", "src/old.ts", "src/new.ts");
      git("commit", "-q", "-m", "two");
      const files = await changedFiles(git("rev-parse", "HEAD"), dir);
      expect(files?.sort((a, b) => a.localeCompare(b))).toEqual(["src/new.ts", "src/old.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives undefined for a commit that is not 40 hex digits, without running git", async () => {
    let called = false;
    for (const bad of ["abc", "$(touch x)", `${SHA}; ls`, "A".repeat(40)]) {
      expect(await changedFiles(bad, "/repo", async () => ((called = true), ""))).toBeUndefined();
    }
    expect(called).toBe(false);
  });

  it("gives undefined when git fails, and [] for an empty change", async () => {
    expect(await changedFiles(SHA, "/repo", async () => { throw new Error("bad revision"); })).toBeUndefined();
    expect(await changedFiles(SHA, "/repo", async () => "")).toEqual([]);
  });
});

describe("the fix commits of a finding (#1430)", () => {
  const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => x.repeat(40)) as [string, string, string, string];
  const full = (h: Record<string, unknown>) => h as unknown as Finding;

  it("fixCommitsOf holds every commit and lists the unread ones of the target, each once", () => {
    const f = hist({
      earlier: [story(1, { fixCommit: b }), story(2, { fixCommit: c, changed: [] }), story(3, { fixCommit: d, repo: "other/app" }), story(4), story(5, { fixCommit: a })],
      report: story(8, { fixCommit: a }),
    });
    const got = fixCommitsOf(f, TARGET);
    expect(got.unread).toEqual([a, b]);
    expect(got.held).toEqual([a, b, c, d]);
    expect(fixCommitsOf(hist({ report: story(9, { fixCommit: a, muted: true }) }), TARGET)).toEqual({ held: [a], unread: [] });
  });

  it("withChanged fills the story and the earlier stories, and leaves the rest as they are", () => {
    const hit = full({ report: story(8, { fixCommit: a }), earlier: [story(1, { fixCommit: b }), story(2, { fixCommit: b, changed: [] }), story(3, { fixCommit: b, repo: "other/app" })] });
    const miss = full({ report: story(9, { fixCommit: c }), earlier: [story(4)] });
    const [x, y] = withChanged([hit, miss], new Map([[a, ["src/a.ts"]], [b, ["src/b.ts"]]]), TARGET);
    expect(x!.report!.changed).toEqual(["src/a.ts"]);
    expect(x!.earlier!.map((e) => e.changed)).toEqual([["src/b.ts"], [], undefined]);
    expect(x!.earlier![1]).toBe(hit.earlier![1]);
    expect(x!.earlier![2]).toBe(hit.earlier![2]);
    expect(y).toBe(miss);
  });
});

describe("lost fix commits of earlier stories (#1616)", () => {
  const earlier = (issue: number, over: Partial<EarlierStory> = {}): EarlierStory => ({
    repo: TARGET, issue, url: `https://github.com/${TARGET}/issues/${issue}`, closedAt: "2026-12-02T00:00:00.000Z", ...over,
  });
  const finding = (list: EarlierStory[]): Finding => ({
    detector: "restart-loop", fingerprint: "restart-loop|a", severity: "critical", summary: "s", about: "foundry",
    evidence: { counts: { runs: 2 } }, firstSeen: "2026-12-01T00:00:00.000Z", lastSeen: "2026-12-01T00:00:00.000Z",
    count: 1, gone: false, streak: 1, earlier: list,
  });
  const other = "b".repeat(40);

  it("lists only closed stories of the target with neither a commit nor files", () => {
    const list = [
      earlier(1), earlier(2, { repo: "other/app" }), earlier(3, { closedAt: undefined }),
      earlier(4, { fixCommit: SHA }), earlier(5, { changed: [] }), earlier(6, { repo: TARGET.toUpperCase() }),
    ];
    expect(lostFixCommits(list, TARGET).map((e) => e.issue)).toEqual([1, 6]);
    expect(lostFixCommits([], TARGET)).toEqual([]);
  });

  it("sets the recovered commit and keeps every other entry as it is", () => {
    const f = finding([earlier(1), earlier(2, { fixCommit: SHA }), earlier(1, { repo: "other/app" }), earlier(3, { changed: ["src/a.ts"] })]);
    const out = withEarlierCommits(f, new Map([[1, other], [2, other], [3, other]]), TARGET);
    expect(out.earlier![0]).toMatchObject({ issue: 1, fixCommit: other });
    for (const i of [1, 2, 3]) expect(out.earlier![i]).toBe(f.earlier![i]);
  });

  it("gives the same finding when there is nothing to set, also for a text that is no commit", () => {
    const f = finding([earlier(1)]);
    expect(withEarlierCommits(f, new Map(), TARGET)).toBe(f);
    expect(withEarlierCommits(f, new Map([[2, SHA]]), TARGET)).toBe(f);
    expect(withEarlierCommits(f, new Map([[1, "main"]]), TARGET)).toBe(f);
  });

  describe("recoverEarlierCommits", () => {
    /** A fake loader: every run gives `commit` unless the run is in `none`. Records the runs it was asked for. */
    const fake = (commit: string | undefined) => {
      const loaded: string[] = [];
      const load = (dir: string) => {
        loaded.push(dir);
        return commit;
      };
      return { loaded, load };
    };
    const opts = (limit = 10) => ({ limit, yieldEvery: 25, pause: async () => undefined });
    const runsOf = (e: EarlierStory) => [`run-${e.issue}-new`, `run-${e.issue}-old`];

    it("reads one run per story, once when findings share it, and sets the commit on both", async () => {
      const { loaded, load } = fake(other);
      const out = await recoverEarlierCommits([finding([earlier(101)]), finding([earlier(101)])], TARGET, runsOf, load, opts());
      expect(loaded).toEqual(["run-101-new"]);
      expect(out.map((f) => f.earlier![0])).toEqual([{ ...earlier(101), fixCommit: other }, { ...earlier(101), fixCommit: other }]);
    });

    it("reads at most the limit of runs per call, and skips a story without a run", async () => {
      const { loaded, load } = fake(undefined);
      const list = Array.from({ length: 12 }, (_, i) => earlier(401 + i));
      const noRun = (e: EarlierStory) => (e.issue === 401 ? [] : runsOf(e));
      await recoverEarlierCommits([finding(list)], TARGET, noRun, load, opts(10));
      expect(loaded).toHaveLength(10);
      expect(loaded).not.toContain("run-401-new");
    });

    it("returns the same findings when nothing is recovered, and never reads a story that has its commit", async () => {
      const { loaded, load } = fake(undefined);
      const f = finding([earlier(1), earlier(2, { fixCommit: SHA })]);
      const out = await recoverEarlierCommits([f], TARGET, runsOf, load, opts());
      expect(out[0]).toBe(f);
      expect(loaded).toEqual(["run-1-new"]);
    });

    it("reads a story never tried before one with a failed read, and the oldest failed read first (#1642)", async () => {
      const { loaded, load } = fake(undefined);
      const tried: Record<string, number> = { "run-1-new": 300, "run-3-new": 100, "run-4-new": 100, "run-5-new": 200 };
      const list = Array.from({ length: 5 }, (_, i) => earlier(1 + i));
      await recoverEarlierCommits([finding(list)], TARGET, runsOf, load, { ...opts(3), lastTry: (d) => tried[d] ?? 0 });
      expect(loaded).toEqual(["run-2-new", "run-3-new", "run-4-new"]);
    });

    it("recovers an eleventh readable story while ten unreadable ones come first (#1642)", async () => {
      const reads = new FixRunReads(() => undefined);
      // A finding keeps at most 10 earlier stories: the eleventh is in a second one.
      let findings = [finding(Array.from({ length: 10 }, (_, i) => earlier(501 + i))), finding([earlier(511)])];
      const loaded: string[] = [];
      const get = (d: string) => {
        loaded.push(d);
        if (d !== "run-511-new") throw new Error("run.json cannot be read");
        return { history: [{ id: "hotfix_done", ok: true, output: `MAIN: ${other}` }] };
      };
      const counts: number[] = [];
      for (const call of [0, 1]) {
        const now = (call + 1) * READ_COOLDOWN_MS; // never 0: that means "never tried"
        loaded.length = 0;
        const readable = (e: EarlierStory) => runsOf(e).filter((d) => reads.readable(d, now));
        findings = await recoverEarlierCommits(findings, TARGET, readable, (d) => reads.load(d, get, now), { ...opts(10), lastTry: (d) => reads.lastTry(d) });
        counts.push(loaded.length);
      }
      expect(findings[1]!.earlier![0]).toMatchObject({ issue: 511, fixCommit: other });
      expect(counts).toEqual([10, 10]);
    });

    it("reads the older run of a story whose newest run stays unreadable, with checks a cooldown apart (#1667)", async () => {
      const reads = new FixRunReads(() => undefined);
      let findings = [finding([earlier(701)])];
      const loaded: string[] = [];
      const get = (d: string) => {
        loaded.push(d);
        if (d === "run-701-new") throw new Error("run.json cannot be read");
        return { history: [{ id: "hotfix_done", ok: true, output: `MAIN: ${other}` }] };
      };
      for (const call of [0, 1, 2, 3]) {
        const now = (call + 1) * READ_COOLDOWN_MS;
        const candidates = (e: EarlierStory) => reads.toRead(runsOf(e), now);
        findings = await recoverEarlierCommits(findings, TARGET, candidates, (d) => reads.load(d, get, now), { ...opts(10), lastTry: (d) => reads.lastTry(d) });
      }
      expect(loaded).toEqual(["run-701-new", "run-701-new", "run-701-new", "run-701-old"]);
      expect(findings[0]?.earlier?.[0]).toMatchObject({ issue: 701, fixCommit: other });
    });

    it("yields while it looks up the runs of many lost stories", async () => {
      let pauses = 0;
      let lookups = 0;
      const pausedAt: number[] = [];
      const list = Array.from({ length: 60 }, (_, i) => earlier(601 + i));
      const candidates = (e: EarlierStory) => {
        lookups++;
        return runsOf(e);
      };
      const pause = async () => {
        pauses++;
        pausedAt.push(lookups);
      };
      await recoverEarlierCommits([finding(list)], TARGET, candidates, () => undefined, { ...opts(10), pause });
      expect(pauses).toBe(2);
      expect(pausedAt).toEqual([25, 50]);
    });
  });
});

describe("what is kept with a story", () => {
  const finding = (over: Partial<Finding> = {}): Finding => ({
    detector: "restart-loop", fingerprint: "restart-loop|a", severity: "critical", summary: "s", about: "foundry", evidence: { counts: { runs: 2 } },
    firstSeen: "2026-12-01T00:00:00.000Z", lastSeen: "2026-12-01T00:00:00.000Z", count: 2, gone: false, ...over,
  });
  const ref = (issue: number, over: Record<string, unknown> = {}) => story(issue, over) as unknown as NonNullable<Finding["report"]>;
  const roundTrip = (f: Finding): Finding => {
    const dir = mkdtempSync(join(tmpdir(), "monitor-attempts-"));
    try {
      const file = join(dir, "f.json");
      saveFindings([f], file);
      return loadFindings(file).findings[0]!;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("a stored finding keeps the attempt, the files and the history of an earlier story", () => {
    const f = finding({
      report: ref(8, { attempt: { title: "Second try", cause: "A cause." }, changed: ["src/a.ts"] }),
      earlier: [{ repo: TARGET, issue: 7, closedAt: "2026-12-02T00:00:00.000Z", attempt: { title: "First try" }, fixCommit: SHA, changed: [], seenAfter: "2026-12-03T00:00:00.000Z", clockAt: "2026-12-02T12:00:00.000Z", clockWhy: "waited" }],
      investigation: { at: "2026-12-04T00:00:00.000Z", episode: "0123456789abcdef", verdict: "bug", tried: "It waited.", different: "This one clears the timer." },
    });
    const back = roundTrip(f);
    expect(back.report).toMatchObject({ attempt: { title: "Second try", cause: "A cause." }, changed: ["src/a.ts"] });
    expect(back.earlier).toEqual(f.earlier);
    expect(back.investigation).toMatchObject({ tried: "It waited.", different: "This one clears the timer." });
  });

  it("a malformed new field is dropped and the finding stays; an old finding reads as before", () => {
    const bad = finding({
      report: ref(8, { attempt: { title: "t".repeat(400) }, changed: Array.from({ length: 11 }, (_, i) => `f${i}.ts`) }),
      earlier: [{ repo: TARGET, issue: 7, attempt: { title: 5 }, changed: [3], seenAfter: "not a time" } as unknown as NonNullable<Finding["earlier"]>[number]],
    });
    const back = roundTrip(bad);
    expect(back.report).toBeDefined();
    expect(back.report!.attempt).toBeUndefined();
    expect(back.report!.changed).toBeUndefined();
    expect(back.earlier).toEqual([{ repo: TARGET, issue: 7 }]);
    for (const fixCommit of ["abc", "A".repeat(40)]) {
      expect(roundTrip(finding({ earlier: [{ repo: TARGET, issue: 7, fixCommit }] })).earlier).toEqual([{ repo: TARGET, issue: 7 }]);
    }
    const old = finding({ report: ref(8), earlier: [{ repo: TARGET, issue: 7, closedAt: "2026-12-02T00:00:00.000Z" }] });
    expect(roundTrip(old)).toEqual(old);
  });

  it("keepEarlier carries what the replaced story tried, and forgetFix drops the files of the fix", () => {
    const was = ref(7, { attempt: { title: "First try" }, changed: ["src/a.ts"], seenAfter: "2026-12-03T00:00:00.000Z", clockAt: "2026-12-02T12:00:00.000Z", clockWhy: "update" });
    expect(keepEarlier([finding({ report: was })], [finding({ report: ref(8) })])[0]!.earlier).toEqual([{
      repo: TARGET, issue: 7, url: was.url, closedAt: was.closedAt, attempt: { title: "First try" }, changed: ["src/a.ts"], seenAfter: was.seenAfter, clockAt: was.clockAt, clockWhy: "update",
    }]);
    expect(keepEarlier([finding({ report: { ...was, fixCommit: SHA } })], [finding({ report: ref(8) })])[0]!.earlier).toEqual([expect.objectContaining({ issue: 7, fixCommit: SHA })]);
    expect(forgetFix({ ...was, fixCommit: SHA })).not.toHaveProperty("changed");
  });

  it("a finding that joins a story takes the attempt of the story", () => {
    const lead = finding({ fingerprint: "restart-loop|lead", report: ref(5, { attempt: { title: "Shared story" } }) });
    const mate = finding();
    joinStory(mate, lead, "2026-12-05T00:00:00.000Z");
    expect(mate.report).toMatchObject({ issue: 5, attempt: { title: "Shared story" } });
  });
});

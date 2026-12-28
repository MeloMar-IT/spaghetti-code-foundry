import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import type { RestIssue } from "../src/github.js";
import type { Names } from "../src/monitor/clean.js";
import { findingsFile, readFindings, saveFindings, type Finding, type StoryRef } from "../src/monitor/findings.js";
import { logFile } from "../src/monitor/guard.js";
import { Monitor } from "../src/monitor/monitor.js";
import { createRefused, Reporter } from "../src/monitor/report.js";
import { withStory } from "../src/monitor/state.js";
import { markerFor } from "../src/monitor/story.js";
import { countMade, readLedger, readLogStories, storyCounter, storyLedgerFile, storyMadeId } from "../src/monitor/story-ledger.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { fakeGithub } from "./helpers/fake-github.js";

// The place a bug story holds in the day limit before it is made (#2001). The stories are an in-process fake; the count file, the log and
// the findings file are the real ones (in the temporary data folder). One case at the end drives the real chain with the fake `gh`.

const store = vi.hoisted(() => ({ fake: undefined as unknown }));
vi.mock("../src/stories/store.js", async (original) => {
  const real = await original<typeof import("../src/stories/store.js")>();
  return { ...real, storeFor: (repo: string) => (store.fake ?? real.storeFor(repo)) as ReturnType<typeof real.storeFor> };
});

const TARGET = "acme/app";
const NAMES: Names = { target: TARGET, users: [], emails: [], repos: [], watchers: [], complete: true };
const NOW = new Date(2026, 9, 1, 12, 0, 0);
const DAY = new Date(2026, 9, 1);
const STAMP = NOW.toISOString();
const lock = () => join(dirname(storyLedgerFile()), "monitor-stories.lock");
const holdLock = () => {
  mkdirSync(lock(), { recursive: true });
  writeFileSync(join(lock(), "pid"), String(process.pid));
};
const freeLock = () => rmSync(lock(), { recursive: true, force: true });
const ids = () => {
  const r = readLedger();
  if (!r.ok) throw new Error("the count cannot be read");
  return r.entries.map((e) => e.id ?? "");
};
const places = () => ids().filter((id) => id.startsWith("rs-"));
const finding = (id: string, over: Partial<Finding> = {}): Finding => ({
  detector: "restart-loop", fingerprint: `restart-loop|${id}`, severity: "critical", summary: "s", about: "foundry",
  evidence: { counts: { runs: 2 }, times: [STAMP], steps: ["claim_areas"], flows: ["issue-gitflow"] },
  firstSeen: STAMP, lastSeen: STAMP, count: 2, streak: 2, gone: false, due: STAMP, ...over,
});

describe("the place of a bug story in the day limit", () => {
  let issues: RestIssue[];
  /** Runs in the create, after the story exists. */
  let onCreate: () => void;
  let log: string[];

  let perDay = 1;
  const cfg = () => ConfigSchema.parse({ monitor: { report_to: TARGET, report_limits: { per_day: perDay, per_check: 1 } } }).monitor;
  /** A Reporter that counts the way the server does. A new one stands for a restarted server. */
  const reporter = (over: Partial<ConstructorParameters<typeof Reporter>[0]> = {}) => {
    const counter = storyCounter((m) => log.push(m), { waitMs: 0 });
    return new Reporter({
      config: cfg, buildLabel: () => "go", names: () => NAMES, builtinSteps: () => ({ "issue-gitflow": ["claim_areas"] }), log: (m) => log.push(m),
      clean: { scan: (t) => Promise.resolve(t) }, reserve: counter.reserve, release: counter.release,
      record: counter.record,
      ...over,
    });
  };
  const report = (list: Finding[], r = reporter(), save: (f: Finding[]) => void = () => {}) => r.report(list, NOW, save);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    issues = [];
    onCreate = () => {};
    log = [];
    perDay = 1;
    store.fake = {
      listByLabel: () => Promise.resolve([...issues]),
      get: (n: number) => Promise.resolve(issues.find((i) => i.number === n)),
      createLabelIfMissing: () => Promise.resolve(),
      comment: () => Promise.resolve(undefined),
      create: async (o: { title: string; body: string }) => {
        const number = 101 + issues.length;
        const made = { number, title: o.title, body: o.body, state: "open", state_reason: null, html_url: `https://example.invalid/${number}`, created_at: STAMP, closed_at: null, labels: [] } as unknown as RestIssue;
        issues.push(made);
        onCreate();
        return made;
      },
    };
  });
  afterEach(() => {
    store.fake = undefined;
    vi.useRealTimers();
    freeLock();
    for (const f of [storyLedgerFile(), logFile(), findingsFile()]) rmSync(f, { recursive: true, force: true });
  });

  it("is held when the story is created, and is the story's own entry afterwards", async () => {
    let during: string[] = [];
    onCreate = () => { during = ids(); };
    expect((await report([finding("a")])).made).toBe(1);
    expect(during).toEqual([expect.stringMatching(/^rs-[0-9a-f]{24}$/)]);
    expect(ids()).toEqual([storyMadeId(TARGET, 101)]);
  });

  it("no story is made when it cannot be held: the finding stays due and the note names the file", async () => {
    holdLock();
    const r = await report([finding("a")]);
    expect(issues).toHaveLength(0);
    expect(r.findings[0]!.due).toBe(STAMP);
    expect(r.notes.join("\n")).toContain("monitor-stories.json");
    expect(await reporter().storyNow([finding("a")], "restart-loop|a", NOW, "admin-1", () => {})).toEqual({ ok: false, code: "unreadable" });
    expect(issues).toHaveLength(0);
  });

  it("keeps counting when the count and the save of the findings fail, and the log line settles it after a restart", async () => {
    onCreate = holdLock; // the story exists, and from now on the count file cannot be written
    await report([finding("a")], reporter(), () => { if (issues.length) throw new Error("disk full"); });
    expect(issues).toHaveLength(1);
    expect(log.join("\n")).toContain("could not be counted");
    freeLock();
    expect(places()).toHaveLength(1);
    onCreate = () => {};
    await report([finding("b")]);
    expect(issues).toHaveLength(1);
    expect(countMade(DAY)).toBe(1); // what the filer of the product faults counts
    expect(ids()).toEqual([storyMadeId(TARGET, 101)]);
  });

  it("keeps counting when the server stops right after the create", async () => {
    await report([finding("a")], reporter({ record: () => {} })); // nothing is written after the create
    await report([finding("b")]);
    expect(issues).toHaveLength(1);
    expect(places()).toHaveLength(1);
    expect(countMade(DAY)).toBe(1);
  });

  it("a story whose count and log line were both lost is settled by the findings file (#2021)", async () => {
    perDay = 2;
    await report([finding("a")], reporter({ record: () => {} }), (fs) => saveFindings(fs));
    expect(issues).toHaveLength(1);
    expect(readFindings().findings[0]!.report?.reservation).toMatch(/^rs-/);
    expect(places()).toHaveLength(1);
    expect(countMade(DAY)).toBe(1);
    expect(places()).toEqual([]);
    expect(ids()).toEqual([storyMadeId(TARGET, 101)]);
    await report([finding("b")]);
    expect(issues).toHaveLength(2);
  });

  /** Both writes of a made story fail, also for root: the count file is locked, and the log is a directory (the append fails with EISDIR). */
  const failBothWrites = () => {
    onCreate = () => {
      holdLock();
      mkdirSync(logFile(), { recursive: true });
    };
  };
  /** Removes the blockers, and checks that nothing was written but the place, and that the findings file names it. */
  const afterBothFailed = () => {
    expect(issues).toHaveLength(1);
    const text = log.join("\n");
    expect(text).toContain("could not be counted");
    expect(text).toContain("the monitor log could not be written (EISDIR)");
    freeLock();
    rmSync(logFile(), { recursive: true, force: true });
    onCreate = () => {};
    expect(readLogStories()).toEqual({ ok: true, entries: [] });
    expect(places()).toHaveLength(1);
    expect(ids()).toEqual(places());
    expect(readFindings().findings[0]!.report?.reservation).toBe(places()[0]);
  };
  const afterSettled = async () => {
    expect(countMade(DAY)).toBe(1);
    expect(places()).toEqual([]);
    expect(ids()).toEqual([storyMadeId(TARGET, 101)]);
    // A restarted server: a new Reporter and counter, and everything comes from the files.
    await report([finding("b")]);
    expect(issues).toHaveLength(2);
    expect(countMade(DAY)).toBe(2);
    expect(places()).toEqual([]);
    expect(ids()).toEqual([storyMadeId(TARGET, 101), storyMadeId(TARGET, 102)]);
  };

  it("with the production recorder, a count and a log write that both fail are settled by the findings file (#2021)", async () => {
    perDay = 2;
    failBothWrites();
    const first = await report([finding("a")], reporter(), (fs) => saveFindings(fs));
    expect(first.made).toBe(1);
    expect(log.join("\n")).toContain("the monitor log could not be written (EISDIR)");
    afterBothFailed();
    expect(countMade(DAY)).toBe(1);
    await afterSettled();
    expect(issues).toHaveLength(2);
  });

  it("the same through storyNow, with the production recorder (#2021)", async () => {
    perDay = 2;
    failBothWrites();
    const r = await reporter().storyNow([finding("a")], "restart-loop|a", NOW, "admin-1", (f) => saveFindings([f]));
    expect(r).toMatchObject({ ok: true, made: true });
    expect(log.join("\n")).toContain("the monitor log could not be written (EISDIR)");
    afterBothFailed();
    expect(countMade(DAY)).toBe(1);
    await afterSettled();
    expect(issues).toHaveLength(2);
  });

  it("the same through storyNow, when the server stops right after the create (#2021)", async () => {
    perDay = 2;
    const r = await reporter({ record: () => {} }).storyNow([finding("a")], "restart-loop|a", NOW, "admin-1", (f) => saveFindings([f]));
    expect(r).toMatchObject({ ok: true, made: true });
    expect(readFindings().findings[0]!.report?.reservation).toMatch(/^rs-/);
    expect(countMade(DAY)).toBe(1);
    expect(places()).toEqual([]);
  });

  it("the production recorder counts a made story and writes every other event to the log", () => {
    const counter = storyCounter((m) => log.push(m), { waitMs: 0 });
    counter.record({ event: "story-skipped", reason: "one_off", detector: "restart-loop", fingerprint: "restart-loop|a", repo: TARGET });
    expect(readFileSync(logFile(), "utf8")).toContain("story-skipped");
    expect(ids()).toEqual([]);
    counter.record({ event: "story-made", detector: "restart-loop", fingerprint: "restart-loop|a", repo: TARGET, issue: 5 });
    expect(ids()).toEqual([storyMadeId(TARGET, 5)]);
    const logged = readLogStories();
    expect(logged.ok && logged.entries).toHaveLength(1);
  });

  it("is given back only when GitHub refused the story", async () => {
    onCreate = () => {
      issues = [];
      throw new Error("Command failed: gh api repos/acme/app/issues\ngh: Validation Failed (HTTP 422)");
    };
    await report([finding("a")]);
    expect(ids()).toEqual([]);
    onCreate = () => { throw new Error("read: connection reset by peer"); };
    await report([finding("a")]);
    expect(issues).toHaveLength(1);
    expect(places()).toHaveLength(1);
  });

  it("only an answer that refuses the request proves that nothing was made", () => {
    for (const code of [400, 401, 403, 404, 410, 422, 429]) expect(createRefused(new Error(`gh: no (HTTP ${code})`))).toBe(true);
    const unknown = ["gh: Timeout (HTTP 408)", "gh: closed (HTTP 499)", "gh: Bad Gateway (HTTP 502)", "unexpected EOF", "read: connection reset by peer", "gh: the call was stopped", "GitHub did not report the new issue", "boom"];
    for (const m of unknown) expect(createRefused(new Error(m))).toBe(false);
    expect(createRefused(Object.assign(new Error("gh: no (HTTP 422)\ngh: timeout"), { killed: true }))).toBe(false);
    expect(createRefused("gh: no (HTTP 422)")).toBe(false);
  });

  describe("a stored reference that cannot be counted", () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "story-place-")); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const monitor = () => {
      const { detector, fingerprint, severity, summary, about, evidence } = finding("a");
      return new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
        scheduler: new Scheduler({ runsDir: join(dir, "runs"), config: () => ConfigSchema.parse({}) }), watchers: () => [], thresholds: cfg, log: () => {},
        file: findingsFile(), now: () => new Date(), reporter: reporter(), detectors: [{ name: "t", description: "test", run: () => [{ detector, fingerprint, severity, summary, about, evidence }] }],
      });
    };
    const broken = (over: Record<string, unknown> = {}) => finding("a", { report: { repo: TARGET, issue: "7", url: "u", at: STAMP, seen: 1, ...over } as unknown as StoryRef });

    it("keeps the count unknown over the checks of the monitor, until GitHub shows the story again", async () => {
      saveFindings([broken()]);
      const m = monitor();
      await m.tick();
      await m.tick();
      expect(readFindings().findings[0]).toMatchObject({ unaccountedAt: STAMP });
      expect(issues).toHaveLength(0);
      expect(countMade(DAY)).toBeUndefined();
      expect(m.status.notes?.join("\n")).toContain("not known");

      issues = [{ number: 7, title: "t", body: `text\n\n${markerFor("restart-loop|a")}`, state: "open", state_reason: null, html_url: "https://example.invalid/7", created_at: STAMP, closed_at: null, labels: [] } as unknown as RestIssue];
      await m.tick();
      expect(readFindings().findings[0]!.report).toMatchObject({ repo: TARGET, issue: 7 });
      expect(readFindings().findings[0]!.unaccountedAt).toBeUndefined();
      expect(countMade(DAY)).toBe(1);
      expect(issues).toHaveLength(1);
    });

    it("is resolved by an admin's story that is taken up from GitHub, and only then", () => {
      const lost = finding("a", { unaccountedAt: STAMP });
      const { unaccountedAt, ...found } = lost;
      expect(withStory([lost], found)[0]!.unaccountedAt).toBeUndefined();
      expect(withStory([lost], lost)[0]!.unaccountedAt).toBe(STAMP);
    });

    it("stops mattering after 7 days, also when its own time is bad or in the future", () => {
      const days = (n: number) => vi.setSystemTime(new Date(NOW.getTime() + n * 86_400_000));
      for (const over of [{}, { at: "no time" }, { at: "2999-01-01T00:00:00.000Z" }]) {
        vi.setSystemTime(NOW);
        saveFindings([broken(over)]);
        saveFindings(readFindings().findings);
        days(6);
        expect(countMade(DAY)).toBeUndefined();
        saveFindings(readFindings().findings);
        days(8);
        expect(countMade(DAY)).toBe(0);
        expect(readFindings().findings[0]!.unaccountedAt).toBeUndefined();
      }
    });
  });

  it("the real chain: the answer of a create that worked is lost, and the place holds the limit", async () => {
    store.fake = undefined;
    const gh = fakeGithub();
    try {
      process.env.FAKE_GH_LOSE_RESPONSE = "create";
      await report([finding("a")]);
      expect(gh.createdBodies()).toHaveLength(1);
      expect(places()).toHaveLength(1);
      expect(countMade(DAY)).toBe(1);
      await report([finding("b")]);
      expect(gh.createdBodies()).toHaveLength(1);
    } finally {
      delete process.env.FAKE_GH_LOSE_RESPONSE;
      gh.restore();
    }
  });
});

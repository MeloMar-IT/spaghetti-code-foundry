import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localRepoName } from "../src/auth/local-name.js";
import { addRepo } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { storeFor } from "../src/stories/store.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { makeRedactor } from "../src/credentials/redact.js";
import type { Names } from "../src/monitor/clean.js";
import { DETECTORS } from "../src/monitor/detectors.js";
import { loadFindings, type Finding } from "../src/monitor/findings.js";
import { switchStories, type Mute } from "../src/monitor/guard.js";
import { Monitor, type MonitorDeps } from "../src/monitor/monitor.js";
import { repairsSince } from "../src/monitor/repair-log.js";
import { Reporter } from "../src/monitor/report.js";
import { buildStory, markerFor, markerHash } from "../src/monitor/story.js";
import { fileUpdateStory } from "../src/monitor/update-story.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { SelfUpdater } from "../src/self-update.js";
import { loadUpdateState, saveUpdateState, type UpdateState } from "../src/self-update-state.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { fakeChannelGh } from "./helpers/self-update.js";

// A self-update whose tests failed three times on one commit asks first, and becomes one bug story, with the fake gh.
const T0 = new Date(2026, 9, 1, 12, 0, 0);
const TARGET = "acme/app";
const NAMES: Names = { target: TARGET, users: ["Jane Doe"], emails: ["jane@acme.example"], repos: [], watchers: [], complete: true };
const selfUpdate = DETECTORS.find((d) => d.name === "self-update")!;
const sha = (c: string) => c.repeat(40);
const TESTS = ["tests/a.test.ts > adds numbers", "tests/b.test.ts > jane@acme.example sees C:\\private\\data.json"];

describe("the story of a self-update whose tests fail", () => {
  let gh: ReturnType<typeof fakeGithub>;
  beforeEach(() => {
    gh = fakeGithub();
  });
  afterEach(() => gh.restore());

  const reporter = () =>
    new Reporter({
      config: () => ConfigSchema.parse({ monitor: { report_to: TARGET, report_limits: { per_day: 5, per_check: 3 } } }).monitor,
      buildLabel: () => "go", names: () => NAMES, builtinSteps: () => ({}), guard: () => ({ go: true }), mutes: () => [], record: () => {}, rateLimit: () => undefined, log: () => {},
      clean: { redactor: () => makeRedactor([]), scan: async (t: string) => t },
    });
  const findingFor = (state: Record<string, unknown>): Finding[] =>
    selfUpdate.run({ update: { state: state as never, broken: false } } as never).map((f) => ({ ...f, firstSeen: T0.toISOString(), lastSeen: T0.toISOString(), count: 1, gone: false }));
  const failed = (commit: string, over: Record<string, unknown> = {}) => ({ failed: { commit, stage: "test", at: T0.toISOString(), lines: ["1 failed"], ...over } });

  it("files no finding for one or two failed tries (they only write `retry`)", () => {
    expect(findingFor({ retry: { commit: sha("a"), tries: 2, at: T0.toISOString() } })).toEqual([]);
  });

  it("tells the story of mixed failures without saying that the tests failed three times", () => {
    const [f] = findingFor(failed(sha("a"), { tries: 3, mixed: true, tests: TESTS }));
    const { body } = buildStory(f!, { builtinSteps: {}, lines: [], tests: [TESTS[0]!] });
    expect(body).toContain("tests/a.test.ts > adds numbers");
    expect(body).toContain("the last try failed in the tests");
    expect(body).toContain("update tries: 3");
    expect(body).not.toMatch(/failed three times|failed tries|failed 3 times/);
  });

  it("files one story per commit, with the failing tests and without private text", async () => {
    const a = findingFor(failed(sha("a"), { tries: 3, tests: TESTS }));
    expect(a).toHaveLength(1);
    expect(await reporter().storyNow(a, a[0]!.fingerprint, T0, "admin-1", () => {})).toMatchObject({ ok: true, made: true });
    const made = gh.createdBodies();
    expect(made).toHaveLength(1);
    const { body } = made[0]!;
    expect(body).toContain("tests/a.test.ts > adds numbers");
    expect(body).toContain(markerFor(`self-update|test|${sha("a")}`));
    expect(body).toContain("Commit: `aaaaaaa`");
    for (const bad of ["jane", "Jane", "acme.example", "C:\\", "/Users", sha("a")]) expect(body).not.toContain(bad);

    // the same commit again is the same finding (the same marker); a new commit has its own and gets its own story
    expect(findingFor(failed(sha("a"), { tries: 3, tests: TESTS }))[0]!.fingerprint).toBe(a[0]!.fingerprint);
    const b = findingFor(failed(sha("b"), { tries: 3, tests: TESTS }));
    expect(b[0]!.fingerprint).not.toBe(a[0]!.fingerprint);
    expect(await reporter().storyNow(b, b[0]!.fingerprint, T0, "admin-1", () => {})).toMatchObject({ ok: true, made: true });
    expect(gh.createdBodies()).toHaveLength(2);
    expect(gh.createdBodies()[1]!.body).toContain(markerFor(`self-update|test|${sha("b")}`));
  });
});

describe("the automatic story of a self-update whose tests fail (monitor checks)", () => {
  const MIN = 60_000;
  const at = (min: number) => new Date(T0.getTime() + min * MIN);
  let gh: ReturnType<typeof fakeGithub>;
  let savedHome: string | undefined;
  let state: Record<string, unknown>;
  let clock: number;

  beforeEach(() => {
    gh = fakeGithub();
    savedHome = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = join(gh.tmp, "home"); // a fresh guard file, log and lock for every test
    state = {};
    clock = 0;
  });
  afterEach(() => {
    process.env.FACTORY_HOME = savedHome;
    gh.restore();
  });

  const monitor = () => {
    const reporter = new Reporter({
      config: () => ConfigSchema.parse({ monitor: { report_to: TARGET, report_limits: { per_day: 10, per_check: 3 } } }).monitor,
      buildLabel: () => "go", names: () => NAMES, builtinSteps: () => ({}), guard: () => ({ go: true }), mutes: () => [], record: () => {}, rateLimit: () => undefined, log: () => {},
      clean: { redactor: () => makeRedactor([]), scan: async (t: string) => t },
    });
    return new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => ConfigSchema.parse({}) }), watchers: () => [], thresholds: () => ConfigSchema.parse({}).monitor,
      log: () => {}, file: join(gh.tmp, "monitor-findings.json"), now: () => at(clock), reporter, detectors: [selfUpdate],
      selfUpdate: () => ({ state: state as never, broken: false }), guard: {},
    });
  };
  /** One check, six minutes after the last one, so no two checks share a window. */
  const check = async (m: Monitor) => {
    clock += 6;
    await m.tick();
  };
  const failTries = (commit: string) => {
    state = { failed: { commit, stage: "test", at: at(clock).toISOString(), lines: ["1 failed"], tries: 3, tests: TESTS } };
  };
  const storiesFor = (commit: string) => gh.createdBodies().filter((b) => b.body.includes(markerFor(`self-update|test|${commit}`)));

  /** An admin presses "Approve" on the finding of this commit. */
  const approve = async (m: Monitor, commit: string) => {
    clock += 6;
    return m.storyNow(markerHash(`self-update|test|${commit}`), "admin-1");
  };

  it("asks first: no story by itself, one when it is approved, and no more for the same commit", async () => {
    const m = monitor();
    const a = sha("a");
    state = { retry: { commit: a, tries: 1, at: at(0).toISOString() } };
    await check(m);
    state = { retry: { commit: a, tries: 2, at: at(clock).toISOString() } };
    await check(m);

    failTries(a);
    for (let i = 0; i < 3; i++) await check(m);
    expect(gh.createdBodies()).toHaveLength(0);
    expect(await approve(m, a)).toMatchObject({ ok: true, made: true });
    expect(storiesFor(a)).toHaveLength(1);
    const body = gh.createdBodies()[0]!.body;
    expect(body).toContain("tests/a.test.ts > adds numbers");
    for (const bad of ["jane", "Jane", "acme.example", "C:\\", sha("a")]) expect(body).not.toContain(bad);

    // more checks, and the same commit fails three more times after its record was cleared: still one story
    for (let i = 0; i < 3; i++) await check(m);
    state = {};
    await check(m);
    failTries(a);
    for (let i = 0; i < 3; i++) await check(m);
    expect(await approve(m, a)).toEqual({ ok: false, code: "exists" });
    expect(gh.createdBodies()).toHaveLength(1);
  });

  it("gives a new commit that fails three times its own story", async () => {
    const m = monitor();
    const a = sha("a");
    const b = sha("b");
    failTries(a);
    await check(m);
    await approve(m, a);
    failTries(b);
    await check(m);
    expect(await approve(m, b)).toMatchObject({ ok: true, made: true });
    expect(gh.createdBodies()).toHaveLength(2);
    expect(storiesFor(b)).toHaveLength(1);
  });
});

describe("a self-update files its own bug story", () => {
  const MIN = 60_000;
  const commit = sha("c");
  const fingerprint = `self-update|test|${commit}`;
  /** The record of 2026-11-28: three tries, no lines and no test names. */
  const replay: UpdateState = { failed: { stage: "test", tries: 3, commit, at: T0.toISOString() } };
  let gh: ReturnType<typeof fakeGithub>;
  let savedHome: string | undefined;

  beforeEach(() => {
    gh = fakeGithub();
    savedHome = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = join(gh.tmp, "home");
  });
  afterEach(() => {
    process.env.FACTORY_HOME = savedHome;
    gh.restore();
  });

  const reporter = (mutes: Mute[] = []) =>
    new Reporter({
      config: () => ConfigSchema.parse({ monitor: { report_to: TARGET } }).monitor,
      buildLabel: () => "go", names: () => NAMES, builtinSteps: () => ({}), guard: () => ({ go: true }), mutes: () => mutes,
      clean: { redactor: () => makeRedactor([]), scan: async (t: string) => t },
    });
  const file = () => fileUpdateStory(replay, { reporter: reporter(), target: TARGET, now: T0 });
  const detect = (state: UpdateState) => selfUpdate.run({ update: { state, broken: false } } as never);
  const owed = (): Finding => ({ ...detect(replay)[0]!, firstSeen: T0.toISOString(), lastSeen: T0.toISOString(), count: 2, streak: 2, gone: false });

  it("turns the exact record into one finding, also with a line that the tests ran out of time", () => {
    const found = detect(replay);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ detector: "self-update", fingerprint, severity: "major" });
    const late = detect({ failed: { ...replay.failed!, lines: ["the test step ran out of time after 60 minutes"] } });
    expect(late.map((f) => f.fingerprint)).toEqual([fingerprint]);
  });

  it("makes the story once, with a repair-log line", async () => {
    const first = await file();
    expect(first).toMatchObject({ ok: true, made: true, repo: TARGET });
    expect(await file()).toEqual({ ...first, made: false });
    const made = gh.createdBodies();
    expect(made).toHaveLength(1);
    expect(made[0]!.body).toContain(markerFor(fingerprint));
    expect(made[0]!.body).not.toContain(commit);
    expect(repairsSince(0).map((r) => r.repair)).toEqual(["bug-story"]);
  });

  it("makes nothing for a retry, for another stage or for a muted finding", async () => {
    const others: UpdateState[] = [{ retry: { commit, tries: 2, at: T0.toISOString() } }, { failed: { commit, stage: "build", at: T0.toISOString() } }];
    for (const state of others) expect(await fileUpdateStory(state, { reporter: reporter(), target: TARGET })).toEqual({ ok: false, code: "no_finding" });
    const mute: Mute = { id: "m1", reason: "r", since: T0.toISOString(), by: "cli", kind: "finding", detector: "self-update", fingerprint };
    expect(await fileUpdateStory(replay, { reporter: reporter([mute]), target: TARGET })).toEqual({ ok: false, code: "muted" });
    expect(gh.createdBodies()).toEqual([]);
  });

  describe("through the watcher manager, with no monitor watcher", () => {
    const setup = (monitor: Record<string, unknown> = {}) => {
      const config = ConfigSchema.parse({ self_update: { enabled: true, repo: "acme/foundry" }, monitor });
      const scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => config });
      const manager = new WatcherManager({ scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, config: () => config, log: () => {} });
      const record = join(gh.tmp, "self-update.json");
      saveUpdateState(replay, record);
      let clock = T0.getTime();
      const logs: string[] = [];
      // the folder is no git checkout: the updater stops at that, after the story
      const updater = () => new SelfUpdater({
        config: () => config.self_update, idle: () => true, drain: () => {}, beforeExit: () => {}, log: (m) => logs.push(m),
        dir: gh.tmp, file: record, now: () => clock, fileStory: (s) => manager.updateStory(s), channelGh: fakeChannelGh(),
      });
      return { manager, updater, logs, story: () => loadUpdateState(record).state.reports?.[0]?.story, later: (ms: number) => { clock += ms; } };
    };

    it("creates exactly one issue in the self-update repository", async () => {
      const t = setup();
      const u = t.updater();
      await u.tick(true);
      expect(gh.createdBodies()).toHaveLength(1);
      expect(t.story()).toMatchObject({ repo: "acme/foundry" });
      expect(t.logs).toContain(`self-update: bug story #${t.story()!.issue} filed for the failed tests of ccccccc (acme/foundry)`);
      await u.tick(true);
      await t.updater().tick(true);
      expect(gh.createdBodies()).toHaveLength(1);
    });

    it("prefers monitor.report_to", async () => {
      const t = setup({ report_to: "acme/stories" });
      await t.updater().tick(true);
      expect(gh.createdBodies()).toHaveLength(1);
      expect(t.story()).toMatchObject({ repo: "acme/stories", url: expect.stringContaining("acme/stories/issues/") });
    });

    it("files in a local story store when the starter names one, and calls GitHub for nothing", async () => {
      const dir = join(gh.tmp, "stories-app");
      mkdirSync(dir);
      const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe", encoding: "utf8" });
      git("init", "-q", "-b", "main");
      git("config", "user.name", "T");
      git("config", "user.email", "t@example.invalid");
      git("config", "commit.gpgsign", "false");
      writeFileSync(join(dir, "README.md"), "hello\n");
      git("add", ".");
      git("commit", "-qm", "init");
      const user = await createUser({ name: "Ann", email: "ann@example.invalid", password: "fake-test-value", role: "admin" });
      const local = localRepoName(addRepo(user.id, { url: dir, method: "local" }));

      const { manager } = setup();
      const first = await manager.updateStory(replay, local);
      expect(first).toMatchObject({ ok: true, made: true, repo: local });
      if (!first.ok) throw new Error(first.code);
      expect(gh.createdBodies()).toEqual([]);
      const story = await storeFor(local).get(first.issue);
      expect(story?.state).toBe("open");
      expect(story?.body).toContain(markerFor(fingerprint));
      expect(git("log", "--format=%s", "scf/stories")).not.toBe("");

      // the same commit again: nothing new
      expect(await manager.updateStory(replay, local)).toMatchObject({ ok: true, made: false, issue: first.issue });
      expect((await storeFor(local).listByLabel("bug")).filter((i) => i.body?.includes(markerFor(fingerprint)))).toHaveLength(1);

      // a name that is not local is ignored: the story goes where it went before
      expect(await manager.updateStory(replay, "acme/x")).toMatchObject({ ok: true, repo: "acme/foundry" });
      expect(gh.createdBodies()).toHaveLength(1);
    });

    it("waits while bug stories are off", async () => {
      expect(switchStories("off", "cli").state).toBe("off");
      const t = setup();
      const u = t.updater();
      await u.tick(true);
      expect(gh.createdBodies()).toEqual([]);
      expect(switchStories("on", "cli").state).toBe("on");
      await u.tick(true); // the wait is not over
      expect(gh.createdBodies()).toEqual([]);
      t.later(5 * MIN);
      await u.tick(true);
      expect(gh.createdBodies()).toHaveLength(1);
    });
  });

  const monitor = (over: Partial<MonitorDeps> = {}, to: string | undefined = TARGET) => {
    const config = () => ConfigSchema.parse({ monitor: { ...(to ? { report_to: to } : {}), report_limits: { per_day: 10, per_check: 3 } } }).monitor;
    return new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => ConfigSchema.parse({}) }), watchers: () => [], thresholds: config,
      log: () => {}, file: join(gh.tmp, "monitor-findings.json"), detectors: [selfUpdate], selfUpdate: () => ({ state: replay, broken: false }),
      reporter: new Reporter({ config, buildLabel: () => "go", names: () => NAMES, builtinSteps: () => ({}), clean: { redactor: () => makeRedactor([]), scan: async (t: string) => t } }),
      ...over,
    });
  };

  it.each(["self-update", "monitor"])("creates one issue when both file at once and the %s is first", async (first) => {
    const release = gh.hold("labels=bug");
    const byUpdate = () => file();
    // the monitor side is an admin's "Approve": its own check makes no story for a finding that asks first
    const byMonitor = () => reporter().storyNow([owed()], fingerprint, T0, "admin-1", () => {});
    const one = (first === "monitor" ? byMonitor : byUpdate)();
    const two = (first === "monitor" ? byUpdate : byMonitor)();
    await vi.waitFor(() => expect(gh.ghLog()).toContain("labels=bug"), { timeout: 5000 });
    release();
    await Promise.all([one, two]);
    expect(gh.createdBodies()).toHaveLength(1);
  });

  it("lets a later monitor use the saved story, also when GitHub's list no longer shows it", async () => {
    const made = await file();
    if (!made.ok) throw new Error(made.code);
    const state: UpdateState = {
      ...replay,
      reports: [{ commit, at: T0.toISOString(), tries: 3, story: { repo: "ACME/App", issue: made.issue, url: made.url, at: T0.toISOString() } }],
    };
    process.env.FAKE_GH_BUG_ISSUES = "[]"; // the list misses it; reading it by number still works
    let clock = T0.getTime();
    const m = monitor({ selfUpdate: () => ({ state, broken: false }), now: () => new Date(clock) });
    for (const minutes of [0, 6, 6, 7 * 60]) {
      clock += minutes * MIN;
      await m.tick(true);
    }
    expect(gh.createdBodies()).toHaveLength(1);
    expect(loadFindings(join(gh.tmp, "monitor-findings.json")).findings[0]).toMatchObject({ report: { issue: made.issue }, tries: 1 });
  });

  it("logs one line per check, with the number of stories filed", async () => {
    const lines: string[] = [];
    const m = monitor({ log: (l) => lines.push(l) });
    for (let i = 0; i < 2; i++) await m.tick(true);
    expect(await m.storyNow(markerHash(fingerprint), "admin-1")).toMatchObject({ ok: true, made: true }); // "Approve"
    await m.tick(true);
    expect(lines.filter((l) => l.includes("] check: "))).toEqual([
      "[mon] check: 1 findings (1 new), 0 bug stories filed",
      "[mon] check: 1 findings (0 new), 0 bug stories filed",
      "[mon] check: 1 findings (0 new), 1 bug stories filed",
      "[mon] check: 1 findings (0 new), 0 bug stories filed",
    ]);
    expect(m.status.lastActions.join(" ")).not.toContain("check: ");
  });

  it("says in the line that no stories are made without report_to", async () => {
    const lines: string[] = [];
    await monitor({ log: (l) => lines.push(l) }, "").tick(true);
    expect(lines.filter((l) => l.includes("] check: "))).toEqual(["[mon] check: 1 findings (1 new), no bug stories (monitor.report_to is not set)"]);
  });
});

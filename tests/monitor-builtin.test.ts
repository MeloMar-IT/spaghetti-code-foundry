import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema, type Config } from "../src/config.js";
import { currentGhSession } from "../src/github.js";
import { Reporter } from "../src/monitor/report.js";
import { monitorAlarm, monitorOff, ownRepoTarget, packageRepo, withMonitor, withRepoSignIn } from "../src/monitor/builtin.js";

const NOW = new Date("2026-10-01T12:00:00Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const cfg = (over: Record<string, unknown> = {}) => ConfigSchema.parse(over);
const mon = (over: Record<string, unknown> = {}) => ({ id: "mine", source: "monitor", ...over });
const OWN = { repo: "acme/foundry", repoId: "r1" };
const monitors = (c: Config) => c.watchers.filter((w) => w.source === "monitor");

describe("withMonitor", () => {
  it("adds the built-in monitor when config.yaml names none", () => {
    const out = withMonitor(cfg(), [], { builtin: true });
    expect(monitors(out)).toMatchObject([{ id: "monitor", every: "5m", enabled: true, builtin: true }]);
    expect(out.monitor.report_to).toBeUndefined();
    expect(JSON.stringify(withMonitor(cfg(), [], { builtin: true }))).toBe(JSON.stringify(out));
  });

  it("takes an id nothing uses, also past the ids of blocked watchers and many taken ones", () => {
    const stored = [{ ...WatcherSchema.parse({ id: "monitor", github_repo: "o/a" }), repoId: "x" }];
    expect(monitors(withMonitor(cfg(), stored, { builtin: true }))[0]!.id).toBe("foundry-monitor");
    expect(monitors(withMonitor(cfg(), [], { builtin: true, takenIds: ["monitor"] }))[0]!.id).toBe("foundry-monitor");
    const takenIds = ["monitor", "foundry-monitor", ...Array.from({ length: 11 }, (_, i) => `foundry-monitor-${i + 2}`)];
    expect(monitors(withMonitor(cfg(), [], { builtin: true, takenIds }))[0]!.id).toBe("foundry-monitor-13");
  });

  it("keeps a monitor of config.yaml exactly, without the own repository", () => {
    const c = cfg({ watchers: [mon({ enabled: false, every: "10m" })] });
    const out = withMonitor(c, [], { builtin: true, ownRepo: OWN });
    expect(out).toBe(c);
    expect(out.monitor.report_to).toBeUndefined();
  });

  it("monitor.enabled false stops every monitor and adds none", () => {
    expect(monitors(withMonitor(cfg({ monitor: { enabled: false } }), [], { builtin: true }))).toEqual([]);
    expect(monitors(withMonitor(cfg({ monitor: { enabled: false }, watchers: [mon()] }), [], { builtin: true }))).toMatchObject([{ id: "mine", enabled: false }]);
  });

  it("adds none where the built-in monitor is not wanted", () => {
    const c = cfg();
    expect(withMonitor(c, [], { builtin: false })).toBe(c);
  });

  it("sends the built-in monitor's stories to the own repository, unless report_to is set", () => {
    const out = withMonitor(cfg(), [], { builtin: true, ownRepo: OWN });
    expect(out.monitor.report_to).toBe("acme/foundry");
    expect(monitors(out)[0]!.reportRepoId).toBe("r1");
    const set = withMonitor(cfg({ monitor: { report_to: "o/bugs" } }), [], { builtin: true, ownRepo: OWN });
    expect(set.monitor.report_to).toBe("o/bugs");
    expect(monitors(set)[0]!.reportRepoId).toBeUndefined();
  });

  it("keeps the own repository for a built-in monitor that was edited into config.yaml", () => {
    const out = withMonitor(cfg({ monitor: { report_to_own: true }, watchers: [mon({ every: "10m" })] }), [], { builtin: true, ownRepo: OWN });
    expect(out.monitor.report_to).toBe("acme/foundry");
    expect(monitors(out)).toMatchObject([{ id: "mine", reportRepoId: "r1" }]);
  });
});

describe("ownRepoTarget", () => {
  it("matches a record whatever the case and a .git ending", () => {
    expect(ownRepoTarget("acme/foundry", [{ id: "r1", url: "https://github.com/Acme/Foundry.git" }])).toEqual(OWN);
  });
  it("is undefined without a name or a match", () => {
    const records = [{ id: "r1", url: "https://gitlab.com/acme/foundry" }, { id: "r2", url: "https://github.com/o/a" }];
    expect(ownRepoTarget("acme/foundry", records)).toBeUndefined();
    expect(ownRepoTarget(undefined, records)).toBeUndefined();
  });
});

describe("monitorAlarm", () => {
  beforeEach(() => rmSync(join(process.env.FACTORY_HOME!, "monitor-alarm.json"), { force: true }));
  const alarm = (config: Config, last: string | undefined, now = NOW, startedAt = new Date(ago(600))) => monitorAlarm({ config, watchersOn: true, lastCheck: () => last, startedAt, now });
  const on = cfg({ watchers: [mon()] });

  it("is quiet until exactly 2 hours without a finished check", () => {
    expect(alarm(on, ago(119))).toBeUndefined();
    expect(alarm(on, ago(120))).toMatchObject({ long: true, lastCheck: ago(120), since: NOW.toISOString() });
  });

  it("keeps the 2 hours for a long interval", () => {
    expect(alarm(cfg({ watchers: [mon({ every: "3h" })] }), ago(121))).toMatchObject({ long: true });
  });

  it("counts from the server start without a check", () => {
    expect(alarm(on, undefined, NOW, new Date(ago(60)))).toBeUndefined();
    expect(alarm(on, undefined, NOW, new Date(ago(180)))).toMatchObject({ long: true, lastCheck: ago(180) });
  });

  it("tells at once when the monitor is off by choice", () => {
    expect(monitorOff(on)).toBeUndefined();
    expect(alarm(cfg({ monitor: { enabled: false } }), ago(5))).toMatchObject({ off: "setting", long: false });
    expect(alarm(cfg({ watchers: [mon({ enabled: false })] }), ago(180))).toMatchObject({ off: "watcher", long: true });
  });

  it("keeps one `since` while off, through a late check and a restart", () => {
    const off = cfg({ monitor: { enabled: false } });
    const first = alarm(off, ago(5))!.since;
    expect(alarm(off, ago(1), new Date(NOW.getTime() + 60_000))!.since).toBe(first);
    expect(alarm(off, undefined, new Date(NOW.getTime() + 3_600_000), NOW)!.since).toBe(first);
  });

  it("a restart without a check keeps the outage; a finished check ends it", () => {
    const first = alarm(on, ago(180))!.since;
    const restarted = new Date(NOW.getTime() + 60_000);
    expect(alarm(on, undefined, restarted, restarted)).toMatchObject({ since: first, long: true, lastCheck: ago(180) });
    const checked = new Date(restarted.getTime() + 60_000);
    expect(alarm(on, checked.toISOString(), checked)).toBeUndefined();
    const again = new Date(checked.getTime() + 3 * 3_600_000);
    expect(alarm(on, checked.toISOString(), again)!.since).toBe(again.toISOString());
  });

  it("reads the package's GitHub name without a Git checkout", () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-pkg-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ repository: { type: "git", url: "git+https://github.com/Acme/Foundry.git" } }));
    expect(packageRepo(dir)).toBe("acme/foundry");
    expect(ownRepoTarget(packageRepo(dir), [{ id: "r1", url: "https://github.com/acme/foundry" }])).toEqual({ repo: "acme/foundry", repoId: "r1" });
    expect(packageRepo(mkdtempSync(join(tmpdir(), "factory-nopkg-")))).toBeUndefined();
  });

  it("judges nothing without a monitor or without watchers", () => {
    const boom = () => {
      throw new Error("read");
    };
    expect(monitorAlarm({ config: cfg(), watchersOn: true, lastCheck: boom, now: NOW })).toBeUndefined();
    expect(monitorAlarm({ config: on, watchersOn: false, lastCheck: boom, now: NOW })).toBeUndefined();
  });
});

describe("withRepoSignIn", () => {
  const seen: (string | undefined)[] = [];
  const reporter = {
    report: async (findings: never[]) => (seen.push(currentGhSession()?.stamp), { findings, actions: [], notes: [] }),
    storyNow: async () => (seen.push(currentGhSession()?.stamp), { ok: true as const, made: true, issue: 1, url: "u" }),
  };

  it("makes the calls with the repository's own sign-in", async () => {
    const r = withRepoSignIn(reporter, { prepare: async () => ({ stamp: "token:r1" }) }, () => {});
    await r.report([], NOW, () => {});
    await r.storyNow([], "f", NOW, "me", () => {});
    expect(seen).toEqual(["token:r1", "token:r1"]);
  });

  it("hands the GitHub calls already spent to the reporter (#1965)", async () => {
    const got: (number | undefined)[] = [];
    const stamps: (string | undefined)[] = [];
    const spy = {
      report: async (findings: never[], _now: Date, _save: unknown, used?: number) => (got.push(used), stamps.push(currentGhSession()?.stamp), { findings, actions: [], notes: [] }),
      storyNow: reporter.storyNow,
    };
    const r = withRepoSignIn(spy, { prepare: async () => ({ stamp: "token:r1" }) }, () => {});
    await r.report([], NOW, () => {}, 4);
    expect(got).toEqual([4]);
    expect(stamps).toEqual(["token:r1"]);

    const names = { target: "acme/app", users: [], emails: [], repos: [], watchers: [], complete: true };
    const real = new Reporter({ config: () => ConfigSchema.parse({}).monitor, buildLabel: () => "go", names: () => names, builtinSteps: () => ({}), log: () => {} });
    const signed = withRepoSignIn(real, { prepare: async () => ({ stamp: "token:r1" }) }, () => {});
    expect((await signed.report([], NOW, () => {}, 4)).calls).toBe(4);
    expect((await signed.report([], NOW, () => {})).calls).toBe(0);
  });

  it("makes no call, and says why, when the sign-in does not work", async () => {
    seen.length = 0;
    const logs: string[] = [];
    const r = withRepoSignIn(reporter, { prepare: async () => { throw new Error("the token is gone"); } }, (m) => logs.push(m));
    expect((await r.report([], NOW, () => {})).notes[0]).toContain("the token is gone");
    expect(await r.storyNow([], "f", NOW, "me", () => {})).toEqual({ ok: false, code: "github" });
    expect(seen).toEqual([]);
    expect(logs).toHaveLength(2);
  });
});

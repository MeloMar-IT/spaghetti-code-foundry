// Two more ways a self-update fails, each followed along the whole chain (#1494; the failing tests are in self-update-chain.test.ts):
// a build that fails three times, and a new version that does not start healthy and is rolled back. Then the monitor's finding → the
// incident → a fixed commit is installed and confirmed → the incident ends → the postmortem and its gap stories. Real modules in
// one process, with the fake gh and the local git fixture; no real GitHub or Keychain.
// The rollback case runs the real supervisor (supervise) with the real start guard (startGuard) against a child that exits at once,
// so the exit goes through the same path as a broken server in production. No timing is involved beyond the child's own exit.
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { gapMarker, gapTitle } from "../src/monitor/gaps.js";
import { postmortemTitle } from "../src/monitor/postmortem.js";
import { confirmStart, startGuard, TEST_TRIES } from "../src/self-update-state.js";
import { buildStamp, RESTART_CODE, supervise } from "../src/supervise.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { chainWorld, MIN, need, SELF, T0, TARGET, type FakeGh } from "./helpers/self-update-chain.js";
import { fixture, removeFixtures, STEPS, V1, type Fx } from "./helpers/self-update.js";

vi.setConfig({ testTimeout: 60_000 });

describe("the chain of a failed self-update, from a failed build or a rollback to the gap stories", () => {
  let gh: FakeGh;
  let savedHome: string | undefined;
  let clock: number;

  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());
  beforeEach(() => {
    savedHome = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = mkdtempSync(join(gh.tmp, "home-"));
    gh.setBugIssues([]);
    gh.setLabels([]);
    writeFileSync(join(gh.tmp, "gh.log"), "");
    clock = T0;
  });
  afterEach(() => {
    removeFixtures();
    if (savedHome === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = savedHome;
  });

  const world = (f: Fx) => chainWorld(gh, f, () => clock);
  type World = ReturnType<typeof world>;

  /** Steps 3 and 4: the monitor's finding and the incident, with the trigger and the commit that failed. */
  async function findAndOpen(w: World, failedAt: number, o: { fingerprint: string; severity: string; trigger: string; commit: string }) {
    w.at(failedAt + MIN);
    expect(await w.check(), "step 3: the monitor check ran").toBeUndefined();
    const found = w.findings().filter((x) => !x.gone);
    expect(found.map((x) => x.fingerprint), "step 3: one finding").toEqual([o.fingerprint]);
    expect(found[0]?.severity, "step 3: its severity").toBe(o.severity);
    expect(gh.createdBodies(), "step 3: no story is filed for it").toEqual([]);

    const open = w.incidents();
    expect(open, "step 4: one incident").toHaveLength(1);
    expect(open[0], "step 4: it names the trigger and the commit").toMatchObject({ repo: SELF, evidence: { trigger: o.trigger, commit: o.commit, findings: [o.fingerprint] } });
    expect(open[0]?.end, "step 4: it has no end").toBeUndefined();
    expect(w.fresh.map((i) => i.id), "step 4: it was announced once").toEqual(open.map((i) => i.id));
    expect(w.acts.filter((a) => a.includes("incident recorded (self-update)")), "step 4: one line").toHaveLength(1);
    expect(w.postmortems(), "step 4: no postmortem yet").toEqual([]);
  }

  /** Steps 6 to 8: the incident ends, then the postmortem and its gap stories, then nothing is made twice. */
  async function endAndReport(w: World, failedAt: number) {
    w.at(failedAt + 5 * MIN);
    expect(await w.check(), "step 6: the monitor check ran").toBeUndefined();
    const ended = need(w.incidents()[0], "step 6: the incident");
    expect(ended.end, "step 6: the incident ends at the check").toBe(new Date(failedAt + 5 * MIN).toISOString());
    expect(w.acts.some((a) => a.includes("incident over (self-update)")), "step 6: the end is announced").toBe(true);
    expect(w.postmortems(), "step 6: no postmortem yet").toEqual([]);

    w.at(failedAt + 16 * MIN);
    expect(await w.check(), "step 7: the monitor check ran").toBeUndefined();
    const done = need(w.incidents()[0], "step 7: the incident");
    expect(w.postmortems().map((p) => p.title), "step 7: one postmortem issue").toEqual([postmortemTitle(done)]);
    expect(existsSync(w.postmortemDir) ? readdirSync(w.postmortemDir) : [], "step 7: one postmortem file").toHaveLength(1);
    const ref = need(done.postmortem, "step 7: the postmortem record");
    expect(ref, "step 7: the postmortem issue is in the target").toMatchObject({ repo: TARGET, gapsListed: true });
    const pmIssue = need(ref.issue, "step 7: the postmortem issue number");
    const gaps = w.gapStories();
    expect(gaps.map((g) => g.title), "step 7: the gap stories").toEqual([gapTitle("self-update", "chain-test"), gapTitle("self-update", "retry")]);
    expect(gaps[0]?.body, "step 7: the chain-test marker").toContain(gapMarker("self-update", "chain-test"));
    expect(gaps[1]?.body, "step 7: the retry marker").toContain(gapMarker("self-update", "retry"));
    for (const g of gaps) expect(g.body, "step 7: the gap names the postmortem").toContain(`#${pmIssue}`);

    w.at(failedAt + 22 * MIN);
    expect(await w.check(), "step 8: the monitor check ran").toBeUndefined();
    expect(gh.createdBodies(), "step 8: 1 postmortem and 2 gap stories, nothing twice").toHaveLength(3);
    expect(w.incidents(), "step 8: still one incident").toHaveLength(1);
  }

  async function confirm(f: Fx, step: string) {
    return confirmStart("http://127.0.0.1:1", {
      stamp: need(buildStamp(join(f.install, "dist")), `${step}: the build stamp`), log: () => {}, dir: f.install, file: f.file, fetch: async () => true,
    });
  }

  it("a build that fails 3 times gives a finding and an incident but no bug story, and after the fix a postmortem with its gap stories", async () => {
    const f = fixture();
    const w = world(f);
    const v2 = f.publish({ "build.sh": 'echo "build broke"\nexit 1\n' });

    // step 1: the first try fails and is only a retry
    await w.t.u.tick(true);
    expect(f.state().retry, "step 1: the first failed try is a retry").toMatchObject({ commit: v2, tries: 1, stage: "build" });
    expect(f.state().failed, "step 1: no failure yet").toBeUndefined();
    expect(gh.createdBodies(), "step 1: no story").toEqual([]);

    // step 2: the third failed try is the failure; only failed tests file a bug story
    for (let i = 0; i < TEST_TRIES - 1; i++) {
      clock += 20 * MIN;
      await w.t.u.tick(true);
    }
    const failed = need(f.state().failed, "step 2: the failed record");
    expect(failed, "step 2: the third failed try").toMatchObject({ commit: v2, stage: "build", tries: TEST_TRIES });
    expect(failed.lines?.join("\n"), "step 2: the output of the build").toContain("build broke");
    expect(f.state().reports ?? [], "step 2: no bug story in the record").toEqual([]);
    expect(gh.createdBodies(), "step 2: no bug story").toEqual([]);
    const failedAt = Date.parse(failed.at);
    expect(Number.isNaN(failedAt), "step 2: the failure has a time").toBe(false);

    // steps 3 and 4: the finding of the stage, and the incident of the third try
    await findAndOpen(w, failedAt, { fingerprint: "self-update|build", severity: "major", trigger: "tries", commit: v2 });

    // step 5: a fixed commit is installed and confirmed
    const v3 = f.publish({ "build.sh": V1["build.sh"] ?? "", "app.txt": "v3\n" });
    clock += MIN;
    w.t.idle = false;
    await w.t.u.tick(true);
    w.t.idle = true;
    await w.t.u.tick(true);
    expect(f.state().pending, "step 5: the fixed commit is installed").toMatchObject({ to: v3, phase: "installed" });
    expect(w.t.exits, "step 5: the Foundry restarts").toEqual([RESTART_CODE]);
    expect(f.dist(), "step 5: the build is the new one").toBe("v3");
    expect(await confirm(f, "step 5"), "step 5: the start is confirmed").toBe(true);
    expect(f.state().failed, "step 5: no failure is left").toBeUndefined();
    expect(f.state().pending, "step 5: nothing is pending").toBeUndefined();
    expect(f.state().updated?.to, "step 5: the update is recorded").toBe(v3);

    await endAndReport(w, failedAt);
  });

  it("a start that is not healthy is rolled back; the incident ends after a fixed version starts, with a postmortem and its gap stories", async () => {
    const f = fixture();
    const w = world(f);
    const v1 = f.head();
    const v2 = f.publish({ "app.txt": "v2\n" });

    // step 1: the new version is installed and the Foundry restarts
    w.t.idle = false;
    await w.t.u.tick(true);
    w.t.idle = true;
    await w.t.u.tick(true);
    expect(f.state().pending, "step 1: the new version is installed").toMatchObject({ from: v1, to: v2, phase: "installed" });
    expect(w.t.exits, "step 1: the Foundry restarts").toEqual([RESTART_CODE]);
    expect(f.dist(), "step 1: the build is the new one").toBe("v2");

    // step 2: the supervisor starts the new version; it exits before it is healthy, so the start guard goes back to the old version
    const child = join(f.root, "server-exits.mjs");
    writeFileSync(child, "process.exit(1);\n");
    const logs: string[] = [];
    const guard = startGuard((m) => logs.push(m), { dir: f.install, file: f.file, steps: STEPS, stepRetryWaitMs: 0, pollMs: 20 });
    await supervise(child, [], (m) => logs.push(m), guard);
    expect(logs.some((m) => m.includes("going back")), `step 2: the guard went back (${logs.join(" | ")})`).toBe(true);
    expect(f.head(), "step 2: the checkout is the old commit").toBe(v1);
    expect(f.dist(), "step 2: the build is the old one").toBe("v1");
    const failed = need(f.state().failed, "step 2: the failed record");
    expect(failed, "step 2: the start failed and the go-back worked").toMatchObject({ commit: v2, stage: "start", back: v1, backOk: true });
    expect(f.state().pending, "step 2: nothing is pending").toBeUndefined();
    const failedAt = Date.parse(failed.at);
    expect(Number.isNaN(failedAt), "step 2: the failure has a time").toBe(false);

    // steps 3 and 4: the critical finding of the start, and the incident of the rollback
    await findAndOpen(w, failedAt, { fingerprint: "self-update|start", severity: "critical", trigger: "rollback", commit: v2 });

    // step 5: a fixed commit is installed and confirmed
    // the Foundry restarted after the go-back, so the new run has a new updater
    const v3 = f.publish({ "app.txt": "v3\n" });
    clock += MIN;
    const u2 = w.newUpdater();
    u2.idle = false;
    await u2.u.tick(true);
    u2.idle = true;
    await u2.u.tick(true);
    expect(f.state().pending, `step 5: the fixed commit is installed (${u2.logs.join(" | ")})`).toMatchObject({ from: v1, to: v3, phase: "installed" });
    expect(f.dist(), "step 5: the build is the new one").toBe("v3");
    expect(await confirm(f, "step 5"), "step 5: the start is confirmed").toBe(true);
    expect(f.state().failed, "step 5: no failure is left").toBeUndefined();
    expect(f.state().updated?.to, "step 5: the update is recorded").toBe(v3);

    await endAndReport(w, failedAt);
  });

  it("a build that fails once and passes on the second try gives no finding and no incident", async () => {
    const f = fixture();
    const w = world(f);
    const marker = join(f.root, "pass");
    const v2 = f.publish({ "build.sh": `[ -e "${marker}" ] && { mkdir -p dist && cp app.txt dist/app.js; exit 0; }\necho "build broke"\nexit 1\n` });
    await w.t.u.tick(true);
    expect(f.state().retry, "the first try failed").toMatchObject({ commit: v2, tries: 1, stage: "build" });
    clock += 20 * MIN;
    writeFileSync(marker, "");
    await w.t.u.tick(true);
    expect(f.state().tested?.commit, "the second try passed").toBe(v2);
    expect(f.state().failed, "nothing failed").toBeUndefined();

    w.at(Date.now());
    expect(await w.check(), "the monitor check ran").toBeUndefined();
    expect(w.findings().filter((x) => !x.gone), "no finding").toEqual([]);
    expect(w.incidents(), "no incident").toEqual([]);
    expect(w.fresh, "nothing announced").toEqual([]);
    expect(gh.createdBodies(), "no story and no postmortem").toEqual([]);
  });
});

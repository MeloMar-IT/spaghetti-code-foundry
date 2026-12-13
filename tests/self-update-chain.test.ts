// The whole chain after a failed self-update (#1271): tests of a new commit fail three times → the bug story → the monitor's
// finding (with that story) → the incident → a fixed commit is installed and confirmed → the incident ends → the postmortem
// and its gap stories. Real modules in one process, with the fake gh and the local git fixture; no real GitHub or Keychain.
// The build failure and the rollback trigger: self-update-chain-stages.test.ts.
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { gapMarker, gapTitle } from "../src/monitor/gaps.js";
import { postmortemTitle } from "../src/monitor/postmortem.js";
import { markerFor } from "../src/monitor/story.js";
import { confirmStart, TEST_TRIES } from "../src/self-update-state.js";
import { buildStamp, RESTART_CODE } from "../src/supervise.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { chainWorld, FAILING, MIN, need, SELF, T0, TARGET, type FakeGh } from "./helpers/self-update-chain.js";
import { fixture, removeFixtures, sha7, type Fx } from "./helpers/self-update.js";

vi.setConfig({ testTimeout: 60_000 });

describe("the chain of a failed self-update, from failing tests to the gap stories", () => {
  let gh: FakeGh;
  let savedHome: string | undefined;
  /** The clock of the updater: its retry waits. */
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

  it("tests that fail 3 times give one bug story, one finding with that story, one incident, and after the fix a postmortem with its gap stories", async () => {
    const f = fixture();
    const w = world(f);
    const v2 = f.publish({ "test.sh": FAILING });
    const fingerprint = `self-update|test|${v2}`;

    // step 1: the first try fails and is only a retry
    await w.t.u.tick(true);
    expect(f.state().retry, "step 1: the first failed try is a retry").toMatchObject({ commit: v2, tries: 1 });
    expect(f.state().failed, "step 1: no failure yet").toBeUndefined();
    expect(gh.createdBodies(), "step 1: no story yet").toEqual([]);

    // step 2: the third failed try is the failure, and the self-update files its bug story
    for (let i = 0; i < TEST_TRIES - 1; i++) {
      clock += 20 * MIN;
      await w.t.u.tick(true);
    }
    const failed = need(f.state().failed, "step 2: the failed record");
    expect(failed, "step 2: the third failed try").toMatchObject({ commit: v2, stage: "test", tries: TEST_TRIES, tests: ["tests/a.test.ts > adds numbers"] });
    const stories = gh.createdBodies().filter((b) => b.body.includes(markerFor(fingerprint)));
    expect(stories, "step 2: one bug story").toHaveLength(1);
    expect(stories[0]?.labels, "step 2: it is a bug").toContain("bug");
    const story = need(f.state().reports?.[0]?.story, "step 2: the story in the record");
    expect(story.repo, "step 2: the story is in the target").toBe(TARGET);
    expect(w.t.logs, "step 2: the log line").toContain(`self-update: bug story #${story.issue} filed for the failed tests of ${sha7(v2)} (${TARGET})`);

    // The monitor's times follow the failure's own time (the updater wrote it with the real clock).
    const failedAt = Date.parse(failed.at);
    expect(Number.isNaN(failedAt), "step 2: the failure has a time").toBe(false);

    // step 3: the monitor finds the failure and takes up the story of the self-update
    w.at(failedAt + MIN);
    expect(await w.check(), "step 3: the monitor check ran").toBeUndefined();
    const found = w.findings().filter((x) => !x.gone && x.fingerprint === fingerprint);
    expect(found, "step 3: one finding for the commit").toHaveLength(1);
    expect(found[0]?.report?.issue, "step 3: the finding has the story of the self-update").toBe(story.issue);
    expect(gh.createdBodies(), "step 3: no second story").toHaveLength(1);

    // step 4: one incident, with the findings and the commit as evidence
    const open = w.incidents();
    expect(open, "step 4: one incident").toHaveLength(1);
    expect(open[0], "step 4: it is open and names the commit").toMatchObject({ repo: SELF, evidence: { trigger: "tries", commit: v2, findings: [fingerprint] } });
    expect(open[0]?.end, "step 4: it has no end").toBeUndefined();
    expect(w.fresh.map((i) => i.id), "step 4: it was announced once").toEqual(open.map((i) => i.id));
    expect(w.acts.filter((a) => a.includes("incident recorded (self-update)")), "step 4: one line").toHaveLength(1);
    expect(w.postmortems(), "step 4: no postmortem yet").toEqual([]);

    // step 5: a fixed commit is installed and confirmed
    const v3 = f.publish({ "test.sh": "exit 0\n", "app.txt": "v3\n" });
    clock += MIN;
    w.t.idle = false;
    await w.t.u.tick(true);
    w.t.idle = true;
    await w.t.u.tick(true);
    expect(f.state().pending, "step 5: the fixed commit is installed").toMatchObject({ to: v3, phase: "installed" });
    expect(w.t.exits, "step 5: the Foundry restarts").toEqual([RESTART_CODE]);
    expect(f.dist(), "step 5: the build is the new one").toBe("v3");
    const confirmed = await confirmStart("http://127.0.0.1:1", {
      stamp: need(buildStamp(join(f.install, "dist")), "step 5: the build stamp"), log: () => {}, dir: f.install, file: f.file, fetch: async () => true,
    });
    expect(confirmed, "step 5: the start is confirmed").toBe(true);
    expect(f.state().failed, "step 5: no failure is left").toBeUndefined();
    expect(f.state().pending, "step 5: nothing is pending").toBeUndefined();
    expect(f.state().updated?.to, "step 5: the update is recorded").toBe(v3);

    // step 6: the incident ends, and it is too early for the postmortem
    w.at(failedAt + 5 * MIN);
    expect(await w.check(), "step 6: the monitor check ran").toBeUndefined();
    const ended = need(w.incidents()[0], "step 6: the incident");
    expect(ended.end, "step 6: the incident ends at the check").toBe(new Date(failedAt + 5 * MIN).toISOString());
    expect(Date.parse(need(ended.end, "step 6: the end")), "step 6: it ends after it started").toBeGreaterThanOrEqual(Date.parse(ended.start));
    expect(w.acts.some((a) => a.includes("incident over (self-update)")), "step 6: the end is announced").toBe(true);
    expect(w.postmortems(), "step 6: no postmortem yet").toEqual([]);

    // step 7: ten minutes after the end the postmortem is written and filed, and its gaps get their stories
    w.at(failedAt + 16 * MIN);
    expect(await w.check(), "step 7: the monitor check ran").toBeUndefined();
    const done = need(w.incidents()[0], "step 7: the incident");
    const pm = w.postmortems();
    expect(pm.map((p) => p.title), "step 7: one postmortem issue").toEqual([postmortemTitle(done)]);
    expect(existsSync(w.postmortemDir) ? readdirSync(w.postmortemDir) : [], "step 7: one postmortem file").toHaveLength(1);
    const ref = need(done.postmortem, "step 7: the postmortem record");
    expect(ref, "step 7: the postmortem issue is in the target").toMatchObject({ repo: TARGET, gapsListed: true });
    const pmIssue = need(ref.issue, "step 7: the postmortem issue number");
    const gaps = w.gapStories();
    expect(gaps.map((g) => g.title), "step 7: the gap stories").toEqual([gapTitle("self-update", "chain-test"), gapTitle("self-update", "retry")]);
    expect(gaps[0]?.body, "step 7: the chain-test marker").toContain(gapMarker("self-update", "chain-test"));
    expect(gaps[1]?.body, "step 7: the retry marker").toContain(gapMarker("self-update", "retry"));
    for (const g of gaps) expect(g.body, "step 7: the gap names the postmortem").toContain(`#${pmIssue}`);
    const listed = (ref.gaps ?? []).map((g) => ({ kind: g.kind, repo: g.repo }));
    expect(listed, "step 7: the record lists both gaps").toEqual([{ kind: "chain-test", repo: TARGET }, { kind: "retry", repo: TARGET }]);
    const numbers = (ref.gaps ?? []).map((g) => need(g.issue, "step 7: a gap issue number"));
    const edit = gh.updatedBodies().filter((u) => u.issue === pmIssue).at(-1);
    for (const n of numbers) expect(edit?.body, `step 7: the postmortem issue lists gap #${n}`).toContain(`#${n}`);
    const file = join(w.postmortemDir, ref.file);
    for (const n of numbers) expect(readFileSync(file, "utf8"), `step 7: the postmortem file lists gap #${n}`).toContain(`#${n}`);

    // step 8: nothing is made twice
    w.at(failedAt + 22 * MIN);
    expect(await w.check(), "step 8: the monitor check ran").toBeUndefined();
    expect(gh.createdBodies(), "step 8: 1 bug story, 1 postmortem and 2 gap stories").toHaveLength(4);
    expect(w.incidents(), "step 8: still one incident").toHaveLength(1);
  });

  it("a test that fails once and passes on the second try gives no story, no finding and no incident", async () => {
    const f = fixture();
    const w = world(f);
    const marker = join(f.root, "pass");
    const v2 = f.publish({ "test.sh": `[ -e "${marker}" ] && exit 0\n${FAILING}` });
    await w.t.u.tick(true);
    expect(f.state().retry, "the first try failed").toMatchObject({ commit: v2, tries: 1 });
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
    expect(existsSync(w.postmortemDir) ? readdirSync(w.postmortemDir) : [], "no postmortem file").toEqual([]);
  });
});

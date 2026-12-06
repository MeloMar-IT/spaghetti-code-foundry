import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isRestartStop } from "../../src/errors.js";
import { RESTART_INTERRUPTED } from "../../src/engine/running.js";
import { LocalStore } from "../../src/stories/local-store.js";
import { NEVER_ANSWERS, SLOW_BEGIN, SLOW_OVER, START_FILE, START_MARK, sandbox, slowStart, type Sandbox, type SandboxOptions } from "./rehearsal.js";

// test-budget: each case builds a real install (about 1 to 3 minutes each) in its own sandbox, so this file cannot pass in 20 s.
// Each case needs its own checkout and data folder, since a case changes origin, install and data. Shared setup would make the cases depend on each other.
// The real Foundry under its real supervisor updates itself in a throw-away setup. Run with `npm run test:large`.
const sha7 = (s: string) => s.slice(0, 7);

let current: Sandbox | undefined;
afterEach(async () => {
  const s = current;
  current = undefined;
  if (!s) return;
  try {
    await s.stop();
  } finally {
    s.remove();
  }
});

async function started(healthMs: number, more: Omit<SandboxOptions, "healthMs"> = {}): Promise<Sandbox> {
  const s = sandbox({ healthMs, ...more });
  current = s;
  await s.start();
  return s;
}

/** Waits until the new version is installed, confirmed and shown by health. */
async function updated(s: Sandbox, commit: string, ms = 240_000): Promise<void> {
  await s.until("the confirmed start", ms, () => (s.output().includes(`now running ${sha7(commit)}`) ? true : undefined));
  await s.until("health to show the new commit", 30_000, async () => ((await s.healthCommit()) === commit ? true : undefined));
  const out = s.output();
  expect(out).toContain(`installed ${sha7(commit)}; restarting`);
  // the new version starts next to the running server and takes over from it
  expect(out).toContain("starting the new version next to the running server");
  expect(out).toContain("the new version is ready; the running server stops at a safe moment");
  expect(s.head()).toBe(commit);
  expect(s.record().pending).toBeUndefined();
  expect(s.record().updated?.to).toBe(commit);
}

// the sandbox needs sh, ln, cp, symlinks, ps and process groups
describe.skipIf(process.platform === "win32")("update rehearsal", () => {
  it("refuses a sandbox whose HOME is outside it, before it runs anything", () => {
    let root = "";
    let madeOrigin = true;
    expect(() => {
      try {
        sandbox({ healthMs: 5000, env: { HOME: tmpdir() }, onRoot: (r) => (root = r) });
      } finally {
        madeOrigin = existsSync(join(root, "origin.git"));
      }
    }).toThrow("HOME is not inside the sandbox");
    expect(madeOrigin).toBe(false);
    expect(existsSync(root)).toBe(false);
  });

  it("refuses a sandbox whose claude is outside it, before it runs anything", () => {
    let root = "";
    let madeOrigin = true;
    expect(() => {
      try {
        sandbox({ healthMs: 5000, env: { FACTORY_CLAUDE_BIN: "/usr/bin/true" }, onRoot: (r) => (root = r) });
      } finally {
        madeOrigin = existsSync(join(root, "origin.git"));
      }
    }).toThrow("FACTORY_CLAUDE_BIN is not inside the sandbox");
    expect(madeOrigin).toBe(false);
  });

  // Each of the three tries installs and builds again (up to 3 minutes for the build), and waits 2 s before the next one.
  const THREE_TRIES_MS = 3 * 180_000 + 3 * 2_000 + 60_000;
  it("files a bug story in a local story store when the update's tests fail three times", async () => {
    const s = await started(90_000, {
      fakes: true,
      failingTests: true,
      storyStore: true,
      config: "watchers:\n  - id: monitor\n    source: monitor\n    every: 15s\n",
    });
    const old = s.head();
    const commit = s.publish({ "rehearsal.txt": "tests fail\n" });
    const failed = await s.until("three failed tries", THREE_TRIES_MS, () => (s.record().failed?.tries === 3 ? s.record().failed : undefined));
    expect(failed.stage).toBe("test");
    expect(failed.commit).toBe(commit);
    for (const n of [1, 2, 3]) expect(s.output()).toContain(`(try ${n} of 3)`);

    const report = await s.until("the bug story in the record", 60_000, () => s.record().reports?.find((r) => r.commit === commit)?.story);
    expect(report.repo).toBe(s.storyRepo());
    expect(s.output()).toContain(`bug story #${report.issue} filed for the failed tests of ${sha7(commit)} (${s.storyRepo()})`);
    const story = await new LocalStore(s.storiesDir, s.storyRepo(), { branch: "scf/stories" }).get(report.issue);
    expect(story?.state).toBe("open");
    expect(`${story?.title}\n${story?.body}`).toContain(sha7(commit));

    const fingerprint = `self-update|test|${commit}`;
    await s.until("the monitor finding", 60_000, () => (s.findings().some((f) => f.fingerprint === fingerprint) ? true : undefined));
    // GitHub is never asked to file or label anything
    expect(s.ghCalls().filter((l) => /^gh (issue|label) /.test(l))).toEqual([]);
    expect(s.head()).toBe(old);
  }, THREE_TRIES_MS + 120_000);

  it("stops an active run for the update; it goes on after the restart and finishes", async () => {
    const s = await started(90_000, { fakes: true, config: "restarts:\n  drain_limit_minutes: 1\n" });
    const gate = join(s.root, "gate");
    const atWait = join(s.root, "at-wait");
    const flow = [
      "name: rehearsal-run",
      "workspace: inplace",
      "steps:",
      "  - id: ask",
      "    type: claude",
      "    prompt: SAY started",
      "  - id: wait",
      "    type: shell",
      "    timeout_sec: 900",
      `    run: 'touch ${atWait}; while [ ! -e ${gate} ]; do sleep 1; done'`,
      "",
    ].join("\n");
    const id = await s.startRun(flow, "rehearsal");
    await s.until("the run to wait at its shell step", 120_000, async () => ((await s.run(id)).status === "running" && existsSync(atWait) ? true : undefined));

    const commit = s.publish({ "rehearsal.txt": "a run is active\n" }, { recorded: true });
    await s.until("the update to drain", 120_000, () => (s.output().includes("is tested; no new runs start") ? true : undefined));
    // the drain limit asks for a safe restart, which stops the run and hands off to the updater
    const stopped = await s.until("the run to be stopped for the update", 180_000, async () => {
      const r = await s.run(id);
      return r.status === "cancelled" ? r : undefined;
    });
    expect(stopped.reason).toBe(RESTART_INTERRUPTED);
    expect(isRestartStop(stopped.reason)).toBe(true);
    await updated(s, commit);
    expect(s.output()).toContain("waited longer than 1 minute");
    expect(s.output()).toContain("health: the runs are stopped; the self-update installs its version and restarts");

    writeFileSync(gate, "open\n");
    const done = await s.until("the run to finish", 120_000, async () => {
      const r = await s.run(id);
      return r.status === "succeeded" ? r : undefined;
    });
    expect(done.resumes).toBe(1);
    expect(done.resumeLog?.[0]?.from).toBe("wait");
  }, 480_000);

  it("installs a release with a release record without testing it again", async () => {
    const s = await started(90_000);
    const commit = s.publish({ "rehearsal.txt": "with a record\n" }, { recorded: true });
    await updated(s, commit);
    expect(s.output()).toContain("is not tested again: the release check passed these tests");
    expect(s.output()).not.toContain("runs its tests");
    expect(existsSync(s.marker)).toBe(false);
  }, 300_000);

  it("tests a release without a record, then installs it", async () => {
    const s = await started(90_000);
    const commit = s.publish({ "rehearsal.txt": "without a record\n" });
    await updated(s, commit);
    expect(s.output()).toContain("runs its tests:");
    expect(existsSync(s.marker)).toBe(true);
  }, 300_000);

  it("builds the start code only from its own arguments", () => {
    for (const bad of [0, 1.5, 600_001]) expect(() => slowStart(bad)).toThrow("slow start");
    for (const code of [slowStart(60_000), NEVER_ANSWERS]) {
      expect(code).toContain(START_MARK);
      expect(code).toContain("FACTORY_SUPERVISED");
    }
  });

  it("keeps a new version that starts slowly but reports progress (#1010)", async () => {
    const s = await started(20_000, { maxHealthMs: 180_000 });
    // the slow start is far longer than the silent wait: only the progress keeps the new version
    const commit = s.publish({ [START_FILE]: slowStart(60_000) }, { recorded: true });
    await updated(s, commit, 360_000);
    const out = s.output();
    const begin = out.indexOf(SLOW_BEGIN);
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(out.indexOf(SLOW_OVER)).toBeGreaterThan(begin);
    expect(out.indexOf("the new version is ready")).toBeGreaterThan(out.indexOf(SLOW_OVER));
    expect(out).not.toContain("did not get ready");
    expect(out).not.toContain("going back to");
    expect(s.record().failed).toBeUndefined();
  }, 480_000);

  it("puts the previous version back when a new one never answers, and records the failure (#1010)", async () => {
    const s = await started(10_000);
    const old = s.head();
    const bad = s.publish({ [START_FILE]: NEVER_ANSWERS });
    // the old server never stopped: it stays once the checkout is put back
    await s.until("the supervisor to go back", 240_000, () => (s.output().includes("the new version did not get ready; this server keeps running") ? true : undefined));
    await s.until("the settled failure", 420_000, async () => {
      const h = await s.health();
      const r = s.record();
      const ok = h?.version?.commit === old && h.update?.commit === bad && /did not start/.test(h.update.text ?? "") && !r.pending && r.failed?.commit === bad && s.head() === old;
      return ok ? true : undefined;
    });
    expect(s.record().failed).toMatchObject({ commit: bad, stage: "start", back: old, backOk: true });
    expect(s.output()).toContain("it said nothing in time");
    expect(s.output()).toContain("the server did not answer in time; going back to");
    // only the supervisor builds the old commit in the install, with the replaced build step
    expect(s.builds()).toContain(`${old} ${s.install}`);
    expect(readFileSync(join(s.install, "dist", "cli.js"), "utf8")).not.toContain(START_MARK);
  }, 570_000);
});

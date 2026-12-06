import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadUpdateState, saveUpdateState } from "../src/self-update-state.js";
import { fixture, git, removeFixtures, sha7, STEPS, updater, V1, type Fx } from "./helpers/self-update.js";

// A passing hiccup in the set-up, install or build of an update is tried again, like the tests.
vi.setConfig({ testTimeout: 60_000 });
afterEach(removeFixtures);

const MIN = 60_000;
const start = Date.parse("2026-01-01T00:00:00Z");
const building = (logs: string[]) => logs.filter((l) => l.includes("building and testing"));
const waiting = (sha: string, what: string) => `An update is waiting (${sha7(sha)}): ${what}`;
const NEWER = "The Foundry waits for a newer commit on main.";
/** A script that fails until the marker (outside the worktree) exists. */
const failsUntil = (marker: string) => `[ -e "${marker}" ] && exit 0\necho "network down"\nexit 1\n`;

/** No stage folder and no worktree entry of it is left. */
function expectNoStage(f: Fx) {
  expect(existsSync(f.stage)).toBe(false);
  expect(git(f.install, "worktree", "list", "--porcelain")).not.toContain("self-update-stage");
}

/** A hook that makes `git worktree add` fail. */
function hook(f: Fx, script: string) {
  const dir = join(f.install, ".git", "hooks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "post-checkout"), `#!/bin/sh\n${script}`);
  chmodSync(join(dir, "post-checkout"), 0o755);
}

async function ticks(t: ReturnType<typeof updater>, n: number) {
  for (let i = 0; i < n; i++) await t.u.tick(true);
}

describe("self-update: install and build are tried again", () => {
  it("tries a failed install again after the wait, and it can pass", async () => {
    const f = fixture();
    let clock = start;
    const marker = join(f.root, "pass");
    const v2 = f.publish({ "install.sh": failsUntil(marker) });
    const t = updater(f, { now: () => clock });
    await t.u.tick(true);
    expect(f.state().retry).toEqual({ commit: v2, tries: 1, at: new Date(start).toISOString(), stage: "install", mixed: true, history: [{ stage: "install" }] });
    expect(f.state().failed).toBeUndefined();
    expect(f.state().tested).toBeUndefined();
    expect(t.drained).toBe(0);
    expect(t.u.view().update?.text).toBe(waiting(v2, "its install failed (try 1 of 3). It is tried again in about 20 minutes."));
    expect(t.logs).toContain(`self-update: ${sha7(v2)} failed at install (try 1 of 3): network down`);

    clock += 19 * MIN;
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(1);

    clock += MIN;
    writeFileSync(marker, "");
    await t.u.tick(true);
    expect(t.logs).toContain(`self-update: building and testing ${sha7(v2)} (try 2 of 3)`);
    expect(f.state().tested?.commit).toBe(v2);
    expect(f.state().retry).toBeUndefined();
    expect(t.drained).toBe(1);
  });

  it("gives up after 3 failed builds, and stages a newer commit at once", async () => {
    const f = fixture();
    const v2 = f.publish({ "build.sh": 'echo "build broke"\nexit 1\n' });
    const t = updater(f, { retryWaitMs: 0 });
    await ticks(t, 3);
    expect(f.state().failed).toMatchObject({ commit: v2, stage: "build", tries: 3, lines: ["build broke"] });
    for (const key of ["tests", "setup", "mixed"]) expect(f.state().failed).not.toHaveProperty(key);
    expect(f.state().retry).toBeUndefined();
    expect(t.u.view().update?.text).toBe(waiting(v2, `its build failed (try 3 of 3). ${NEWER}`));
    expect(t.logs).toContain(`self-update: ${sha7(v2)} failed at build (try 3 of 3): build broke`);
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(3);

    const good = f.publish({ "build.sh": V1["build.sh"]!, "app.txt": "v3\n" });
    await t.u.tick(true);
    expect(f.state().tested?.commit).toBe(good);
    expect(f.state().failed).toBeUndefined();
  });

  for (const name of ["install", "build"] as const) {
    it(`counts a ${name} that runs out of time as a failed try`, async () => {
      const f = fixture();
      f.publish({ [`${name}.sh`]: "sleep 30\n" });
      const t = updater(f, { steps: STEPS.map((s) => (s.name === name ? { ...s, timeoutMs: 400 } : s)) });
      await t.u.tick(true);
      expect(f.state().retry).toMatchObject({ tries: 1, stage: name });
      expect(f.state().failed).toBeUndefined();
      expect(t.logs.find((l) => l.includes(`failed at ${name} (try 1 of 3)`))).toContain(`the ${name} step ran out of time after 1 second`);
      expectNoStage(f);
    });
  }
});

describe("self-update: the worktree set-up is tried again", () => {
  it("tries a failed `git worktree add` again, and it can pass", async () => {
    const f = fixture();
    let clock = start;
    const marker = join(f.root, "pass");
    const v2 = f.publish({ "app.txt": "v2\n" });
    hook(f, `[ -e "${marker}" ] && exit 0\necho "disk full" >&2\nexit 1\n`);
    const t = updater(f, { now: () => clock });
    await t.u.tick(true);
    expect(f.state().retry).toEqual({ commit: v2, tries: 1, at: new Date(start).toISOString(), stage: "setup", mixed: true, history: [{ stage: "setup" }] });
    expect(f.state().failed).toBeUndefined();
    expect(t.u.view().update?.text).toBe(waiting(v2, "the folder to build it in could not be set up (try 1 of 3). It is tried again in about 20 minutes."));
    expect(t.logs.find((l) => l.includes("failed at set-up (try 1 of 3)"))).toContain("disk full");
    expectNoStage(f);

    writeFileSync(marker, "");
    clock += 20 * MIN;
    await t.u.tick(true);
    expect(f.state().tested?.commit).toBe(v2);
    expect(f.state().retry).toBeUndefined();
  });

  it("gives up after 3 failed set-ups, in a record an older version can read", async () => {
    const f = fixture();
    const v2 = f.publish({ "app.txt": "v2\n" });
    hook(f, "exit 1\n");
    const t = updater(f, { retryWaitMs: 0 });
    await ticks(t, 4);
    expect(building(t.logs)).toHaveLength(3);
    expect(f.state().failed).toMatchObject({ commit: v2, stage: "install", tries: 3, setup: true });
    expect(f.state().failed?.lines?.[0]).toBe("the worktree could not be set up");
    expect(t.u.view().update?.text).toBe(waiting(v2, `the folder to build it in could not be set up (try 3 of 3). ${NEWER}`));
    expectNoStage(f);
  });

  // root removes files whatever the permissions say
  it.skipIf(process.getuid?.() === 0)("counts a cleanup that throws as a failed set-up, waits, and recovers", async () => {
    const f = fixture();
    let clock = start;
    const v2 = f.publish({ "app.txt": "v2\n" });
    const stuck = join(f.stage, "stuck");
    mkdirSync(stuck, { recursive: true });
    writeFileSync(join(stuck, "file"), "x");
    chmodSync(stuck, 0o555);
    try {
      const t = updater(f, { now: () => clock });
      await t.u.tick(true);
      expect(f.state().retry).toMatchObject({ commit: v2, tries: 1, stage: "setup" });
      expect(t.logs.some((l) => l.includes("failed at set-up (try 1 of 3)"))).toBe(true);
      expect(t.logs.some((l) => l.includes("unexpected error"))).toBe(false);
      expect(t.u.busy()).toBe(false);
      await t.u.tick(true);
      expect(building(t.logs)).toHaveLength(1);

      chmodSync(stuck, 0o755);
      clock += 20 * MIN;
      await t.u.tick(true);
      expect(t.logs).toContain(`self-update: building and testing ${sha7(v2)} (try 2 of 3)`);
      expect(f.state().tested?.commit).toBe(v2);
    } finally {
      if (existsSync(stuck)) chmodSync(stuck, 0o755);
    }
  });

  for (const gone of [true, false]) {
    it(`cleans a locked leftover worktree whose folder is ${gone ? "gone" : "still there"}`, async () => {
      const f = fixture();
      git(f.install, "worktree", "add", "--detach", f.stage, "HEAD");
      git(f.install, "worktree", "lock", f.stage);
      if (gone) rmSync(f.stage, { recursive: true, force: true });
      else writeFileSync(join(f.stage, "untracked.txt"), "x");
      const v2 = f.publish({ "app.txt": "v2\n" });
      const t = updater(f);
      await t.u.tick(true);
      expect(f.state().tested?.commit).toBe(v2);
      expect(t.logs.some((l) => l.includes("failed at"))).toBe(false);
      expectNoStage(f);
    });
  }

  it("keeps hidden values of the set-up output out of the record and the log", async () => {
    const HIDDEN = ["hun", "ter"].join("") + "2-value";
    const f = fixture();
    f.publish({ "app.txt": "v2\n" });
    hook(f, `echo "token ${HIDDEN}" >&2\nexit 1\n`);
    const t = updater(f, { retryWaitMs: 0, redact: (s) => s.replaceAll(HIDDEN, "<hidden>") });
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      await t.u.tick(true);
      seen.push(readFileSync(f.file, "utf8"), t.u.view().update?.text ?? "");
    }
    expect(f.state().failed?.lines?.join("\n")).toContain("<hidden>");
    expect([...seen, ...t.logs].join("\n")).not.toContain(HIDDEN);
  });
});

describe("self-update: tries that fail at different stages", () => {
  /** The install fails while the flag exists; the tests always fail. */
  function mixed(f: Fx) {
    const flag = join(f.root, "fail-install");
    writeFileSync(flag, "");
    const sha = f.publish({ "install.sh": `[ -e "${flag}" ] && exit 1\nexit 0\n`, "test.sh": 'echo " FAIL  tests/a.test.ts > adds numbers"\nexit 1\n' });
    return { flag, sha };
  }

  it("shares one count: two failed installs and a failed test run end the update", async () => {
    const f = fixture();
    const { flag, sha } = mixed(f);
    const t = updater(f, { retryWaitMs: 0 });
    await ticks(t, 2);
    expect(f.state().retry).toMatchObject({ tries: 2, stage: "install", mixed: true });
    rmSync(flag);
    await t.u.tick(true);
    expect(f.state().failed).toMatchObject({ commit: sha, stage: "test", tries: 3, mixed: true, tests: ["tests/a.test.ts > adds numbers"] });
    expect(f.state().retry).toBeUndefined();
    // two tries failed before the tests and one in them: that looks like a busy machine, so it is tried again later (#1015)
    expect(f.state().failed?.load).toBe(true);
    expect(t.u.view().update?.text).toBe(waiting(sha, "its tests failed (try 3 of 3); failing tests: tests/a.test.ts > adds numbers. It looked like a busy machine, so the Foundry tries it again by itself in about 1 hour."));
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(3);
  });

  it("remembers an earlier failure through a failed test run", async () => {
    const f = fixture();
    const { flag, sha } = mixed(f);
    let clock = start;
    const t = updater(f, { now: () => clock });
    await t.u.tick(true);
    rmSync(flag);
    clock += 20 * MIN;
    await t.u.tick(true);
    expect(f.state().retry).toMatchObject({ tries: 2, stage: "test", mixed: true });
    expect(t.u.view().update?.text).toBe(waiting(sha, "its tests failed (try 2 of 3). They run again in about 20 minutes."));
  });

  it("reads an old retry without a stage as a failed test run", async () => {
    const f = fixture();
    const v2 = f.publish({ "app.txt": "v2\n" });
    saveUpdateState({ retry: { commit: v2, tries: 1, at: new Date(start).toISOString() } }, f.file);
    expect(loadUpdateState(f.file).broken).toBe(false);
    const t = updater(f, { now: () => start });
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(0);
    expect(t.u.view().update?.text).toBe(waiting(v2, "its tests failed (try 1 of 3). They run again in about 20 minutes."));
  });
});

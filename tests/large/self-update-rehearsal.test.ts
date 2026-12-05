import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NEVER_ANSWERS, SLOW_BEGIN, SLOW_OVER, START_FILE, START_MARK, sandbox, slowStart, type Sandbox } from "./rehearsal.js";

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

async function started(healthMs: number, o: { maxHealthMs?: number } = {}): Promise<Sandbox> {
  const s = sandbox({ healthMs, ...o });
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

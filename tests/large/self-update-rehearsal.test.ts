import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sandbox, type Sandbox } from "./rehearsal.js";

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

async function started(healthMs: number): Promise<Sandbox> {
  const s = sandbox({ healthMs });
  current = s;
  await s.start();
  return s;
}

/** Waits until the new version is installed, confirmed and shown by health. */
async function updated(s: Sandbox, commit: string): Promise<void> {
  await s.until("the confirmed start", 240_000, () => (s.output().includes(`now running ${sha7(commit)}`) ? true : undefined));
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

  it("puts the previous version back when a new one never answers (the supervisor gets the settings)", async () => {
    const s = await started(10_000);
    const old = s.head();
    const cli = s.read("src/cli.ts");
    // the new server never gets to serve; the timer keeps it alive
    const hang = 'if (process.env.FACTORY_SUPERVISED === "1") await new Promise(() => setInterval(() => {}, 1000));\n';
    const at = cli.startsWith("#!") ? cli.indexOf("\n") + 1 : 0;
    s.publish({ "src/cli.ts": cli.slice(0, at) + hang + cli.slice(at) });
    // the old server never stopped: it stays once the checkout is put back
    await s.until("the supervisor to go back", 150_000, () => (s.output().includes("the new version did not get ready; this server keeps running") ? true : undefined));
    await s.until("health to show the old commit", 60_000, async () => ((await s.healthCommit()) === old ? true : undefined));
    expect(s.output()).toContain("the new version did not get ready: it said nothing in time");
    expect(s.output()).toContain("the server did not answer in time; going back to");
    expect(s.head()).toBe(old);
    // only the supervisor builds the old commit in the install, with the replaced build step
    expect(s.builds()).toContain(`${old} ${s.install}`);
  }, 300_000);
});

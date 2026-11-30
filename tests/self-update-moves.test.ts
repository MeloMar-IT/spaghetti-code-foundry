// main moves on, or is force-pushed, while a tested update waits for the runs to finish.
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdaterOptions } from "../src/self-update.js";
import { confirmStart, saveUpdateState } from "../src/self-update-state.js";
import { buildStamp, RESTART_CODE } from "../src/supervise.js";
import { fixture, git, removeFixtures, sha7, updater, type Fx } from "./helpers/self-update.js";

vi.setConfig({ testTimeout: 120_000 });
afterEach(removeFixtures);

/** An updater that also notes, each time work starts, whether the queue was drained then. */
function watched(f: Fx, over: Partial<UpdaterOptions> = {}) {
  const work: boolean[] = [];
  const t: ReturnType<typeof updater> = updater(f, {
    // a build starts right after its log line (it does not make the updater busy); an install starts when it turns busy
    log: (m) => {
      t.logs.push(m);
      if (m.startsWith("self-update: building and testing ")) work.push(t.u.waitsToInstall());
    },
    busyChanged: () => { if (t.u.busy()) work.push(t.u.waitsToInstall()); },
    ...over,
  });
  return Object.assign(t, { work });
}

const built = (t: { logs: string[] }) => t.logs.filter((l) => l.includes("building and testing"));
const building = (commit: string) => `self-update: building and testing ${sha7(commit)}`;

/** v2 is published and tested while the queue is busy, and the queue is drained. */
async function drainedWithV2(f: Fx, over: Partial<UpdaterOptions> = {}) {
  const v2 = f.publish({ "app.txt": "v2\n" });
  const t = watched(f, over);
  t.idle = false;
  await t.u.tick(true);
  expect(f.state().tested?.commit).toBe(v2);
  expect(t.drained).toBe(1);
  return { v2, t };
}

/** The server after the restart: `commit` is built and tested with the drain off, then the queue is drained and it is installed. */
async function nextUpdate(f: Fx, commit: string, content: string) {
  const t = watched(f);
  t.idle = false;
  await t.u.tick(true);
  expect(f.state().tested?.commit).toBe(commit);
  expect(built(t)).toEqual([building(commit)]);
  expect(t.work).toEqual([false]);
  expect(t.drained).toBe(1);
  t.idle = true;
  await t.u.tick(true);
  expect(f.head()).toBe(commit);
  expect(f.dist()).toBe(content);
  expect(t.exits).toEqual([RESTART_CODE]);
}

describe("self-update: main moves while a tested update waits", () => {
  it("installs the tested commit first, and the newer one as the next update", async () => {
    const f = fixture();
    const v1 = f.head();
    const { v2, t } = await drainedWithV2(f);
    const v3 = f.publish({ "app.txt": "v3\n" });
    await t.u.tick(true);
    expect(t.work).toEqual([false]); // nothing started since v2 was staged
    expect(t.exits).toEqual([]);

    t.idle = true;
    await t.u.tick(true);
    expect(f.head()).toBe(v2);
    expect(f.dist()).toBe("v2");
    expect(f.state().pending).toMatchObject({ from: v1, to: v2, phase: "installed" });
    expect(t.exits).toEqual([RESTART_CODE]);
    expect(t.drained).toBe(1);
    expect(t.logs).toContain(`self-update: main moved on to ${sha7(v3)}; the tested ${sha7(v2)} is installed first, and ${sha7(v3)} is built and tested after the restart`);
    expect(built(t)).toEqual([building(v2)]);

    const stamp = buildStamp(join(f.install, "dist"))!;
    expect(await confirmStart("http://127.0.0.1:1", { stamp, log: () => {}, dir: f.install, file: f.file, fetch: async () => true })).toBe(true);
    await nextUpdate(f, v3, "v3");
  });

  it("restarts without the update after a force-push that still contains the installed version", async () => {
    const f = fixture();
    const v1 = f.head();
    const { v2, t } = await drainedWithV2(f);
    const v2b = f.publish({ "app.txt": "v2b\n" }, { replace: true });
    expect(v2b).not.toBe(v2);
    await t.u.tick(true);
    expect(t.exits).toEqual([]);

    t.idle = true;
    await t.u.tick(true);
    expect(t.exits).toEqual([RESTART_CODE]);
    expect(t.work).toEqual([false]);
    expect(f.head()).toBe(v1);
    expect(f.dist()).toBe("v1");
    expect(f.state().pending).toBeUndefined();
    expect(t.logs).toContain(`self-update: the tested update can no longer be installed (main moved to ${sha7(v2b)}); restarting without it, and ${sha7(v2b)} is built and tested after the restart`);
    expect(built(t)).toEqual([building(v2)]);

    await nextUpdate(f, v2b, "v2b");
  });

  it("stays on the installed version after a force-push to a tip that does not contain it", async () => {
    const f = fixture();
    const v2 = f.publish({ "app.txt": "v2\n" });
    f.takeIn(v2);
    const v3 = f.publish({ "app.txt": "v3\n" });
    const t = watched(f);
    t.idle = false;
    await t.u.tick(true);
    expect(f.state().tested?.commit).toBe(v3);
    expect(t.drained).toBe(1);

    git(f.seed, "reset", "--hard", "HEAD~1");
    const other = f.publish({ "app.txt": "other\n" }, { replace: true }); // back to v1, then a new commit
    await t.u.tick(true);
    expect(t.exits).toEqual([]);

    t.idle = true;
    await t.u.tick(true);
    expect(t.exits).toEqual([RESTART_CODE]);
    expect(t.work).toEqual([false]);
    expect(f.head()).toBe(v2);
    expect(f.state().pending).toBeUndefined();
    expect(built(t)).toEqual([building(v3)]);

    const next = watched(f);
    await next.u.tick(true);
    expect(next.u.view().update?.text).toBe(`An update is waiting (${sha7(other)}): the checkout has commits that are not on main.`);
    expect(built(next)).toEqual([]);
    expect(next.work).toEqual([]);
    expect(next.drained).toBe(0);
    expect(next.exits).toEqual([]);
    expect(f.head()).toBe(v2);
  });

  it("installs a tested commit of an earlier server first, with one drain", async () => {
    const f = fixture();
    const { v2 } = await drainedWithV2(f); // this updater is dropped: a restart
    f.publish({ "app.txt": "v3\n" });
    const t = watched(f);
    t.idle = false;
    await t.u.tick(true);
    expect(t.drained).toBe(1);
    expect(built(t)).toEqual([]);
    expect(t.u.view().update?.text).toBe(`An update is waiting (${sha7(v2)}): it is installed when the active runs are done.`);

    t.idle = true;
    await t.u.tick(true);
    expect(f.head()).toBe(v2);
    expect(t.drained).toBe(1);
    expect(t.logs.filter((l) => l.includes("is installed first"))).toHaveLength(1);
  });

  it("ignores a tested record that equals the installed version", async () => {
    const f = fixture();
    const v2 = f.publish({ "app.txt": "v2\n" });
    f.takeIn(v2);
    saveUpdateState({ tested: { commit: v2, at: new Date().toISOString() } }, f.file);
    const v3 = f.publish({ "app.txt": "v3\n" });
    const t = watched(f);
    t.idle = false;
    await t.u.tick(true);
    expect(built(t)).toEqual([building(v3)]);
    expect(f.state().tested?.commit).toBe(v3);
  });

  it("ends the drain when every run is stuck, only once they have stopped", async () => {
    const f = fixture();
    let stops = false;
    let allStuck = false;
    const { v2, t } = await drainedWithV2(f, {
      stuck: () => ({ runs: [{ runId: "r1", why: "quiet" }], all: allStuck }),
      interrupt: async () => {
        if (stops) t.idle = true;
        return stops;
      },
    });
    f.publish({ "app.txt": "v2b\n" }, { replace: true });
    allStuck = true;

    await t.u.tick(true);
    expect(t.exits).toEqual([]);
    expect(built(t)).toEqual([building(v2)]);

    stops = true;
    await t.u.tick(true);
    expect(t.exits).toEqual([RESTART_CODE]);
    expect(t.work).toEqual([false]);
    expect(built(t)).toEqual([building(v2)]);
  });
});

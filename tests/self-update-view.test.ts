import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveUpdateState } from "../src/self-update-state.js";
import { waitForFile } from "./helpers/gate-wait.js";
import { fixture, git, removeFixtures, sha7, updater } from "./helpers/self-update.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(removeFixtures);

const { versionModel } = (await import("../ui/version-block.js" as string)) as { versionModel: (h: unknown) => { lines: { text: string }[] } };
const lines = (selfUpdate: unknown) => versionModel({ selfUpdate }).lines.map((l) => l.text);
const FAILING = 'echo " FAIL  tests/secret.test.ts > hidden name"\nexit 1\n';
const start = Date.parse("2026-01-01T00:00:00Z");

describe("self-update: the status", () => {
  it("says main is the running commit", async () => {
    const f = fixture();
    const t = updater(f);
    await t.u.tick(true);
    expect(t.u.view().status).toMatchObject({ main: { commit: f.head(), relation: "same", date: expect.any(String) } });
    expect(t.u.view().status).not.toHaveProperty("stage");
  });

  it("holds the test step open: building with 1 of 2 test files done, then tested", async () => {
    const f = fixture();
    const release = join(f.root, "release");
    const v2 = f.publish({
      "test.sh": `echo " ✓ tests/a.test.ts (1 test)"\n${waitForFile(f.root, "release")}\n`,
      "tests/a.test.ts": "", "tests/b.test.ts": "",
    });
    const t = updater(f, { idle: () => false });
    const done = t.u.tick(true);
    try {
      await vi.waitFor(() => expect(t.u.view().status?.stage).toMatchObject({ kind: "building", commit: v2, tests: { done: 1, total: 2 } }), { timeout: 30_000, interval: 50 });
      const shown = lines(t.u.view().status);
      expect(shown).toContainEqual(expect.stringMatching(/^Being built and tested since /));
      expect(shown).toContain("1 of 2 test files done");
      expect(shown).toContainEqual(expect.stringContaining(`A newer version is waiting: ${sha7(v2)}`));
      expect(t.logs.join("\n")).not.toContain("not tested again");
    } finally {
      writeFileSync(release, "");
      await done;
    }
    expect(t.u.view().status?.stage).toEqual({ kind: "tested", commit: v2, since: f.state().tested!.at });
  });

  it("shows the next try, and after the third failure no test name or path", async () => {
    const f = fixture();
    let clock = start;
    const v2 = f.publish({ "test.sh": FAILING });
    const t = updater(f, { now: () => clock });
    await t.u.tick(true);
    expect(t.u.view().status?.stage).toEqual({ kind: "retry", commit: v2, tries: 1, of: 3, nextAt: new Date(start + 20 * 60_000).toISOString() });
    for (let i = 0; i < 2; i++) {
      clock += 20 * 60_000;
      await t.u.tick(true);
    }
    await t.u.tick(true);
    const status = t.u.view().status;
    expect(status?.stage).toEqual({ kind: "blocked", reason: "failed_before", commit: v2, failed: { commit: v2, stage: "test", tries: 3 } });
    expect(t.u.view().update?.text).toContain("tests/secret.test.ts"); // the health line is as it was
    expect(JSON.stringify(status) + lines(status).join("\n")).not.toMatch(/secret|hidden name/);
    expect(lines(status).join("\n")).toContain("its tests failed 3 times");
  });

  it("compares with the running commit when the checkout moved to main", async () => {
    const f = fixture();
    const t = updater(f);
    const v2 = f.publish({ "app.txt": "v2\n" });
    f.takeIn(v2);
    await t.u.tick(true);
    expect(t.u.view().status?.main).toMatchObject({ commit: v2, relation: "newer", checkedOut: true });
    expect(lines(t.u.view().status)).not.toContain("This is the newest version");
  });

  it("says behind when main went back to an older commit", async () => {
    const f = fixture();
    const first = f.head();
    f.takeIn(f.publish({ "app.txt": "v2\n" }));
    const t = updater(f);
    git(f.seed, "push", "--force", "origin", `${first}:main`);
    await t.u.tick(true);
    expect(t.u.view().status?.main).toMatchObject({ commit: first, relation: "behind" });
    expect(t.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "no_fast_forward" });
  });

  it("says diverged when main was replaced by a sibling", async () => {
    const f = fixture();
    f.takeIn(f.publish({ "app.txt": "v2\n" }));
    const t = updater(f);
    const sibling = f.publish({ "app.txt": "other\n" }, { replace: true });
    await t.u.tick(true);
    expect(t.u.view().status?.main).toMatchObject({ commit: sibling, relation: "diverged" });
  });

  it("does not know about a commit it never fetched, and fetches nothing for it", async () => {
    const f = fixture();
    git(f.install, "checkout", "-b", "work");
    const v2 = f.publish({ "app.txt": "v2\n" });
    const t = updater(f);
    await t.u.tick(true);
    expect(t.u.view().status).toMatchObject({ main: { commit: v2, relation: "unknown" }, stage: { kind: "blocked", reason: "not_main" } });
    expect(() => git(f.install, "cat-file", "-e", `${v2}^{commit}`)).toThrow();
  });

  it("says off, restarting during an install, and the last update", async () => {
    const f = fixture();
    const off = updater(f, { config: () => ({ enabled: false, repo: "acme/foundry" }) });
    await off.u.tick(true);
    expect(off.u.view().status).toEqual({ stage: { kind: "off" } });

    const v2 = f.publish({ "app.txt": "v2\n" });
    const seen: unknown[] = [];
    const t = updater(f, { beforeExit: () => { seen.push(t.u.view().status?.stage); } });
    await t.u.tick(true);
    await t.u.tick(true);
    expect(seen).toEqual([{ kind: "restarting", commit: v2, since: expect.any(String) }]);
    expect(existsSync(f.stage)).toBe(false);

    const last = { from: "a".repeat(40), to: v2, at: new Date(start).toISOString() };
    saveUpdateState({ updated: last }, f.file);
    expect(t.u.view().status?.last).toEqual(last);
  });
});

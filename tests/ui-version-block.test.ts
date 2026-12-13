import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let ui: any;
beforeAll(async () => {
  restore = installFakeDom();
  ui = await import("../ui/version-block.js" as string);
});
afterAll(() => restore());

const RUNNING = "3800cec".padEnd(40, "0");
const FROM = "149719b".padEnd(40, "0");
const MAIN = "9581b4d".padEnd(40, "0");
// local times, so the expected texts do not depend on the time zone
const local = (day: number, h: number, m: number) => new Date(2025, 10, day, h, m).toISOString();
const todayAt = (h: number, m: number) => {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toISOString();
};
const health = (selfUpdate?: any, over: any = {}) => ({
  version: { commit: RUNNING, date: local(27, 23, 0) }, package: "1.2.3",
  update: { waiting: true, text: "failed (tests/secret.test.ts > hidden name) in acme/foundry" },
  ...(selfUpdate ? { selfUpdate } : {}), ...over,
});
const texts = (h: any, o?: any): string[] => ui.versionModel(h, o).lines.map((l: any) => l.text);
const checked = (over: any) => health({ checkedAt: local(28, 13, 0), ...over });
const stageTexts = (stage: any) => texts(checked({ stage })).slice(2);

describe("the Version block", () => {
  it("says it is loading, or that the version could not be read", () => {
    expect(texts(null)).toEqual(["Loading the version…"]);
    expect(texts(null, { failed: true })).toEqual(["The version could not be read."]);
  });

  it("shows the running version and the last update", () => {
    expect(texts(checked({ last: { from: FROM, to: RUNNING, at: local(27, 23, 15) } }))).toEqual([
      "Running: 3800cec (27 Nov, 23:00), version 1.2.3",
      "Updated from 149719b to 3800cec on 27 Nov, 23:15",
    ]);
    expect(texts(checked({}))[1]).toBe("No update was installed yet.");
    expect(texts(health({}, { version: undefined }))[0]).toBe("Running: version 1.2.3");
  });

  it("shows the tag of the running version next to its commit, and only the commit without a tag", () => {
    const tagged = { version: { commit: RUNNING, date: local(27, 23, 0), tag: "release-2026-12-02" } };
    expect(texts(health({}, tagged))[0]).toBe("Running: release-2026-12-02 (3800cec) (27 Nov, 23:00), version 1.2.3");
    expect(texts(health({}))[0]).toBe("Running: 3800cec (27 Nov, 23:00), version 1.2.3");
  });

  it("says when there is no updater, when nothing was checked yet and when it is off", () => {
    expect(texts(health())).toEqual(["Running: 3800cec (27 Nov, 23:00), version 1.2.3", "Self-update does not run on this server."]);
    expect(texts(health({}))).toContain("Not checked yet whether main has a newer version.");
    expect(texts(health({ stage: { kind: "off" } })).slice(2)).toEqual(["Self-update is off."]);
    expect(texts(health({ stage: { kind: "off", reason: "container" } })).slice(2)).toEqual(["Updates come from the image: change the image tag."]);
  });

  it.each([
    ["same", "This is the newest version"],
    ["newer", "A newer version is waiting: 9581b4d (28 Nov, 12:49)"],
    ["behind", "The running version has commits that are not on main (main is at 9581b4d)."],
    ["diverged", "The running version and main (9581b4d) have gone different ways."],
    ["unknown", "Main is at 9581b4d; it is not known whether that is newer."],
  ])("compares main: %s", (relation, text) => {
    expect(texts(checked({ main: { commit: MAIN, relation, date: local(28, 12, 49) } })).slice(2)).toEqual([text]);
  });

  it("leaves an unknown date out and says when the checkout is ahead of the running Foundry", () => {
    expect(texts(checked({ main: { commit: MAIN, relation: "newer", checkedOut: true } })).slice(2)).toEqual([
      "A newer version is waiting: 9581b4d",
      "The checkout already has it, but the running Foundry does not.",
    ]);
  });

  it("shows a build with its progress", () => {
    const building = (tests?: any) => stageTexts({ kind: "building", commit: MAIN, since: todayAt(12, 54), ...(tests ? { tests } : {}) });
    expect(building()).toEqual(["Being built and tested since 12:54"]);
    expect(building({ done: 1, total: 2 })).toEqual(["Being built and tested since 12:54", "1 of 2 test files done"]);
    expect(building({ done: 1 })[1]).toBe("1 test file done");
    expect(building({ done: 3, total: 2 })[1]).toBe("3 test files done");
    expect(stageTexts({ kind: "building", commit: MAIN, since: local(27, 9, 5) })).toEqual(["Being built and tested since 27 Nov, 09:05"]);
  });

  it("shows a retry and a restart", () => {
    expect(stageTexts({ kind: "retry", commit: MAIN, tries: 1, of: 3, nextAt: todayAt(14, 20) })).toEqual(["Tests failed (try 1 of 3); next try at 14:20"]);
    expect(stageTexts({ kind: "restarting", since: todayAt(14, 20) })).toEqual(["Restarting"]);
  });

  it.each([
    ["broken_state", "its record could not be read"],
    ["needs_repair", "the update to 9581b4d failed and the Foundry could not go back to 149719b"],
    ["not_git", "does not run from a git checkout"],
    ["unsupervised", "stop and start the Foundry once"],
    ["wrong_repo", "not the configured repository"],
    ["unreachable", "main could not be read"],
    ["not_main", "the checkout is not on main"],
    ["local_changes", "the checkout has local changes"],
    ["no_fast_forward", "commits that are not on main"],
    ["slot_wait", "no test slot could be taken"],
    ["calm_wait", "once the machine is calm"],
    ["needs_restart", "Stop and start the Foundry once"],
    ["something_new", "Self-update cannot update."],
    ["toString", "Self-update cannot update."],
  ])("has a fixed text for %s", (reason, part) => {
    const lines = stageTexts({ kind: "blocked", reason, failed: { commit: MAIN, stage: "apply", back: FROM } });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(part);
    expect(lines.join()).not.toMatch(/acme|secret/);
  });

  it.each([
    ["install", undefined, "its install failed"],
    ["build", undefined, "its build failed"],
    ["test", 3, "its tests failed 3 times"],
    ["test", undefined, "its tests failed."],
    ["apply", undefined, "it could not be installed"],
    ["start", undefined, "it did not start healthy and the Foundry went back to 149719b"],
  ])("says why a failed update waits: %s %s", (stage, tries, part) => {
    const [line] = stageTexts({ kind: "blocked", reason: "failed_before", commit: MAIN, failed: { commit: MAIN, stage, tries, back: FROM } });
    expect(line).toContain(`Self-update cannot update to 9581b4d: ${part}`);
  });

  it("says when a failed update is tried again by itself, and never shows test names (#1015)", () => {
    const failed = { commit: MAIN, stage: "test", tries: 3, tests: ["secret > test name"] };
    const wait = (nextAt?: string) => stageTexts({ kind: "blocked", reason: "later_wait", commit: MAIN, ...(nextAt ? { nextAt } : {}), failed })[0]!;
    expect(wait(todayAt(14, 20))).toMatch(/^Self-update cannot update to 9581b4d yet: its tests failed 3 times\. It looked like a busy machine; the Foundry tries it again at \S.*\.$/);
    expect(wait(todayAt(14, 20))).not.toContain("again later");
    expect(wait()).toBe("Self-update cannot update to 9581b4d yet: its tests failed 3 times. It looked like a busy machine; the Foundry tries it again later.");
    const [calm] = stageTexts({ kind: "blocked", reason: "later_calm", commit: MAIN, failed });
    expect(calm).toBe("Self-update cannot update to 9581b4d yet: its tests failed 3 times. It looked like a busy machine; it is tried again once the machine is calm.");
    expect(wait(todayAt(14, 20))).not.toContain("secret");
    const [start] = stageTexts({ kind: "blocked", reason: "later_wait", commit: MAIN, failed: { commit: MAIN, stage: "start", back: FROM } });
    expect(start).toContain("it did not start healthy and the Foundry went back to 149719b");
  });

  it("says that the run image could not be fetched and when it is tried again, without the Docker output (#1463)", () => {
    const [at] = stageTexts({ kind: "blocked", reason: "image_wait", commit: MAIN, nextAt: todayAt(14, 20) });
    expect(at).toMatch(/^Self-update cannot update to 9581b4d yet: the run image of its version could not be fetched\. The running version stays; the Foundry tries again at \S.*\.$/);
    const [later] = stageTexts({ kind: "blocked", reason: "image_wait", commit: MAIN });
    expect(later).toBe("Self-update cannot update to 9581b4d yet: the run image of its version could not be fetched. The running version stays; the Foundry tries again later.");
  });

  it("has run links as its only links, all of them, and no button", () => {
    const runs = Array.from({ length: 12 }, (_, i) => `r${i}`);
    const el = ui.versionView(ui.versionModel(checked({ stage: { kind: "tested", commit: MAIN, since: todayAt(1, 0), runs } }))) as FakeElement;
    expect(el.all("h2").map((e) => e.textContent)).toEqual(["Version"]);
    expect(el.textContent).toContain("Tested; installed when the active runs are done");
    expect(el.all("a").map((a) => a.attrs.href)).toEqual(runs.map((id) => `#/runs/${id}`));
    expect(el.all("a")[0]!.attrs["data-focus"]).toBe("home-version-run-r0");
    expect(el.all("button")).toEqual([]);
    expect(el.textContent).not.toContain("secret");
  });
});

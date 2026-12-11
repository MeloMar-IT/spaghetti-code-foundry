import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reposPath } from "../src/auth/repos.js";
import { emptyRedactor } from "../src/credentials/redact.js";
import { newRunId } from "../src/engine/runner.js";
import { monitorChangesCommand } from "../src/monitor/cli.js";
import { settingChangeOutcomes } from "../src/monitor/change-outcome.js";
import { STEP_STATS_MAX_BYTES, olderStepStatsFile, recordStepStat, stepStatOf, stepStatsFile } from "../src/monitor/step-stats.js";
import { listSettingBackups } from "../src/repos/setting-backups.js";
import { addRepoWatcher, storedEntryOf, updateRepoWatcher } from "../src/repos/watchers.js";

// The real chain, in a temporary data folder: a watcher change that leaves a backup, the repository record, and step lines written
// by recordStepStat, all read back by the default sources of settingChangeOutcomes.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const repoId = randomUUID();
let home: string;
let saved: string | undefined;
let at: number;

/** A run id as the scheduler makes it (the time it was queued, UTC): the start of its step, so the run is placed there. */
const idAt = (ms: number, tag: string): string => `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${tag}`;
const step = (tag: string, startedAt: number, ok: boolean) =>
  recordStepStat(
    stepStatOf(
      { runId: /^\d{8}-\d{6}-/.test(tag) ? tag : idAt(startedAt, tag), flow: "story", vars: { github_repo: "Acme/App" } },
      { id: "build", type: "shell", visit: 1, ok, output: "", startedAt: new Date(startedAt).toISOString(), durationMs: 10_000, logFile: "l", ...(ok ? {} : { error: "exit 1" }) },
    ),
  );

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "change-outcome-chain-"));
  process.env.FACTORY_HOME = home;
  writeFileSync(reposPath(), JSON.stringify({ version: 2, repos: [{ id: repoId, owner: randomUUID(), url: "https://github.com/Acme/App", method: "none", added: new Date().toISOString() }] }));
  addRepoWatcher(repoId, { id: "w1", vars: { test_slots: "2" } }, { repoName: "Acme/App" });
  updateRepoWatcher(repoId, "w1", { vars: { test_slots: "3" } }, { backup: { by: "u1", redactor: emptyRedactor } });
  at = Date.parse(listSettingBackups({}, storedEntryOf())[0]!.at);
  for (let i = 0; i < 12; i++) step(`before-${i}`, at - (i + 1) * HOUR, i >= 4); // 4 of 12 failed
  for (let i = 0; i < 12; i++) step(`after-${i}`, at + (i + 1) * HOUR, true);
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("the outcome of a setting change, through the real files", () => {
  const now = () => new Date(at + 4 * DAY);

  it("reads the backup, the repository and the step lines, and says better", () => {
    const list = settingChangeOutcomes({ now: now() });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ verdict: "better", final: true, days: 3, change: { watcherId: "w1", repo: "acme/app", paths: ["vars.test_slots"] } });
    expect(list[0]?.before).toMatchObject({ steps: 12, failed: 4 });
    expect(list[0]?.after).toMatchObject({ steps: 12, failed: 0 });
    const out: string[] = [];
    expect(monitorChangesCommand(["30"], (l) => out.push(l), now())).toBe(0);
    expect(out[1]).toMatch(/ w1 vars\.test_slots: better — failed share better; failed 33\.3% -> 0\.0%/);
  });

  it("a run queued before the change is not counted after it, though its steps ran after it", () => {
    // queued half an hour before the change (the time in its id), its failing step started ten minutes after the change
    step(newRunId(new Date(at - 30 * 60_000)), at + 10 * 60_000, false);
    const o = settingChangeOutcomes({ now: now() })[0];
    expect(o?.after).toMatchObject({ steps: 12, failed: 0 });
    expect(o?.verdict).toBe("better");
  });

  it("a failure whose line is damaged in any way cannot turn identical periods into better", () => {
    // identical periods, one failure in each; the failure after the change is lost to damage (cut, garbled time, or garbled field)
    for (const damage of ['{"v":1,"at":"', '{"v":1,"at":"2026-13-99T99:99:99.000Z","runId":"x"}', '{"v":1,"at":"%AT%","runId":7,"flow":"story"}']) {
      rmSync(stepStatsFile(), { force: true });
      rmSync(olderStepStatsFile(stepStatsFile()), { force: true });
      for (let i = 0; i < 20; i++) step(`b${i}`, at - (i + 1) * HOUR, i !== 0);
      for (let i = 0; i < 19; i++) step(`a${i}`, at + (i + 1) * HOUR, true);
      appendFileSync(stepStatsFile(), `${damage.replace("%AT%", new Date(at + 20 * HOUR).toISOString())}\n`);
      const o = settingChangeOutcomes({ now: now() })[0];
      expect(o?.verdict).toBe("unclear");
      expect(o?.why).toMatch(/^the step measures are incomplete/);
    }
  });

  it("a cut line (a crash fragment) whose time is outside the windows does not matter", () => {
    appendFileSync(stepStatsFile(), '{"v":1,"at":"2020-01-01T00:00:00.000Z","runId":\n');
    expect(settingChangeOutcomes({ now: now() })[0]?.verdict).toBe("better");
  });

  it("a lost line inside the after period makes the outcome unclear, though it is the only one", () => {
    // a failure there whose line is cut: 12 steps and 1 broken line look like a clean "better" otherwise
    appendFileSync(stepStatsFile(), `{"v":1,"at":"${new Date(at + 2 * HOUR).toISOString()}","runId":\n`);
    const o = settingChangeOutcomes({ now: now() })[0];
    expect(o?.verdict).toBe("unclear");
    expect(o?.why).toMatch(/^the step measures are incomplete/);
  });

  it("a broken line whose time is not known can be anywhere: unclear", () => {
    appendFileSync(stepStatsFile(), '{"v":1,"at":\n');
    const o = settingChangeOutcomes({ now: now() })[0];
    expect(o?.verdict).toBe("unclear");
    expect(o?.why).toMatch(/^the step measures are incomplete/);
  });

  it("a file that is not read (past the size bound) makes the step lines incomplete: unclear", () => {
    writeFileSync(olderStepStatsFile(), Buffer.alloc(4 * STEP_STATS_MAX_BYTES + 1, 0x20));
    const o = settingChangeOutcomes({ now: now() })[0];
    expect(o?.verdict).toBe("unclear");
    expect(o?.why).toMatch(/^the step measures are incomplete/);
  });

  it("a missing step file is no hole: there is just nothing to compare", () => {
    rmSync(stepStatsFile());
    const o = settingChangeOutcomes({ now: now() })[0];
    expect(o?.why).toMatch(/^too few steps/);
  });
});

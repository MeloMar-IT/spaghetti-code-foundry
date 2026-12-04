import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { countedRuns } from "../src/ci-watch.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { ghReleaseReader, incidentsCommand } from "../src/monitor/incident-check.js";
import { Monitor } from "../src/monitor/monitor.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { liveReds, writeRed } from "../src/red-base.js";
import { fakeGithub } from "./helpers/fake-github.js";

let gh: ReturnType<typeof fakeGithub>;
beforeEach(() => {
  gh = fakeGithub();
});
afterEach(() => {
  delete process.env.FAKE_GH_WORKFLOW_RUNS;
  gh.restore();
});

const run = (id: number, conclusion: string) => ({ id, workflow_id: 3, name: "Publish", event: "push", conclusion, created_at: "2026-01-01T00:00:00Z" });

describe("incidents with the fake gh", () => {
  it("reads the runs of a release workflow and refuses other names", async () => {
    process.env.FAKE_GH_WORKFLOW_RUNS = JSON.stringify({ "publish.yml": [run(5, "failure")] });
    const reader = ghReleaseReader();
    expect(countedRuns(await reader.runs("acme/foundry", "publish.yml", 1))).toMatchObject([{ id: 5, conclusion: "failure" }]);
    await expect(reader.runs("acme/foundry", "ci.yml", 1)).rejects.toThrow("not a release workflow");
    await expect(reader.runs("a; rm", "publish.yml", 1)).rejects.toThrow("not a GitHub repository");
  });

  it("records from a monitor check and lists the records", async () => {
    process.env.FAKE_GH_WORKFLOW_RUNS = JSON.stringify({ "publish.yml": [run(5, "failure")] });
    const redState = join(gh.tmp, "red-base.json");
    writeRed(redState, "acme/app", "develop", { branch: "develop", commit: "a".repeat(40), failing: ["t"], assertions: [], since: "2026-01-01T00:00:00Z", held: true });
    const file = join(gh.tmp, "monitor-incidents.json");
    const config = ConfigSchema.parse({});
    const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler: new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => config }), watchers: () => [], thresholds: () => config.monitor, log: () => {},
      file: join(gh.tmp, "monitor-findings.json"), detectors: [],
      incidents: { file, repairsFile: join(gh.tmp, "none.jsonl"), baseReds: () => liveReds(redState), ciReds: () => [], releaseRepo: () => "acme/foundry" },
    });
    await m.tick(true);
    expect(m.status.lastError).toBeUndefined();
    const out: string[] = [];
    incidentsCommand(["list"], { file }, (l) => out.push(l));
    expect(out.join("\n")).toContain("release  acme/foundry");
    expect(out.join("\n")).toContain("red-branch  acme/app");
  });
});

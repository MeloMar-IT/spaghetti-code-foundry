// The shared world of the chain tests after a failed self-update: real Scheduler, WatcherManager, SelfUpdater, Reporter and
// Monitor with the fake gh and the local git fixture. No real GitHub or Keychain.
import { join } from "node:path";
import { ConfigSchema, WatcherSchema } from "../../src/config.js";
import { makeRedactor } from "../../src/credentials/redact.js";
import { NO_NAMES, type Names } from "../../src/monitor/clean.js";
import { selfUpdateDetector } from "../../src/monitor/detectors.js";
import { loadFindings } from "../../src/monitor/findings.js";
import { gapPolicyFor } from "../../src/monitor/gap-stories.js";
import { readIncidents, type Incident } from "../../src/monitor/incidents.js";
import { Monitor } from "../../src/monitor/monitor.js";
import { POSTMORTEM_LABEL } from "../../src/monitor/postmortem.js";
import { Reporter } from "../../src/monitor/report.js";
import { Scheduler } from "../../src/queue/scheduler.js";
import { WatcherManager } from "../../src/queue/watchers.js";
import { loadUpdateState } from "../../src/self-update-state.js";
import type { fakeGithub } from "./fake-github.js";
import { updater, type Fx } from "./self-update.js";

export const SELF = "acme/foundry";
export const TARGET = "acme/app";
export const MIN = 60_000;
export const T0 = Date.parse("2026-12-07T08:00:00Z");
export const FAILING = 'echo " FAIL  tests/a.test.ts > adds numbers"\nexit 1\n';
export const NAMES: Names = { ...NO_NAMES, repos: [TARGET, SELF] };

export type FakeGh = ReturnType<typeof fakeGithub>;

/** A value that must be there; the message names what was missing. */
export function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing: ${what}`);
  return value;
}

export function chainWorld(gh: FakeGh, f: Fx, now: () => number) {
  const data = join(f.root, "data");
  const config = ConfigSchema.parse({ self_update: { enabled: true, repo: SELF }, monitor: { report_to: TARGET } });
  const scheduler = new Scheduler({ runsDir: join(data, "runs"), config: () => config });
  const manager = new WatcherManager({ scheduler, runsDir: join(data, "runs"), repo: gh.tmp, config: () => config, log: () => {} });
  const newUpdater = () => updater(f, { now, fileStory: (s) => manager.updateStory(s) });
  const t = newUpdater();
  const acts: string[] = [];
  const fresh: Incident[] = [];
  // The monitor has its own clock: the updater writes the time of the failure itself, with the real time.
  let monitorClock = T0;
  const reporter = new Reporter({
    config: () => config.monitor,
    buildLabel: () => "go", names: () => NAMES, builtinSteps: () => ({}), guard: () => ({ go: true }), mutes: () => [], record: () => {}, rateLimit: () => undefined, log: () => {},
    clean: { redactor: () => makeRedactor([]), scan: async (x: string) => x },
  });
  const monitor = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
    scheduler, watchers: () => [], thresholds: () => config.monitor, log: (l) => acts.push(l),
    file: join(data, "monitor-findings.json"), now: () => new Date(monitorClock), detectors: [selfUpdateDetector],
    selfUpdate: () => loadUpdateState(f.file), guard: {}, reporter,
    incidents: {
      file: join(data, "monitor-incidents.json"), postmortemsDir: join(data, "postmortems"), repairsFile: join(data, "monitor-repairs.jsonl"),
      releaseRepo: () => SELF, reader: { runs: async () => ({ workflow_runs: [] }) }, names: () => NAMES, clean: { scan: async (x: string) => x },
      gapPolicy: () => gapPolicyFor("delivery-handoff", "build"), fresh: (list) => fresh.push(...list),
    },
  });
  const at = (ms: number) => {
    monitorClock = ms;
  };
  const check = async () => {
    await monitor.tick(true);
    return monitor.status.lastError;
  };
  const incidents = () => readIncidents(join(data, "monitor-incidents.json")).file.incidents.filter((i) => i.kind === "self-update");
  const findings = () => loadFindings(join(data, "monitor-findings.json")).findings;
  const postmortems = () => gh.createdBodies().filter((b) => b.labels.includes(POSTMORTEM_LABEL));
  const gapStories = () => gh.createdBodies().filter((b) => b.labels.includes("postmortem-gap"));
  return { t, newUpdater, check, at, incidents, findings, postmortemDir: join(data, "postmortems"), acts, fresh, postmortems, gapStories };
}

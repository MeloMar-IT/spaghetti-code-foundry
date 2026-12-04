import { SELF_TEST_WINDOW_MS, slowRun } from "../self-tests.js";
import type { Detector } from "./detectors.js";

const minutes = (ms: number) => Math.round(ms / 6000) / 10;

/** A full run of the Foundry's own tests that took far longer than usual. Both detectors are `major`: two checks in a row make the story. */
const testSuiteSlow: Detector = {
  name: "test-suite-slow",
  repair: "auto",
  description: "A full run of the Foundry's own tests took more than twice as long as usual. Slow tests hold up every story and every update.",
  run({ now, selfTests }) {
    const slow = slowRun(selfTests?.runs ?? [], now);
    if (!slow) return [];
    const { run, medianMs, earlier } = slow;
    return [{
      detector: "test-suite-slow",
      fingerprint: "test-suite-slow|foundry",
      severity: "major",
      summary: `A full run of the Foundry's own tests took ${minutes(run.ms)} minutes; the usual time is ${minutes(medianMs)} minutes.`,
      evidence: {
        counts: { minutes: minutes(run.ms), median_minutes: minutes(medianMs), runs: earlier },
        times: [run.at],
        ...(run.commit ? { commit: run.commit } : {}),
        slowest: run.slowest.map((s) => ({ file: s.file, seconds: Math.round(s.ms / 100) / 10 })),
      },
      about: "foundry",
    }];
  },
};

/** A test file that failed in a full run and passed on its own: one finding per file. */
const loadSensitiveTest: Detector = {
  name: "load-sensitive-test",
  repair: "auto",
  description: "A test file of the Foundry failed in a full run and passed on its own. It fails when the machine is busy, so it needs a fix.",
  run({ now, selfTests }) {
    return (selfTests?.marks ?? [])
      .filter((m) => now.getTime() - Date.parse(m.last) <= SELF_TEST_WINDOW_MS)
      .map((m) => ({
        detector: "load-sensitive-test",
        fingerprint: `load-sensitive-test|${m.file}`,
        severity: "major" as const,
        summary: `The test file ${m.file} fails in a full run and passes on its own.`,
        evidence: {
          counts: { times: m.times },
          times: [...new Set([m.first, m.last])],
          tests: m.tests.length ? m.tests : [m.file],
          lines: m.lines,
          ...(m.commit ? { commit: m.commit } : {}),
        },
        about: "foundry" as const,
      }));
  },
};

export const SELF_TEST_DETECTORS: Detector[] = [testSuiteSlow, loadSensitiveTest];

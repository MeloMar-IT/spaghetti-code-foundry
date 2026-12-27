// What the runs of an incident say for its gap stories (gapEvidence), in process: the run records come from a function, not from disk or git.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RunSummary } from "../src/engine/state.js";
import { NO_NAMES } from "../src/monitor/clean.js";
import { readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import { gapEvidence, type Context } from "../src/monitor/postmortem-check.js";
import { failedRun } from "./helpers/failed-run.js";

const NOW = new Date("2026-06-10T12:00:00.000Z");
const at = (minutes: number): string => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const DAY = 24 * 60;
const FAKE_SECRET = "fake-token-for-test";

function ctx(records: Record<string, RunSummary | "unreadable" | undefined>, names = NO_NAMES): Context {
  return {
    now: NOW,
    load: (dir) => {
      const r = records[dir];
      if (r === "unreadable") throw new Error("the run record cannot be read");
      return r;
    },
    findings: [],
    sources: { clean: { scan: async (t) => t, redactor: () => ({ redact: (t: string) => t.replaceAll(FAKE_SECRET, "<token>") }) } },
    log: () => {},
    act: () => {},
    dir: "",
    names: () => names,
    save: () => {},
  };
}

/** `written`: how many minutes ago the postmortem was written. */
const incident = (runs: string[], steps: string[] = [], written = 30): Incident => ({
  id: "0123456789ab", kind: "failed-runs", repo: "acme/app", subject: "acme/app", key: "k", start: at(90), seenAt: at(0),
  summary: "3 runs of acme/app failed in a row.", evidence: { runs, steps },
  postmortem: { file: "2026-06-10-failed-runs-0123456789ab.md", at: at(written), issue: 101, repo: "acme/app" },
});
/** The evidence with its failed steps read. */
const read = async (c: Context, i: Incident) => {
  const { mixed, failures } = await gapEvidence(c, i);
  return { mixed, failures: await failures() };
};
const plan = failedRun({ runId: "r1", step: "plan", error: "exit code 1", at: at(30) });
const test = failedRun({ runId: "r2", step: "test", error: "exit code 2", at: at(20) });

describe("gapEvidence: what the runs say for the gap stories (#1973)", () => {
  it("names each failed step with its error, newest first", async () => {
    const out = await read(ctx({ r1: plan, r2: test }), incident(["r1", "r2"], ["plan", "test"]));
    expect(out).toEqual({ mixed: false, failures: [{ step: "test", error: "exit code 2" }, { step: "plan", error: "exit code 1" }] });
  });

  it("throws while a run record is missing, for all or some of the runs, and goes on when it is back", async () => {
    // Also for a postmortem that is days old: the wait starts when the record is first missed.
    for (const written of [30, DAY * 3]) {
      const i = incident(["r1", "r2"], ["plan", "test"], written);
      await expect(read(ctx({}), i)).rejects.toThrow("missing");
      await expect(read(ctx({ r1: plan }), i)).rejects.toThrow("missing");
      expect(i.postmortem!.runsMissingSince).toBe(NOW.toISOString());
      expect((await read(ctx({ r1: plan, r2: test }), i)).failures).toHaveLength(2);
      expect(i.postmortem!.runsMissingSince).toBeUndefined();
    }
  });

  it("keeps the start of the wait in the stored record", () => {
    const i = incident(["r1"]);
    i.postmortem!.runsMissingSince = at(5);
    const dir = mkdtempSync(join(tmpdir(), "gap-evidence-"));
    try {
      const file = join(dir, "incidents.json");
      saveIncidents({ version: 1, incidents: [i] }, file);
      expect(readIncidents(file).file.incidents[0]!.postmortem!.runsMissingSince).toBe(at(5));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops waiting after a day: the step of a removed record is listed with its error left out", async () => {
    const i = incident(["r1", "r2"], ["plan", "test"]);
    i.postmortem!.runsMissingSince = at(DAY + 1);
    const out = await read(ctx({ r1: plan }), i);
    expect(out).toEqual({ mixed: false, failures: [{ step: "plan", error: "exit code 1" }, { step: "test", error: undefined }] });
  });

  it("throws when a record cannot be read, however long ago the postmortem was written", async () => {
    await expect(gapEvidence(ctx({ r1: "unreadable" }), incident(["r1"], ["test"], DAY * 3))).rejects.toThrow("cannot be read");
  });

  it("reports different causes for failed runs only", async () => {
    const records = {
      r1: failedRun({ runId: "r1", step: "test", error: "the port is already in use", at: at(30) }),
      r2: failedRun({ runId: "r2", step: "test", error: "the database schema is out of date", at: at(20) }),
    };
    expect((await gapEvidence(ctx(records), incident(["r1", "r2"]))).mixed).toBe(true);
    expect((await gapEvidence(ctx(records), { ...incident(["r1", "r2"]), kind: "red-branch" })).mixed).toBe(false);
  });

  it("throws when the names are incomplete, so no story is made without its lines", async () => {
    await expect(read(ctx({ r1: plan }, { ...NO_NAMES, complete: false }), incident(["r1"]))).rejects.toThrow("could not be cleaned");
  });

  it("removes a secret from the error text", async () => {
    const r1 = failedRun({ runId: "r1", step: "test", error: `token ${FAKE_SECRET}`, at: at(10) });
    const { failures } = await read(ctx({ r1 }), incident(["r1"]));
    expect(failures).toHaveLength(1);
    expect(failures[0]!.error).toContain("<token>");
    expect(JSON.stringify(failures)).not.toContain(FAKE_SECRET);
  });

  it("lists nothing when there are no runs and no steps", async () => {
    expect(await read(ctx({}), incident([]))).toEqual({ mixed: false, failures: [] });
  });
});

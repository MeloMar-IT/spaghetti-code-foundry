// The gap stories of one incident through fileGaps, with the store replaced by an in-process fake: no git, no child process, no GitHub.
// Covers the mixed-cause decision (also for an attempt saved before another cause came in) and a retry after the failed steps could not be cleaned.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileGaps, type GapContext } from "../src/monitor/gap-stories.js";
import type { RunSummary } from "../src/engine/state.js";
import { NO_NAMES } from "../src/monitor/clean.js";
import { gapMarker, NO_COMMON_CAUSE_LINE, type GapEvidence } from "../src/monitor/gaps.js";
import type { Incident } from "../src/monitor/incidents.js";
import { gapEvidence } from "../src/monitor/postmortem-check.js";
import { failedRun } from "./helpers/failed-run.js";

const fake = vi.hoisted(() => ({
  created: [] as { title: string; body: string; labels: string[] }[],
  open: new Map<number, unknown[]>(),
  nextNumber: 200,
}));

vi.mock("../src/stories/store.js", async (original) => {
  const real = await original<typeof import("../src/stories/store.js")>();
  return {
    ...real,
    storeFor: () => ({
      listOpenByLabelPages: async () => ({ next: 1, pages: fake.open }),
      createLabelIfMissing: async () => {},
      create: async (x: { title: string; body: string; labels: string[] }) => {
        fake.created.push(x);
        const number = fake.nextNumber++;
        return { number, html_url: `https://example.invalid/issues/${number}` };
      },
      edit: async () => {},
      listAll: async () => ({ issues: [], cut: false }),
    }),
  };
});

const FILE = "2026-06-10-failed-runs-0123456789ab.md";
const NOW = new Date("2026-06-10T12:00:00.000Z");

const incident = (steps: string[], runs: string[] = []): Incident => ({
  id: "0123456789ab", kind: "failed-runs", repo: "acme/app", subject: "acme/app", key: "k",
  start: "2026-06-10T10:00:00.000Z", seenAt: "2026-06-10T10:00:00.000Z", summary: "3 runs of acme/app failed in a row.",
  evidence: { runs, steps },
  postmortem: { file: FILE, at: "2026-06-10T11:00:00.000Z", issue: 101, repo: "acme/app" },
});

let dir: string;
let saves: number;
let acts: string[];

const ctx = (over: Partial<GapContext> = {}): GapContext => ({
  now: NOW, dir, target: "acme/app", policy: () => ({ buildLabel: "build", allowed: true }), timeoutMs: 1000,
  save: () => {
    saves++;
  },
  act: (m) => {
    acts.push(m);
  },
  issueBody: async () => "body",
  ...over,
});
const fileText = (): string => readFileSync(join(dir, FILE), "utf8");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gap-decision-"));
  writeFileSync(join(dir, FILE), "# Postmortem\n");
  fake.created = [];
  fake.open = new Map();
  fake.nextNumber = 200;
  saves = 0;
  acts = [];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The real reading of the run records, with the records given in memory. */
const evidenceOf = (records: Record<string, RunSummary | undefined>, now = NOW): GapContext["evidence"] => (i) =>
  gapEvidence({
    now, load: (d) => records[d], findings: [], sources: { clean: { scan: async (t) => t } }, log: () => {}, act: () => {}, dir, names: () => NO_NAMES, save: () => {},
  }, i);
const failed = (runId: string, step: string, error: string): RunSummary => failedRun({ runId, step, error, at: "2026-06-10T10:00:00.000Z" });
const MIXED = { r1: failed("r1", "test", "the port is already in use"), r2: failed("r2", "test", "the database schema is out of date") };

describe("gap stories of runs without a common cause (#1973)", () => {
  it("empties a saved gap list that has no story yet, files none, and says why", async () => {
    const i = incident(["test"], ["r1", "r2"]);
    i.postmortem!.gaps = [{ kind: "chain-test" }, { kind: "retry" }];
    await fileGaps(ctx({ evidence: evidenceOf(MIXED) }), i);
    expect(fake.created).toEqual([]);
    expect(i.postmortem!.gaps).toEqual([]);
    expect(i.postmortem!.gapsListed).toBe(true);
    expect(fileText()).toContain(NO_COMMON_CAUSE_LINE);
    expect(acts.some((a) => a.includes("no common cause"))).toBe(true);
  });

  it("files both stories when one cause hit different steps", async () => {
    const same = "the sign-in service gave HTTP 401";
    const i = incident(["plan", "test"], ["r1", "r2"]);
    await fileGaps(ctx({ evidence: evidenceOf({ r1: failed("r1", "plan", same), r2: failed("r2", "test", same) }) }), i);
    expect(fake.created).toHaveLength(2);
    expect(fake.created[0]!.body).toContain("- Step `plan`: ");
    expect(fake.created[0]!.body).toContain("- Step `test`: ");
    expect(fileText()).not.toContain(NO_COMMON_CAUSE_LINE);
  });

  it("waits for a missing run record, and decides once it is back", async () => {
    const i = incident(["test"], ["r1", "r2"]);
    await expect(fileGaps(ctx({ evidence: evidenceOf({ r1: MIXED.r1 }) }), i)).rejects.toThrow("missing");
    expect(fake.created).toEqual([]);
    expect(i.postmortem!.gapsListed).toBeUndefined();
    await fileGaps(ctx({ evidence: evidenceOf(MIXED) }), i);
    expect(fake.created).toEqual([]);
    expect(fileText()).toContain(NO_COMMON_CAUSE_LINE);
  });

  it("files no story for an attempt saved before another cause came in, and keeps a story that exists", async () => {
    const i = incident(["test"], ["r1", "r2"]);
    i.postmortem!.gaps = [{ kind: "retry", attempt: true }, { kind: "chain-test", attempt: true }];
    fake.open = new Map([[1, [{ number: 40, html_url: "https://example.invalid/issues/40", state: "open", body: `Earlier.\n\n${gapMarker("failed-runs", "retry")}`, labels: [{ name: "postmortem-gap" }] }]]]);
    await fileGaps(ctx({ evidence: evidenceOf(MIXED) }), i);
    expect(fake.created).toEqual([]);
    expect(i.postmortem!.gaps).toEqual([{ kind: "retry", repo: "acme/app", issue: 40, url: "https://example.invalid/issues/40" }]);
    expect(fileText()).toContain("story #40");
    expect(fileText()).toContain(NO_COMMON_CAUSE_LINE);
  });

  it("says why no story was filed, also when open stories cover every gap, and keeps their references", async () => {
    const i = incident(["test"], ["r1", "r2"]);
    const story = (number: number, gap: "retry" | "chain-test") =>
      ({ number, html_url: `https://example.invalid/issues/${number}`, state: "open", body: `Earlier.\n\n${gapMarker("failed-runs", gap)}`, labels: [{ name: "postmortem-gap" }] });
    fake.open = new Map([[1, [story(40, "retry"), story(41, "chain-test")]]]);
    await fileGaps(ctx({ evidence: evidenceOf(MIXED) }), i);
    expect(fake.created).toEqual([]);
    expect(i.postmortem!.gaps!.map((g) => [g.issue, g.covered])).toEqual([[41, true], [40, true]]);
    expect(fileText()).toContain("story #40");
    expect(fileText()).toContain("story #41");
    expect(fileText()).toContain(NO_COMMON_CAUSE_LINE);
  });

  it("keeps the decision when the issue could not be edited and the run records are gone at the next check", async () => {
    const i = incident(["test"], ["r1", "r2"]);
    const issueBody = async (): Promise<string> => {
      throw new Error("GitHub is down");
    };
    await expect(fileGaps(ctx({ evidence: evidenceOf(MIXED), issueBody }), i)).rejects.toThrow("GitHub is down");
    // An empty list is not kept in the stored record.
    delete i.postmortem!.gaps;
    await fileGaps(ctx({ evidence: evidenceOf({}) }), i);
    expect(fake.created).toEqual([]);
    expect(i.postmortem!.gapsListed).toBe(true);
    expect(fileText().split(NO_COMMON_CAUSE_LINE)).toHaveLength(2);
  });
});

describe("the failed steps of a gap story (#1973)", () => {
  it("keeps the gap pending when the failed steps cannot be cleaned, then files each story once", async () => {
    let calls = 0;
    const failures: GapEvidence["failures"] = async () => {
      calls++;
      if (calls === 1) throw new Error("the failed steps could not be cleaned with certainty");
      return [{ step: "test", error: "exit code 1" }];
    };
    const evidence = async (): Promise<GapEvidence> => ({ mixed: false, failures });
    const i = incident(["test"]);
    await expect(fileGaps(ctx({ evidence }), i)).rejects.toThrow("could not be cleaned");
    expect(fake.created).toEqual([]);
    expect(i.postmortem!.gaps!.some((g) => g.attempt)).toBe(false);
    expect(i.postmortem!.gapsListed).toBeUndefined();

    await fileGaps(ctx({ evidence }), i);
    expect(fake.created).toHaveLength(2);
    for (const s of fake.created) expect(s.body).toContain("- Step `test`: `exit code 1`");
    expect(i.postmortem!.gapsListed).toBe(true);
    expect(new Set(fake.created.map((s) => s.title)).size).toBe(2);
  });
});

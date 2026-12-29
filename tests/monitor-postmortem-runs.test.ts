// A run record of an incident that cannot be read (#2029): the postmortem file, its issue and its gap listing stay pending and
// are tried again at the next check; a removed record is left out. The store is replaced by an in-process fake.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRunStrict, saveRun, type RunSummary } from "../src/engine/state.js";
import { NO_NAMES } from "../src/monitor/clean.js";
import type { IncidentSources } from "../src/monitor/incident-check.js";
import { readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import { NO_COMMON_CAUSE_LINE } from "../src/monitor/gaps.js";
import { checkPostmortems } from "../src/monitor/postmortem-check.js";
import { failedRun } from "./helpers/failed-run.js";

const fake = vi.hoisted(() => ({ created: [] as unknown[], edited: [] as unknown[] }));

vi.mock("../src/stories/store.js", async (original) => {
  const real = await original<typeof import("../src/stories/store.js")>();
  return {
    ...real,
    storeFor: () => ({
      listAll: async () => ({ issues: [], cut: false }),
      listOpenByLabelPages: async () => ({ next: 1, pages: new Map() }),
      createLabelIfMissing: async () => {},
      create: async (x: unknown) => {
        fake.created.push(x);
        return { number: 101, html_url: "https://example.invalid/issues/101" };
      },
      edit: async (...x: unknown[]) => {
        fake.edited.push(x);
      },
    }),
  };
});

const NOW = new Date("2026-06-10T12:00:00.000Z");
const LATER = new Date(NOW.getTime() + 60_000);
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const FILE = "2026-06-10-failed-runs-0123456789ab.md";
const isRoot = process.getuid?.() === 0;
const leaked = "/Users/jane/run.json";

const incident = (over: Partial<Incident> = {}): Incident => ({
  id: "0123456789ab", kind: "failed-runs", repo: "acme/app", subject: "acme/app", key: "k", start: ago(90), seenAt: ago(90),
  summary: "3 runs of acme/app failed in a row.", evidence: { runs: ["r1"], steps: ["test"] }, ...over,
});

type Record1 = RunSummary | "unreadable" | undefined;
let tmp: string;
let records: Record<string, Record1>;
let logs: string[];
let withGaps: boolean;

beforeEach(() => {
  withGaps = false;
  tmp = mkdtempSync(join(tmpdir(), "pm-runs-"));
  records = {};
  logs = [];
  fake.created = [];
  fake.edited = [];
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const file = () => join(tmp, "monitor-incidents.json");
const out = () => join(tmp, "postmortems");
const files = () => (existsSync(out()) ? readdirSync(out()) : []);
const stored = () => readIncidents(file()).file.incidents[0]!;
const sources = (): IncidentSources => ({
  file: file(), postmortemsDir: out(), repairsFile: join(tmp, "monitor-repairs.jsonl"),
  names: () => ({ ...NO_NAMES, repos: ["acme/app"] }), clean: { scan: async (t: string) => t },
  ...(withGaps ? { gapPolicy: () => ({ buildLabel: "build", allowed: true }) } : {}),
  signIn: async (fn) => fn(),
});
const load = (d: string): RunSummary | undefined => {
  const r = records[d];
  if (r === "unreadable") throw new Error(`EACCES: permission denied, open '${leaked}'`);
  return r;
};
const check = (now = NOW, ld: (d: string) => RunSummary | undefined = load) =>
  checkPostmortems({ now, load: ld, findings: [], target: "acme/alpha", sources: sources(), log: (l) => logs.push(l), act: () => {} });
const readable = (): RunSummary => failedRun({ runId: "r1", step: "test", error: "exit code 1", at: ago(80) });

describe("an unreadable run record keeps the postmortem pending (#2029)", () => {
  it("writes no file while the record cannot be read, and writes it at the next check", async () => {
    saveIncidents({ version: 1, incidents: [incident()] }, file());
    records.r1 = "unreadable";
    await check();
    expect(files()).toEqual([]);
    expect(stored().writeTriedAt).toBe(NOW.toISOString());
    expect(logs.some((l) => l.includes("cannot be read"))).toBe(true);
    expect(logs.some((l) => l.includes("/Users/jane"))).toBe(false);
    records.r1 = readable();
    await check(LATER);
    expect(files()).toHaveLength(1);
    expect(readFileSync(join(out(), files()[0]!), "utf8")).toContain("r1");
    expect(stored().writeTriedAt).toBeUndefined();
  });

  it("still writes the file without a record that was removed", async () => {
    saveIncidents({ version: 1, incidents: [incident()] }, file());
    records.r1 = undefined;
    await check();
    expect(files()).toHaveLength(1);
    expect(readFileSync(join(out(), files()[0]!), "utf8")).not.toContain("`r1`");
    expect(stored().writeTriedAt).toBeUndefined();
  });

  it("creates no issue while the record cannot be read, and exactly one at the next check", async () => {
    saveIncidents({ version: 1, incidents: [incident({ postmortem: { file: FILE, at: ago(30) } })] }, file());
    mkdirSync(out(), { recursive: true });
    writeFileSync(join(out(), FILE), "# Postmortem\n");
    records.r1 = "unreadable";
    await check();
    expect(fake.created).toHaveLength(0);
    expect(stored().postmortem?.issue).toBeUndefined();
    expect(stored().postmortem?.triedAt).toBe(NOW.toISOString());
    records.r1 = readable();
    await check(LATER);
    expect(fake.created).toHaveLength(1);
    expect(stored().postmortem?.issue).toBe(101);
  });

  it("lists no gaps while the record cannot be read, and lists them at the next check", async () => {
    withGaps = true;
    saveIncidents({ version: 1, incidents: [incident({ postmortem: { file: FILE, at: ago(30), issue: 101, repo: "acme/alpha" } })] }, file());
    mkdirSync(out(), { recursive: true });
    writeFileSync(join(out(), FILE), `# Postmortem\n\n${NO_COMMON_CAUSE_LINE}\n`);
    records.r1 = "unreadable";
    await check();
    expect(fake.edited).toHaveLength(0);
    expect(stored().postmortem?.gapsListed).toBeUndefined();
    expect(stored().postmortem?.gapsTriedAt).toBe(NOW.toISOString());
    records.r1 = readable();
    await check(LATER);
    expect(fake.edited).toHaveLength(1);
    expect(stored().postmortem?.gapsListed).toBe(true);
  });

  it.skipIf(isRoot)("holds the file back through the real lookup when the run folder cannot be looked at", async () => {
    const runs = join(tmp, "data", "runs");
    mkdirSync(join(runs, "r1"), { recursive: true });
    saveRun({ ...readable(), runDir: join(runs, "r1") });
    saveIncidents({ version: 1, incidents: [incident()] }, file());
    const strict = (d: string) => loadRunStrict(runs, d);
    chmodSync(join(runs, "r1"), 0o000);
    try {
      await check(NOW, strict);
      expect(files()).toEqual([]);
      expect(stored().writeTriedAt).toBe(NOW.toISOString());
    } finally {
      chmodSync(join(runs, "r1"), 0o755);
    }
    await check(LATER, strict);
    expect(files()).toHaveLength(1);
    expect(readFileSync(join(out(), files()[0]!), "utf8")).toContain("r1");
  });
});

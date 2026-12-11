import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import type { Redactor } from "../src/credentials/redact.js";
import { monitorSpendFile, monitorSpentToday, reserveMonitorSpend, settleMonitorSpend, spentToday } from "../src/engine/state.js";
import { RunIndex } from "../src/engine/run-index.js";
import type { Names } from "../src/monitor/clean.js";
import { episodeOf, type Finding, type FindingInvestigation } from "../src/monitor/findings.js";
import type { LogEntry, Verdict } from "../src/monitor/guard.js";
import { cleanAnswer, investigateFinding, parseAnswer, type InvestigateDeps } from "../src/monitor/investigate.js";
import { Reporter } from "../src/monitor/report.js";
import { fakeGithub } from "./helpers/fake-github.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const TARGET = "acme/app";
const NAMES: Names = { target: TARGET, users: [], emails: [], repos: [], watchers: [], complete: true };
const NOW = new Date(2026, 9, 1, 12, 0, 0);
const CLEAN = { scan: async (t: string) => t };
const SECRET = "not-a-real-stored-value";
const redactor: Redactor = {
  empty: false,
  maxLen: SECRET.length,
  redact: (t) => t.split(SECRET).join("[removed]"),
  find: (t, from = 0) => {
    const start = t.indexOf(SECRET, from);
    return start < 0 ? [] : [{ start, end: start + SECRET.length }];
  },
};

const finding = (over: Partial<Finding> = {}): Finding => ({
  detector: "restart-loop", fingerprint: "restart-loop|a", severity: "critical", summary: "A run restarts in a loop.", about: "foundry",
  evidence: { counts: { runs: 2 }, lines: ["exit code 1"] }, firstSeen: NOW.toISOString(), lastSeen: NOW.toISOString(), count: 2, streak: 2, gone: false, ...over,
});

let tmp: string;
let runsDir: string;
let capture: string;
/** The Foundry's code folder of the tests: a real folder with the files the answers name. */
let codeDir: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "monitor-investigate-"));
  runsDir = join(tmp, "runs");
  capture = join(tmp, "calls.jsonl");
  codeDir = join(tmp, "code");
  mkdirSync(join(codeDir, "src", "queue"), { recursive: true });
  writeFileSync(join(codeDir, "src", "a.ts"), "export {};\n");
  writeFileSync(join(codeDir, "src", "queue", "watcher.ts"), "export {};\n");
  process.env.FAKE_INVESTIGATE_CAPTURE = capture;
});
afterEach(() => {
  // Only what these tests set: the environment of the reporter's fake GitHub lives for the whole file.
  for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_INVESTIGATE") || k === "GH_TOKEN" || k === "GITHUB_TOKEN") delete process.env[k];
  rmSync(tmp, { recursive: true, force: true });
});

interface Call { args: string[]; cwd: string; files: Record<string, string>; tokens: string[] }
const calls = (): Call[] => (existsSync(capture) ? readFileSync(capture, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Call) : []);
const argOf = (c: Call, name: string) => c.args[c.args.indexOf(name) + 1];

const config = (investigate: Record<string, unknown> = {}, over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ monitor: { report_to: TARGET, investigate }, ...over });
const deps = (cfg: Config = config(), over: Partial<InvestigateDeps> = {}): InvestigateDeps => ({
  config: () => cfg, names: () => NAMES, runsDir, claudeBin, clean: CLEAN, codeDir, guard: { stored: () => redactor }, ...over,
});
const ask = (d: InvestigateDeps = deps(), f = finding(), now = NOW) => investigateFinding(f, TARGET, now, d);
const answer = (a: object) => (process.env.FAKE_INVESTIGATE = JSON.stringify(a));
const spent = () => monitorSpentToday(runsDir, NOW);

describe("investigating a finding", () => {
  it("reads the three verdicts", async () => {
    expect(await ask()).toMatchObject({ verdict: "bug", cause: "The timer of the check is not cleared.", where: ["src/queue/watcher.ts"], for: TARGET, at: NOW.toISOString() });
    answer({ verdict: "one-off" });
    expect(await ask()).toMatchObject({ verdict: "one-off" });
    answer({ verdict: "person", todo: "Sign in to the service again." });
    expect(await ask()).toMatchObject({ verdict: "person", todo: "Sign in to the service again." });
  });

  it.each([
    ["a person verdict without a to-do", JSON.stringify({ verdict: "person" })],
    ["a bug without a cause", JSON.stringify({ verdict: "bug" })],
    ["no JSON", "I think it is a bug."],
    ["an unknown verdict", JSON.stringify({ verdict: "maybe" })],
  ])("falls back to the template for %s", async (_name, output) => {
    process.env.FAKE_INVESTIGATE = output;
    expect(await ask()).toMatchObject({ verdict: "template", why: "unclear" });
  });

  it("keeps no folder, e-mail address or token of an answer", async () => {
    answer({ verdict: "bug", cause: "The check is read by someone@example.invalid with ghp_FAKEFAKEFAKE.", where: [`${codeDir}/src/a.ts`] });
    const r = await ask();
    expect(r).toMatchObject({ verdict: "bug", where: ["src/a.ts"] });
    expect(r!.cause).not.toMatch(/example\.invalid|ghp_/);
  });

  it("drops a cause that names a repository or path the install does not know", async () => {
    answer({ verdict: "bug", cause: "outside-team/private-service times out.", where: ["src/a.ts"] });
    expect(await ask()).toMatchObject({ verdict: "template", why: "unclear" });
    answer({ verdict: "person", todo: "Ask outside-team/private-service to restart." });
    expect(await ask()).toMatchObject({ verdict: "template", why: "unclear" });
  });

  it("keeps a path of the code folder and the target repository, and drops a place that is not a file there", async () => {
    answer({ verdict: "bug", cause: `Calls to ${TARGET} wait in src/queue/watcher.ts.`, where: ["src/queue/watcher.ts", "src/missing.ts", "../outside.ts"] });
    expect(await ask()).toMatchObject({ verdict: "bug", cause: `Calls to ${TARGET} wait in src/queue/watcher.ts.`, where: ["src/queue/watcher.ts"] });
  });

  it("a stored answer is checked again: a name that is not known is dropped", async () => {
    const stored = { verdict: "bug" as const, cause: "outside-team/private-service is slow.", where: ["src/a.ts"] };
    expect(await cleanAnswer(stored, NAMES, CLEAN, codeDir)).toEqual({ where: ["src/a.ts"] });
  });

  it("makes the call read-only, without tokens, and removes its folder", async () => {
    process.env.GH_TOKEN = "fake-token";
    process.env.GITHUB_TOKEN = "fake-token";
    await ask(deps(config(), { serverLog: () => [{ at: NOW.toISOString(), text: `the value ${SECRET} was used` }] }));
    const [c] = calls();
    expect(argOf(c!, "--tools")).toBe("Read,Grep,Glob");
    expect(argOf(c!, "--permission-mode")).toBe("dontAsk");
    expect(c!.args).toContain("--strict-mcp-config");
    expect(argOf(c!, "--max-budget-usd")).toBe("0.5");
    expect(argOf(c!, "--append-system-prompt")).toContain(`you may also read files under ${codeDir}`);
    const settings = JSON.parse(argOf(c!, "--settings")!) as { permissions: { allow: string[]; deny: string[] } };
    expect(settings.permissions.allow).toEqual([`Read(//${codeDir.slice(1)}/**)`]);
    expect(settings.permissions.deny).toContain(`Edit(//${codeDir.slice(1)}/**)`);
    expect(c!.tokens).toEqual([]);
    expect(Object.keys(c!.files)).toEqual(["finding.md", "server-log.txt"]);
    expect(c!.files["server-log.txt"]).toContain("was used");
    expect(c!.files["server-log.txt"]).not.toContain(SECRET);
    expect(existsSync(c!.cwd)).toBe(false);
  });

  it("makes no call when switched off", async () => {
    expect(await ask(deps(config({ enabled: false })))).toBeUndefined();
    expect(calls()).toEqual([]);
  });

  it("reads only a checked answer", () => {
    expect(parseAnswer('text {"verdict":"bug","where":["1","2","3","4","5","6","7"]} text')).toEqual({ verdict: "bug", where: ["1", "2", "3", "4", "5", "6"] });
    expect(parseAnswer('{"verdict":"bug","where":"no list"}')).toBeUndefined();
  });
});

describe("the budget of investigations", () => {
  const global = (usd: number) => config({}, { daily_budget_usd: usd });
  const cap = () => argOf(calls().at(-1)!, "--max-budget-usd");

  it("budget: the cap is the smaller remainder, and the real cost replaces it", async () => {
    process.env.FAKE_INVESTIGATE_COST = "0.07";
    await ask(deps(global(0.3)));
    expect(cap()).toBe("0.3");
    expect(spent()).toBeCloseTo(0.07);
    await ask(deps(config({ per_day_usd: 0.17 })));
    expect(Number(cap())).toBeCloseTo(0.1);
  });

  it("budget: the spend counts as spent today, and a used-up daily budget stops the call", async () => {
    process.env.FAKE_INVESTIGATE_COST = "0.4";
    await ask();
    expect(spentToday(runsDir, NOW)).toBeCloseTo(0.4);
    const index = new RunIndex(runsDir, { live: false });
    expect(index.spentToday(NOW)).toBeCloseTo(0.4);
    expect(index.spentToday(NOW, "someone")).toBe(0);
    expect(await ask(deps(global(0.4)))).toMatchObject({ verdict: "template", why: "limit" });
    expect(calls()).toHaveLength(1);
  });

  it("budget: a used-up day makes no call, and the next day starts at 0", async () => {
    reserveMonitorSpend(runsDir, 3, 3, NOW);
    expect(await ask()).toMatchObject({ verdict: "template", why: "limit" });
    expect(calls()).toEqual([]);
    const tomorrow = new Date(NOW.getTime() + 86_400_000);
    expect(await ask(deps(), finding(), tomorrow)).toMatchObject({ verdict: "bug" });
  });

  it.each([["noresult", {}], ["hang", { timeout_seconds: 30 }]])("budget: an unknown cost (%s) keeps the reserved amount", async (fail) => {
    process.env.FAKE_INVESTIGATE_FAIL = fail;
    const cfg = config();
    // A short limit for the test; the schema allows 30 seconds at least.
    cfg.monitor.investigate.timeout_seconds = fail === "hang" ? 1 : 30;
    expect(await ask(deps(cfg))).toMatchObject({ verdict: "template", why: "failed" });
    expect(spent()).toBe(0.5);
  });

  it.each([["budget", "limit"], ["error", "failed"]])("budget: a failed call (%s) records its cost", async (fail, why) => {
    process.env.FAKE_INVESTIGATE_FAIL = fail;
    process.env.FAKE_INVESTIGATE_COST = "0.03";
    expect(await ask()).toMatchObject({ verdict: "template", why });
    expect(spent()).toBeCloseTo(0.03);
  });

  it("budget: two calls with room for one make one call", async () => {
    process.env.FAKE_INVESTIGATE_COST = "0.5";
    const cfg = config({ per_day_usd: 0.5 });
    const both = await Promise.all([ask(deps(cfg)), ask(deps(cfg))]);
    expect(both.map((r) => r!.verdict).sort((a, b) => a.localeCompare(b))).toEqual(["bug", "template"]);
    expect(calls()).toHaveLength(1);
  });

  it("budget: a reservation of an interrupted process still counts; a settle only touches its own day", () => {
    const r = reserveMonitorSpend(runsDir, 0.5, 3, NOW)!;
    expect(spent()).toBe(0.5);
    const tomorrow = new Date(NOW.getTime() + 86_400_000);
    reserveMonitorSpend(runsDir, 0.2, 3, tomorrow);
    settleMonitorSpend(runsDir, r, 0.01);
    expect(monitorSpentToday(runsDir, tomorrow)).toBe(0.2);
  });

  it("budget: a spend that cannot be saved makes no call", async () => {
    // The data folder cannot be written to.
    mkdirSync(dirname(monitorSpendFile(runsDir)), { recursive: true });
    chmodSync(tmp, 0o500);
    try {
      expect(await ask()).toMatchObject({ verdict: "template", why: "failed" });
      expect(calls()).toEqual([]);
    } finally {
      chmodSync(tmp, 0o700);
    }
  });

  it("budget: a file that cannot be understood closes the day", async () => {
    writeFileSync(monitorSpendFile(runsDir), "{half");
    expect(spent()).toBe(0);
    expect(await ask()).toMatchObject({ verdict: "template", why: "limit" });
    expect(spent()).toBe(3);
    expect(calls()).toEqual([]);
  });
});

describe("the reporter and a verdict", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let records: LogEntry[];
  let asked: string[];
  let verdict: Partial<FindingInvestigation> & { verdict: FindingInvestigation["verdict"] };
  let names: Names;
  let target: string;
  let go: Verdict;

  const cfg = () => ConfigSchema.parse({ monitor: { report_to: target, report_limits: { per_day: 9, per_check: 3 } } }).monitor;
  const reporter = (investigate = true) => new Reporter({
    config: cfg, buildLabel: () => "go", names: () => names, builtinSteps: () => ({}), guard: () => go, record: (e) => records.push(e), log: () => {}, clean: CLEAN,
    ...(investigate ? { investigate: async (f: Finding, t: string, now: Date) => { asked.push(f.fingerprint); return { ...verdict, at: now.toISOString(), for: t }; } } : {}),
  });
  const run = async (findings: Finding[], at = NOW, r = reporter()) => {
    // Seen in this check.
    const seen = findings.map((f) => ({ ...f, lastSeen: at.toISOString() }));
    return (await r.report(seen, at, () => {})).findings;
  };
  /** The stories this test made: the fake GitHub is one for the whole suite, so each test counts from its own start. */
  let before = 0;
  const bodies = () => gh.createdBodies().slice(before).map((b) => b.body);

  // One fake GitHub for the suite (building it is the slow part); each test starts with no issues.
  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());

  beforeEach(() => {
    before = gh.createdBodies().length;
    gh.setBugIssues([]);
    records = [];
    asked = [];
    verdict = { verdict: "bug", cause: "The timer is not cleared.", where: ["src/queue/watcher.ts"], reproduce: ["Wait."] };
    names = NAMES;
    target = TARGET;
    go = { go: true };
  });

  it("a bug: the story has the cause, where to look and how to see it again", async () => {
    const [f] = await run([finding()]);
    expect(bodies()[0]).toContain("## Cause\n\nThe timer is not cleared.");
    expect(bodies()[0]).toContain("- src/queue/watcher.ts");
    expect(bodies()[0]).toContain("## How to see it again\n\n1. Wait.");
    expect(f!.investigation).toBeUndefined();
  });

  it("a one-off: no story, and it is not owed one for 24 hours", async () => {
    verdict = { verdict: "one-off" };
    const first = await run([finding()]);
    expect(bodies()).toEqual([]);
    expect(first[0]).toMatchObject({ investigation: { verdict: "one-off" } });
    expect(first[0]!.due).toBeUndefined();
    expect(records).toContainEqual(expect.objectContaining({ event: "story-skipped", reason: "one_off" }));
    const soon = await run(first, new Date(NOW.getTime() + 23 * 3_600_000));
    expect(asked).toHaveLength(1);
    await run(soon, new Date(NOW.getTime() + 25 * 3_600_000));
    expect(asked).toHaveLength(2);
  });

  it("a person: no story, it needs a person; the button makes one, also after a failed fix", async () => {
    verdict = { verdict: "person", todo: "Sign in again." };
    const closed = new Date(NOW.getTime() - 86_400_000).toISOString();
    const back = finding({ tries: 1, report: { repo: TARGET, issue: 7, url: "u", at: closed, seen: 1, closedAt: closed, clockAt: closed, seenAfter: closed, lookedAt: NOW.toISOString() } });
    gh.setBugIssues([{ number: 7, state: "closed", state_reason: "completed", title: "t", body: "x", labels: [{ name: "bug" }], html_url: "u", created_at: closed, closed_at: closed }]);
    const [f] = await run([back]);
    expect(bodies()).toEqual([]);
    expect(f).toMatchObject({ needsYou: NOW.toISOString(), investigation: { verdict: "person", todo: "Sign in again." } });
    expect(records).toContainEqual(expect.objectContaining({ reason: "for_person" }));
    await run([f!]);
    expect(asked).toHaveLength(1);
    const press = (x: Finding) => reporter().storyNow([x], x.fingerprint, NOW, "admin", (y) => (saved2 = y));
    let saved2: Finding | undefined;
    expect(await press({ ...f!, tries: 2 })).toEqual({ ok: false, code: "exists" });
    expect(await press({ ...f!, report: { ...f!.report!, closedAt: undefined, seenAfter: undefined } })).toEqual({ ok: false, code: "exists" });
    expect(await press(f!)).toMatchObject({ ok: true, made: true });
    expect(saved2!.needsYou).toBeUndefined();
    expect(saved2!.investigation).toBeUndefined();
  });

  it("template or no investigator: the story text is as before", async () => {
    verdict = { verdict: "template", why: "limit" };
    await run([finding()]);
    gh.setBugIssues([]); // else the second one takes up the story of the first
    await run([finding()], NOW, reporter(false));
    const [a, b] = bodies();
    expect(a).toBe(b);
    expect(a).not.toContain("## Cause");
  });

  it("investigates at most 3 findings in one check", async () => {
    verdict = { verdict: "one-off" };
    await run([1, 2, 3, 4, 5].map((n) => finding({ fingerprint: `restart-loop|${n}` })));
    expect(asked).toHaveLength(3);
  });

  it("uses a stored verdict again, cleaned against the names and target of now", async () => {
    // Its story could not be made then: the finding is still owed one and holds the verdict.
    const episode = episodeOf(finding());
    const stored = finding({ due: NOW.toISOString(), investigation: { verdict: "bug", cause: "The zebra service fails.", at: NOW.toISOString(), for: TARGET, episode } });
    names = { ...NAMES, users: ["zebra"] };
    await run([stored]);
    expect(asked).toHaveLength(0);
    expect(bodies()[0]).toContain("## Cause");
    expect(bodies()[0]).not.toContain("zebra");
    gh.setBugIssues([]);
    target = "acme/other";
    await run([stored]);
    expect(asked).toHaveLength(1);
  });

  it("a stored verdict of another episode (same fingerprint, other cause) is not used", async () => {
    const other = finding({ due: NOW.toISOString(), evidence: { lines: ["a different failure"] }, investigation: { verdict: "bug", cause: "The zebra service fails.", at: NOW.toISOString(), for: TARGET, episode: episodeOf(finding()) } });
    verdict = { verdict: "one-off" };
    await run([other]);
    expect(asked).toHaveLength(1);
  });

  it("makes no story when switched off during the investigation", async () => {
    const r = new Reporter({
      config: cfg, buildLabel: () => "go", names: () => names, builtinSteps: () => ({}), guard: () => go, log: () => {},
      investigate: async () => {
        go = { go: false, reason: "off", note: "off" };
        return { verdict: "bug", cause: "x", at: NOW.toISOString(), for: TARGET };
      },
    });
    await run([finding()], NOW, r);
    expect(bodies()).toEqual([]);
  });
});

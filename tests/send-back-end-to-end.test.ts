// test-budget: four end-to-end cases with temporary data and run folders and the real outcome computation; alone about 15-45 s, 88% of it transforming the imported modules.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fixtureChain } from "./fixtures/evidence-runs.js";
import { FakeStore } from "./fixtures/fake-store.js";
import type { RestIssue } from "../src/github.js";
import type { RunSummary } from "../src/engine/state.js";
import { checkStoryState, fileCheckStory, type StorySearch } from "../src/monitor/send-back-story.js";
import { OutcomeFactsCache, type OutcomeFacts } from "../src/outcome-facts.js";
import { computeOutcomes } from "../src/outcomes.js";
import { readProposalsFile, readRuleFacts, saveProposalsFile, sendBackTick, writeRuleRequest, type SendBackDeps, type SendBackStories } from "../src/server/send-back-service.js";
import { parseRequest, REQUEST_FILE, ruleFileContent, seenFile, submittedFile } from "../src/send-back-rules.js";
import { repoKey } from "../src/security-learn.js";
import { evidenceGaps, type ProposalsFile, reviewRepos, windowRounds, type WindowRounds } from "../src/send-back-proposals.js";
import type { RoundCounts } from "../src/send-back-rounds.js";
import { mondayOf } from "../src/reliability/week-report.js";

const H = 3_600_000;
const DAY = 24 * H;
// Monday 06:30 on this machine's clock: the weekly proposal is due then.
const MONDAY = new Date(2026, 11, 14, 6, 30);
const TARGET = "acme/app";

const zero = (): RoundCounts => ({ review: 0, tests: 0, replan: 0, baseline: 0, other: 0 });

/** A story run that ended at `end`, with its send-back rounds. Its facts say it was read whole and nobody had to wait for it. */
function run(id: string, end: Date, rounds: Partial<RoundCounts>, startedDaysBefore = 1): { run: RunSummary; facts: OutcomeFacts } {
  const finished = end.toISOString();
  const started = new Date(end.getTime() - startedDaysBefore * DAY).toISOString();
  const summary = {
    runId: id, flow: "build", vars: { github_repo: TARGET, issue: id }, status: "succeeded", startedAt: started, finishedAt: finished,
    totalCostUsd: 0, owner: undefined, runDir: `/runs/${id}`, history: [],
  } as unknown as RunSummary;
  const facts: OutcomeFacts = {
    runId: id, evidence: { stream: true, read: true, manifest: true, incomplete: false }, pushed: true, delivered: true, policyBlocks: 0, observeDenies: 0,
    policyBadAt: [], linesSkipped: 0, models: [], policies: [], approvals: { decided: 0, totalMs: 0, maxMs: 0 }, resumes: 0,
    rounds: { ...zero(), ...rounds }, person: { approval: false, answer: false, handResume: false, unknown: false },
  };
  return { run: summary, facts };
}

describe("send-back proposals, end to end on the fake store", () => {
  let dir: string;
  let store: FakeStore;
  let runs: { run: RunSummary; facts: OutcomeFacts }[];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "send-back-e2e-"));
  });
  // the other folders the cases make (data folders and run folders), removed at the end
  const made: string[] = [];
  const folder = (name: string): string => {
    const d = mkdtempSync(join(tmpdir(), `send-back-e2e-${name}-`));
    made.push(d);
    return d;
  };
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // the outcome records: one run long before the window, one inside the 14 days before Monday, and later ones
  const at = (ms: number) => new Date(MONDAY.getTime() + ms);
  const rounds = async (from: Date, to: Date): Promise<WindowRounds> => {
    const map = new Map(runs.map((r) => [r.run.runId, r.facts] as const));
    const window = { from, to, previousFrom: from };
    const all = runs.map((r) => r.run);
    // the same two steps as the server's loader: the outcome numbers, and the story runs those numbers leave out for their evidence
    return { ...windowRounds(computeOutcomes(all, map, window)), reviewRepos: reviewRepos(all, map, window), ...(evidenceGaps(all, map, window) > 0 ? { incomplete: true } : {}) };
  };
  const toRest = (s: { number: number; title: string; body: string; state: string; stateReason: string | null; closedAt: string | null; createdAt: string }): RestIssue => ({
    number: s.number, state: s.state, state_reason: s.stateReason, title: s.title, body: s.body, html_url: `https://example.invalid/${s.number}`,
    created_at: s.createdAt, closed_at: s.closedAt, labels: [],
  });
  const search: StorySearch = async (_repo, needle) => store.stories.filter((s) => s.body.includes(needle)).map(toRest);

  function deps(): SendBackDeps {
    const stories: SendBackStories = {
      file: async (p) => {
        const made = await fileCheckStory({ store, target: TARGET, policy: { allowed: true, buildLabel: "build" }, timeoutMs: 1000, search }, p);
        return made;
      },
      state: (s) => checkStoryState(store, s.issue, 1000),
    };
    return { read: readProposalsFile, save: saveProposalsFile, rounds, stories, log: () => undefined, stopped: () => false };
  }

  it("files one story, links it after a lost save, and measures the rounds 14 days after the story closed", async () => {
    vi.stubEnv("FACTORY_HOME", dir);
    store = new FakeStore(TARGET);
    // the 14 days before Monday: one run with a tests round; an old run outside the window
    runs = [run("old", at(-20 * DAY), { tests: 4 }, 2), run("recent", at(-3 * DAY), { tests: 1 })];

    // Monday: the start and one proposal for tests; the story is filed
    await sendBackTick(deps(), MONDAY);
    let file = readProposalsFile();
    if (file.status !== "ok") throw new Error("the file should be readable");
    expect(file.file.start).toMatchObject({ counted: 1, perStory: 1 });
    const [proposal] = file.file.proposals;
    expect(proposal).toMatchObject({ cause: "tests", kind: "check", story: { repo: TARGET, issue: expect.any(Number) } });
    expect(store.stories).toHaveLength(1);
    expect(store.stories[0]!.title).toBe("Right first time: a check for failing tests");
    expect(store.stories[0]!.body).toContain("### What to do");

    // a lost save: the file says the story is still being filed, though it exists; the next look finds it by its attempt marker
    const lost: ProposalsFile = { ...file.file, proposals: file.file.proposals.map((p) => ({ ...p, story: undefined, attempt: true, triedAt: "2026-12-01T00:00:00.000Z" })) };
    saveProposalsFile(lost);
    await sendBackTick(deps(), at(7 * H));
    file = readProposalsFile() as typeof file;
    expect(file.status === "ok" && file.file.proposals[0]?.story?.issue).toBe(store.stories[0]!.number);
    expect(store.stories).toHaveLength(1);

    // the story is completed 3 days later; it takes effect at its closing
    const closedAt = at(3 * DAY).toISOString();
    Object.assign(store.stories[0]!, { state: "closed", stateReason: "completed", closedAt });
    await sendBackTick(deps(), at(3 * DAY + H));
    file = readProposalsFile() as typeof file;
    expect(file.status === "ok" && file.file.proposals[0]?.effectiveAt).toBe(closedAt);

    // 14 days after it took effect (Dec 31 06:30): two story runs after it, with no tests rounds: the rounds per story went down
    runs.push(run("after1", at(4 * DAY), {}), run("after2", at(10 * DAY), {}));
    await sendBackTick(deps(), at(17 * DAY + H));
    file = readProposalsFile() as typeof file;
    expect(file.status === "ok" && file.file.proposals[0]).toMatchObject({ result: "helped", before: { perStory: 1 }, after: { counted: 2, perStory: 0 } });
    expect(store.stories).toHaveLength(1);
  });

  /** A story run with a real run folder: its facts are read from `evidence.jsonl` by the real reader. `fixes` is the number of fix_tests steps in its history. */
  function realRun(id: string, end: Date, fixes: number): RunSummary {
    const history = ["implement", ...Array.from({ length: fixes }, () => "fix_tests")].map((s) => ({ id: s, type: "shell", visit: 1, ok: true, output: "" }));
    return {
      runId: id, flow: "build", vars: { github_repo: TARGET, issue: id }, status: "succeeded", startedAt: new Date(end.getTime() - DAY).toISOString(),
      finishedAt: end.toISOString(), totalCostUsd: 0, runDir: folder(`run-${id}`), history,
    } as unknown as RunSummary;
  }
  /** `skipped`: a line that cannot be read follows the stream. `cut`: the stream ends before its run.completed event. Neither sets any flag. */
  function writeEvidence(r: RunSummary, mode: "whole" | "skipped" | "cut"): void {
    const { lines } = fixtureChain(undefined, r.runId);
    const kept = mode === "cut" ? lines.slice(0, -1) : lines;
    writeFileSync(join(r.runDir, "evidence.jsonl"), `${kept.join("\n")}\n${mode === "skipped" ? "{broken\n" : ""}`);
  }
  const readFacts = async (r: RunSummary): Promise<OutcomeFacts> => {
    const facts = await new OutcomeFactsCache().get(r, "u1", new Date(2027, 0, 1));
    if (!facts) throw new Error("the facts of a settled run are expected");
    return facts;
  };

  it("puts the verdict off while the evidence of a story run is damaged, and judges once it is whole", async () => {
    vi.stubEnv("FACTORY_HOME", folder("data2"));
    store = new FakeStore(TARGET);
    const now = new Date(2026, 11, 25, 12);
    const eff = new Date(2026, 11, 10, 12).toISOString(); // due on Dec 24 12:00
    // two story runs of the window with damaged evidence, read through the real reader: a skipped line, and a stream cut short.
    // Measure 1 leaves both out without a flag (no `rounds`), so "inside" alone would say 0 rounds.
    const brokenA = realRun("broken-a", new Date(2026, 11, 14, 12), 3);
    const brokenB = realRun("broken-b", new Date(2026, 11, 15, 12), 2);
    writeEvidence(brokenA, "skipped");
    writeEvidence(brokenB, "cut");
    const factsA = await readFacts(brokenA);
    const factsB = await readFacts(brokenB);
    expect(factsA).toMatchObject({ linesSkipped: 1, evidence: { read: true, incomplete: false } });
    expect(factsA.rounds).toBeUndefined();
    expect(factsB).toMatchObject({ linesSkipped: 0, evidence: { read: true, incomplete: false } });
    expect(factsB.rounds).toBeUndefined();
    const inside = run("inside", new Date(2026, 11, 12, 12), {});
    runs = [inside, { run: brokenA, facts: factsA }, { run: brokenB, facts: factsB }];
    expect(await rounds(new Date(eff), new Date(now))).toMatchObject({ counted: 1, incomplete: true });
    const link = { repo: TARGET, issue: 3, url: "https://example.invalid/3" };
    const before = { from: "2026-11-26T12:00:00.000Z", to: "2026-12-10T12:00:00.000Z", counted: 2, rounds: 2, perStory: 1 };
    saveProposalsFile({
      version: 1, week: mondayOf(now), start: { from: before.from, to: before.to, counted: 2, perStory: 1, rework: 0 },
      proposals: [{ id: "tests-2026-12-07", cause: "tests", kind: "check", at: "2026-12-07T06:30:00.000Z", before, story: link, effectiveAt: eff }],
    });
    await sendBackTick(deps(), now);
    let file = readProposalsFile();
    expect(file.status === "ok" && file.file.proposals[0]?.result).toBeUndefined();
    expect(file.status === "ok" && file.file.proposals[0]?.deferredAt).toBe(now.toISOString());
    // the evidence is whole later: the 5 tests rounds of the two runs now count, so the cause did not go down
    writeEvidence(brokenA, "whole");
    writeEvidence(brokenB, "whole");
    runs = [inside, { run: brokenA, facts: await readFacts(brokenA) }, { run: brokenB, facts: await readFacts(brokenB) }];
    await sendBackTick(deps(), new Date(now.getTime() + 7 * H));
    file = readProposalsFile();
    expect(file.status === "ok" && file.file.proposals[0]).toMatchObject({ result: "not_helped", after: { counted: 3, rounds: 5, perStory: 1.67 } });
  });

  it("hands a rule proposal to part 4 through its folder, waits out a damaged record and measures from the installed line", async () => {
    vi.stubEnv("FACTORY_HOME", folder("data3"));
    const shared = folder("rules");
    const repo = repoKey(TARGET);
    const id = "review-2026-12-01";
    const proposedAt = new Date(2026, 11, 1, 6, 30);
    const before = { from: "2026-11-17T06:30:00.000Z", to: "2026-12-01T06:30:00.000Z", counted: 2, rounds: 4, perStory: 2 };
    saveProposalsFile({
      version: 1, week: mondayOf(proposedAt), start: { from: before.from, to: before.to, counted: 2, perStory: 2, rework: 0 },
      proposals: [{ id, cause: "review", kind: "rule", at: proposedAt.toISOString(), before, repos: [repo] }],
    });
    runs = [run("after", new Date(2026, 11, 23, 12), {})];
    const withRules: SendBackDeps = { ...deps(), rules: { ask: (w) => writeRuleRequest(shared, w), facts: () => readRuleFacts(shared) } };
    writeFileSync(join(shared, seenFile(repo)), "{ not json"); // a damaged record
    // 61 days after the proposal: the record cannot be read, so nothing is concluded
    await sendBackTick(withRules, new Date(2027, 0, 31, 12));
    expect(parseRequest(readFileSync(join(shared, REQUEST_FILE), "utf8"))).toEqual([{ id, repos: [repo] }]);
    let file = readProposalsFile();
    expect(file.status === "ok" && file.file.proposals[0]?.result).toBeUndefined();
    // repaired: the submitted line landed on Dec 20
    const landed = new Date(2026, 11, 20, 12).toISOString();
    writeFileSync(join(shared, submittedFile(id, "r1")), ruleFileContent({ id, repo, kind: "error-handling", ref: "abc" }));
    writeFileSync(join(shared, seenFile(repo)), ruleFileContent({ repo, at: new Date(2027, 0, 1).toISOString(), asked: [id], whole: true, rules: [{ kind: "error-handling", ref: "abc", at: landed }] }));
    await sendBackTick(withRules, new Date(2027, 1, 1, 12));
    file = readProposalsFile();
    expect(file.status === "ok" && file.file.proposals[0]).toMatchObject({ effectiveAt: landed, rule: { repo, ref: "abc" }, result: "helped" });
  });
});

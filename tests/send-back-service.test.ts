// test-budget: alone it takes 100-155 s here, 95% of it transforming the imported service and outcome modules; the cases themselves take milliseconds.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { retireInstall } from "../src/data/install.js";
import { installOff, readProposalsFile, saveProposalsFile, sendBackTick, type SendBackDeps, type SendBackStories } from "../src/server/send-back-service.js";
import type { RuleFacts } from "../src/send-back-rules.js";
import { PROPOSALS_FILE, type ParsedProposals, type Proposal, type ProposalsFile, type WindowRounds } from "../src/send-back-proposals.js";

const H = 3_600_000;
const MONDAY = new Date(2026, 11, 14, 6, 30); // Monday 06:30, this machine's clock
const counts = (o: Partial<WindowRounds["byCause"]>) => ({ review: 0, tests: 0, replan: 0, baseline: 0, other: 0, ...o });
const win = (byCause = counts({ tests: 6 }), counted = 10, from = new Date(0), to = new Date(1)): WindowRounds => ({ from: from.toISOString(), to: to.toISOString(), counted, perStory: 1, byCause, rework: 0 });
const story = { repo: "acme/app", issue: 7, url: "https://example.invalid/7" };

function harness(o: { file?: ProposalsFile; parsed?: ParsedProposals; rounds?: (from: Date, to: Date) => Promise<WindowRounds>; stories?: SendBackStories | null } = {}) {
  let file: ProposalsFile | undefined = o.file;
  const saves: ProposalsFile[] = [];
  const logs: string[] = [];
  let stop = false;
  const stories: SendBackStories = { file: vi.fn(async () => story), state: vi.fn(async () => ({ state: "open" as const })) };
  const rounds = vi.fn(o.rounds ?? (async () => win()));
  const d: SendBackDeps = {
    read: () => o.parsed ?? (file ? { status: "ok", file: structuredClone(file) } : { status: "missing" }),
    save: (f) => {
      file = structuredClone(f);
      saves.push(file);
    },
    rounds, ...(o.stories === null ? {} : { stories: o.stories ?? stories }), log: (l) => logs.push(l), stopped: () => stop,
  };
  return { d, rounds, logs, saves, stories, file: () => file, stop: () => { stop = true; } };
}

describe("sendBackTick", () => {
  it("saves the start from a full 14-day window, and not from a window that the history does not cover", async () => {
    const full = harness();
    await sendBackTick(full.d, new Date(2026, 11, 16, 10));
    expect(full.file()?.start).toMatchObject({ counted: 10 });
    const partial = harness({ rounds: async () => ({ ...win(), partial: true }) });
    await sendBackTick(partial.d, new Date(2026, 11, 16, 10));
    expect(partial.file()?.start).toBeUndefined();
  });

  it("makes no start when no story run was counted", async () => {
    const h = harness({ rounds: async () => win(counts({}), 0) });
    await sendBackTick(h.d, new Date(2026, 11, 16, 10));
    expect(h.file()?.start).toBeUndefined();
  });

  it("makes one proposal on Monday 06:30, none the second time, and files one story", async () => {
    const h = harness();
    await sendBackTick(h.d, MONDAY);
    expect(h.file()?.proposals).toHaveLength(1);
    expect(h.file()?.proposals[0]).toMatchObject({ cause: "tests", kind: "check", story });
    expect(h.file()?.proposals[0]?.attempt).toBeUndefined();
    expect(h.file()?.week).toBe("2026-12-14");
    await sendBackTick(h.d, new Date(MONDAY.getTime() + H));
    expect(h.file()?.proposals).toHaveLength(1);
    expect(h.stories.file).toHaveBeenCalledTimes(1);
  });

  it("makes none on Monday 05:00", async () => {
    const h = harness({ file: { version: 1, start: { from: "a", to: "b", counted: 1, perStory: 1, rework: 0 }, proposals: [] } });
    await sendBackTick(h.d, new Date(2026, 11, 14, 5));
    expect(h.file()?.proposals).toEqual([]);
    expect(h.rounds).not.toHaveBeenCalled();
  });

  it("makes a rule for review that has no effect time at once (no measuring for a rule not installed), and nothing for other", async () => {
    const r = harness({ rounds: async () => win(counts({ review: 6 })) });
    await sendBackTick(r.d, MONDAY);
    expect(r.file()?.proposals[0]).toMatchObject({ kind: "rule", cause: "review" });
    expect(r.file()?.proposals[0]?.effectiveAt).toBeUndefined();
    expect(r.stories.file).not.toHaveBeenCalled();
    const o = harness({ rounds: async () => win(counts({ other: 6, review: 1 })) });
    await sendBackTick(o.d, MONDAY);
    expect(o.file()?.proposals).toEqual([]);
    expect(o.file()?.week).toBe("2026-12-14");
  });

  it("keeps attempt after a failed create, and tries again only after 6 hours", async () => {
    const file = vi.fn<SendBackStories["file"]>().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(story);
    const h = harness({ stories: { file, state: async () => ({ state: "open" }) } });
    await sendBackTick(h.d, MONDAY);
    expect(h.file()?.proposals[0]).toMatchObject({ attempt: true });
    expect(h.logs.some((l) => l.includes("boom"))).toBe(true);
    await sendBackTick(h.d, new Date(MONDAY.getTime() + 5 * H));
    expect(file).toHaveBeenCalledTimes(1);
    await sendBackTick(h.d, new Date(MONDAY.getTime() + 6 * H));
    expect(file).toHaveBeenCalledTimes(2);
    expect(h.file()?.proposals[0]?.story).toEqual(story);
  });

  it("saves attempt before the create call", async () => {
    let seen: boolean | undefined;
    const h = harness();
    const file = vi.fn(async () => {
      seen = h.file()?.proposals[0]?.attempt;
      return story;
    });
    await sendBackTick({ ...h.d, stories: { file, state: async () => ({ state: "open" }) } }, MONDAY);
    expect(seen).toBe(true);
  });

  it("leaves an unreadable file alone: no write, no proposal, no story, one log line", async () => {
    const h = harness({ parsed: { status: "unreadable", reason: "bad" } });
    await sendBackTick(h.d, MONDAY);
    expect(h.saves).toEqual([]);
    expect(h.rounds).not.toHaveBeenCalled();
    expect(h.stories.file).not.toHaveBeenCalled();
    expect(h.logs).toHaveLength(1);
  });

  it("makes no check proposal without a story source, and says so", async () => {
    const h = harness({ stories: null });
    await sendBackTick(h.d, MONDAY);
    expect(h.file()?.proposals).toEqual([]);
    expect(h.logs.join("\n")).toContain("nothing is proposed");
  });

  const filed = (o: Partial<Proposal> = {}): ProposalsFile => ({
    version: 1, week: "2026-12-14", start: { from: "a", to: "b", counted: 1, perStory: 1, rework: 0 },
    proposals: [{ id: "tests-2026-12-14", cause: "tests", kind: "check", at: "2026-12-14T06:30:00.000Z", before: { from: "2026-11-30T00:00:00.000Z", to: "2026-12-14T00:00:00.000Z", counted: 10, rounds: 10, perStory: 1 }, story, ...o }],
  });
  const later = new Date(2026, 11, 16, 10);

  it("takes effect at the closing time of a completed story, and ends as not built for a story not planned", async () => {
    const done = harness({ file: filed(), stories: { file: async () => story, state: async () => ({ state: "completed", closedAt: "2026-12-15T00:00:00.000Z" }) } });
    await sendBackTick(done.d, later);
    expect(done.file()?.proposals[0]?.effectiveAt).toBe("2026-12-15T00:00:00.000Z");
    const no = harness({ file: filed(), stories: { file: async () => story, state: async () => ({ state: "not_planned" }) } });
    await sendBackTick(no.d, later);
    expect(no.file()?.proposals[0]?.result).toBe("not_built");
  });

  it("stores after and the result 14 days after it took effect, and marks a proposal that did not help", async () => {
    const eff = "2026-12-01T00:00:00.000Z";
    const h = harness({ file: filed({ effectiveAt: eff }), rounds: async () => win(counts({ tests: 10 })) });
    await sendBackTick(h.d, new Date(2026, 11, 20));
    expect(h.file()?.proposals[0]).toMatchObject({ result: "not_helped", after: { counted: 10, rounds: 10, perStory: 1 } });
    expect(h.rounds).toHaveBeenCalledWith(new Date(eff), new Date("2026-12-15T00:00:00.000Z"));
  });

  const ruleFile = (): ProposalsFile => ({ version: 1, proposals: [{ ...filed().proposals[0]!, id: "review-2026-12-01", cause: "review" as const, kind: "rule" as const, at: "2026-12-01T00:00:00.000Z", story: undefined }] });

  const line = { repo: "o/r", kind: "tests", ref: "abc" };
  const asked = (): ProposalsFile => ({ version: 1, proposals: [{ ...ruleFile().proposals[0]!, repos: ["o/r"] }] });
  const seen = (at: string, rules: RuleFacts["seen"][number]["rules"] = [], o: Partial<RuleFacts["seen"][number]> = {}) => ({ repo: "o/r", at, asked: ["review-2026-12-01"], whole: true, rules, ...o });
  const facts = (o: Partial<RuleFacts> = {}): RuleFacts => ({ submissions: [], seen: [], broken: false, ...o });
  const source = (get: () => RuleFacts) => ({ ask: vi.fn(), facts: vi.fn(get) });

  it("asks part 4 for the open rule proposals", async () => {
    const h = harness({ file: asked() });
    const rules = source(() => facts());
    await sendBackTick({ ...h.d, rules }, new Date("2026-12-03T00:00:00.000Z"));
    expect(rules.ask).toHaveBeenCalledWith([{ id: "review-2026-12-01", repos: ["o/r"] }]);
  });

  it("ends a rule as not built only on a whole look, after the wait, that saw the request", async () => {
    const after = "2027-01-30T06:00:00.000Z"; // 60 days
    const unknown: RuleFacts[] = [
      facts(), // no record at all, for instance every write failed
      facts({ seen: [seen("2027-01-20T00:00:00.000Z")] }), // looked before the wait ended
      facts({ seen: [seen(after, [], { whole: false })] }),
      facts({ seen: [seen(after, [], { asked: [] })] }),
      facts({ seen: [seen(after)], broken: true }),
    ];
    for (const f of unknown) {
      const h = harness({ file: asked() });
      await sendBackTick({ ...h.d, rules: source(() => f) }, new Date("2027-01-31T00:00:00.000Z"));
      expect(h.file()?.proposals[0]?.result).toBeUndefined();
    }
    const h = harness({ file: asked() });
    await sendBackTick({ ...h.d, rules: source(() => facts({ seen: [seen(after)] })) }, new Date("2027-01-31T00:00:00.000Z"));
    expect(h.file()?.proposals[0]).toMatchObject({ result: "not_built" });
    expect(h.file()?.proposals[0]?.after).toBeUndefined();
  });

  it("gives up with no_data after 74 days when the records never become known", async () => {
    const h = harness({ file: asked() });
    const failing = { ask: () => { throw new Error("write failed"); }, facts: () => { throw new Error("read failed"); } };
    await sendBackTick({ ...h.d, rules: failing }, new Date("2027-02-10T00:00:00.000Z")); // 71 days
    expect(h.file()?.proposals[0]?.result).toBeUndefined();
    await sendBackTick({ ...h.d, rules: failing }, new Date("2027-02-14T00:00:00.000Z")); // 75 days
    expect(h.file()?.proposals[0]).toMatchObject({ result: "no_data" });
  });

  it("is confirmed only by the line that was submitted for it, and keeps that line when its record is gone", async () => {
    let now = facts({ seen: [seen("2026-12-03T00:00:00.000Z", [{ kind: "tests", ref: "other", at: "2026-12-02T00:00:00.000Z" }])] });
    const h = harness({ file: asked(), rounds: async () => win(counts({}), 3) });
    const d = { ...h.d, rules: source(() => now) };
    await sendBackTick(d, new Date("2026-12-03T00:00:00.000Z"));
    expect(h.file()?.proposals[0]?.effectiveAt).toBeUndefined();
    now = facts({ submissions: [{ id: "review-2026-12-01", ...line }] });
    await sendBackTick(d, new Date("2026-12-04T00:00:00.000Z"));
    expect(h.file()?.proposals[0]?.submitted).toEqual([line]);
    now = facts({ seen: [seen("2026-12-06T00:00:00.000Z", [{ kind: "tests", ref: "abc", at: "2026-12-05T00:00:00.000Z" }])] });
    await sendBackTick(d, new Date("2026-12-06T00:00:00.000Z"));
    expect(h.file()?.proposals[0]).toMatchObject({ effectiveAt: "2026-12-05T00:00:00.000Z", rule: { ...line } });
  });

  it("does not call a rule not built when its line may have been changed before the merge", async () => {
    const h = harness({ file: asked() });
    const changed = facts({ submissions: [{ id: "review-2026-12-01", ...line }], seen: [seen("2027-01-31T00:00:00.000Z", [{ kind: "tests", ref: "edited", at: "2026-12-05T00:00:00.000Z" }])] });
    await sendBackTick({ ...h.d, rules: source(() => changed) }, new Date("2027-01-31T06:00:00.000Z"));
    expect(h.file()?.proposals[0]?.result).toBeUndefined();
  });

  it("measures a rule from the day its line was on develop, and asks again only after 6 hours", async () => {
    let rules: RuleFacts = facts({ submissions: [{ id: "review-2026-12-01", ...line }] });
    const src = source(() => rules);
    const h = harness({ file: asked(), rounds: async () => win(counts({}), 3) });
    const d = { ...h.d, rules: src };
    await sendBackTick(d, new Date("2026-12-03T00:00:00.000Z"));
    await sendBackTick(d, new Date("2026-12-03T05:00:00.000Z"));
    expect(src.facts).toHaveBeenCalledTimes(1);
    const at = "2026-12-02T12:00:00.000Z";
    rules = { ...rules, seen: [seen("2026-12-03T05:00:00.000Z", [{ kind: "tests", ref: "abc", at }])] };
    await sendBackTick(d, new Date("2026-12-03T06:00:00.000Z"));
    expect(h.file()?.proposals[0]).toMatchObject({ effectiveAt: at });
    await sendBackTick(d, new Date("2026-12-16T13:00:00.000Z"));
    expect(h.file()?.proposals[0]).toMatchObject({ result: "helped" });
    expect(src.facts).toHaveBeenCalledTimes(2);
  });

  it("keeps a rule open without a rules source, so a server that cannot read the record measures nothing", async () => {
    const h = harness({ file: ruleFile() });
    await sendBackTick(h.d, new Date("2026-12-20T00:00:00.000Z"));
    expect(h.file()?.proposals[0]?.result).toBeUndefined();
    expect(h.file()?.proposals[0]?.effectiveAt).toBeUndefined();
  });

  it("does not take a closing without its time as the day a check took effect, nor judge on a baseline that was not whole", async () => {
    const h = harness({ file: filed(), stories: { file: async () => story, state: async () => ({ state: "completed" }) } });
    await sendBackTick(h.d, later);
    expect(h.file()?.proposals[0]?.effectiveAt).toBeUndefined();
    const before = { ...filed().proposals[0]!.before, incomplete: true };
    const j = harness({ file: filed({ effectiveAt: "2026-12-01T00:00:00.000Z", before }), rounds: async () => win(counts({}), 3) });
    await sendBackTick(j.d, new Date(2026, 11, 20));
    expect(j.file()?.proposals[0]?.result).toBe("no_data");
  });

  it("puts the verdict off while runs of the window could not be read, tries again after 6 hours, and judges when whole", async () => {
    const eff = "2026-12-01T00:00:00.000Z"; // due at 2026-12-15T00:00Z
    let whole = false;
    const h = harness({ file: filed({ effectiveAt: eff }), rounds: async () => ({ ...win(counts({}), 3), ...(whole ? {} : { incomplete: true }) }) });
    await sendBackTick(h.d, new Date("2026-12-16T00:00:00.000Z"));
    expect(h.file()?.proposals[0]).toMatchObject({ deferredAt: "2026-12-16T00:00:00.000Z" });
    expect(h.file()?.proposals[0]?.result).toBeUndefined();
    expect(h.file()?.proposals[0]?.after).toBeUndefined();
    const calls = h.rounds.mock.calls.length;
    await sendBackTick(h.d, new Date("2026-12-16T05:00:00.000Z")); // not 6 hours yet: no new load for the review
    expect(h.file()?.proposals[0]?.result).toBeUndefined();
    expect(h.rounds.mock.calls.length).toBe(calls);
    whole = true;
    await sendBackTick(h.d, new Date("2026-12-16T07:00:00.000Z"));
    expect(h.file()?.proposals[0]?.result).toBe("helped");
  });

  it("ends as no_data when the window stays incomplete 14 days after it was due", async () => {
    const h = harness({ file: filed({ effectiveAt: "2026-12-01T00:00:00.000Z" }), rounds: async () => ({ ...win(counts({}), 3), partial: true }) });
    await sendBackTick(h.d, new Date("2026-12-29T00:00:00.000Z"));
    expect(h.file()?.proposals[0]).toMatchObject({ result: "no_data" });
  });

  it("has no_data when the window after counted no story run", async () => {
    const h = harness({ file: filed({ effectiveAt: "2026-12-01T00:00:00.000Z" }), rounds: async () => win(counts({}), 0) });
    await sendBackTick(h.d, new Date(2026, 11, 20));
    expect(h.file()?.proposals[0]?.result).toBe("no_data");
  });

  it("makes no new proposal while the top cause has an open one", async () => {
    const h = harness({ file: { ...filed(), week: "2026-12-07" } });
    await sendBackTick(h.d, MONDAY);
    expect(h.file()?.proposals).toHaveLength(1);
    expect(h.file()?.week).toBe("2026-12-14");
  });

  it("logs a throwing rounds call, keeps the file valid, and tries the week again", async () => {
    const h = harness({ rounds: async () => { throw new Error("no runs"); } });
    await sendBackTick(h.d, MONDAY);
    expect(h.logs.join("\n")).toContain("no runs");
    expect(h.file()?.week).toBeUndefined();
  });

  it("a retired or stopped install files no story, makes no proposal and saves nothing", async () => {
    const h = harness();
    h.stop();
    await sendBackTick(h.d, MONDAY);
    expect(h.stories.file).not.toHaveBeenCalled();
    expect(h.stories.state).not.toHaveBeenCalled();
    expect(h.rounds).not.toHaveBeenCalled();
    expect(h.saves).toEqual([]);
  });

  it("starts no further step after stop", async () => {
    const h = harness({ file: filed({ effectiveAt: "2026-12-01T00:00:00.000Z" }), rounds: async () => { h.stop(); return win(); } });
    await sendBackTick(h.d, new Date(2026, 11, 20));
    expect(h.file()?.proposals[0]?.result).toBeUndefined();
  });
});

describe("the data file", () => {
  let dir: string | undefined;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });
  const home = (): string => {
    dir = mkdtempSync(join(tmpdir(), "send-back-"));
    vi.stubEnv("FACTORY_HOME", dir);
    return dir;
  };

  it("is missing, then written and read back by the real chain, and the next tick finds the story linked", async () => {
    home();
    expect(readProposalsFile().status).toBe("missing");
    const file = vi.fn(async () => story);
    const d: SendBackDeps = { read: readProposalsFile, save: saveProposalsFile, rounds: async () => win(), stories: { file, state: async () => ({ state: "open" }) }, log: () => undefined, stopped: () => false };
    await sendBackTick(d, MONDAY);
    await sendBackTick(d, new Date(MONDAY.getTime() + 7 * H));
    const r = readProposalsFile();
    expect(r.status === "ok" && r.file.proposals[0]?.story).toEqual(story);
    expect(file).toHaveBeenCalledTimes(1);
  });

  it("installOff is true once the install is retired, and a tick that asks it files nothing", async () => {
    const d = home();
    expect(installOff()).toBe(false);
    retireInstall(d, { movedTo: "other-computer", at: new Date("2026-12-01T00:00:00.000Z"), keepDays: 30 });
    expect(installOff()).toBe(true);
    const file = vi.fn(async () => story);
    await sendBackTick({ read: readProposalsFile, save: saveProposalsFile, rounds: async () => win(), stories: { file, state: async () => ({ state: "open" }) }, log: () => undefined, stopped: installOff }, MONDAY);
    expect(file).not.toHaveBeenCalled();
    expect(readProposalsFile().status).toBe("missing");
  });

  it("reads a bad file as unreadable and never writes over it", async () => {
    const d = home();
    const path = join(d, PROPOSALS_FILE);
    writeFileSync(path, "{broken");
    expect(readProposalsFile().status).toBe("unreadable");
    const file = vi.fn(async () => story);
    await sendBackTick({ read: readProposalsFile, save: saveProposalsFile, rounds: async () => win(), stories: { file, state: async () => ({ state: "open" }) }, log: () => undefined, stopped: () => false }, MONDAY);
    expect(readFileSync(path, "utf8")).toBe("{broken");
    expect(file).not.toHaveBeenCalled();
  });
});

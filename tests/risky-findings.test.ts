import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "../src/engine/template.js";
import { loadFlow } from "../src/flow/load.js";
import { runCommand } from "../tools/risky-findings.mjs";
import type { ClaudeStep, ShellStep } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { cleanupStory, story } from "./helpers/risky-story.js";

// test-budget: about 21-25 s alone (one more real step case for #1960, about 2 s):the real shell steps (the story tool with fake gh, in fresh git repositories, 1-2 s each) are what prove the chain
// through the story tool; the settle failure cases (#1830) call runCommand in-process, and one of them runs the entry point once.
// The reliability review settles (#1327): round 1 lists every finding, later rounds only verify, and only a [high] finding of the
// changed behaviour blocks; the rest goes to one follow-up story. The steps run alone (risky_round, risky_approve) with the fake gh.
const flow = loadFlow("issue-gitflow", process.cwd()).flow;
const review = flow.steps.find((s) => s.id === "reliability_review") as ClaudeStep;
// issue-gitflow's review has no routes any more (#1755: risky_collect decides); the rule they held is the daily flow's
const routed = (loadFlow("issue-code-daily", process.cwd()).flow.steps.find((s) => s.id === "reliability_review") as ClaudeStep).routes!;
const blocks = (text: string) => new RegExp(routed[0]!.if, "m").test(text);

const ROUND1 = [
  "[high] [changed] src/queue.ts:10 a crash loses the queue; write the file first",
  "[medium] [changed] src/queue.ts:40 a second run repeats the send; make it idempotent",
  "[low] [untouched] src/old.ts:3 the old helper has no timeout",
  "SEVERITY: high",
  "VERDICT: CHANGES",
].join("\n");
const UNRELATED_MEDIUM = ["[medium] [untouched] src/deep.ts:77 a deeper edge case in old code", "SEVERITY: medium", "VERDICT: APPROVE"].join("\n");

let bin: string;
let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "risky-findings-"));
  bin = join(tmp, "bin");
  mkdirSync(bin);
  copyFileSync(resolve("tests/fixtures/fake-gh.sh"), join(bin, "gh"));
  chmodSync(join(bin, "gh"), 0o755);
  process.env.FAKE_GH_LOG = join(tmp, "gh.log");
  process.env.FAKE_GH_CLI_ISSUES = "1";
  writeFileSync(process.env.FAKE_GH_LOG, "");
});
afterAll(() => {
  delete process.env.FAKE_GH_LOG;
  delete process.env.FAKE_GH_CLI_ISSUES;
  rmSync(tmp, { recursive: true, force: true });
  cleanupStory();
});

type Story = ReturnType<typeof story>;
// One run id per story: the fake issue store is shared, and the follow-up story is found again by its run's marker (#1898).
const runIdOf = (st: Story) => `r1-${basename(dirname(dirname(st.runDir)))}`;
const step = (id: string, st: Story, outputs: Array<[string, string]>, extra: Record<string, string> = {}) =>
  runShellStepAlone({
    flow, stepId: id, workspace: st.dir, runDir: st.runDir, runId: runIdOf(st), fakeTools: bin, outputs,
    vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "o/r", issue: "6", test_slots: "0", ...extra },
  });
const issueFile = () => `${process.env.FAKE_GH_LOG}.cli-issues.json`;
const issues = () => (existsSync(issueFile()) ? (JSON.parse(readFileSync(issueFile(), "utf8")) as Array<{ title: string; body: string; labels: unknown[] }>) : []);

describe("what blocks", () => {
  it("only a [high] finding of the changed behaviour does", () => {
    expect(blocks("[high] [changed] a.ts:1 x")).toBe(true);
    expect(blocks("- [High] a.ts:1 x (no scope tag: it counts as changed)")).toBe(true);
    expect(blocks("[high] [changed] a.ts:2 [caused by fix] x")).toBe(true);
    for (const no of ["[medium] [changed] a.ts:1 x", "[low] [changed] x", "[high] [untouched] a.ts:1 x", "[medium] [untouched] x", "no [high] findings"]) expect(blocks(no), no).toBe(false);
  });

  it("a review with only a [medium] finding and VERDICT: APPROVE goes on", () => {
    const pass = new RegExp(routed[1]!.if, "m");
    expect(blocks(UNRELATED_MEDIUM)).toBe(false);
    expect(pass.test(UNRELATED_MEDIUM)).toBe(true);
  });

  it("the hotfix recheck keeps its old rule: [medium] blocks there", () => {
    const back = flow.steps.find((s) => s.id === "reliability_review_back") as ClaudeStep;
    expect(new RegExp(back.routes![0]!.if, "m").test("[medium] x")).toBe(true);
  });
});

describe("the prompt of a later round", () => {
  it("holds the findings of round 1, and says to verify only", async () => {
    const st = story();
    const r1 = await step("risky_round", st, [["reliability_review", ROUND1]]);
    expect(r1.ok).toBe(true);
    expect(r1.output).toContain("NEXT: address_reliability");
    const prompt = render(review.prompt, { steps: { risky_round: { output: r1.output } }, vars: { github_repo: "o/r", develop_branch: "develop" } });
    expect(prompt).toContain("Round 1:");
    expect(prompt).toContain("[high] [changed] src/queue.ts:10 a crash loses the queue; write the file first  <- blocks");
    expect(prompt).toContain("[medium] [changed] src/queue.ts:40 a second run repeats the send");
    expect(prompt).toContain("does not block");
    expect(prompt).toContain("report ALL the problems you find, all at");
    expect(prompt).toContain("do not look for new problems");
    expect(prompt).toContain("[caused by fix]");
  });

  it("has an empty list in round 1", () => {
    const prompt = render(review.prompt, { steps: {}, vars: { github_repo: "o/r", develop_branch: "develop" } });
    expect(prompt).toContain("Earlier findings (empty in round 1):\n\n");
  });
});

describe("a loop that settles", () => {
  it("a new unrelated medium finding in round 2 does not stop the run, and one follow-up story is made", async () => {
    const st = story();
    await step("risky_round", st, [["reliability_review", ROUND1]]);
    const r = await step("risky_approve", st, [["reliability_review", ROUND1], ["reliability_review", UNRELATED_MEDIUM]]);
    expect(r.ok, r.output).toBe(true);
    expect(r.output).toMatch(/^RELIABILITY_FINDINGS: 1 fixed, 3 to a follow-up story, 2 review round\(s\)$/m);
    expect(r.output).toMatch(/^FOLLOW_UP_STORY: https:\/\/github\.com\/o\/r\/issues\/\d+$/m);
    expect(r.output).toMatch(/^NEXT: docs$/m);
    const made = issues().at(-1)!;
    expect(made.title).toBe("Follow-up: findings of the reliability review of #6");
    expect(made.labels).toEqual([]);
    expect(made.body).toContain("a deeper edge case in old code");
    expect(made.body).toContain("a second run repeats the send");
    expect(made.body).toContain("the old helper has no timeout");
    expect(made.body).not.toContain("a crash loses the queue");
    expect(made.body.trim().split("\n").at(-1)).toBe(`<!-- claude-factory run=${runIdOf(st)} reliability-followup-story -->`);
    const record = JSON.parse(readFileSync(st.file("reliability-findings.json"), "utf8"));
    expect(record.rounds).toHaveLength(2);
    expect(record.followup).toMatch(/issues\//);
  });

  it("gives the follow-up story the watcher's trigger label, so it is picked up", async () => {
    const st = story();
    const r = await step("risky_approve", st, [["reliability_review", UNRELATED_MEDIUM]], { trigger_label: "Factory_go" });
    expect(r.ok, r.output).toBe(true);
    expect(issues().at(-1)!.labels).toEqual([{ name: "Factory_go" }]);
  });

  it("makes the follow-up once per run", async () => {
    const st = story();
    const outputs: Array<[string, string]> = [["reliability_review", UNRELATED_MEDIUM]];
    await step("risky_approve", st, outputs);
    const count = issues().length;
    const again = await step("risky_approve", st, outputs);
    expect(issues()).toHaveLength(count);
    expect(again.output).toMatch(/^FOLLOW_UP_STORY: /m);
  });

  describe("a story that was made before a crash (#1898)", () => {
    afterEach(() => vi.unstubAllEnvs());
    const outputs: Array<[string, string]> = [["reliability_review", UNRELATED_MEDIUM]];
    const ledger = (st: Story) => JSON.parse(readFileSync(st.file("reliability-findings.json"), "utf8")) as Record<string, unknown>;
    /** The crash: the story exists, but its address was not recorded and the pending text is back. */
    const crash = (st: Story) => {
      const j = ledger(st);
      delete j.followup;
      writeFileSync(st.file("reliability-findings.json"), JSON.stringify(j, null, 2) + "\n");
      writeFileSync(st.file("reliability-followup.md"), "Follow-up: findings of the reliability review of #6\n\n- a point\n");
    };

    it("is found again by its marker, not made twice", async () => {
      const st = story();
      const first = await step("risky_approve", st, outputs);
      const url = /^FOLLOW_UP_STORY: (\S+)$/m.exec(first.output)![1]!;
      const count = issues().length;
      crash(st);
      const again = await step("risky_approve", st, outputs);
      expect(again.ok, again.output).toBe(true);
      expect(issues()).toHaveLength(count);
      expect(again.output).toContain(`FOLLOW_UP_STORY: ${url}`);
      expect(ledger(st).followup).toBe(url);
      expect(existsSync(st.file("reliability-followup.md"))).toBe(false);
    });

    it("a ledger that cannot be written keeps the pending text; the next try records the same story", async () => {
      const st = story();
      const first = await step("risky_approve", st, outputs);
      const url = /^FOLLOW_UP_STORY: (\S+)$/m.exec(first.output)![1]!;
      const count = issues().length;
      crash(st);
      const before = readFileSync(st.file("reliability-findings.json"), "utf8");
      mkdirSync(st.file("reliability-findings.json.new")); // the save of the ledger fails
      const failed = await step("risky_approve", st, outputs);
      expect(failed.ok, failed.output).toBe(true);
      expect(failed.output).toContain("the follow-up story could not be made");
      expect(existsSync(st.file("reliability-followup.md"))).toBe(true);
      expect(readFileSync(st.file("reliability-findings.json"), "utf8")).toBe(before);
      rmSync(st.file("reliability-findings.json.new"), { recursive: true });
      const fresh = await step("risky_approve", st, outputs);
      expect(fresh.output).toContain(`FOLLOW_UP_STORY: ${url}`);
      expect(issues()).toHaveLength(count);
      expect(ledger(st).followup).toBe(url);
    });

    it("an issue list that cannot be read makes no story, and the step goes on", async () => {
      const st = story();
      const count = issues().length;
      vi.stubEnv("FAKE_GH_FAIL_ON", "issues?state=all");
      const r = await step("risky_approve", st, outputs);
      expect(r.ok, r.output).toBe(true);
      expect(r.output).toContain("could not be made");
      expect(issues()).toHaveLength(count);
      expect(existsSync(st.file("reliability-followup.md"))).toBe(true);
    });
    // #1830: the flow runs follow-up only after a settle that exits 0. A settle that cannot save makes no story from an older text.
    it("a settle that cannot save the ledger makes no story, and an older text is not published", async () => {
      const st = story();
      const count = issues().length;
      writeFileSync(st.file("reliability-followup.md"), "Old\n\n- an old point\n");
      mkdirSync(st.file("reliability-findings.json.new")); // the save of the ledger fails
      const r = await step("risky_approve", st, outputs);
      expect(r.output).toContain("not recorded");
      expect(r.output).toContain("no follow-up story was made");
      expect(r.output).not.toContain("FOLLOW_UP_STORY:");
      expect(issues()).toHaveLength(count);
      expect(existsSync(st.file("reliability-followup.md"))).toBe(false);
    });
  });

  it("makes no story when what blocked was fixed and nothing else was found", async () => {
    const st = story();
    const count = issues().length;
    const first: Array<[string, string]> = [["reliability_review", "[high] [changed] a.ts:1 x\nVERDICT: CHANGES"]];
    await step("risky_round", st, first);
    const r = await step("risky_approve", st, [...first, ["reliability_review", "No problems.\nVERDICT: APPROVE"]]);
    expect(r.output).toContain("RELIABILITY_FINDINGS: 1 fixed, 0 to a follow-up story");
    expect(issues()).toHaveLength(count);
    expect(existsSync(st.file("reliability-followup.md"))).toBe(false);
  });

  it("a new [high] finding caused by the fix still returns CHANGES, and is kept for the next round", async () => {
    const st = story();
    const round2 = "[high] [changed] [caused by fix] src/queue.ts:12 the new write is not atomic\nSEVERITY: high\nVERDICT: CHANGES";
    expect(blocks(round2)).toBe(true);
    await step("risky_round", st, [["reliability_review", ROUND1]]);
    const r = await step("risky_round", st, [["reliability_review", ROUND1], ["reliability_review", round2]]);
    expect(r.output).toContain("Round 2:");
    expect(r.output).toContain("the new write is not atomic  <- blocks");
  });

  it("a review without a finding line is read by its verdict", async () => {
    const st = story();
    const r = await step("risky_approve", st, [["reliability_review", "Nothing found.\nSEVERITY: none\nVERDICT: APPROVE"]]);
    expect(r.output).toContain("RELIABILITY_FINDINGS: 0 fixed, 0 to a follow-up story, 1 review round(s)");
  });
});

describe("finding ids and the coder's disagreement (#1809)", () => {
  const address = flow.steps.find((s) => s.id === "address_reliability") as ClaudeStep;
  const back = flow.steps.find((s) => s.id === "reliability_review_back") as ClaudeStep;
  const ROUND2 = [
    "[high] [changed] (F2) src/queue.ts:40 reworded text",
    "[high] [changed] src/queue.ts:10 a crash loses the queue; write the file first",
    "[high] [changed] [caused by fix] src/new.ts:1 broke it",
    "VERDICT: CHANGES",
  ].join("\n");
  const stored = (st: Story) =>
    JSON.parse(readFileSync(join(st.runDir, "reliability-findings.json"), "utf8")) as { rounds: Array<{ answered?: number; disagree?: unknown[]; findings: Array<{ id: string; text: string }> }> };

  it("gives ids in order", async () => {
    const r = await step("risky_round", story(), [["reliability_review", ROUND1]]);
    expect(r.output).toContain("- F1: [high] [changed] src/queue.ts:10");
    expect(r.output).toContain("- F2: [medium]");
    expect(r.output).toContain("- F3: [low]");
  });

  it("a repeated finding keeps its id, by reference or by its words; an unknown reference is not trusted", async () => {
    const st = story();
    await step("risky_round", st, [["reliability_review", ROUND1]]);
    const r = await step("risky_round", st, [["reliability_review", ROUND1], ["address_reliability", "Done."], ["reliability_review", `${ROUND2}\n[high] [changed] (F9) brand new`]]);
    expect(r.output).toMatch(/Round 2:\n- F2: \[high\] \[changed\] src\/queue\.ts:40 reworded text/);
    expect(r.output).toContain("- F1: [high] [changed] src/queue.ts:10 a crash");
    expect(r.output).toContain("- F4: [high] [changed] [caused by fix] src/new.ts:1 broke it");
    expect(r.output).toContain("- F5: [high] [changed] brand new");
    expect(r.output).not.toContain("(F2)");
    expect(stored(st).rounds.every((x) => x.findings.every((f) => /^F\d+$/.test(f.id)))).toBe(true);
  });

  it("findings that differ only inside brackets keep separate ids", async () => {
    const r = await step("risky_round", story(), [["reliability_review", "[high] [changed] src/a.ts:1 items[0] is empty\n[high] [changed] src/a.ts:1 items[1] is empty\nVERDICT: CHANGES"]]);
    expect(r.output).toContain("- F1: [high] [changed] src/a.ts:1 items[0] is empty");
    expect(r.output).toContain("- F2: [high] [changed] src/a.ts:1 items[1] is empty");
  });

  it("keeps the coder's DISAGREE lines of known ids, once", async () => {
    const st = story();
    await step("risky_round", st, [["reliability_review", ROUND1]]);
    const outputs: Array<[string, string]> = [
      ["reliability_review", ROUND1],
      ["address_reliability", "Done.\nDISAGREE F9: nothing\nDISAGREE F1: the file is already written first\nDISAGREE F1: second line"],
      ["reliability_review", ROUND2],
    ];
    const r = await step("risky_round", st, outputs);
    expect(r.output).toContain("THE CODER DISAGREES WITH");
    expect(r.output).toContain("- F1 (after round 1): the file is already written first");
    expect(r.output).not.toContain("F9");
    expect(r.output).not.toContain("second line");
    const first = stored(st).rounds[0]!;
    expect(first.disagree).toHaveLength(1);
    expect(first.answered).toBe(2);
    const again = await step("risky_round", st, outputs);
    expect(stored(st).rounds[0]!.disagree).toHaveLength(1);
    expect(again.output).toContain("- F1 (after round 1): the file is already written first");
  });

  it("reads the DISAGREE lines of fix_findings (#1755), the answer that ran later, and only for known ids", async () => {
    const st = story();
    await step("risky_round", st, [["reliability_review", ROUND1]]);
    // the one fix step of issue-gitflow answers the first round; an older address_reliability answer is not the one read
    const r = await step("risky_round", st, [
      ["reliability_review", ROUND1],
      ["address_reliability", "DISAGREE F1: an old answer"],
      ["fix_findings", "Done.\nDISAGREE F1: the file is already written first\nDISAGREE F77: unknown id"],
      ["reliability_review", ROUND2],
    ]);
    expect(r.output).toContain("- F1 (after round 1): the file is already written first");
    expect(r.output).not.toContain("an old answer");
    expect(r.output).not.toContain("F77");
    expect(stored(st).rounds[0]!.answered).toBe(3);
  });

  it("a [question] or [reason wrong] line blocks", async () => {
    for (const tag of ["[question]", "[reason wrong]"]) expect(blocks(`[high] [changed] ${tag} (F1) a.ts:1 is the lock released?`), tag).toBe(true);
    const r = await step("risky_round", story(), [["reliability_review", "[high] [changed] [question] (F1) a.ts:1 is the lock released?"]]);
    expect(r.output).toContain("<- blocks");
  });

  it("the prompts carry the new rules, and the hotfix recheck does not", () => {
    for (const s of ["{{steps.address_reliability.output}}", "[reason wrong]", "[question]"]) {
      expect(review.prompt).toContain(s);
      expect(back.prompt).not.toContain(s);
    }
    expect(address.prompt).toContain("DISAGREE F<n>: ");
    expect(address.prompt).toContain("{{steps.risky_round.output}}");
    const rendered = render(review.prompt, { steps: { risky_round: { output: "" }, address_reliability: { output: "" } }, vars: { github_repo: "o/r", develop_branch: "develop" } });
    expect(rendered).toContain("Earlier findings (empty in round 1):\n\n");
  });

  it("an old file without ids loads and gets ids; settle keeps its line", async () => {
    const st = story();
    const old = { reviews: 1, rounds: [{ review: 1, findings: [{ severity: "high", scope: "changed", causedByFix: false, text: "[high] [changed] a.ts:1 old", blocking: true }] }] };
    writeFileSync(join(st.runDir, "reliability-findings.json"), JSON.stringify(old));
    const r = await step("risky_round", st, [["reliability_review", "x"]]);
    expect(r.output).toContain("- F1: [high] [changed] a.ts:1 old");
    const done = await step("risky_approve", st, [["reliability_review", "x"], ["address_reliability", "y"], ["reliability_review", "Fine.\nSEVERITY: none\nVERDICT: APPROVE"]]);
    expect(done.output).toMatch(/^RELIABILITY_FINDINGS: 1 fixed, 0 to a follow-up story, 2 review round\(s\)/m);
  });
});

describe("record stops with an error when the ledger cannot be saved (#1755 review)", () => {
  it("exits 1, so risky_collect does not build a list without the ledger", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ledger-"));
    try {
      // a run folder that is a plain file: the save cannot write into it
      const notFolder = join(tmp, "not-a-folder");
      writeFileSync(notFolder, "x");
      const r = spawnSync(process.execPath, [resolve("tools/risky-findings.mjs"), "record", notFolder], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_RAN_RELIABILITY_REVIEW: "1", FACTORY_OUT_RELIABILITY_REVIEW: "[high] [changed] src/a.ts:1 a crash\nVERDICT: CHANGES" },
      });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("not recorded");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("a ledger that cannot be read is kept (#1898)", () => {
  const run = (command: string, content: string, args: string[] = []) => {
    const tmp = mkdtempSync(join(tmpdir(), "ledger-kept-"));
    try {
      writeFileSync(join(tmp, "reliability-findings.json"), content);
      writeFileSync(join(tmp, "reliability-followup.md"), "Title\n\n- a point\n");
      const r = spawnSync(process.execPath, [resolve("tools/risky-findings.mjs"), command, tmp, ...args], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_RUN_ID: "r-kept", FACTORY_RAN_RELIABILITY_REVIEW: "2", FACTORY_OUT_RELIABILITY_REVIEW: "[low] src/a.ts:1 a nit\nVERDICT: APPROVE" },
      });
      return { r, ledger: readFileSync(join(tmp, "reliability-findings.json"), "utf8"), pending: existsSync(join(tmp, "reliability-followup.md")) };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  it("settle on invalid JSON exits 0, says so, and leaves the file as it is", () => {
    const { r, ledger } = run("settle", "{");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("not recorded");
    expect(ledger).toBe("{");
  });

  it("settle writes no follow-up text when the ledger cannot be used", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ledger-kept-"));
    try {
      writeFileSync(join(tmp, "reliability-findings.json"), "{");
      const r = spawnSync(process.execPath, [resolve("tools/risky-findings.mjs"), "settle", tmp], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_RUN_ID: "r-kept", FACTORY_RAN_RELIABILITY_REVIEW: "2", FACTORY_OUT_RELIABILITY_REVIEW: "[low] src/a.ts:1 a nit\nVERDICT: APPROVE" },
      });
      expect(r.status).toBe(0);
      expect(existsSync(join(tmp, "reliability-followup.md"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("made on invalid JSON exits 0 and leaves the file as it is", () => {
    const { r, ledger } = run("made", "{", ["https://example.invalid/1"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("not recorded");
    expect(ledger).toBe("{");
  });

  it("a ledger that is a folder (cannot be read) is not replaced", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ledger-kept-"));
    try {
      mkdirSync(join(tmp, "reliability-findings.json"));
      const r = spawnSync(process.execPath, [resolve("tools/risky-findings.mjs"), "settle", tmp], { encoding: "utf8", env: { ...process.env, FACTORY_RAN_RELIABILITY_REVIEW: "1", FACTORY_OUT_RELIABILITY_REVIEW: "VERDICT: APPROVE" } });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("cannot be read");
      expect(existsSync(join(tmp, "reliability-findings.json", "x"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("settle keeps a ledger with a malformed question, asked, answered or followup", () => {
    for (const bad of [{ question: { id: "bad" } }, { asked: "F1" }, { answered: [{ id: 1 }] }, { followup: 42 }]) {
      const content = JSON.stringify({ reviews: 1, rounds: [], ...bad });
      const { r, ledger } = run("settle", content);
      expect(r.stdout, JSON.stringify(bad)).toContain("not recorded");
      expect(ledger).toBe(content);
    }
  });

  it("settle on a missing ledger still starts empty", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ledger-kept-"));
    try {
      const r = spawnSync(process.execPath, [resolve("tools/risky-findings.mjs"), "settle", tmp], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_RAN_RELIABILITY_REVIEW: "1", FACTORY_OUT_RELIABILITY_REVIEW: "VERDICT: APPROVE" },
      });
      expect(r.status).toBe(0);
      expect(JSON.parse(readFileSync(join(tmp, "reliability-findings.json"), "utf8")).reviews).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("follow-up on invalid JSON exits 1 and keeps the pending text and the file", () => {
    const { r, ledger, pending } = run("follow-up", "{");
    expect(r.status).toBe(1);
    expect(ledger).toBe("{");
    expect(pending).toBe(true);
  });
});

describe("a finding's newest round decides, and a failed settle exits 1 (#1830)", () => {
  // In-process: runCommand is the tool's command line; the environment is what the flow sets for each command.
  const HIGH = "[high] [changed] src/a.ts:3 a hang\nSEVERITY: high\nVERDICT: CHANGES";
  const APPROVE = "looks fine\nSEVERITY: none\nVERDICT: APPROVE";
  const MEDIUM_OLD = "Old\n\n- an old point\n";
  const saved = { ...process.env };
  let dir: string;
  let out: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "newest-round-"));
    out = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      out.push(args.map(String).join(" "));
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    process.exitCode = undefined;
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });
  /** One command for review `n`, with its output (undefined: no review output). */
  const call = (command: string, n: string, review?: string, extra: Record<string, string> = {}) => {
    process.env.FACTORY_RUN_ID = "r-x";
    process.env.FACTORY_RAN_RELIABILITY_REVIEW = n;
    if (review === undefined) delete process.env.FACTORY_OUT_RELIABILITY_REVIEW;
    else process.env.FACTORY_OUT_RELIABILITY_REVIEW = review;
    Object.assign(process.env, extra);
    runCommand(command, dir, undefined, []);
  };
  const followUpFile = () => join(dir, "reliability-followup.md");

  it("a high finding that a later round repeats as medium goes to the follow-up story", () => {
    call("record", "1", HIGH, { RF_NO_ROUND: "1" });
    call("settle", "2", "[medium] [changed] (F1) src/a.ts:3 a hang on a slow disk\nSEVERITY: medium\nVERDICT: APPROVE");
    expect(out).toContain("RELIABILITY_FINDINGS: 0 fixed, 1 to a follow-up story, 2 review round(s)");
    expect(readFileSync(followUpFile(), "utf8")).toContain("- **medium**, changed behaviour (round 2): src/a.ts:3 a hang on a slow disk");
  });

  it("a medium finding that a later round makes high, and that is then fixed, is counted as fixed", () => {
    call("record", "1", "[medium] [changed] src/a.ts:3 a hang\nSEVERITY: medium\nVERDICT: APPROVE", { RF_NO_ROUND: "1" });
    call("record", "2", "[high] [changed] (F1) src/a.ts:3 a hang\nSEVERITY: high\nVERDICT: CHANGES", { RF_NO_ROUND: "1" });
    call("settle", "3", APPROVE);
    expect(out).toContain("RELIABILITY_FINDINGS: 1 fixed, 0 to a follow-up story, 3 review round(s)");
    expect(existsSync(followUpFile())).toBe(false);
  });

  it("a ledger save that fails exits 1, and the old follow-up text is removed", () => {
    writeFileSync(followUpFile(), MEDIUM_OLD);
    mkdirSync(join(dir, "reliability-findings.json.new"));
    call("settle", "1", "[medium] [changed] src/a.ts:9 a nit\nVERDICT: APPROVE");
    expect(process.exitCode).toBe(1);
    expect(out.join("\n")).toContain("not recorded");
    expect(existsSync(followUpFile())).toBe(false);
  });

  it("a follow-up write that fails exits 1, removes the old text, and follow-up then publishes nothing", () => {
    writeFileSync(followUpFile(), MEDIUM_OLD);
    mkdirSync(join(dir, "reliability-followup.md.tmp"));
    call("settle", "1", "[medium] [changed] src/a.ts:9 a nit\nVERDICT: APPROVE");
    expect(process.exitCode).toBe(1);
    expect(out.join("\n")).toContain("not recorded");
    expect(existsSync(followUpFile())).toBe(false);
    process.exitCode = undefined;
    call("follow-up", "1");
    expect(out.join("\n")).not.toContain("FOLLOW_UP_STORY:");
    expect(process.exitCode).toBeUndefined();
  });

  it("a read-only run folder: the failed settle exits 1 and leaves the old text in place (the flow then makes no story)", () => {
    writeFileSync(followUpFile(), MEDIUM_OLD);
    chmodSync(dir, 0o555);
    call("settle", "1", "[medium] [changed] src/a.ts:9 a nit\nVERDICT: APPROVE");
    expect(process.exitCode).toBe(1);
    expect(out.join("\n")).toContain("not recorded");
    expect(readFileSync(followUpFile(), "utf8")).toBe(MEDIUM_OLD);
  });

  it("the entry point (the command line) exits 1 for a failed settle, in one bounded process", () => {
    writeFileSync(followUpFile(), MEDIUM_OLD);
    chmodSync(dir, 0o555);
    const r = spawnSync(process.execPath, [resolve("tools/risky-findings.mjs"), "settle", dir], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, FACTORY_RUN_ID: "r-x", FACTORY_RAN_RELIABILITY_REVIEW: "1", FACTORY_OUT_RELIABILITY_REVIEW: "[medium] [changed] src/a.ts:9 a nit\nVERDICT: APPROVE" },
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("not recorded");
  });
});

describe("a run resumed with a flow saved before #1830 (#1960)", () => {
  const OLD = "Old\n\n- an old point\n";
  const NITS = "[medium] [changed] src/a.ts:9 a nit\nVERDICT: APPROVE";
  const canNotLock = process.getuid?.() === 0 || process.platform === "win32";
  const saved = { ...process.env };
  let dir: string;
  let out: string[];
  let err: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "stale-followup-"));
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      out.push(args.map(String).join(" "));
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      err.push(String(chunk));
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    process.exitCode = undefined;
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });
  const call = (command: string, n: string, text?: string, extra: Record<string, string> = {}) => {
    process.env.FACTORY_RUN_ID = "r-x";
    process.env.FACTORY_RAN_RELIABILITY_REVIEW = n;
    if (text === undefined) delete process.env.FACTORY_OUT_RELIABILITY_REVIEW;
    else process.env.FACTORY_OUT_RELIABILITY_REVIEW = text;
    Object.assign(process.env, extra);
    runCommand(command, dir, undefined, []);
  };
  const pendingFile = () => join(dir, "reliability-followup.md");

  it.skipIf(canNotLock)("a read-only folder: settle fails, and follow-up refuses because the review is not recorded", () => {
    call("record", "1", NITS, { RF_NO_ROUND: "1" });
    call("settle", "1", NITS);
    const first = readFileSync(pendingFile(), "utf8");
    chmodSync(dir, 0o555);
    call("settle", "2", "[low] [changed] src/b.ts:1 another\nVERDICT: APPROVE");
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    call("follow-up", "2", "[low] [changed] src/b.ts:1 another\nVERDICT: APPROVE");
    expect(process.exitCode).toBe(1);
    expect(err.join("")).toContain("the newest review (2) is not recorded");
    expect(out.join("\n")).not.toContain("FOLLOW_UP_STORY:");
    expect(readFileSync(pendingFile(), "utf8")).toBe(first);
  });

  it("a pending text that is not what the ledger produces is refused and kept", () => {
    call("record", "1", NITS, { RF_NO_ROUND: "1" });
    writeFileSync(pendingFile(), OLD);
    call("follow-up", "1", NITS);
    expect(process.exitCode).toBe(1);
    expect(err.join("")).toContain("does not match the findings");
    expect(out.join("\n")).not.toContain("FOLLOW_UP_STORY:");
    expect(readFileSync(pendingFile(), "utf8")).toBe(OLD);
  });

  it("a leftover text while the ledger has nothing for a follow-up story is refused and kept", () => {
    call("record", "1", "[high] [changed] src/a.ts:3 a hang\nSEVERITY: high\nVERDICT: CHANGES", { RF_NO_ROUND: "1" });
    call("record", "2", "looks fine\nSEVERITY: none\nVERDICT: APPROVE", { RF_NO_ROUND: "1" });
    writeFileSync(pendingFile(), OLD);
    call("follow-up", "2", "looks fine\nSEVERITY: none\nVERDICT: APPROVE");
    expect(process.exitCode).toBe(1);
    expect(out.join("\n")).not.toContain("FOLLOW_UP_STORY:");
    expect(readFileSync(pendingFile(), "utf8")).toBe(OLD);
  });

  it("a text that settle wrote passes the check (it stops later, at the missing run id)", () => {
    call("settle", "1", NITS);
    expect(existsSync(pendingFile())).toBe(true);
    process.exitCode = undefined;
    delete process.env.FACTORY_RUN_ID;
    runCommand("follow-up", dir, undefined, []);
    expect(process.exitCode).toBe(1);
    expect(err.join("")).toContain("FACTORY_RUN_ID is not set");
    expect(err.join("")).not.toContain("does not match");
  });

  it.skipIf(canNotLock)("the real risky_approve step with the pre-#1830 script makes no issue in a read-only run folder", async () => {
    const approve = flow.steps.find((s) => s.id === "risky_approve") as ShellStep;
    const legacyRun = approve.run.replace(
      /^if node "\$FACTORY_TOOLS\/risky-findings\.mjs" settle .*; fi$/m,
      [
        'node "$FACTORY_TOOLS/risky-findings.mjs" settle "{{run.dir}}"',
        'node "$FACTORY_TOOLS/risky-findings.mjs" follow-up "{{run.dir}}" || echo "reliability findings: the follow-up story could not be made; the points are in reliability-findings.json"',
      ].join("\n"),
    );
    expect(legacyRun).not.toBe(approve.run);
    const legacy = { ...flow, steps: flow.steps.map((s) => (s.id === "risky_approve" ? { ...approve, run: legacyRun } : s)) };
    // The afterEach of this block removes the fake GitHub variables, so set them again: the issue store is the one beforeAll made.
    process.env.FAKE_GH_LOG = join(tmp, "gh.log");
    process.env.FAKE_GH_CLI_ISSUES = "1";
    expect(issueFile()).toBe(join(tmp, "gh.log.cli-issues.json"));
    const st = story();
    const vars = { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "o/r", issue: "6", test_slots: "0" };
    const common = { workspace: st.dir, runDir: st.runDir, runId: runIdOf(st), fakeTools: bin, vars };
    await runShellStepAlone({ ...common, flow, stepId: "risky_round", outputs: [["reliability_review", ROUND1]] });
    const file = join(st.runDir, "reliability-followup.md");
    writeFileSync(file, OLD);
    const before = issues().length;
    chmodSync(st.runDir, 0o555);
    try {
      const r = await runShellStepAlone({
        ...common, flow: legacy, stepId: "risky_approve", outputs: [["reliability_review", ROUND1], ["reliability_review", UNRELATED_MEDIUM]],
      });
      expect(issues().length).toBe(before);
      expect(r.output).not.toContain("FOLLOW_UP_STORY:");
      expect(r.output + r.stderr).toContain("is not recorded");
      expect(readFileSync(file, "utf8")).toBe(OLD);
    } finally {
      chmodSync(st.runDir, 0o755);
    }
  });
});

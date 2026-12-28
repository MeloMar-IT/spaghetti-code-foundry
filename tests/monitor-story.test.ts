import { describe, expect, it } from "vitest";
import { isBot } from "../src/github.js";
import { DETECTORS } from "../src/monitor/detectors.js";
import { evidenceLines, type Finding } from "../src/monitor/findings.js";
import { cleanLines, type Names } from "../src/monitor/clean.js";
import { makeRedactor } from "../src/credentials/redact.js";
import { budgetTargetOf } from "../src/monitor/budget-story.js";
import { TARGET_DEFINITIONS, TARGET_IDS } from "../src/reliability/targets.js";
import { buildStory, LINES_LEFT_OUT, moreLinesLeftOut, NO_FILE_TIMES, chainLine, explicitlyOwn, FIXED_MARKER, fixedComment, hashIn, isFixedComment, markerHash, seenAgainComment } from "../src/monitor/story.js";

const TOKEN = "ghp_" + "a1B2c3D4e5".repeat(4);
const steps = { "issue-gitflow": ["claim_areas", "build"], daily: ["go"] };
const RAW = "restart-loop|issue-gitflow|claim_areas|SECRET-FINGERPRINT-PART";

const finding = (over: Partial<Finding> = {}): Finding => ({
  detector: "restart-loop", fingerprint: RAW, severity: "critical", summary: "SECRET-SUMMARY-TEXT", about: "foundry",
  evidence: { counts: { runs: 2, resumes: 12 }, times: ["2026-10-01T12:00:00.000Z"], steps: ["claim_areas"], flows: ["issue-gitflow"] },
  firstSeen: "2026-10-01T12:00:00.000Z", lastSeen: "2026-10-01T13:00:00.000Z", count: 4, gone: false, ...over,
});
const HEADINGS = ["What happened", "Since when and how often", "Effect on work", "Evidence", "What should happen instead", "How to see it again", "Where to look in the code", "Acceptance criteria", "About this story"];

describe("buildStory of a dead-chain finding", () => {
  const deadEnd = { issue: 7, reason: "no-label" as const, chains: [[118, 7], [120, 118, 7]] };
  const dead = (de: unknown, local = true, lines: string[] | undefined = undefined) =>
    buildStory(finding({ detector: "dead-chain", fingerprint: "dead-chain|x", evidence: { counts: { stories: 2 }, deadEnd: de as Finding["evidence"]["deadEnd"] } }), { lines, builtinSteps: steps, localIssues: local });

  it("has its own text", () => {
    const { title, body } = dead(deadEnd);
    expect(title).toBe("Stories wait for an issue that will never be built");
    for (const h of HEADINGS) expect(body).toContain(`## ${h}`);
    expect(body.match(/- \[ \]/g)).toHaveLength(2);
    expect(body).not.toContain("a person checks this");
    expect(hashIn(body)).toBe(markerHash("dead-chain|x"));
  });

  it("names the issue, the reason and the chains of its own repository", () => {
    const { body } = dead(deadEnd);
    expect(body).toContain("- Waits for: #7, which has no trigger label.");
    expect(body).toContain("- Chain: #118 → #7");
    expect(body).toContain("- Chain: #120 → #118 → #7");
    expect(body).not.toContain("The log lines are left out");
  });

  it("prints no issue numbers for another repository", () => {
    for (const body of [dead(deadEnd, false).body, buildStory(finding({ detector: "dead-chain", evidence: { deadEnd } }), { lines: undefined, builtinSteps: steps }).body]) {
      expect(body).not.toMatch(/#\d/);
      expect(body).toContain("The issue numbers are left out: the chain is in another repository.");
    }
  });

  it("abbreviates long chains and keeps a chain of more than 50 issues", () => {
    const long = Array.from({ length: 60 }, (_, i) => i + 1);
    const { body } = dead({ issue: 60, reason: "parked", chains: [long, [1, 2, 3, 4, 5, 6, 7, 8, 60]].map((c, i) => (i ? c : long)) });
    expect(body).toContain("- Chain: #1 → #2 → … → #58 → #59 → #60");
  });

  it("checks values one by one and never throws", () => {
    for (const bad of [{ ...deadEnd, issue: 0 }, { ...deadEnd, issue: 1.5 }, { ...deadEnd, reason: "gone" }, null, "x"]) expect(dead(bad).body).not.toContain("Waits for");
    const noChains = dead({ ...deadEnd, chains: "x" }).body;
    expect(noChains).toContain("Waits for: #7");
    expect(noChains).not.toContain("Chain:");
    const mixed = dead({ ...deadEnd, chains: [[-3, 7], ["9", 7], [118, 8], [], [118, 7]] }).body;
    expect(mixed.match(/- Chain:/g)).toHaveLength(1);
    const seven = dead({ ...deadEnd, chains: Array.from({ length: 7 }, (_, i) => [i + 1, 7]) }).body;
    expect(seven.match(/- Chain:/g)).toHaveLength(5);
  });

  it("keeps the old text for a finding stored without a dead end", () => {
    const { title, body } = dead(undefined);
    expect(title).toBe("Stories wait for an issue that will never be built");
    expect(body).toContain("The log lines are left out");
  });

  it("counts a finding as its own repository only with explicit matching metadata", () => {
    const T = "acme/app";
    expect(explicitlyOwn({ repo: T }, T)).toBe(true);
    expect(explicitlyOwn({ repo: "ACME/App" }, T)).toBe(true);
    expect(explicitlyOwn({ repo: T, evidence: { repos: [T] } }, T)).toBe(true);
    expect(explicitlyOwn({ evidence: { repos: [T] } }, T)).toBe(true);
    expect(explicitlyOwn({ repo: T, evidence: { repos: ["other/x"] } }, T)).toBe(false);
    expect(explicitlyOwn({ repo: "other/x" }, T)).toBe(false);
    expect(explicitlyOwn({}, T)).toBe(false);
    expect(explicitlyOwn({ evidence: { repos: [] } }, T)).toBe(false);
  });

  it("formats a chain", () => {
    expect(chainLine([118, 7])).toBe("#118 → #7");
  });
});

describe("buildStory", () => {
  it("names the measure of a blind monitor, from a fixed list, never the fingerprint", () => {
    const body = (measure: string) => buildStory(finding({ detector: "monitor-blind", fingerprint: `monitor-blind|${measure}` }), { lines: [], builtinSteps: steps }).body;
    expect(body("runs-started")).toContain("Measure: runs started (jobs could start and a slot is free)");
    expect(body("runs-started")).not.toContain("monitor-blind|");
    expect(body("bogus")).not.toContain("Measure:");
  });

  it("has all headings, two criteria and the marker for every detector", () => {
    for (const d of DETECTORS) {
      const { title, body } = buildStory(finding({ detector: d.name, fingerprint: `${d.name}|x` }), { lines: [], builtinSteps: steps });
      expect(title, d.name).not.toBe("The monitor found a problem of the Foundry");
      for (const h of HEADINGS) expect(body, `${d.name} ${h}`).toContain(`## ${h}`);
      expect(body.match(/- \[ \]/g)).toHaveLength(2);
      expect(body).toContain(`<!-- claude-factory monitor=${markerHash(`${d.name}|x`)} -->`);
      expect(hashIn(body)).toBe(markerHash(`${d.name}|x`));
    }
  });

  it("leaves the criteria of every detector without the person mark (none asks for a refused action)", () => {
    for (const d of DETECTORS) expect(buildStory(finding({ detector: d.name, fingerprint: `${d.name}|x` }), { lines: [], builtinSteps: steps }).body, d.name).not.toContain("a person checks this");
  });

  it("names the symptom and keeps the raw fingerprint and summary out", () => {
    const { title, body } = buildStory(finding(), { lines: [], builtinSteps: steps });
    expect(title).toBe("Runs that step aside are restarted in a loop");
    expect(body).not.toContain("SECRET-FINGERPRINT-PART");
    expect(body).not.toContain("SECRET-SUMMARY-TEXT");
    expect(body).toContain("Seen in 4 checks");
    expect(body).toContain("issue-gitflow");
    expect(body).toContain("`claim_areas`");
  });

  it("says custom flow and a step for what is not built in; watcher ids never appear", () => {
    const custom = buildStory(finding({ evidence: { flows: ["my-private-flow"], steps: ["my-step"], watchers: ["jane-issues"] } }), { lines: [], builtinSteps: steps }).body;
    expect(custom).toContain("a custom flow");
    expect(custom).toContain("a step");
    for (const bad of ["my-private-flow", "my-step", "jane-issues"]) expect(custom).not.toContain(bad);
    const shadow = buildStory(finding({ evidence: { flows: ["issue-gitflow"], steps: ["own_step"] } }), { lines: [], builtinSteps: steps }).body;
    expect(shadow).toContain("a step");
    expect(shadow).not.toContain("own_step");
  });

  it("has its own text for label-mismatch", () => {
    const { title, body } = buildStory(finding({ detector: "label-mismatch", fingerprint: "label-mismatch|w", evidence: { counts: { issues: 1, checks: 30 } } }), { lines: undefined, builtinSteps: steps });
    expect(title).toBe("A status label of an issue does not match its run");
    expect(body).toContain("src/queue/watcher.ts");
    for (const h of HEADINGS) expect(body).toContain(`## ${h}`);
    expect(body).toContain("issues: 1");
    expect(body.match(/- \[ \]/g)).toHaveLength(2);
    expect(hashIn(body)).toBe(markerHash("label-mismatch|w"));
  });

  it("has its own text for repeated-tool-denial, for many refusals and for one", () => {
    const fp = "repeated-tool-denial|acme/app|Bash";
    for (const counts of [{ denials: 6, runs: 2 }, { denials: 1, runs: 1 }]) {
      const { title, body } = buildStory(finding({ detector: "repeated-tool-denial", fingerprint: fp, evidence: { counts, lines: ["tool Bash"] } }), { lines: undefined, builtinSteps: steps });
      expect(title).toBe("An agent is refused the same tool again and again");
      expect(body).toContain("allowed_tools");
      expect(body).toContain("src/monitor/slo-detectors.ts");
      expect(body).toContain("src/agents/shell-note.ts");
      expect(body).toContain("which tool and which commands were refused");
      expect(body).toContain(`denials: ${counts.denials}`);
      for (const h of HEADINGS) expect(body).toContain(`## ${h}`);
      expect(body.match(/- \[ \]/g)).toHaveLength(2);
      expect(hashIn(body)).toBe(markerHash(fp));
      expect(body).not.toContain("acme/app");
    }
  });

  it("names the step of a repeated-tool-denial only when a built-in flow of the finding has it", () => {
    const lines = (flows: string[], names: string[]) => buildStory(
      finding({ detector: "repeated-tool-denial", fingerprint: "repeated-tool-denial|acme/app|Bash", evidence: { counts: { denials: 3, runs: 2 }, flows, steps: names } }),
      { lines: undefined, builtinSteps: steps },
    ).body.split("\n").filter((l) => /^- (?:Flow|Step):/.test(l));
    expect(lines(["issue-gitflow"], ["build"])).toEqual(["- Flow: issue-gitflow", "- Step: `build`"]);
    expect(lines(["daily", "issue-gitflow"], ["build"])).toEqual(["- Flow: daily, issue-gitflow", "- Step: `build`"]);
    expect(lines(["my-private-flow"], ["build"])).toEqual(["- Flow: a custom flow", "- Step: a step"]);
    expect(lines(["issue-gitflow", "my-private-flow"], ["own_step"])).toEqual(["- Flow: issue-gitflow", "- Step: a step"]);
  });

  it("has its own text for abnormal-output", () => {
    const fp = "abnormal-output|acme/app|issue-gitflow|address_review_1";
    const { title, body } = buildStory(finding({ detector: "abnormal-output", fingerprint: fp, about: "project", repo: "acme/app", evidence: { counts: { visits: 2, largest_tokens: 50827, median_tokens: 10107, largest_turns: 110, largest_tokens_per_turn: 366, median_tokens_per_turn: 369 }, steps: ["address_review_1"], flows: ["issue-gitflow"] } }), { lines: [], builtinSteps: { "issue-gitflow": ["address_review_1"] } });
    expect(body).toContain("largest tokens per turn: 366");
    expect(body).toContain("median tokens per turn: 369");
    expect(body).toContain("tokens per model turn");
    expect(title).toBe("A step writes far more output than usual, visit after visit");
    for (const h of HEADINGS) expect(body).toContain(`## ${h}`);
    expect(body.match(/- \[ \]/g)).toHaveLength(2);
    expect(body).toContain("src/monitor/slo-detectors.ts");
    expect(body).not.toContain("src/monitor/detectors.ts");
    expect(body).toContain("same model and effort");
    expect(hashIn(body)).toBe(markerHash(fp));
  });

  it("has its own text for develop-red, and names the step only for a built-in flow", () => {
    const build = (flows: string[] | undefined) => buildStory(
      finding({ detector: "develop-red", fingerprint: "develop-red|x", evidence: { counts: { failures_in_a_row: 2, stories: 2 }, steps: ["test_develop"], flows } }),
      { lines: [], builtinSteps: { "issue-gitflow": ["test_develop"] } },
    );
    const { title, body } = build(["issue-gitflow"]);
    expect(title).toBe("The tests fail after merges into develop, story after story");
    expect(body.split("\n")).toContain("- Step: `test_develop`");
    expect(body).toContain("stories: 2");
    for (const h of HEADINGS) expect(body).toContain(`## ${h}`);
    expect(hashIn(body)).toBe(markerHash("develop-red|x"));
    for (const flows of [undefined, ["my-private-flow"]]) {
      const lines = build(flows).body.split("\n");
      expect(lines).toContain("- Step: a step");
      expect(lines).not.toContain("- Step: `test_develop`");
    }
  });

  it("has its own text for step-latency-p95", () => {
    const fp = "step-latency-p95|acme/app|issue-gitflow|run_tests";
    const { title, body } = buildStory(
      finding({ detector: "step-latency-p95", fingerprint: fp, about: "foundry", repo: "acme/app", evidence: { counts: { visits: 5, p95_minutes: 61, slowest_minutes: 120 }, steps: ["run_tests"], flows: ["issue-gitflow"] } }),
      { lines: [], builtinSteps: { "issue-gitflow": ["run_tests"] } },
    );
    expect(title).toBe("A step's working-time p95 is above the monitor's limit");
    for (const h of HEADINGS) expect(body).toContain(`## ${h}`);
    expect(body.match(/- \[ \]/g)).toHaveLength(2);
    expect(body).toContain("src/monitor/slo-detectors.ts");
    expect(body).toContain("p95 minutes: 61");
    expect(body).not.toContain("src/monitor/detectors.ts");
    expect(hashIn(body)).toBe(markerHash(fp));
  });

  it("keeps count keys with a short number and leaves out longer ones", () => {
    const { body } = buildStory(
      finding({ detector: "step-latency-p95", fingerprint: "step-latency-p95|a|b|c", evidence: { counts: { p95_minutes: 3, k1234_x: 9, runs: 2 } } }),
      { lines: [] },
    );
    expect(body).toContain("p95 minutes: 3");
    expect(body).toContain("runs: 2");
    expect(body).not.toContain("k1234");
  });

  it("has its own text for test-leftovers, and names the step only for a built-in flow", () => {
    const build = (flows: string[] | undefined) => buildStory(
      finding({ detector: "test-leftovers", fingerprint: "test-leftovers|acme/app", about: "project", repo: "acme/app", evidence: { counts: { runs_in_a_row: 6, processes: 49 }, steps: ["run_tests"], flows, repos: ["acme/app"] } }),
      { lines: [], builtinSteps: { "issue-gitflow": ["run_tests"] } },
    );
    const { title, body } = build(["issue-gitflow"]);
    expect(title).toBe("The tests of a watched repository leave processes running");
    expect(title).not.toBe("The monitor found a problem of the Foundry");
    for (const h of HEADINGS) expect(body).toContain(`## ${h}`);
    expect(body.match(/- \[ \]/g)).toHaveLength(2);
    expect(hashIn(body)).toBe(markerHash("test-leftovers|acme/app"));
    expect(body).toContain("tools/test-slot");
    expect(body).toContain("src/monitor/work-detectors.ts");
    expect(body).toContain("runs in a row: 6");
    expect(body).not.toContain("src/monitor/detectors.ts");
    expect(body).not.toContain("acme/app");
    expect(body).not.toContain("a person checks this");
    expect(body.split("\n")).toContain("- Flow: issue-gitflow");
    expect(body.split("\n")).toContain("- Step: `run_tests`");
    for (const flows of [undefined, ["my-private-flow"]]) {
      const b = build(flows).body;
      expect(b.split("\n")).toContain("- Step: a step");
      expect(b).not.toContain("my-private-flow");
    }
  });

  it("leaves out values that are not what they should be", () => {
    const f = finding({
      detector: TOKEN,
      evidence: { flows: [TOKEN], steps: [TOKEN], counts: { [TOKEN]: 3, runs: "many" as unknown as number, bad_time: Number.NaN, ok: 5 }, times: ["not a time", TOKEN] },
      firstSeen: "yesterday",
    });
    const { title, body } = buildStory(f, { lines: [], builtinSteps: steps });
    expect(title + body).not.toContain("ghp_");
    expect(body).not.toContain("many");
    expect(body).not.toContain("yesterday");
    expect(body).toContain("ok: 5");
  });

  it("says when the lines are left out, and when the problem came back", () => {
    expect(buildStory(finding(), { lines: undefined, builtinSteps: steps }).body).toContain("left out");
    const back = buildStory(finding(), { lines: [], previous: 12, builtinSteps: steps }).body;
    expect(back).toContain("Came back after the fix");
    expect(back).toContain("#12");
  });

  it("uses the generic template for an unknown detector and cannot be broken out of a fence", () => {
    const { title, body } = buildStory(finding({ detector: "something-new" }), { lines: ["a ``` b", "c ````` d"], builtinSteps: steps });
    expect(title).toBe("The monitor found a problem of the Foundry");
    const fence = body.split("\n").filter((l) => l.startsWith("````"));
    expect(fence).toHaveLength(2);
    expect(body).not.toMatch(/`{5}/);
    expect(body).not.toMatch(/(^|[^`])`{3}(?!`)/);
  });

  it("writes the seen-again comment, which counts as the Foundry's own", () => {
    const f = finding({ report: { repo: "a/b", issue: 5, url: "u", at: "2026-10-01T12:00:00.000Z", seen: 7 } });
    const c = seenAgainComment(f);
    expect(c).toContain("Seen again: 7 times since 2026-10-01");
    expect(isBot({ body: c })).toBe(true);
  });

  it("writes the fixed comment with its own marker, and knows it only when the marker is the last line", () => {
    const c = fixedComment();
    expect(c).toBe(`Not seen since the fix.\n\n${FIXED_MARKER}`);
    expect(FIXED_MARKER).toBe("<!-- claude-factory monitor-fixed -->");
    expect(isBot({ body: c })).toBe(true);
    expect(isFixedComment({ body: c })).toBe(true);
    expect(isFixedComment({ body: `${c}\n\n` })).toBe(true);
    expect(isFixedComment({ body: `> ${FIXED_MARKER}\nthanks` })).toBe(false);
    expect(isFixedComment({ body: seenAgainComment(finding({})) })).toBe(false);
  });

  it("has its own story when the tests of a commit failed three times", () => {
    const sha = "a1b2c3d".padEnd(40, "0");
    const f = finding({
      detector: "self-update", fingerprint: `self-update|test|${sha}`,
      evidence: { counts: { failed_tries: 3 }, steps: ["test"], commit: sha, tests: ["a.test.ts > adds", "b.test.ts > subtracts", "c.test.ts > mul"] },
    });
    const { title, body } = buildStory(f, { lines: [], tests: ["a.test.ts > adds", "b.`test` > x"], builtinSteps: steps });
    expect(title).toBe("The tests of main fail, so the Foundry does not update itself");
    for (const h of HEADINGS) expect(body).toContain(`## ${h}`);
    expect(body).toContain("Commit: `a1b2c3d`");
    expect(body).not.toContain(sha);
    expect(body).toContain("Failing tests:");
    expect(body).toContain("a.test.ts > adds");
    expect(body).toContain("b.'test' > x");
    expect(body).toContain("1 more name is left out.");
    expect(body).toContain("npm test");
    expect(hashIn(body)).toBe(markerHash(`self-update|test|${sha}`));
    expect(buildStory(f, { lines: [], tests: undefined, builtinSteps: steps }).body).toContain("The names of the failing tests are left out");
    const old = buildStory(finding({ detector: "self-update", fingerprint: "self-update|test" }), { lines: [], builtinSteps: steps });
    expect(old.title).toBe("A self-update of the Foundry fails");
  });

  it("proves the cleaning: a private repository, an e-mail address, a path with a user name and a token do not get into a story", async () => {
    const names: Names = { target: "melo/foundry", users: ["Jane Doe"], emails: ["jane@acme.example"], repos: ["acme/secret-app"], watchers: [], complete: true };
    const raw = [`cannot push to acme/secret-app: jane@acme.example denied`, `cannot read /Users/jane/work/file with ${TOKEN}`];
    const cleaned = await cleanLines(raw, names, { redactor: () => makeRedactor([]) });
    const { title, body } = buildStory(finding({ evidence: { lines: raw } }), { lines: cleaned?.lines, linesLeftOut: cleaned?.leftOut, builtinSteps: steps });
    for (const bad of ["secret-app", "acme", "jane", "/Users", "ghp_", TOKEN]) expect(title + body).not.toContain(bad);
    expect(body).toContain("cannot");
  });

  it("shows the kept lines and says how many were left out", () => {
    const f = finding({ evidence: { lines: ["exit code 1"] } });
    const one = buildStory(f, { lines: ["exit code 1", "expected 2 to be 3"], linesLeftOut: 1, builtinSteps: steps }).body;
    expect(one).toContain("expected 2 to be 3");
    expect(one).toContain(moreLinesLeftOut(1));
    expect(moreLinesLeftOut(1)).toBe("1 more log line is left out: it could not be cleaned with certainty.");
    expect(buildStory(f, { lines: ["exit code 1"], linesLeftOut: 2, builtinSteps: steps }).body).toContain("2 more log lines are left out: they could not be cleaned with certainty.");
    const none = buildStory(f, { lines: [], linesLeftOut: 1, builtinSteps: steps }).body;
    expect(none).toContain(LINES_LEFT_OUT);
    expect(none).not.toContain("more log line");
    const quiet = buildStory(f, { lines: [], builtinSteps: steps }).body;
    expect(quiet).not.toContain(LINES_LEFT_OUT);
    expect(quiet).not.toContain("more log line");
    expect(buildStory(f, { lines: undefined, builtinSteps: steps }).body).toContain(LINES_LEFT_OUT);
  });

  it("cleanLines and buildStory keep the error line of a failed step and drop only what is unsafe (scan stubbed; the full chain is in monitor-story-chain.test.ts)",async () => {
    const names: Names = { target: "melo/foundry", users: [], emails: [], repos: ["acme/secret-app"], watchers: [], complete: true };
    const raw = ["exit code 1", "AssertionError: expected 2 to be 3", "failed C:\\Users2\\x\\y", "cannot push to acme/secret-app"];
    const cleaned = await cleanLines(raw, names, { redactor: () => makeRedactor([]), scan: async (t) => t });
    const { body } = buildStory(finding({ evidence: { lines: raw } }), { lines: cleaned?.lines, linesLeftOut: cleaned?.leftOut, builtinSteps: steps });
    expect(body).toContain("expected 2 to be 3");
    expect(body).toContain(moreLinesLeftOut(1));
    for (const bad of ["secret-app", "acme", "Users2"]) expect(body).not.toContain(bad);
  });
});

describe("the story of same-step-failing", () => {
  const sf = (stepsEv: unknown, lines?: string[]) => {
    const fp = "same-step-failing|acme/app|issue-gitflow|x";
    const b = { "issue-gitflow": ["baseline_tests", "build"] };
    const out = buildStory(finding({ detector: "same-step-failing", fingerprint: fp, evidence: { counts: { issues: 3 }, steps: stepsEv as string[], flows: ["issue-gitflow"] } }), { lines: lines ?? [], builtinSteps: b });
    return { ...out, fp };
  };

  it("has its own text, and a variant for the tests before any change", () => {
    const base = sf(["baseline_tests"]);
    expect(base.title).toBe("The tests fail before any change, story after story");
    expect(base.body).toContain("tools/baseline-tests");
    expect(base.body).toContain("- Step: `baseline_tests`");
    expect(sf(["baseline_main"]).title).toBe(base.title);
    const other = sf(["build"]);
    expect(other.title).toBe("The same step fails the runs of several stories");
    for (const r of [base, other]) {
      for (const h of HEADINGS) expect(r.body).toContain(`## ${h}`);
      expect(r.body.match(/- \[ \]/g)).toHaveLength(2);
      expect(hashIn(r.body)).toBe(markerHash(r.fp));
      expect(r.body).not.toContain(r.fp);
    }
  });

  it("uses the general text when the steps are missing or not a list", () => {
    expect(sf(undefined).title).toBe("The same step fails the runs of several stories");
    expect(sf("baseline_tests").title).toBe("The same step fails the runs of several stories");
  });

  it("keeps the reason of the verdict after the cleaning and redacts a private name", async () => {
    const names: Names = { target: "melo/foundry", users: [], emails: [], repos: ["acme/secret-app"], watchers: [], complete: true };
    const raw = ["BASELINE: stopped — the failing tests could not be named", "cannot push to acme/secret-app"];
    const lines = (await cleanLines(raw, names, { redactor: () => makeRedactor([]) }))?.lines;
    const { body } = sf(["baseline_tests"], lines);
    expect(body).toContain("could not be named");
    expect(body).not.toContain("secret-app");
  });
});

describe("buildStory of an error-budget-low finding", () => {
  const budget = (fingerprint: string, detector = "error-budget-low") => finding({
    detector, fingerprint, about: "foundry", repo: "acme/app",
    evidence: { counts: { bad: 1, allowed: 1, used_percent: 100 }, times: ["2026-12-14T23:05:00.000Z"], repos: ["acme/app"], lines: ["x"] },
  });
  const body = (fingerprint: string, detector?: string) => buildStory(budget(fingerprint, detector), { lines: undefined, builtinSteps: steps }).body;
  const section = (text: string, heading: string) => text.split(`## ${heading}\n\n`)[1]!.split("\n\n## ")[0]!;
  const usualWhere = [
    "- Look at `src/reliability/targets.ts` (how the targets and their budgets are counted).",
    "- Look at the code behind the bad events of the target named in the evidence.",
  ];
  const names: Record<(typeof TARGET_IDS)[number], string[]> = {
    stories_unaided: ["`storyEvents` in `src/reliability/targets.ts`"],
    release_installed: ["`releaseEvents`", "`src/reliability/record.ts`"],
    branches_green: ["`redIntervals`", "`src/monitor/incidents.ts`"],
    fault_found: ["`faultEvents`", "`detectableTime`"],
    health_up: ["`upMinutes`"],
  };

  it.each(TARGET_IDS)("names the target %s first in the evidence, and where to look", (id) => {
    const text = body(`error-budget-low|acme/app|${id}`);
    const label = TARGET_DEFINITIONS.find((d) => d.id === id)!.label;
    expect(section(text, "Evidence").split("\n").slice(0, 2)).toEqual([`- Target: ${label} (\`${id}\`)`, "- bad: 1"]);
    const where = section(text, "Where to look in the code").split("\n");
    expect(where).toHaveLength(3);
    for (const name of names[id]) expect(where[0]).toContain(name);
    expect(where.slice(1)).toEqual(usualWhere);
    expect(text).toContain(LINES_LEFT_OUT);
    expect(text).not.toContain("acme/app");
  });

  it.each(["error-budget-low|acme/app|made_up", "error-budget-low|acme/app|stories_unaided_x", "error-budget-low|acme/app|STORIES_UNAIDED", "error-budget-low|x", "error-budget-low"])(
    "names no target for %s",
    (fingerprint) => {
      const text = body(fingerprint);
      expect(text).not.toContain("Target:");
      expect(section(text, "Where to look in the code").split("\n")).toEqual(usualWhere);
      for (const bad of ["acme/app", "made_up"]) expect(text).not.toContain(bad);
    },
  );

  it("gives an error-budget-burn finding its own title and the Target line", () => {
    const story = buildStory(budget("error-budget-burn|acme/app|branches_green", "error-budget-burn"), { lines: undefined, builtinSteps: steps });
    const text = story.body;
    expect(story.title).toBe("A reliability target uses its error budget fast");
    expect(section(text, "Evidence").split("\n")[0]).toBe("- Target: develop and main not red (`branches_green`)");
    expect(section(text, "Where to look in the code")).toContain("`redIntervals`");
    expect(text).toContain("Each reliability target uses its error budget slowly, with room to spare.");
    expect(budgetTargetOf({ detector: "error-budget-burn", fingerprint: "error-budget-burn|r|health_up" })?.id).toBe("health_up");
    expect(budgetTargetOf({ detector: "error-budget-burn", fingerprint: "error-budget-burn|r|made_up" })).toBeUndefined();
  });

  it("names no target for another detector", () => {
    expect(body("restart-loop|a|fault_found", "restart-loop")).not.toContain("Target:");
    expect(budgetTargetOf({ detector: "restart-loop", fingerprint: "restart-loop|a|fault_found" })).toBeUndefined();
    expect(budgetTargetOf({ detector: "error-budget-low", fingerprint: "error-budget-low|r|health_up" })?.id).toBe("health_up");
  });

  it("names the target in a buildable story too", () => {
    const buildable = {
      title: "A fault is found later than the limit", cause: "The first evidence is old.", facts: [], where: ["src/monitor/findings.ts"],
      outOfScope: [], reproduce: ["Run the monitor."], criteria: ["The fault is found in time."], verify: "npm test -- tests/a.test.ts", unknowns: [],
    };
    const text = buildStory(budget("error-budget-low|acme/app|fault_found"), { lines: undefined, builtinSteps: steps, buildable }).body;
    expect(text).toContain("Target: Fault found in time (`fault_found`)");
    expect(text).toContain("`detectableTime`");
    expect(text).not.toContain("acme/app");
  });
});

describe("buildStory of a test-suite-slow finding", () => {
  const slow = (slowest: { file: string; seconds: number }[]) => finding({
    detector: "test-suite-slow", fingerprint: "test-suite-slow|foundry",
    evidence: { counts: { minutes: 62.6, median_minutes: 26.2, runs: 6 }, slowest },
  });

  it("says when no file times were recorded", () => {
    const r = buildStory(slow([]), { builtinSteps: steps, lines: [] });
    expect(r.title).toBe("A full test run of the Foundry is much slower than usual");
    expect(r.body).toContain(NO_FILE_TIMES);
    for (const h of HEADINGS) expect(r.body).toContain(h);
  });

  it("shows the files when there are some", () => {
    const r = buildStory(slow([{ file: "tests/a.test.ts", seconds: 9 }]), { builtinSteps: steps, lines: [], slowest: ["tests/a.test.ts (9 s)"] });
    expect(r.body).toContain("Slowest test files:");
    expect(r.body).not.toContain(NO_FILE_TIMES);
  });

  it("does not say it for other detectors", () => {
    expect(buildStory(finding(), { builtinSteps: steps, lines: [] }).body).not.toContain(NO_FILE_TIMES);
  });
});

describe("the story of a memory growth", () => {
  it("shows the valid samples and leaves out anything else", () => {
    const memory = [
      { at: "2026-10-01T12:00:00.000Z", mb: 2100 }, { at: "2026-10-01T12:01:00.000Z", mb: 1.5 }, { at: "2026-10-01T12:02:00.000Z", mb: "x" as never },
      { at: "/Users/x", mb: 7 }, { at: "2026-10-01T12:03:00.000Z", mb: -1 }, null as never, { at: "2026-10-01T12:04:00.000Z", mb: 2200, host: "secret-host" } as never,
    ];
    const { title, body } = buildStory(finding({ detector: "memory-growth", fingerprint: "memory-growth", evidence: { memory } }), { lines: [], builtinSteps: steps });
    expect(title).toBe("The server's memory grows past its limit");
    expect(body).toContain("Memory samples (MB):\n\n````\n2026-10-01T12:00:00.000Z  2100 MB\n2026-10-01T12:04:00.000Z  2200 MB\n````");
    for (const bad of ["1.5 MB", "x MB", "/Users", "-1 MB", "secret-host", "12:02"]) expect(body).not.toContain(bad);
    expect(evidenceLines({ memory })).toEqual(["Memory (MB): 2026-10-01T12:00:00.000Z 2100, 2026-10-01T12:04:00.000Z 2200"]);
  });
});

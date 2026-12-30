import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { reviewMarker } from "../src/review/pull-request.js";
import { kindMarker } from "../src/review/acceptance.js";
import { foldAcceptanceRun, readAcceptance, reviewAcceptancePath, reviewDropEnv, rowsOf } from "../src/repos/review-acceptance.js";
import { fakeGithub, fakeThread, flowPath } from "./helpers/fake-github.js";

// test-budget: about 35 s alone on a busy machine: each case runs one to five real pr-review steps (a shell, node and one fake gh
// process per call, about 2-3 s a step); no timer is waited for, and the decisions are unit tests in review-acceptance.test.ts.
// The pr-review steps that count and drop comment kinds (#1737), each run alone against the fake GitHub.
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const VARS = { github_repo: "acme/app", pr: "7" };
const trusted = { body: reviewMarker("r-0", OTHER), commitId: OTHER, login: "foundry-owner", id: 11 };

let home: string;
let gh: ReturnType<typeof fakeGithub>;
beforeAll(() => {
  gh = fakeGithub();
});
afterAll(() => gh.restore());
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "review-acceptance-steps-"));
  for (const k of ["FAKE_GH_FAIL_API", "FAKE_GH_NO_USER", "FAKE_GH_LOGIN"]) delete process.env[k];
  gh.setPrReviews([trusted]);
  gh.setPrThreads([]);
  gh.setPrView({ number: 7, state: "OPEN", title: "Add a", body: "Body", baseRefName: "main", headRefOid: HEAD });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

let parsed: ReturnType<typeof parseFlow> | undefined;
const flow = () => (parsed ??= parseFlow(readFileSync(flowPath("pr-review"), "utf8"), flowPath("pr-review")));
const step = (id: string, o: { vars?: Record<string, string>; env?: Record<string, string> } = {}) =>
  runShellStepAlone({ flow: flow(), stepId: id, workspace: home, runDir: home, runId: "r-1", outputs: [], vars: { ...VARS, ...o.vars }, ...(o.env ? { env: o.env } : {}) });
const put = (name: string, v: unknown) => writeFileSync(join(home, name), JSON.stringify(v));
const read = (name: string) => JSON.parse(readFileSync(join(home, name), "utf8")) as Record<string, unknown>;
const finding = (id: string, category: string, line: number) => ({ id, category, severity: "high", title: `Finding ${id}`, detail: "d", refs: [`src/a.ts:${line}`] });
const marked = (kind: Parameters<typeof kindMarker>[0]) => `**high** t\n\nd\n\n${kindMarker(kind)}`;
const ours = (id: string, o: Record<string, unknown> = {}) => fakeThread(id, { reviewId: 11, body: marked("style"), ...o });

describe("read_pr counts what people did with the comments of the Foundry", () => {
  it("writes the decided outcomes of trusted, marked comments, and leaves out the rest", async () => {
    gh.setPrThreads([
      ours("T1", { up: ["alice"] }),
      ours("T2", { isResolved: true, resolvedBy: "alice", body: marked("tests") }),
      ours("T3", { body: "no marker", up: ["alice"] }),
      ours("T4", { down: ["bob"], author: "alice" }),
      ours("T5", { up: ["ci[bot]"] }),
      ours("T6", { reviewId: 99, up: ["alice"] }),
    ]);
    const r = await step("read_pr");
    expect(r.ok, r.stderr).toBe(true);
    const file = read("acceptance.json");
    expect(file).toMatchObject({ version: 1, pr: 7, head: HEAD, folded: false, posted: {} });
    // each outcome carries the time it was observed; the rest is compared
    expect(file.outcomes).toMatchObject([
      { thread: "T1", kind: "style", outcome: "accepted" },
      { thread: "T2", kind: "tests", outcome: "rejected" },
    ]);
  });
});

describe("read_pr: whose feedback counts", () => {
  it("ignores people without write access, and counts nobody when the lookup fails", async () => {
    gh.setPrThreads([ours("T1", { up: ["outsider"] }), ours("T2", { down: ["alice"] })]);
    process.env.FAKE_GH_READONLY = "outsider";
    try {
      expect((await step("read_pr")).ok).toBe(true);
      expect(read("acceptance.json").outcomes).toMatchObject([{ thread: "T2", kind: "style", outcome: "rejected" }]);
      process.env.FAKE_GH_PERMISSION = "fail";
      expect((await step("read_pr")).ok).toBe(true);
      expect(read("acceptance.json").outcomes).toEqual([]);
    } finally {
      delete process.env.FAKE_GH_READONLY;
      delete process.env.FAKE_GH_PERMISSION;
    }
  });
  it("counts feedback on a head that is reviewed already, without another push", async () => {
    gh.setPrReviews([{ body: reviewMarker("r-0", HEAD), commitId: HEAD, login: "foundry-owner", id: 11 }]);
    gh.setPrThreads([ours("T1", { up: ["alice"] })]);
    const r = await step("read_pr");
    expect(r.output).toContain("ALREADY_REVIEWED: yes");
    expect(read("acceptance.json")).toMatchObject({ head: HEAD, folded: false, outcomes: [{ thread: "T1", kind: "style", outcome: "accepted" }] });
  });
  it("a failed run that was folded is folded again after its resume: both resolutions and the posted counts reach the data file", async () => {
    rmSync(reviewAcceptancePath(), { force: true });
    const fold = () => foldAcceptanceRun({ flow: "pr-review", githubRepo: "acme/app", runDir: home });
    const rows = () => Object.fromEntries(rowsOf(readAcceptance("acme/app")).map((r) => [r.kind, r]));
    plantResolve();
    process.env.FAKE_GH_FAIL_API = "resolve-after-one";
    expect((await step("post_review")).exitCode).toBe(1);
    expect(fold()).toBe("folded");
    expect(rows().tests!.accepted).toBe(0);
    delete process.env.FAKE_GH_FAIL_API;
    expect((await step("post_review")).ok).toBe(true);
    expect(fold()).toBe("folded");
    expect(rows()).toMatchObject({ style: { accepted: 1 }, tests: { accepted: 1 }, correctness: { posted: 1 } });
    rmSync(reviewAcceptancePath(), { force: true });
  });
  function plantResolve() {
    const f = [finding("F1", "style", 3), finding("F2", "correctness", 4)];
    put("pr.json", { number: 7, head: HEAD, base: "main" });
    put("changed-lines.json", { "src/a.ts": [3, 4] });
    put("threads.json", { comments: [{ id: "C1", thread: "T1", path: "src/a.ts", line: 3, outdated: false, text: "t" }, { id: "C2", thread: "T2", path: "src/a.ts", line: 3, outdated: false, text: "t" }] });
    const claim = [{ comment: "C1", reason: "r" }, { comment: "C2", reason: "r" }];
    put("review.json", { findings: f, fixed: claim });
    put("verified.json", { confirmed: [{ finding: "F2", reason: "r" }], dropped: [], fixed: claim });
    gh.setPrThreads([ours("T1"), ours("T2", { body: marked("tests") })]);
  }
});

describe("post_review", () => {
  const ON = { review_status: "high" };
  function plant(findings: unknown[], confirmed: string[]) {
    put("pr.json", { number: 7, head: HEAD, base: "main" });
    put("review.json", { findings });
    put("verified.json", { confirmed: confirmed.map((f) => ({ finding: f, reason: "r" })), dropped: [] });
    put("changed-lines.json", { "src/a.ts": [3, 4] });
  }
  const both = [finding("F1", "style", 3), finding("F2", "correctness", 4)];

  it("leaves out a dropped kind, says so in the review, counts only what is posted, and records the posted kinds", async () => {
    plant(both, ["F1", "F2"]);
    const r = await step("post_review", { vars: ON, env: { FACTORY_REVIEW_DROP_KINDS: '["style"]' } });
    expect(r.ok, r.stderr).toBe(true);
    const posted = gh.postedReviews().at(-1)!;
    expect(posted.comments).toHaveLength(1);
    expect(posted.comments[0]!.body.endsWith(kindMarker("correctness"))).toBe(true);
    expect(posted.body).toContain("1 confirmed finding was not posted");
    expect(posted.body).toContain("(style)");
    expect(posted.body).toContain("pr-review counts critical=0 high=1 medium=0 low=0");
    expect(read("posted.json").kinds).toEqual({ correctness: 1 });
    expect(read("acceptance.json").posted).toEqual({ correctness: 1 });
  });
  it("never leaves out a protected kind, even when the list names it", async () => {
    plant(both, ["F1", "F2"]);
    const r = await step("post_review", { env: { FACTORY_REVIEW_DROP_KINDS: '["correctness","security"]' } });
    expect(r.ok, r.stderr).toBe(true);
    expect(gh.postedReviews().at(-1)!.comments).toHaveLength(2);
    expect(read("acceptance.json").posted).toEqual({ style: 1, correctness: 1 });
  });
  it("posts everything when the list is empty or not a list", async () => {
    plant(both, ["F1", "F2"]);
    expect((await step("post_review", { env: { FACTORY_REVIEW_DROP_KINDS: "nonsense" } })).ok).toBe(true);
    expect(gh.postedReviews().at(-1)!.comments).toHaveLength(2);
  });
  it("the whole chain: a finished run's file is folded, the runner's env names the kind, and the next review leaves it out", async () => {
    // an earlier run: 20 decided style comments, 2 accepted (10 %)
    const earlier = join(home, "earlier");
    mkdirSync(earlier);
    const outcomes = Array.from({ length: 20 }, (_, i) => ({ thread: `E${i}`, kind: "style", outcome: i < 2 ? "accepted" : "rejected" }));
    writeFileSync(join(earlier, "acceptance.json"), JSON.stringify({ version: 1, pr: 6, head: OTHER, startedAt: "2026-01-01T00:00:00.000Z", posted: { style: 20 }, outcomes, folded: false }));
    rmSync(reviewAcceptancePath(), { force: true });
    expect(foldAcceptanceRun({ flow: "pr-review", githubRepo: "acme/app", runDir: earlier })).toBe("folded");
    const drop = reviewDropEnv("acme/app");
    expect(drop).toBe('["style"]');
    plant(both, ["F1", "F2"]);
    const r = await step("post_review", { env: { FACTORY_REVIEW_DROP_KINDS: drop } });
    expect(r.ok, r.stderr).toBe(true);
    expect(gh.postedReviews().at(-1)!.comments.map((c) => c.body.slice(-40))).toEqual([kindMarker("correctness").slice(-40)]);
    rmSync(reviewAcceptancePath(), { force: true });
  });
  it("keeps the posted counts when the status fails, and finds them on GitHub when the receipt was never written", async () => {
    plant(both, ["F1", "F2"]);
    process.env.FAKE_GH_FAIL_API = "status";
    expect((await step("post_review", { vars: ON })).exitCode).toBe(1);
    expect(read("acceptance.json").posted).toEqual({ style: 1, correctness: 1 });
    // a stop right after GitHub took the review: no receipt, only the review and its comments
    delete process.env.FAKE_GH_FAIL_API;
    rmSync(join(home, "posted.json"));
    rmSync(join(home, "acceptance.json"));
    gh.setPrReviews([{ body: reviewMarker("r-1", HEAD), commitId: HEAD, login: "foundry-owner", id: 12 }, trusted]);
    gh.setPrThreads([ours("N1", { reviewId: 12 }), ours("N2", { reviewId: 12, body: marked("correctness") }), ours("E1"), ours("P1", { reviewId: 12, author: "alice" })]);
    expect((await step("post_review")).output).toContain("has a review of the Foundry already");
    expect(read("acceptance.json").posted).toEqual({ style: 1, correctness: 1 });
  });
  it("finds the posted kinds on GitHub also when gh has no login (a GitHub App token)", async () => {
    put("pr.json", { number: 7, head: HEAD, base: "main" });
    gh.setPrReviews([{ body: reviewMarker("r-1", HEAD), commitId: HEAD, login: "foundry-owner", id: 12 }, trusted]);
    gh.setPrThreads([ours("N1", { reviewId: 12 }), ours("N2", { reviewId: 12, body: marked("correctness") }), ours("E1"), ours("P1", { reviewId: 12, author: "alice" })]);
    process.env.FAKE_GH_NO_USER = "1";
    const r = await step("post_review");
    expect(r.output).toContain("has a review of the Foundry already");
    expect(read("posted.json")).toMatchObject({ head: HEAD, found: true, kinds: { style: 1, correctness: 1 } });
    expect(read("acceptance.json").posted).toEqual({ style: 1, correctness: 1 });
  });
  it("keeps a receipt whose kinds could not be read, and reads them again at the next run that finds it", async () => {
    put("pr.json", { number: 7, head: HEAD, base: "main" });
    gh.setPrReviews([{ body: reviewMarker("r-1", HEAD), commitId: HEAD, login: "foundry-owner", id: 12 }, trusted]);
    gh.setPrThreads([ours("N1", { reviewId: 12 }), ours("N2", { reviewId: 12, body: marked("correctness") })]);
    process.env.FAKE_GH_FAIL_API = "threads";
    expect((await step("post_review")).output).toContain("has a review of the Foundry already");
    const first = read("posted.json");
    expect(first).toMatchObject({ head: HEAD, found: true });
    expect(first.kinds).toBeUndefined();
    expect(read("acceptance.json").posted).toEqual({});
    delete process.env.FAKE_GH_FAIL_API;
    expect((await step("post_review")).output).toContain("Already posted for commit");
    expect(read("posted.json")).toMatchObject({ head: HEAD, found: true, kinds: { style: 1, correctness: 1 } });
    expect(read("acceptance.json").posted).toEqual({ style: 1, correctness: 1 });
  });
  it("rebuilds acceptance.json on a rerun, when the receipt stops the post", async () => {
    plant(both, ["F1", "F2"]);
    expect((await step("post_review")).ok).toBe(true);
    rmSync(join(home, "acceptance.json"), { force: true });
    expect((await step("post_review")).ok).toBe(true);
    expect(read("acceptance.json")).toMatchObject({ head: HEAD, posted: { style: 1, correctness: 1 }, outcomes: [] });
  });
  it("keeps the accepted outcome of each resolved comment at once, also when a later resolution fails", async () => {
    plant(both, ["F2"]);
    put("threads.json", { comments: [{ id: "C1", thread: "T1", path: "src/a.ts", line: 3, outdated: false, text: "t" }, { id: "C2", thread: "T2", path: "src/a.ts", line: 3, outdated: false, text: "t" }] });
    const claim = [{ comment: "C1", reason: "r" }, { comment: "C2", reason: "r" }];
    put("review.json", { findings: both, fixed: claim });
    put("verified.json", { confirmed: [{ finding: "F2", reason: "r" }], dropped: [], fixed: claim });
    gh.setPrThreads([ours("T1"), ours("T2", { body: marked("tests") })]);
    process.env.FAKE_GH_FAIL_API = "resolve-after-one";
    const failed = await step("post_review");
    expect(failed.exitCode).toBe(1);
    expect(read("resolved.json")).toMatchObject({ threads: ["T1"], outcomes: [{ thread: "T1", kind: "style", outcome: "accepted" }] });
    expect(read("acceptance.json").outcomes).toMatchObject([{ thread: "T1", kind: "style", outcome: "accepted" }]);
    delete process.env.FAKE_GH_FAIL_API;
    expect((await step("post_review")).ok).toBe(true);
    expect(read("acceptance.json").outcomes).toMatchObject([
      { thread: "T1", kind: "style", outcome: "accepted" },
      { thread: "T2", kind: "tests", outcome: "accepted" },
    ]);
  });
});

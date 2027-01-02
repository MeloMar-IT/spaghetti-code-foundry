import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { actingLogin, claimsOf, closeComment, closeText, foundryKind, gateDecision, hasReference, isBotLogin, normal, planStatus, snapshotOf, verdictOf } from "../tools/already-fixed.mjs";
import { mergeDependsOn, removeFromDependsOn } from "../src/queue/deps.js";
import { flowPath } from "./helpers/fake-github.js";

// test-budget: about 16 s alone: every step case starts a few node processes (the stub story tool), and the last block runs the real tools/story and store.
// The "already fixed" check of issue-gitflow (#1974). Pure decisions are unit tests; each shell step runs alone with the harness and a stub story tool
// (about 0.2 s a case); the strict comment writer and one gate-to-close chain run the real tools/story and store against a stateful fake gh.
const MARK = "<!-- claude-factory run=r0 reliability-followup-story -->";
const BODY = `Fix the thing.\n\n${MARK}`;
const STATUS_MARK = "<!-- claude-factory status -->";
const PLAN = "It is done already.\nALREADY_FIXED: src/a.ts:3 — the check exists\nPLAN_STATUS: NOT_CODE";
const REVIEW = "Read src/a.ts.\nPROOF: src/a.ts:3 — the check is there\nFIXED_VERDICT: CONFIRMED";
const FIRST = "🤖 first line";
const RUN = "r-1";
const CLOSE_MARK = `<!-- claude-factory run=${RUN} already-fixed -->`;
const CLAIMS = ["src/a.ts:3 — the check exists"];
const OWN_CLOSE = closeComment({ first: FIRST, claims: CLAIMS, review: REVIEW, label: "", marker: CLOSE_MARK });
type C = { body: string; url: string; viewerDidAuthor: boolean };
const TITLE = "Add the feature";
const c = (body: string, mine = true, n = 1): C => ({ body, url: `https://example.invalid/o/r/issues/5#issuecomment-${n}`, viewerDidAuthor: mine });

describe("claims, references, markers", () => {
  it("claimsOf reads first-column lines only, with CRLF; the last PLAN_STATUS wins", () => {
    expect(claimsOf("ALREADY_FIXED: a.ts — x\r\n  ALREADY_FIXED: b.ts — y\nsee ALREADY_FIXED: c.ts\nALREADY_FIXED: d.ts — z\r\n")).toEqual(["a.ts — x", "d.ts — z"]);
    expect(planStatus("PLAN_STATUS: READY\nPLAN_STATUS: NOT_CODE\r\n")).toBe("NOT_CODE");
    expect(planStatus("  PLAN_STATUS: NOT_CODE")).toBeUndefined();
  });

  it("foundryKind looks past the Foundry's own dependency block", () => {
    const M2 = "<!-- claude-factory run=r0 reliability-followup=F3 -->";
    const M3 = "<!-- claude-factory monitor=0123456789abcdef -->";
    const B = "### Depends on\n<!-- claude-factory depends-on -->\n- #12\n_Added by the Spaghetti Code Foundry._\n<!-- claude-factory depends-on end -->";
    expect(foundryKind(`x\n${MARK}\n\n${B}`)).toBe("reliability-followup");
    expect(foundryKind(`x\n${M2}\n\n${B}`)).toBe("reliability-followup");
    expect(foundryKind(`x\n${M3}\n\n${B}`)).toBe("monitor");
    expect(foundryKind(`x\n${MARK}\n\n${B}`.replace(/\n/g, "\r\n"))).toBe("reliability-followup");
    const rich = B.replace("- #12\n_Added by the Spaghetti Code Foundry._", "- #12\n- #7\n- acme/lib#3\n_Added by the Spaghetti Code Foundry: waits for the API_");
    expect(foundryKind(`${MARK}\n\n${rich}`)).toBe("reliability-followup");
    expect(foundryKind(`${MARK}\n\n${B}\nmore`)).toBeUndefined();
    expect(foundryKind(`${MARK}\nlater text\n\n${B}`)).toBeUndefined();
    expect(foundryKind(`${MARK}\n\n### Depends on\n- #5`)).toBeUndefined();
    expect(foundryKind(`${MARK}\n\n${B.replace("- #12", "- #12 please")}`)).toBeUndefined();
    expect(foundryKind(`${MARK}\n\n${B.replace("- #12", "- #12\nDo X too.")}`)).toBeUndefined();
    expect(foundryKind(`${MARK}\n\n${B.replace("### Depends on\n", "")}`)).toBeUndefined();
    expect(foundryKind(`${MARK}\n\n${B.replace("\n<!-- claude-factory depends-on end -->", "")}`)).toBeUndefined();
    expect(foundryKind(`${MARK}\n\n${B.replace("- #12\n", "")}`)).toBeUndefined();
    expect(foundryKind(`${MARK}\n\n${B.replace("Foundry.", "Foundry: a <b>")}`)).toBeUndefined();
    expect(foundryKind(B)).toBeUndefined();
    expect(foundryKind(`${MARK}\n\n${B}\n${B}`)).toBeUndefined();
    expect(foundryKind(`${MARK}\n${"- #1\n".repeat(50_000)}<!-- claude-factory depends-on end -->`)).toBeUndefined();
  });

  it("foundryKind knows the bodies mergeDependsOn writes", () => {
    for (const m of [MARK, "<!-- claude-factory run=r0 reliability-followup=F3 -->", "<!-- claude-factory monitor=0123456789abcdef -->"]) {
      for (const eol of ["\n", "\r\n"]) {
        const base = `Fix it.${eol}${eol}${m}`;
        const want = m.includes("monitor") ? "monitor" : "reliability-followup";
        const withReason = mergeDependsOn(base, [12, 5], "waits for #3 <x>", [{ repo: "acme/lib", issue: 3 }]);
        expect(foundryKind(withReason)).toBe(want);
        expect(foundryKind(mergeDependsOn(base, [12], ""))).toBe(want);
        const partly = removeFromDependsOn(withReason, [5], []);
        expect(foundryKind(partly)).toBe(want);
        // Removing everything leaves a bare header: not recognised.
        const none = removeFromDependsOn(withReason, [5, 12], [{ repo: "acme/lib", issue: 3 }]);
        expect(foundryKind(none)).toBeUndefined();
      }
    }
  });

  it("hasReference: a commit id, path:line, a backticked path and a file name count; prose and 6-hex words do not", () => {
    for (const ok of ["abc1234 — done", "0123456789abcdef0123456789abcdef01234567 x", "src/a.ts:12 — x", "see `tools/story` now", "README.md says so", "in (src/b.ts)."]) expect(hasReference(ok)).toBe(true);
    for (const no of ["it is fixed already", "facade — done", "abc123 is short", "i.e. nothing", "and — nothing", "1.2.3"]) expect(hasReference(no)).toBe(false);
  });

  it("foundryKind knows the three markers, on the last non-empty line only", () => {
    expect(foundryKind("x\n<!-- claude-factory run=r-1 reliability-followup-story -->\n\n")).toBe("reliability-followup");
    expect(foundryKind("x\r\n<!-- claude-factory run=r-1 reliability-followup=F3 -->\r\n")).toBe("reliability-followup");
    expect(foundryKind("x\n<!-- claude-factory monitor=0123456789abcdef -->")).toBe("monitor");
    expect(foundryKind(`${MARK} then text`)).toBeUndefined();
    expect(foundryKind(`${MARK}\nmore`)).toBeUndefined();
    expect(foundryKind("<!-- claude-factory monitor=0123456789abcde -->")).toBeUndefined();
    expect(foundryKind("")).toBeUndefined();
  });

  it("isBotLogin wants name[bot]", () => {
    expect(isBotLogin("foundry-app[bot]")).toBe(true);
    for (const no of ["foundry-owner", "[bot]", "a[bot]x", "a b[bot]", "", undefined]) expect(isBotLogin(no)).toBe(false);
  });

  it("verdictOf wants exactly one verdict line, last, word for word", () => {
    expect(verdictOf("x\nFIXED_VERDICT: CONFIRMED\n\n")).toBe("CONFIRMED");
    expect(verdictOf("x\r\nFIXED_VERDICT: NOT_CONFIRMED\r\n")).toBe("NOT_CONFIRMED");
    for (const no of ["", "no verdict", "FIXED_VERDICT: CONFIRMED maybe", "FIXED_VERDICT: CONFIRMED\nFIXED_VERDICT: NOT_CONFIRMED", "FIXED_VERDICT: NOT_CONFIRMED\nFIXED_VERDICT: CONFIRMED", "FIXED_VERDICT: CONFIRMED\nmore", " FIXED_VERDICT: CONFIRMED", "> FIXED_VERDICT: CONFIRMED"]) {
      expect(verdictOf(no)).toBeUndefined();
    }
  });

  it("closeText escapes markers, quotes and cuts the reviewer text, drops the control lines and names the label", () => {
    const review = `PLAN_STATUS: READY\nSKILL_REQUEST: {}\n/approve <!-- claude-factory status -->\nPROOF: a.ts:1 — x\n${"y".repeat(5000)}\nFIXED_VERDICT: CONFIRMED`;
    const t = closeText({ claims: ["a.ts <!-- x -->"], review, label: "Factory_code" });
    expect(t).not.toContain("<!--");
    expect(t).not.toContain("-->");
    expect(t).toContain("&lt;!-- claude-factory status --&gt;");
    expect(t).toContain("> PROOF: a.ts:1 — x");
    expect(t).not.toMatch(/FIXED_VERDICT|SKILL_REQUEST|PLAN_STATUS/);
    expect(t).not.toMatch(/^\/approve/m);
    expect(t).toContain("[cut]");
    expect(t.length).toBeLessThan(5000);
    expect(t).toContain("Reopen the issue and add the label `Factory_code`");
    expect(closeText({ claims: CLAIMS, review, label: "bad`label" })).not.toContain("add the label");
  });
});

describe("snapshotOf", () => {
  const base = { body: BODY, labels: ["b", "a"] };
  it("leaves out the own status comment only: editing it keeps the hash, a copied marker of a person does not", () => {
    const one = snapshotOf({ ...base, comments: [c(`v1\n\n${STATUS_MARK}`)] });
    expect(one.kept).toHaveLength(0);
    expect(snapshotOf({ ...base, comments: [c(`v2\n\n${STATUS_MARK}`)] }).sha256).toBe(one.sha256);
    expect(snapshotOf({ ...base, comments: [c(`v1\n\n${STATUS_MARK}`, false)] }).sha256).not.toBe(one.sha256);
    expect(snapshotOf({ ...base, comments: [{ ...c(`v1\n\n${STATUS_MARK}`), viewerDidAuthor: undefined as unknown as boolean }] }).kept).toHaveLength(1);
    expect(snapshotOf({ ...base, comments: [c(`${STATUS_MARK}\nquoted in the middle`)] }).kept).toHaveLength(1);
  });

  it("leaves out this run's own, unchanged closing comment only when asked", () => {
    const comments = [c(OWN_CLOSE)];
    const ask = { ...base, comments, ownClose: OWN_CLOSE, closeMarker: CLOSE_MARK };
    const plain = snapshotOf({ ...base, comments: [] }).sha256;
    expect(snapshotOf(ask).sha256).toBe(plain);
    expect(snapshotOf({ ...base, comments }).sha256).not.toBe(plain);
    expect(snapshotOf({ ...ask, comments: [c(`${OWN_CLOSE}\nedit`)] }).sha256).not.toBe(plain);
    expect(snapshotOf({ ...ask, comments: [c(OWN_CLOSE.replace("run=r-1", "run=r0"))] }).sha256).not.toBe(plain);
    expect(snapshotOf({ ...ask, comments: [c(OWN_CLOSE, false)] }).sha256).not.toBe(plain);
    expect(snapshotOf({ ...ask, comments: [{ ...c(OWN_CLOSE), viewerDidAuthor: undefined as unknown as boolean }] }).sha256).not.toBe(plain);
  });

  it("a title change changes the hash, so a requirement in the title is in the check", () => {
    const a = snapshotOf({ ...base, title: TITLE, comments: [] }).sha256;
    expect(snapshotOf({ ...base, title: "Add the feature and also X", comments: [] }).sha256).not.toBe(a);
    expect(snapshotOf({ ...base, title: TITLE, comments: [] }).text).toContain(TITLE);
  });

  it("does not depend on the order of the labels, and refuses a too large snapshot instead of cutting it", () => {
    expect(snapshotOf({ ...base, comments: [] }).sha256).toBe(snapshotOf({ body: BODY, labels: ["a", "b"], comments: [] }).sha256);
    expect(() => snapshotOf({ body: "x".repeat(60_001), labels: [], comments: [] })).toThrow(/too large/);
  });
});

describe("gateDecision", () => {
  const ok = { plan: PLAN, body: BODY, labels: [] as string[], comments: [] as C[], login: "foundry-app[bot]", mine: true, local: false, reviewLabel: "Factory_review_plan" };
  const why = (o: object) => gateDecision({ ...ok, ...o }).why;
  it("sends a Foundry story to the review", () => {
    const d = gateDecision(ok);
    expect(d.check).toBe(true);
    expect(d.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(d.claims).toEqual(CLAIMS);
  });
  it("a Foundry story with its dependency block goes to the review; a person's story never does", () => {
    const B = "### Depends on\n<!-- claude-factory depends-on -->\n- #12\n_Added by the Spaghetti Code Foundry._\n<!-- claude-factory depends-on end -->";
    const d = gateDecision({ ...ok, body: `${BODY}\n\n${B}` });
    expect(d.check).toBe(true);
    expect(d.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(d.sha256).not.toBe(gateDecision(ok).sha256);
    expect(why({ body: `${BODY}\n\n${B}`, mine: false })).toMatch(/did not write/);
    expect(why({ body: `${BODY}\n\n${B}`, login: "foundry-owner" })).toMatch(/GitHub App/);
    expect(why({ body: `${BODY}\nA person's line.\n\n${B}` })).toMatch(/marker/);
  });
  it("asks in every other case", () => {
    expect(why({ plan: "PLAN_STATUS: READY" })).toMatch(/not NOT_CODE/);
    expect(why({ plan: "PLAN_STATUS: NOT_CODE" })).toMatch(/no ALREADY_FIXED/);
    expect(why({ plan: "ALREADY_FIXED: it is fine\nPLAN_STATUS: NOT_CODE" })).toMatch(/names a commit or a file/);
    expect(why({ local: true })).toMatch(/local/);
    expect(why({ body: "Fix.\n" })).toMatch(/marker/);
    expect(why({ body: `${MARK}\nlater text` })).toMatch(/marker/);
    expect(why({ login: "foundry-owner" })).toMatch(/GitHub App/);
    expect(why({ mine: false })).toMatch(/did not write/);
    expect(why({ labels: ["Factory_review_plan"] })).toMatch(/review-plan label/);
    expect(why({ body: `${"x".repeat(60_000)}\n${MARK}` })).toMatch(/too large to check/);
  });
});

describe("actingLogin", () => {
  it("asks for the login, and for an App takes the author of our newest comment", () => {
    expect(actingLogin((a: string[]) => (a[0] === "login" ? "me\n" : "no"))).toBe("me");
    const calls: string[][] = [];
    const call = (a: string[]) => {
      calls.push(a);
      if (a[0] === "login") throw new Error("gh api user: refused");
      if (a[0] === "comments-labels") return JSON.stringify({ comments: [c("a", true, 4), c("b", false, 5), c("c", true, 6)] });
      return "app[bot]\n";
    };
    expect(actingLogin(call)).toBe("app[bot]");
    expect(calls.at(-1)).toEqual(["comment-author", "6"]);
    expect(() => actingLogin((a: string[]) => { if (a[0] === "login") throw new Error("x"); return JSON.stringify({ comments: [] }); })).toThrow(/not known/);
  });
});

// ---- the steps alone, with a stub story tool ----
let toolsRoot: string;
let tools: string;
let work: string;
let stateFile: string;
const flow = () => parseFlow(readFileSync(flowPath("issue-gitflow"), "utf8"), flowPath("issue-gitflow"));
const STUB = `const fs = require("node:fs");
const st = JSON.parse(fs.readFileSync(process.env.STUB_STATE, "utf8"));
const [sub, ...rest] = process.argv.slice(2);
const log = (o) => fs.appendFileSync(process.env.STUB_STATE + ".calls", JSON.stringify(o) + "\\n");
if ((st.fail || []).includes(sub)) { console.error("story: " + sub + " failed"); process.exit(1); }
if (sub === "body") process.stdout.write(st.body + "\\n");
else if (sub === "title") process.stdout.write((st.title ?? "Add the feature") + "\\n");
else if (sub === "labels") process.stdout.write(st.labels.map((l) => l + "\\n").join(""));
else if (sub === "comments-labels") console.log(JSON.stringify({ comments: st.comments, labels: st.labels.map((name) => ({ name })) }));
else if (sub === "issue-mine") console.log(st.mine);
else if (sub === "login") { if (st.login) console.log(st.login); else process.exit(1); }
else if (sub === "comment") { log({ sub, args: rest, input: fs.readFileSync(0, "utf8") }); console.log("https://example.invalid/c/1"); }
else if (sub === "close") log({ sub, args: rest });
else process.exit(1);
`;
beforeAll(() => {
  toolsRoot = mkdtempSync(join(tmpdir(), "already-fixed-tools-"));
  tools = join(toolsRoot, "tools");
  mkdirSync(tools);
  for (const e of readdirSync(resolve("tools"))) if (e !== "story") symlinkSync(resolve("tools", e), join(tools, e));
  writeFileSync(join(tools, "story"), STUB);
});
afterAll(() => rmSync(toolsRoot, { recursive: true, force: true }));
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "already-fixed-"));
  stateFile = join(work, "state.json");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

type State = { title?: string; body?: string; labels?: string[]; comments?: C[]; mine?: string; login?: string; fail?: string[] };
const calls = () => (existsSync(`${stateFile}.calls`) ? readFileSync(`${stateFile}.calls`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { sub: string; args: string[]; input?: string }) : []);
async function step(stepId: string, outputs: Array<[string, string]>, state: State = {}, o: { repo?: string; toolsDir?: string; env?: Record<string, string> } = {}) {
  writeFileSync(stateFile, JSON.stringify({ body: BODY, labels: [], comments: [], mine: "true", login: "foundry-app[bot]", ...state }));
  const f = flow();
  const r = await runShellStepAlone({
    flow: f, stepId, workspace: work, runDir: work, runId: RUN, outputs,
    vars: { github_repo: o.repo ?? "acme/app", issue: "5" },
    env: { FACTORY_TOOLS: o.toolsDir ?? tools, STUB_STATE: stateFile, FACTORY_FIRST_INFO: FIRST, ...o.env },
  });
  const s = f.steps.find((x) => x.id === stepId)!;
  const goto = r.ok ? s.routes?.find((x) => new RegExp(x.if, "m").test(r.output))?.goto : undefined;
  return { ok: r.ok, output: r.output, goto: goto ?? (r.ok ? s.on_success : s.on_failure) };
}
const gate = (state?: State, plan = PLAN, o?: Parameters<typeof step>[3]) => step("already_fixed_gate", [["plan", plan]], state, o);
const closeOutputs = (gateOut: string, verdict = "FIXED: yes", review = REVIEW): Array<[string, string]> => [["plan", PLAN], ["already_fixed_gate", gateOut], ["already_fixed_review", review], ["already_fixed_verdict", verdict]];
const close = (gateOut: string, state?: State, o?: Parameters<typeof step>[3]) => step("already_fixed_close", closeOutputs(gateOut), state, o);

describe("already_fixed_gate", () => {
  it("sends a Foundry story to the review with the snapshot", async () => {
    const r = await gate();
    expect(r.goto).toBe("already_fixed_review");
    const lines = r.output.split("\n");
    expect(lines[0]).toBe("FIXED: check");
    expect(lines[1]).toMatch(/^SNAPSHOT_SHA256: [0-9a-f]{64}$/);
    expect(r.output).toContain("- src/a.ts:3 — the check exists");
    expect(r.output).toContain("=== THE ISSUE ===");
    expect(r.output).toContain("Fix the thing.");
  });

  it.each([
    ["a story of a person (not written by the acting account)", { mine: "false" }, "did not write"],
    ["a login that is no GitHub App", { login: "foundry-owner" }, "GitHub App"],
    ["no marker", { body: "Fix the thing." }, "marker"],
    ["a marker that is not last", { body: `${MARK}\nmore` }, "marker"],
    ["the review-plan label", { labels: ["Factory_review_plan"] }, "review-plan label"],
    ["a failed lookup", { fail: ["issue-mine"] }, "could not check"],
    ["a failed login lookup without an own comment", { login: "", fail: [] }, "could not check"],
  ] as Array<[string, State, string]>)("asks: %s", async (_name, state, why) => {
    const r = await gate(state);
    expect(r.goto).toBe("send_back");
    expect(r.output).toContain(`FIXED: no (`);
    expect(r.output).toContain(why);
    expect(calls()).toEqual([]);
  });

  it("asks for a local project (nothing is read), a plan without a reference or without a claim", async () => {
    expect((await gate({}, PLAN, { repo: "local:demo" })).output).toContain("a local project");
    expect((await gate({}, "ALREADY_FIXED: it is fine\nPLAN_STATUS: NOT_CODE")).output).toContain("names a commit or a file");
    expect((await gate({}, "No claim.\nPLAN_STATUS: NOT_CODE")).output).toContain("no ALREADY_FIXED");
  });

  it("keeps all of an input over the default 20,000 output characters, and refuses one that is too large instead of cutting it", async () => {
    const big = await gate({ body: `${"x".repeat(25_000)}\n\n${MARK}` });
    expect(big.goto).toBe("already_fixed_review");
    expect(big.output.length).toBeGreaterThan(25_000);
    expect(big.output.split("\n")[0]).toBe("FIXED: check");
    expect(big.output).toContain("x".repeat(25_000));
    const huge = await gate({ body: `${"x".repeat(61_000)}\n\n${MARK}` });
    expect(huge.goto).toBe("send_back");
    expect(huge.output.trim()).toBe("FIXED: no (too large to check)");
  });
});

describe("already_fixed_verdict", () => {
  const verdict = (review: string) => step("already_fixed_verdict", [["plan", PLAN], ["already_fixed_gate", "FIXED: check"], ["already_fixed_review", review]]);
  it("goes on for one CONFIRMED line, and asks for anything else", async () => {
    expect((await verdict("PROOF: a\nFIXED_VERDICT: CONFIRMED")).goto).toBe("already_fixed_close");
    for (const no of ["", "FIXED_VERDICT: NOT_CONFIRMED", "FIXED_VERDICT: CONFIRMED\nFIXED_VERDICT: NOT_CONFIRMED", "FIXED_VERDICT: CONFIRMED maybe", "quote: FIXED_VERDICT: CONFIRMED\nFIXED_VERDICT: CONFIRMED", "no verdict"]) {
      const r = await verdict(no);
      expect(r.goto).toBe("send_back");
      expect(r.output).toMatch(/^FIXED: no/);
    }
  });
});

describe("already_fixed_close", () => {
  const gateFor = async (state: State = {}) => {
    const r = await gate(state);
    expect(r.goto).toBe("already_fixed_review");
    return r.output;
  };

  it("posts the proof, then closes as completed, when nothing changed", async () => {
    const g = await gateFor();
    const r = await close(g);
    expect(r.ok).toBe(true);
    expect(r.output.trim()).toBe("FIXED: closed #5");
    expect(r.goto).toBe("end");
    const made = calls();
    expect(made.map((x) => x.sub)).toEqual(["comment", "close"]);
    expect(made[0]!.args).toEqual(["--marker", CLOSE_MARK, "--exact"]);
    expect(normal(made[0]!.input!)).toBe(normal(OWN_CLOSE));
    expect(made[1]!.args).toEqual(["--reason", "completed"]);
    expect(made[0]!.input).toContain("PROOF: src/a.ts:3");
  });

  it("goes ahead on a retry when this run's closing comment is there unchanged", async () => {
    const g = await gateFor();
    const r = await close(g, { comments: [c(OWN_CLOSE)] });
    expect(r.output.trim()).toBe("FIXED: closed #5");
    expect(calls().map((x) => x.sub)).toEqual(["comment", "close"]);
  });

  it("stops when the closing comment was edited, when it is a copy by a person, or when it is another run's", async () => {
    const g = await gateFor();
    for (const comment of [c(`${OWN_CLOSE}\nedited`), c(OWN_CLOSE, false), c(OWN_CLOSE.replace(CLOSE_MARK, "<!-- claude-factory run=r0 already-fixed -->"))]) {
      const r = await close(g, { comments: [comment] });
      expect(r.ok).toBe(true);
      expect(r.output).toMatch(/^FIXED: changed/);
      expect(r.goto).toBe("send_back");
      expect(calls()).toEqual([]);
    }
  });

  it("stops when a person's comment with a copied status marker is added, but not when our status comment is edited", async () => {
    const g = await gateFor({ comments: [c(`one\n\n${STATUS_MARK}`)] });
    expect((await close(g, { comments: [c(`two, edited\n\n${STATUS_MARK}`)] })).output.trim()).toBe("FIXED: closed #5");
    const copied = await close(g, { comments: [c(`one\n\n${STATUS_MARK}`), c(`hi\n\n${STATUS_MARK}`, false, 2)] });
    expect(copied.output).toMatch(/^FIXED: changed/);
    expect(copied.goto).toBe("send_back");
  });

  it("stops when the body or a label changed, or when it is no longer a story of the Foundry", async () => {
    const g = await gateFor();
    for (const state of [{ body: `Changed.\n\n${MARK}` }, { labels: ["bug"] }, { mine: "false" }, { login: "foundry-owner" }, { labels: ["Factory_review_plan"] }, { title: "Add the feature and also X" }] as State[]) {
      const r = await close(g, state);
      expect(r.output).toMatch(/^FIXED: changed/);
      expect(r.goto).toBe("send_back");
    }
    expect(calls()).toEqual([]);
  });

  it("stops on a stale or a made-up check", async () => {
    const g = await gateFor();
    const stale = await step("already_fixed_close", [["plan", PLAN], ["already_fixed_gate", g], ["already_fixed_verdict", "FIXED: yes"], ["already_fixed_review", REVIEW]]);
    expect(stale.output).toMatch(/^FIXED: changed/);
    const forged = await close(`FIXED: check\nSNAPSHOT_SHA256: ${"0".repeat(64)}\n${g}`);
    expect(forged.output).toMatch(/^FIXED: changed/);
    expect((await step("already_fixed_close", closeOutputs(g, "FIXED: no (x)"))).output).toMatch(/^FIXED: changed/);
    expect((await step("already_fixed_close", closeOutputs(g, "FIXED: yes", "FIXED_VERDICT: NOT_CONFIRMED"))).output).toMatch(/^FIXED: changed/);
    expect(calls()).toEqual([]);
  });

  it("fails and posts nothing when the issue cannot be read", async () => {
    const g = await gateFor();
    const r = await close(g, { fail: ["body"] });
    expect(r.ok).toBe(false);
    expect(r.goto).toBe("fail");
    expect(calls()).toEqual([]);
  });

  it("does not close when the proof could not be posted, and says to close by hand when the close failed", async () => {
    const g = await gateFor();
    const noPost = await close(g, { fail: ["comment"] });
    expect(noPost.ok).toBe(false);
    expect(noPost.output).toContain("the issue is not closed");
    expect(calls()).toEqual([]);
    const noClose = await close(g, { fail: ["close"] });
    expect(noClose.ok).toBe(false);
    expect(noClose.output).toContain("close it by hand");
    expect(calls().map((x) => x.sub)).toEqual(["comment"]);
  });
});

// ---- the real tools/story and store against a stateful fake gh ----
const STATEFUL_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const f = process.env.GH_STATE;
const st = JSON.parse(fs.readFileSync(f, "utf8"));
const a = process.argv.slice(2);
const line = a.join(" ");
fs.appendFileSync(f + ".log", line + "\\n");
const save = () => fs.writeFileSync(f, JSON.stringify(st));
if (line.includes("PATCH")) { fs.appendFileSync(f + ".log", "PATCHED\\n"); process.exit(1); }
else if (line.startsWith("issue view") && line.includes("--json title")) process.stdout.write((st.title ?? "Add the feature") + "\\n");
else if (line.startsWith("issue view") && line.includes("--json comments,labels")) console.log(JSON.stringify({ comments: st.comments, labels: st.labels.map((name) => ({ name })) }));
else if (line.startsWith("issue view") && line.includes("--json labels")) process.stdout.write(st.labels.map((l) => l + "\\n").join(""));
else if (line.startsWith("issue view") && line.includes("--json body")) process.stdout.write(st.body + "\\n");
else if (line.startsWith("api graphql")) console.log("true");
else if (line.startsWith("api user")) console.log("foundry-app[bot]");
else if (line.startsWith("issue comment")) {
  const body = fs.readFileSync(0, "utf8");
  const url = "https://example.invalid/o/r/issues/5#issuecomment-" + (st.comments.length + 1);
  st.comments.push({ body, url, viewerDidAuthor: true, author: { login: "foundry-app[bot]" }, createdAt: "2026-01-01T00:00:00Z" });
  save();
  console.log(url);
} else if (line.startsWith("issue close")) { st.closed = line; save(); }
else process.exit(1);
`;
describe("the strict writer and the close, through the real tools", () => {
  let ghFile: string;
  const read = () => JSON.parse(readFileSync(stateFile, "utf8")) as { comments: C[]; body: string; labels: string[]; closed?: string };
  const write = (s: object) => writeFileSync(stateFile, JSON.stringify({ body: BODY, labels: [], comments: [], ...s }));
  const ghLog = () => (existsSync(`${stateFile}.log`) ? readFileSync(`${stateFile}.log`, "utf8") : "");
  const storyEnv = () => ({ PATH: process.env.PATH, FACTORY_GH_BIN: ghFile, GH_STATE: stateFile, FACTORY_VAR_GITHUB_REPO: "o/r", FACTORY_VAR_ISSUE: "5" }) as NodeJS.ProcessEnv;
  const writer = (text: string, marker = CLOSE_MARK, extra: string[] = ["--exact"]) =>
    spawnSync(process.execPath, [resolve("tools/story"), "comment", "--marker", marker, ...extra], { input: text, encoding: "utf8", env: storyEnv() });
  beforeEach(() => {
    if (!existsSync(resolve("dist/stories/store.js"))) throw new Error("dist/stories/store.js is missing — run `npm run build` first");
    ghFile = join(work, "gh");
    writeFileSync(ghFile, STATEFUL_GH);
    chmodSync(ghFile, 0o755);
  });

  it("posts once, then does nothing for the same text", () => {
    write({});
    expect(writer(OWN_CLOSE).status).toBe(0);
    expect(read().comments).toHaveLength(1);
    const again = writer(OWN_CLOSE);
    expect(again.status).toBe(0);
    expect(read().comments).toHaveLength(1);
    expect(ghLog()).not.toContain("PATCH");
  });

  it("never overwrites an edited comment: it fails, the edit stays, nothing is posted", () => {
    write({});
    writer(OWN_CLOSE);
    // an edit that keeps the marker as the last line: the writer finds the comment and sees that its text differs
    const edited = OWN_CLOSE.replace("closed this issue", "edited by a person");
    write({ comments: [{ ...read().comments[0]!, body: edited }] });
    const r = writer(OWN_CLOSE);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("was changed");
    expect(read().comments).toHaveLength(1);
    expect(read().comments[0]!.body).toBe(edited);
    expect(ghLog()).not.toMatch(/PATCH|issue comment.*\n.*issue comment/);
  });

  it("does not match a copy of the marker by a person or the comment of another run", () => {
    write({ comments: [c(OWN_CLOSE, false), c(OWN_CLOSE.replace(CLOSE_MARK, "<!-- claude-factory run=r0 already-fixed -->"), true, 2)] });
    expect(writer(OWN_CLOSE).status).toBe(0);
    const after = read().comments;
    expect(after).toHaveLength(3);
    expect(after[2]!.viewerDidAuthor).toBe(true);
    expect(normal(after[2]!.body)).toBe(normal(OWN_CLOSE));
  });

  it("needs --marker with --exact and a text that ends with the marker", () => {
    write({});
    expect(spawnSync(process.execPath, [resolve("tools/story"), "comment", "--exact"], { input: "x", encoding: "utf8", env: storyEnv() }).status).toBe(1);
    const r = writer("no marker at the end");
    expect(r.status).toBe(1);
    expect(read().comments).toHaveLength(0);
  });

  it("issue-mine prints true or false and fails when GitHub does not say", () => {
    const run = (e: Record<string, string>) => spawnSync(process.execPath, [resolve("tools/story"), "issue-mine"], { encoding: "utf8", env: { PATH: process.env.PATH, FACTORY_GH_BIN: resolve("tests/fixtures/fake-gh.sh"), FAKE_GH_LOG: join(work, "fake.log"), FACTORY_VAR_GITHUB_REPO: "o/r", FACTORY_VAR_ISSUE: "5", ...e } as NodeJS.ProcessEnv });
    expect(run({}).stdout).toBe("true\n");
    expect(run({ FAKE_GH_ISSUE_MINE: "false" }).stdout).toBe("false\n");
    expect(run({ FAKE_GH_ISSUE_MINE: "fail" }).status).toBe(1);
  });

  it("a title-only change after the check stops the close, through the real chain", async () => {
    write({});
    const g = await runGate();
    expect(g.split("\n")[0]).toBe("FIXED: check");
    write({ title: "Add the feature and also X" });
    const r = await runClose(g);
    expect(r.output).toMatch(/^FIXED: changed/);
    expect(r.goto).toBe("send_back");
    expect(read().comments).toHaveLength(0);
    expect(read().closed).toBeUndefined();
  });

  it("closes a Foundry story: the proof is posted, then the issue is closed", async () => {
    write({});
    const g2 = await runGate();
    expect(g2.split("\n")[0]).toBe("FIXED: check");
    const r = await runClose(g2);
    expect(r.output.trim()).toBe("FIXED: closed #5");
    expect(read().comments).toHaveLength(1);
    expect(normal(read().comments[0]!.body)).toBe(normal(OWN_CLOSE));
    expect(read().closed).toContain("--reason completed");
  });

  it("retry after an interrupted close: the same comment goes ahead without a new post; an edited one stops the close", async () => {
    write({});
    const g = await runGate();
    write({ comments: [c(OWN_CLOSE)] });
    const again = await runClose(g);
    expect(again.output.trim()).toBe("FIXED: closed #5");
    expect(read().comments).toHaveLength(1);
    expect(ghLog().match(/issue comment/g)).toBeNull();
    expect(read().closed).toContain("--reason completed");
    write({ comments: [c(`${OWN_CLOSE}\nedited`)] });
    const stopped = await runClose(g);
    expect(stopped.output).toMatch(/^FIXED: changed/);
    expect(stopped.goto).toBe("send_back");
    expect(read().closed).toBeUndefined();
    expect(read().comments[0]!.body).toBe(`${OWN_CLOSE}\nedited`);
    expect(ghLog()).not.toContain("PATCH");
  });

  // The steps run on the stateful file itself (not the stub's state), so these two helpers do not use `step`'s state writing.
  async function runStep(stepId: string, outputs: Array<[string, string]>) {
    const f = flow();
    const r = await runShellStepAlone({
      flow: f, stepId, workspace: work, runDir: work, runId: RUN, outputs, vars: { github_repo: "o/r", issue: "5" },
      env: { FACTORY_TOOLS: resolve("tools"), FACTORY_GH_BIN: ghFile, GH_STATE: stateFile, FACTORY_FIRST_INFO: FIRST },
    });
    const s = f.steps.find((x) => x.id === stepId)!;
    return { ok: r.ok, output: r.output, goto: r.ok ? (s.routes?.find((x) => new RegExp(x.if, "m").test(r.output))?.goto ?? s.on_success) : s.on_failure };
  }
  const runGate = async () => (await runStep("already_fixed_gate", [["plan", PLAN]])).output;
  const runClose = (g: string) => runStep("already_fixed_close", closeOutputs(g));
});

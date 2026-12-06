import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACTIONS } from "../src/help/contract.js";
import { OUTCOME_RESULTS } from "../src/help/outcome.js";
import { installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let m: any;
beforeAll(async () => {
  restore = installFakeDom();
  m = await import("../ui/ask-model.js" as string);
});
afterAll(() => restore());

const state = { id: "state-run-1", kind: "state", title: "Run r1", ref: "#/runs/r1" };
const reply = (over: any = {}) => ({ type: "status", summary: "s", explanation: "", certainty: "confirmed", evidence: [state], recommendations: [], links: [], drafts: [], actions: [], ...over });
const act = (over: any = {}) => ({ id: "resume-run", title: "Resume the run", impact: "The run goes on.", source: "state-run-1", about: { kind: "run", id: "r1" }, ...over });
const cards = (r: any) => m.cardsOf(r, "user");
const outcome = (over: any = {}) => ({ action: "resume-run", about: { kind: "run", id: "r1" }, result: "done", words: "The run goes on.", recovery: "Nothing to do.", at: "2026-10-12T10:00:00.000Z", ...over });

describe("reviewing a change: the model", () => {
  it("keeps the action titles and the result words equal to the server's", () => {
    expect(m.ACTION_TITLES).toEqual(Object.fromEntries(ACTIONS.map((a) => [a.id, a.title])));
    expect([...Object.keys(m.RESULT_WORDS)].sort()).toEqual([...OUTCOME_RESULTS].sort());
  });

  it("gives a bound action card a review button and the note", () => {
    const [c] = cards(reply({ actions: [act({ id: "cancel-run", title: "Cancel the run" })] }));
    expect(c).toMatchObject({ kind: "action", act: 0, note: m.ACT_NOTE });
    const both = cards(reply({ actions: [{ id: "x", title: "Bad", impact: "i" }, act()] }));
    expect(both[0].act).toBeUndefined();
    expect(both[0].note).toMatch(/does not do this/);
    expect(both[1].act).toBe(1);
  });

  it("gives no button without a run, and none in a limit reply", () => {
    expect(cards(reply({ actions: [act({ about: undefined })] }))[0].act).toBeUndefined();
    expect(cards(reply({ limit: { code: "x" }, actions: [act()] }))[0]?.act).toBeUndefined();
  });

  it("makes six rows of a preview, and six rows of nothing", () => {
    const rows = m.previewRows({ action: "cancel-run", title: "Cancel the run", about: { kind: "run", id: "r9" }, now: "N", changes: "C", impact: "I", impactLevel: "high", undo: "U", undoable: false, who: "W" });
    expect(rows.map((r: any) => r.label)).toEqual(["Action", "Now", "What changes", "Impact", "Undo", "Who may do this"]);
    expect(rows[0].text).toBe("Cancel the run (run r9)");
    expect(rows[3].text).toBe("High impact: I");
    expect(rows[4].text).toBe("Cannot be undone. U");
    for (const bad of [null, {}, 7, { now: 1, changes: {} }]) {
      const r = m.previewRows(bad);
      expect(r).toHaveLength(6);
      expect(r[0].text).toBe("The server did not say.");
      expect(r[1].text).toBe("The server did not say.");
    }
  });

  it("is dangerous only for high impact", () => {
    expect(m.previewDanger({ impactLevel: "high" })).toBe(true);
    for (const p of [{ impactLevel: "reversible" }, { impactLevel: "read-only" }, null, "x"]) expect(m.previewDanger(p)).toBe(false);
  });

  it("gives each result its word, and keeps text as it is", () => {
    for (const [result, [word, pill]] of Object.entries<any>(m.RESULT_WORDS)) expect(m.outcomeOf(outcome({ result })), result).toMatchObject({ word, pill });
    expect(m.outcomeOf(outcome({ result: "new" }))).toMatchObject({ word: "Partly done", pill: "sem-warning" });
    expect(m.outcomeOf(outcome({ words: "<b>x</b>" })).words).toBe("<b>x</b>");
    expect(m.outcomeOf({ result: "done" })).toBeNull();
    expect(m.outcomeOf("x")).toBeNull();
    expect(m.outcomeOf(outcome({ action: "q" })).title).toBe("A change");
  });

  it("merges stored and local outcomes once, in order, the newest 10", () => {
    const o1 = outcome();
    expect(m.outcomesFor({ outcomes: [o1] }, [{ ...o1 }])).toHaveLength(1);
    const early = outcome({ at: "2026-10-12T09:00:00.000Z", result: "queued" });
    expect(m.outcomesFor({ outcomes: [o1] }, [early]).map((o: any) => o.result)).toEqual(["queued", "done"]);
    const many = Array.from({ length: 12 }, (_, i) => outcome({ at: `2026-10-12T10:${String(i).padStart(2, "0")}:00.000Z` }));
    const kept = m.outcomesFor({ outcomes: many });
    expect(kept).toHaveLength(10);
    expect(kept[0].at).toBe(many[2].at);
    expect(m.outcomesFor({})).toEqual([]);
  });

  it("shows a filing in full, confirms it with File it and links the new story", async () => {
    const about = { kind: "repo", repo: "acme/app" };
    expect(m.aboutLabel(about)).toBe("repository acme/app");
    const filed = { repo: "acme/app", title: "A story", body: "line one\n<b>two</b> story" };
    const preview = { action: "file-story", about, filed };
    const rows = m.previewRows(preview);
    expect(rows.slice(6)).toEqual([{ label: "Repository", text: "acme/app" }, { label: "Title", text: "A story", pre: true }, { label: "Text", text: filed.body, pre: true }]);
    expect(m.reviewTextFor(preview).confirm).toBe("File it");
    expect(m.reviewTextFor({ action: "go-story" })).toBe(m.REVIEW_TEXT);

    const made = (repo: string) => m.outcomeOf(outcome({ action: "file-story", about: { kind: "story", repo, issue: 7 } }));
    expect(made("acme/app").link).toEqual({ href: "https://github.com/acme/app/issues/7", title: "Open acme/app#7 on GitHub" });
    for (const repo of ["local:my-app-0123abcd", "acme/..", "a/b/c", "evil.com:x/y"]) expect(made(repo).link, repo).toBeUndefined();
    expect(m.outcomeOf(outcome({ action: "go-story", about: { kind: "story", repo: "acme/app", issue: 7 } })).link).toBeUndefined();

    const view: any = await import("../ui/ask-view.js" as string);
    const find = (e: any): any => (e.tag === "a" ? e : (e.children ?? []).map(find).find(Boolean));
    const a = find(view.outcomeNodes([made("acme/app")]));
    expect(a.getAttribute("href")).toBe("https://github.com/acme/app/issues/7");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("explains the errors of an action", () => {
    expect(m.explainActionError({ preview: true, message: "This is a preview." })).toBe("This is a preview.");
    expect(m.explainActionError({ status: 403 })).toMatch(/may not do this now/);
    expect(m.explainActionError({ status: 404 })).toMatch(/run or this answer is not there/);
    expect(m.explainActionError({ status: 410 })).toBe("This conversation was deleted.");
    expect(m.explainActionError({ status: 409, message: "this confirmation does not work" })).toBe("This confirmation does not work.");
  });

  it("puts the outcomes in the layout of an answer", () => {
    const e = m.entryOf({ id: "a1", role: "assistant", status: "done", text: "", reply: reply() }, { outcomes: () => [outcome()] });
    expect(e.layout.outcomes).toHaveLength(1);
  });

  it("knows which preview waits for a text, and shows the text as the person typed it", () => {
    const preview = { action: "retry-hint", needsText: true, about: { kind: "story", repo: "acme/app", issue: 12 } };
    expect(m.textAsk({ preview })).toMatchObject({ title: "Write a hint", row: "Your hint", max: 60_000 });
    for (const no of [null, { token: "t", preview }, { preview: { ...preview, needsText: false } }, { preview: { ...preview, action: "go-story" } }, { preview: { ...preview, action: "toString" } }]) expect(m.textAsk(no)).toBeNull();
    const rows = m.previewRows({ ...preview, needsText: undefined, text: "Read the story first." });
    expect(rows).toHaveLength(7);
    expect(rows[6]).toEqual({ label: "Your hint", text: "Read the story first." });
  });

  it("asks for an answer and shows the exact comment with Run it", () => {
    const about = { kind: "story", repo: "acme/app", issue: 12 };
    const preview = { action: "answer-question", about, text: "Use B." };
    expect(m.textAsk({ preview: { ...preview, needsText: true } })).toMatchObject({ title: "Write your answer", row: "Your answer", confirm: "Show the comment", max: 60_000 });
    const body = "Use B.\n\n— Ann, via Spaghetti Code Foundry";
    expect(m.previewRows({ ...preview, posted: { repo: "acme/app", issue: 12, body } }).slice(-3)).toEqual([
      { label: "Repository", text: "acme/app" },
      { label: "Change", text: "acme/app#12" },
      { label: "Comment", text: body, pre: true },
    ]);
    expect(m.previewRows(preview).slice(-3).map((r: any) => r.text)).toEqual(Array(3).fill("The server did not say."));
    expect(m.reviewTextFor(preview)).toMatchObject({ confirm: "Run it", note: expect.stringContaining("Nothing is posted until you press Run it.") });
    expect(m.reviewTextFor({ action: "retry-hint" })).toBe(m.REVIEW_TEXT);
  });

  it("names the story of a story action: card, preview, outcome and 404", () => {
    const about = { kind: "story", repo: "acme/app", issue: 12 };
    expect(cards(reply({ actions: [act({ id: "go-story", title: "Give the change the go", about })] }))[0]).toMatchObject({ act: 0, note: m.ACT_NOTE });
    const rows = m.previewRows({ action: "restart-story", about, now: "The story acme/app#12 is open." });
    expect(rows[0].text).toBe("Restart the change (change acme/app#12)");
    expect(rows[1].text).toBe("The change acme/app#12 is open.");
    expect(m.outcomeOf(outcome({ action: "restart-story", about, result: "partly", words: "Nothing on the story." }))).toMatchObject({ story: "change acme/app#12", words: "Nothing on the change.", word: "Partly done", pill: "sem-warning" });
    expect(m.outcomeOf(outcome()).story).toBeUndefined();
    const two = [outcome({ about }), outcome({ about: { ...about, issue: 13 } })];
    expect(m.outcomesFor({ outcomes: two })).toHaveLength(2);
    expect(m.explainActionError({ status: 404, message: "story not found" })).toMatch(/^This change or this answer is not there/);
  });
});

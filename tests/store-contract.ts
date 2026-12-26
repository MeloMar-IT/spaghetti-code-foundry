import { beforeEach, describe, expect, it } from "vitest";
import { isStatusComment, STATUS_MARKER } from "../src/github.js";
import type { StoryStore } from "../src/stories/store.js";
import { storyStoreContract } from "./story-store-contract.js";

/** Makes branches on the platform (or on its fake), so the change-request cases have history to ask about. */
export interface BranchSeed {
  /** Makes branch `name` at a new commit on top of the head of `from` (a branch or a commit id), or at a new first commit. Returns the commit id. */
  branch(name: string, from?: string): string;
  /** Moves branch `base` to the head of `head` (a fast-forward merge). */
  fastForward(base: string, head: string): void;
}

/** What `makeStore` hands the contract: a store with no stories, and what this adapter can do. */
export interface StoreSubject {
  store: StoryStore;
  /** The login the store writes on its comments. */
  login: string;
  /** Given: the store has change requests, and the change-request cases run. */
  branches?: BranchSeed;
  /** Given: the store has no change requests; every such call must reject with exactly this text. */
  noChanges?: string;
  /** Given: the store has no CI, commits, tags or releases; every such call must reject with exactly this text. */
  noPlatform?: string;
}

const ending = (text: string): string => `${text}\n${STATUS_MARKER}`;
const SECOND_MARKER = "<!-- spaghetti-code-foundry status -->";
const ABSENT = "no-such-branch";
const NEED = "give branches or noChanges";
const UNKNOWN_COMMIT = "0".repeat(40);

/**
 * What every story store must do the same way: the story cases of `storyStoreContract`, then states and labels, the status comment and
 * both of its markers, change requests (`findChange`, `changeState`, `branchMerged`) and the errors for a missing story or branch and for
 * a call the store does not support. `makeStore` is called before each test. `texts: false` skips the cases that need the text steps.
 * A new adapter calls this from its own test file. Change requests are found by their branch (`findChange`), never by an address format.
 */
export function describeStoreContract(name: string, makeStore: () => StoreSubject, o: { texts?: boolean } = {}): void {
  storyStoreContract(name, makeStore, o);
  describe(`${name} keeps the store contract`, () => {
    let subject: StoreSubject;
    let store: StoryStore;
    beforeEach(() => {
      subject = makeStore();
      store = subject.store;
    });
    const make = async (title: string, labels: string[] = []) => (await store.create({ title, body: `body of ${title}`, labels })).number;
    const labelsOf = async (n: number) => ((await store.get(n))?.labels ?? []).map((l) => (typeof l === "string" ? l : l.name));
    const open = (head: string, base = "main") => store.openChange({ head, base, title: `Change ${head}`, body: "text" });
    /** The number of the open change of a branch, as the store reports it. */
    const numberOf = async (head: string): Promise<number> => {
      const found = await store.findChange(head);
      if (!found) throw new Error(`no open change of ${head}`);
      return found.number;
    };

    describe("states and labels", () => {
      it("gives the state and the label names, and the new state after a close", async () => {
        const n = await make("labelled", ["a", "b"]);
        const before = await store.stateAndLabels(n);
        expect(before.state).toBe("OPEN");
        expect(before.labels.map((l) => l.name)).toEqual(["a", "b"]);
        await store.close(n, "completed");
        expect((await store.stateAndLabels(n)).state).toBe("CLOSED");
      });

      it("removes first, adds the new label once, and ignores a label that is not there", async () => {
        const n = await make("relabel", ["a", "b"]);
        await store.setLabels(n, "c", ["a"]);
        expect(await labelsOf(n)).toEqual(["b", "c"]);
        await store.setLabels(n, "c", ["c"]);
        expect(await labelsOf(n)).toEqual(["b", "c"]);
        await store.setLabels(n, "b", []);
        expect(await labelsOf(n)).toEqual(["b", "c"]);
        await store.setLabels(n, undefined, ["zz"]);
        expect(await labelsOf(n)).toEqual(["b", "c"]);
      });

      it("lists the open stories with a label, and no closed one and no one without it", async () => {
        const open1 = await make("open with", ["lab"]);
        const closed = await make("closed with", ["lab"]);
        await make("open without", ["other"]);
        await store.close(closed, "completed");
        const listed = await store.listOpenWithLabel("lab", { limit: 100 });
        expect(listed.map((i) => i.number)).toEqual([open1]);
      });

      it("gives one state for a number named twice", async () => {
        const a = await make("a");
        const b = await make("b");
        await store.close(b, "completed");
        const states = await store.states([a, a, b]);
        expect(states.size).toBe(2);
        expect([states.get(a), states.get(b)]).toEqual(["open", "closed"]);
      });

      it.skipIf(o.texts === false)("tells closed from open with isClosed, also after a reopen", async () => {
        const n = await make("closing");
        const seen = [await store.isClosed(n)];
        await store.close(n, "completed");
        seen.push(await store.isClosed(n));
        await store.reopen(n);
        seen.push(await store.isClosed(n));
        expect(seen).toEqual([false, true, false]);
      });
    });

    describe("status comment", () => {
      const statusBodies = async (n: number) => (await store.comments(n)).filter(isStatusComment).map((c) => c.body.trim());

      it("posts nothing when there is none and create is off", async () => {
        const n = await make("no status");
        const r = await store.upsertStatusComment(n, ending("one"), { create: false });
        expect(r.changed).toBe(false);
        expect(r.created).toBeUndefined();
        expect(await store.comments(n)).toEqual([]);
      });

      it("reports no change for the same text twice, and keeps one comment", async () => {
        const n = await make("same");
        expect((await store.upsertStatusComment(n, ending("one"), { create: true })).created).toBe(true);
        const again = await store.upsertStatusComment(n, ending("one"), { create: true });
        expect([again.changed, again.created]).toEqual([false, undefined]);
        expect(await statusBodies(n)).toEqual([ending("one")]);
      });

      it("edits a comment that ends with the second marker instead of adding one", async () => {
        const n = await make("second marker");
        await store.comment(n, `old\n${SECOND_MARKER}`);
        const r = await store.upsertStatusComment(n, ending("new"), { create: true });
        expect([r.changed, r.created]).toEqual([true, undefined]);
        expect(await statusBodies(n)).toEqual([ending("new")]);
      });

      it("does not take a comment that only quotes the marker for the status comment", async () => {
        const n = await make("quote");
        const quote = `quote: ${STATUS_MARKER}\nmore`;
        await store.comment(n, quote);
        const r = await store.upsertStatusComment(n, ending("one"), { create: true });
        expect(r.created).toBe(true);
        expect((await store.comments(n)).map((c) => c.body.trim())).toEqual([quote, ending("one")]);
      });

      it("deletes the extra status comments of ours", async () => {
        const n = await make("two");
        await store.comment(n, ending("first"));
        await store.comment(n, ending("second"));
        const r = await store.upsertStatusComment(n, ending("third"), { create: true });
        expect([r.removed, r.left]).toEqual([1, 0]);
        expect(await statusBodies(n)).toEqual([ending("third")]);
      });
    });

    describe("change requests", () => {
      it("finds the open change of a branch and says it is open", async () => {
        const b = subject.branches;
        if (!b) return expect(subject.noChanges, NEED).toBeDefined();
        b.branch("main");
        b.branch("feat", "main");
        const url = await open("feat");
        const found = await store.findChange("feat");
        expect([found?.url, found?.headRefName, found?.state.toUpperCase()]).toEqual([url, "feat", "OPEN"]);
        const n = await numberOf("feat");
        expect(await store.changeState(n)).toBe("open");
        expect(await store.findChange("other")).toBeUndefined();
      });

      it("shows a closed and a merged change as such, and no longer finds them by branch", async () => {
        const b = subject.branches;
        if (!b) return expect(subject.noChanges, NEED).toBeDefined();
        b.branch("main");
        b.branch("feat-a", "main");
        b.branch("feat-b", "main");
        await open("feat-a");
        await open("feat-b");
        const a = await numberOf("feat-a");
        const c = await numberOf("feat-b");
        await store.closeChange(a);
        expect([await store.changeState(a), await store.findChange("feat-a")]).toEqual(["closed", undefined]);
        await store.mergeChange(c);
        expect([await store.changeState(c), await store.findChange("feat-b")]).toEqual(["merged", undefined]);
      });

      it("tells whether a branch or a commit is contained in another", async () => {
        const b = subject.branches;
        if (!b) return expect(subject.noChanges, NEED).toBeDefined();
        const main = b.branch("main");
        const feat = b.branch("feat", "main");
        const seen = [
          await store.branchMerged("main", "feat"), await store.branchMerged("feat", "main"), await store.branchMerged("main", "main"),
          await store.branchMerged("feat", main), await store.branchMerged("main", feat), await store.branchMerged("main", UNKNOWN_COMMIT),
        ];
        expect(seen).toEqual(["not_merged", "merged", "merged", "merged", "not_merged", "gone"]);
        b.fastForward("main", "feat");
        expect([await store.branchMerged("main", "feat"), await store.branchMerged("main", feat)]).toEqual(["merged", "merged"]);
      });

      it("says gone for a change and a branch that do not exist", async () => {
        const b = subject.branches;
        if (!b) return expect(subject.noChanges, NEED).toBeDefined();
        b.branch("main");
        expect(await store.changeState(999999)).toBe("gone");
        expect(await store.findChange(ABSENT)).toBeUndefined();
        expect([await store.branchMerged("main", ABSENT), await store.branchMerged(ABSENT, "main")]).toEqual(["gone", "gone"]);
      });

      it("keeps one status comment on a change", async () => {
        const b = subject.branches;
        if (!b) return expect(subject.noChanges, NEED).toBeDefined();
        b.branch("main");
        b.branch("feat", "main");
        await open("feat");
        const n = await numberOf("feat");
        const first = await store.upsertStatusComment(n, ending("one"), { create: true, on: "pr" });
        const second = await store.upsertStatusComment(n, ending("two"), { create: true, on: "pr" });
        expect([first.created, second.changed, second.created]).toEqual([true, true, undefined]);
        expect((await store.changeComments(n)).filter(isStatusComment).map((c) => c.body.trim())).toEqual([ending("two")]);
      });
    });

    it("refuses every change-request call with the text of the adapter", async () => {
      if (!subject.noChanges) return expect(subject.branches, NEED).toBeDefined();
      const text = subject.noChanges;
      const n = await make("untouched");
      let ran = false;
      const run = async (): Promise<string> => { ran = true; return ""; };
      const change = { head: "b", base: "main", title: "T", body: "B" };
      const calls: [string, () => Promise<unknown>][] = [
        ["findChange", () => store.findChange("b")], ["changeState", () => store.changeState(1)], ["branchMerged", () => store.branchMerged("a", "b")],
        ["openChange", () => store.openChange(change)], ["openChangeWith", () => store.openChangeWith(change, run)],
        ["updateChange", () => store.updateChange(1, { body: "x" })], ["mergeChange", () => store.mergeChange(1)], ["closeChange", () => store.closeChange(1)],
        ["changeComments", () => store.changeComments(1)], ["commentOnChange", () => store.commentOnChange(1, "x")],
        ["mergedChanges", () => store.mergedChanges(10)], ["mergedBetween", () => store.mergedBetween({ base: "a", head: "b", limit: 10 })],
        ["checks", () => store.checks("abc1234")], ["reviewComments", () => store.reviewComments(1)], ["openChanges", () => store.openChanges(10)],
        ["changeActivity", () => store.changeActivity(1)], ["probeAccess", () => store.probeAccess(run)],
        ["upsertStatusComment on a change", () => store.upsertStatusComment(n, ending("x"), { create: true, on: "pr" })],
      ];
      for (const [what, call] of calls) await expect(call(), what).rejects.toMatchObject({ message: text });
      expect(ran).toBe(false);
      expect(await store.comments(n)).toEqual([]);
    });

    describe("a story that does not exist", () => {
      it("is undefined for get and rejects for every other call, and is not listed", async () => {
        const keep = await make("kept");
        const gone = 999999;
        expect(await store.get(gone)).toBeUndefined();
        const calls: [string, () => Promise<unknown>][] = [
          ["state", () => store.state(gone)], ["states", () => store.states([keep, gone])], ["stateAndLabels", () => store.stateAndLabels(gone)],
          ["comments", () => store.comments(gone)], ["edit", () => store.edit(gone, { body: "x" })], ["close", () => store.close(gone, "completed")],
          ["comment", () => store.comment(gone, "x")], ["setLabels", () => store.setLabels(gone, "a", [])],
        ];
        for (const [what, call] of calls) await expect(call(), what).rejects.toBeInstanceOf(Error);
        expect((await store.listAll({ pages: 1 })).issues.map((i) => i.number)).toEqual([keep]);
      });
    });

    it("refuses every platform call with the text of the adapter", async () => {
      if (!subject.noPlatform) return expect(subject.noPlatform).toBeUndefined();
      const text = subject.noPlatform;
      let ran = false;
      const run = async (): Promise<string> => { ran = true; return ""; };
      const rel = store.releases(run);
      const calls: [string, () => Promise<unknown>][] = [
        ["branchHead", () => store.branchHead("main")], ["fileAt", () => store.fileAt("a.txt", "abc1234")], ["compareCommits", () => store.compareCommits("abc1234", "def5678")],
        ["ciRuns", () => store.ciRuns("main")], ["ciJobs", () => store.ciJobs(1)], ["ciJobLog", () => store.ciJobLog(1)], ["ciRun", () => store.ciRun(1)],
        ["ciRunLog", () => store.ciRunLog(1)], ["ciLatestFailed", () => store.ciLatestFailed("main")], ["ciWorkflowRuns", () => store.ciWorkflowRuns("ci.yml", { page: 1, perPage: 10 })],
        ["releases.list", () => rel.list()], ["releases.get", () => rel.get(1)], ["releases.latest", () => rel.latest()],
        ["releases.create", () => rel.create({ tag: "v1", body: "", prerelease: false })], ["releases.remove", () => rel.remove(1)], ["releases.removeAsset", () => rel.removeAsset(1)], ["releases.renameAsset", () => rel.renameAsset(1, "a")], ["releases.updateNotes", () => rel.updateNotes(1, "")],
        ["releases.upload", () => rel.upload("https://example.invalid/upload", "n", "/nowhere")], ["releases.tagObject", () => rel.tagObject("abc1234")],
        ["releases.tagRefs", () => rel.tagRefs("v")], ["releases.tagRef", () => rel.tagRef("v1")],
        ["releases.createTagObject", () => rel.createTagObject({ tag: "v1", message: "m", commit: "abc1234" })], ["releases.createTagRef", () => rel.createTagRef("v1", "abc1234")],
      ];
      for (const [what, call] of calls) await expect(call(), what).rejects.toMatchObject({ message: text });
      expect(ran).toBe(false);
    });
  });
}

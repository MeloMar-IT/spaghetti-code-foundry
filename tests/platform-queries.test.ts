// The queries of a shell step on a plugin code platform (#1968): checks, reviews, comment and ci-last. Unit tests: the real contract
// guard and the fake platform, a stub engine, access and policy. No server, no process.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { disposeCodePlatforms, readCodePlatform, supplyCodePlatform, type ChangeCheck } from "../src/code-platforms/contract.js";
import { missingPlatformText } from "../src/code-platforms/project.js";
import type { RepoAccess } from "../src/auth/repos.js";
import type { Engine, Scope } from "../src/engine/execute.js";
import { PLATFORM_STOP_MS } from "../src/engine/platform-requests.js";
import {
  capOutput, CHECKS_ANSWER_MS, CHECKS_STEP_MARGIN_MS, checksText, checksVerdict, ciLastOf, ciLastText, cleanLink, commentKey, commentsFile, isPlatformQuery, MAX_QUERY_OUTPUT_BYTES, profileRefusal, QUERY_TEXT, reviewsText,
  runningQueries, servePlatformQuery, type QueryContext,
} from "../src/engine/platform-queries.js";
import { parseCiLast } from "../src/release/gate.js";
import { fakeCodePlatform, platformReview } from "./fixtures/fake-code-platform.js";

let root: string;
let n = 0;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "platform-queries-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => disposeCodePlatforms("test"));

const SHA = "a".repeat(40);
const chk = (name: string, state: ChangeCheck["state"], url?: string): ChangeCheck => ({ name, state, ...(url ? { url } : {}) });

describe("the pure parts", () => {
  it("tells the verdict of a list of checks", () => {
    expect(checksVerdict([])).toBe("none");
    expect(checksVerdict([chk("a", "pending")])).toBe("pending");
    expect(checksVerdict([chk("a", "failure")])).toBe("failed");
    expect(checksVerdict([chk("a", "cancelled")])).toBe("failed");
    expect(checksVerdict([chk("a", "pending"), chk("b", "failure")])).toBe("failed");
    expect(checksVerdict([chk("a", "success"), chk("b", "neutral"), chk("c", "skipped")])).toBe("passed");
  });

  it("prints one sorted line per check, with links free of user information, query and fragment", () => {
    const text = checksText([chk("z", "failure", "https://ci.example.invalid/z?token=x#frag"), chk("a", "success"), chk("m", "neutral", "https://user:pw@ci.example.invalid/m"), chk("p", "pending")], 10_000);
    expect(text).toBe("a\tpass\t\nm\tskipping\t\np\tpending\t\nz\tfail\thttps://ci.example.invalid/z\n");
    expect(checksText([chk("a", "success")], 3)).toBe("too-large");
  });

  it("cleans a link", () => {
    expect(cleanLink("https://ci.example.invalid/a?b=1#c")).toBe("https://ci.example.invalid/a");
    expect(cleanLink("https://u@ci.example.invalid/a")).toBeUndefined();
    expect(cleanLink("not a url")).toBeUndefined();
  });

  it("prints the reviews that have a text, in the GitHub format", () => {
    const text = reviewsText([platformReview("1", { body: "fine" }), platformReview("2", { body: "  " }), platformReview("3", { author: "bob", state: "changes_requested", body: "fix it" })], 10_000);
    expect(text).toBe("--- review by ann (APPROVED):\nfine\n--- review by bob (CHANGES_REQUESTED):\nfix it\n");
  });

  it("cuts a long text to valid UTF-8 within the cap, with a note", () => {
    const text = "é".repeat(MAX_QUERY_OUTPUT_BYTES);
    const cut = capOutput(text, MAX_QUERY_OUTPUT_BYTES);
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(MAX_QUERY_OUTPUT_BYTES);
    expect(cut).not.toContain("\uFFFD");
    expect(cut.endsWith("]\n")).toBe(true);
    expect(cut.startsWith("éé")).toBe(true);
    expect(capOutput("short", 100)).toBe("short");
  });

  it("builds the CI state from checks; a name is red when any completed entry is red, in either order", () => {
    const at = "2026-01-01T00:00:00.000Z";
    expect(ciLastOf([], SHA, at)).toEqual({ state: "none", runs: [] });
    expect(ciLastOf([chk("build", "pending")], SHA, at)).toEqual({ state: "none", runs: [] });
    const green = ciLastOf([chk("build", "success", "https://ci.example.invalid/b?x=1"), chk("lint", "skipped")], SHA, at);
    expect(green).toEqual({
      state: "green",
      runs: [{ workflow: "build", conclusion: "success", sha: SHA, url: "https://ci.example.invalid/b", at }, { workflow: "lint", conclusion: "skipped", sha: SHA, at }],
    });
    for (const list of [[chk("build", "success"), chk("build", "failure")], [chk("build", "failure"), chk("build", "success")]]) {
      const red = ciLastOf(list, SHA, at);
      expect(red).toMatchObject({ state: "red", runs: [{ workflow: "build", conclusion: "failure" }] });
    }
    const parsed = parseCiLast(JSON.stringify(ciLastOf([chk("build", "failure")], SHA, at)));
    expect(parsed?.state).toBe("red");
  });

  it("gives the CI text with its newline, and too-large exactly when the newline would not fit the cap", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const list = [chk("build", "success")];
    const text = ciLastText(list, SHA, at, 100_000);
    expect(text).toBe(`${JSON.stringify(ciLastOf(list, SHA, at))}\n`);
    const size = Buffer.byteLength(text);
    // the JSON alone fits in `size - 1` bytes, but the newline does not: the answer is refused, never cut
    expect(ciLastText(list, SHA, at, size)).toBe(text);
    expect(ciLastText(list, SHA, at, size - 1)).toBe("too-large");
    expect(parseCiLast(text.trim())?.state).toBe("green");
  });

  it("recognises a query and keeps the key free of the text", () => {
    expect(isPlatformQuery({ op: "checks" })).toBe(true);
    expect(isPlatformQuery({ op: "merge" })).toBe(false);
    expect(isPlatformQuery(null)).toBe(false);
    expect(isPlatformQuery("checks")).toBe(false);
    expect(commentKey("r", 1, "hi")).toMatch(/^[0-9a-f]{64}$/);
    expect(commentKey("r", 1, "hi")).not.toBe(commentKey("r", 2, "hi"));
  });
});

type Fake = ReturnType<typeof fakeCodePlatform>;
const grantOf = (over: Record<string, unknown> = {}) => ({
  kind: "github", operations: ["checks.read", "pull-request.read", "pull-request.write"], targets: ["acme/app"], dataClassification: "internal", credential: "machine", timeoutMs: null, maxConcurrent: null, outputCapBytes: null, approval: "none", ...over,
});
const profileOf = (over: Record<string, unknown> = {}) => ({ version: 1, profile: { id: "mine", version: "1" }, grants: [grantOf(over)] });
const OPEN = { repo: "acme/app", head: "feat/x", base: "main", title: "T", body: "" };

describe("servePlatformQuery", () => {
  const aborts: AbortController[] = [];
  afterEach(() => {
    for (const a of aborts.splice(0)) a.abort();
  });

  function setup(o: { mutate?: (f: Fake) => void; engine?: Record<string, unknown>; repo?: string; platformOf?: string; access?: RepoAccess } = {}) {
    // a platform name can be supplied once, so every setup of a test gets its own
    const name = `fake${++n}`;
    const fake = fakeCodePlatform({ name });
    o.mutate?.(fake);
    const read = readCodePlatform(fake.platform);
    if (!("platform" in read)) throw new Error(read.problem);
    expect(supplyCodePlatform({ owner: "test", plugin: "p", platform: read.platform, report: () => undefined })).toBe("ok");
    const data = join(root, `data${++n}`);
    const engine = {
      config: ConfigSchema.parse({ protected_branches: [], code_platform: { repositories: { "acme/app": o.platformOf ?? name } } }),
      summary: { runDir: data, workspace: undefined, runId: `run-${n}`, owner: "u1" },
      container: undefined, log: () => undefined, toolProfile: undefined, policy: { at: () => ({ decisions: [], denied: undefined }) }, ...o.engine,
    } as unknown as Engine;
    const scope = { ctx: { vars: { github_repo: o.repo ?? "acme/app" } } } as unknown as Scope;
    const ctxOf = (signal?: AbortSignal, extra: Partial<QueryContext> = {}): QueryContext => {
      const ac = new AbortController();
      aborts.push(ac);
      return { engine, scope, identity: { id: "a", visit: 1, type: "shell" }, signal: signal ?? ac.signal, access: () => o.access ?? { kind: "server" }, pollMs: 5, data, ...extra };
    };
    const ask = (req: unknown, extra: Partial<QueryContext> = {}) => servePlatformQuery(ctxOf(undefined, extra), req);
    const open = () => fake.platform.openChange(OPEN, new AbortController().signal);
    return { fake, engine, data, name, ctxOf, ask, open };
  }
  const noCalls = (f: Fake) => expect(f.calls).toEqual([]);

  describe("checks", () => {
    it("answers done with the table for passing checks", async () => {
      const t = setup({ mutate: (f) => f.setChecks("acme/app", "feat/x", [chk("build", "success", "https://ci.example.invalid/1?a=b")]) });
      expect(await t.ask({ op: "checks", ref: "feat/x" })).toEqual({ outcome: "done", output: "build\tpass\thttps://ci.example.invalid/1\n" });
      expect(t.fake.calls).toEqual(["checks acme/app feat/x"]);
    });

    it("answers failed at the first failed check, without waiting for pending ones, and for an empty list", async () => {
      const t = setup({ mutate: (f) => f.setChecks("acme/app", "feat/x", [chk("a", "pending"), chk("b", "failure")]) });
      const r = await t.ask({ op: "checks", ref: "feat/x" });
      expect(r.outcome).toBe("failed");
      expect(r.output).toContain("b\tfail");
      expect(t.fake.calls).toHaveLength(1);
      const e = setup();
      expect(await e.ask({ op: "checks", ref: "feat/x" })).toEqual({ outcome: "failed", output: "no checks reported on the 'feat/x' branch" });
    });

    it("waits while checks are pending, then answers", async () => {
      const t = setup({ mutate: (f) => f.setChecks("acme/app", "feat/x", [chk("a", "pending")]) });
      const asked = t.ask({ op: "checks", ref: "feat/x" });
      await vi.waitFor(() => expect(t.fake.calls.length).toBeGreaterThanOrEqual(1));
      t.fake.setChecks("acme/app", "feat/x", [chk("a", "success")]);
      expect((await asked).outcome).toBe("done");
      expect(t.fake.calls.length).toBeGreaterThanOrEqual(2);
    });

    it("stops at the watch bound", async () => {
      const t = setup({ mutate: (f) => f.setChecks("acme/app", "feat/x", [chk("a", "pending")]) });
      const r = await t.ask({ op: "checks", ref: "feat/x" }, { watchMs: 30 });
      expect(r.outcome).toBe("failed");
      expect(r.output).toContain("did not finish");
    });

    it("returns at once when the signal aborts while checks are pending", async () => {
      const t = setup({ mutate: (f) => f.setChecks("acme/app", "feat/x", [chk("a", "pending")]) });
      const ac = new AbortController();
      const asked = servePlatformQuery(t.ctxOf(ac.signal, { pollMs: 60_000 }), { op: "checks", ref: "feat/x" });
      await vi.waitFor(() => expect(t.fake.calls).toHaveLength(1));
      ac.abort();
      expect(await asked).toEqual({ outcome: "failed", output: QUERY_TEXT.cancelled });
    });

    it("stopping the channel during a call the plugin never answers returns within PLATFORM_STOP_MS, for checks, reviews and comment", async () => {
      // each call reports that it has entered the plugin, so the abort happens while the call is outstanding
      const entered: string[] = [];
      const never = (op: string) => () => {
        entered.push(op);
        return new Promise<never>(() => undefined);
      };
      const t = setup({ mutate: (f) => Object.assign(f.platform, { checks: never("checks"), reviews: never("reviews"), comment: never("comment") }) });
      await t.open();
      for (const req of [{ op: "checks", ref: "feat/x" }, { op: "reviews", id: 1 }, { op: "comment", id: 1, body: "x" }] as const) {
        const ac = new AbortController();
        const started = performance.now();
        const asked = servePlatformQuery(t.ctxOf(ac.signal), req);
        await vi.waitFor(() => expect(entered).toContain(req.op));
        ac.abort();
        expect((await asked).outcome, req.op).toBe("failed");
        expect(performance.now() - started, req.op).toBeLessThan(PLATFORM_STOP_MS);
      }
    });
  });

  describe("reviews and ci-last", () => {
    it("prints the reviews of a change", async () => {
      const t = setup();
      const { id } = await t.open();
      t.fake.addReview("acme/app", id, platformReview("r1", { body: "looks good" }));
      expect(await t.ask({ op: "reviews", id })).toEqual({ outcome: "done", output: "--- review by ann (APPROVED):\nlooks good\n" });
    });

    it("answers the CI state of a commit as JSON, with links free of query", async () => {
      const t = setup({ mutate: (f) => f.setChecks("acme/app", SHA, [chk("build", "failure", "https://ci.example.invalid/b?x=1"), chk("build", "success")]) });
      const r = await t.ask({ op: "ci-last", commit: SHA }, { now: () => new Date("2026-02-03T04:05:06.000Z") });
      expect(r.outcome).toBe("done");
      expect(JSON.parse(r.output)).toEqual({ state: "red", runs: [{ workflow: "build", conclusion: "failure", sha: SHA, url: "https://ci.example.invalid/b", at: "2026-02-03T04:05:06.000Z" }] });
      expect(t.fake.calls).toEqual([`checks acme/app ${SHA}`]);
    });

    it("fails with a fixed text, never cut JSON, for an answer over the cap", async () => {
      const many = Array.from({ length: 500 }, (_, i) => chk(`check-${i}-${"x".repeat(150)}`, "success"));
      const t = setup({ mutate: (f) => f.setChecks("acme/app", SHA, many) });
      const small = { ...profileOf({ outputCapBytes: 1000 }) };
      const e = setup({ engine: { toolProfile: small }, mutate: (f) => f.setChecks("acme/app", SHA, many) });
      expect(await e.ask({ op: "ci-last", commit: SHA })).toEqual({ outcome: "failed", output: QUERY_TEXT.ciTooLarge });
      expect(await e.ask({ op: "checks", ref: "feat/x" })).toMatchObject({ outcome: "failed" });
      expect((await t.ask({ op: "ci-last", commit: SHA })).outcome).toBe("done");
    });
  });

  describe("comment", () => {
    const body = "secret-text-xyz\n";
    it("posts once: a rerun returns the recorded id and the plugin is called once; the record holds no text", async () => {
      const t = setup();
      const { id } = await t.open();
      expect(await t.ask({ op: "comment", id, body })).toEqual({ outcome: "done", output: "n1\n" });
      expect(await t.ask({ op: "comment", id, body })).toEqual({ outcome: "done", output: "n1\n" });
      expect(t.fake.calls.filter((c) => c.startsWith("comment"))).toEqual(["comment acme/app 1"]);
      expect(t.fake.changes.get(id)?.comments).toEqual([{ id: "n1", body }]);
      const record = readFileSync(commentsFile(t.data, t.engine.summary.runId), "utf8");
      expect(record).not.toContain("secret-text");
      expect(record).toContain(commentKey(`${t.name}|acme/app`, id, body));
      // another text is another comment
      expect(await t.ask({ op: "comment", id, body: "other" })).toEqual({ outcome: "done", output: "n2\n" });
    });

    it("keeps an uncertain outcome as unknown and refuses a rerun without calling the plugin again", async () => {
      let called = 0;
      const t = setup({
        mutate: (f) => {
          const real = f.platform.comment.bind(f.platform);
          f.platform.comment = (...a) => {
            called++;
            real(...a);
            throw new Error("secret detail");
          };
        },
      });
      const { id } = await t.open();
      const first = await t.ask({ op: "comment", id, body });
      expect(first).toEqual({ outcome: "failed", output: QUERY_TEXT.mayExist });
      expect(first.output).not.toContain("secret detail");
      expect(await t.ask({ op: "comment", id, body })).toEqual({ outcome: "failed", output: QUERY_TEXT.mayExist });
      expect(called).toBe(1);
    });

    it("records a stopped comment as unknown", async () => {
      let called = 0;
      const t = setup({ mutate: (f) => (f.platform.comment = () => { called++; return new Promise(() => undefined); }) });
      const { id } = await t.open();
      const ac = new AbortController();
      const asked = servePlatformQuery(t.ctxOf(ac.signal), { op: "comment", id, body });
      await vi.waitFor(() => expect(called).toBe(1));
      ac.abort();
      expect((await asked).outcome).toBe("failed");
      expect(await t.ask({ op: "comment", id, body })).toEqual({ outcome: "failed", output: QUERY_TEXT.mayExist });
      expect(called).toBe(1);
    });

    it("sends nothing when the intent cannot be recorded before the call", async () => {
      const t = setup();
      const { id } = await t.open();
      // a record file that is already full (the limit is 200 records): the intent cannot be saved, so the plugin is not called
      const file = commentsFile(t.data, t.engine.summary.runId);
      mkdirSync(dirname(file), { recursive: true });
      const full = Array.from({ length: 200 }, (_, i) => ({ key: commentKey("other", i, "x"), state: "posted", id: `o${i}` }));
      writeFileSync(file, JSON.stringify({ version: 1, runId: t.engine.summary.runId, comments: full }));
      expect(await t.ask({ op: "comment", id, body })).toEqual({ outcome: "failed", output: QUERY_TEXT.recordNotSaved });
      expect(t.fake.calls.filter((c) => c.startsWith("comment"))).toEqual([]);
      expect(t.fake.changes.get(id)?.comments).toEqual([]);
    });

    it("sends nothing when the record cannot be read", async () => {
      const t = setup();
      const { id } = await t.open();
      const file = commentsFile(t.data, t.engine.summary.runId);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "not json");
      expect(await t.ask({ op: "comment", id, body })).toEqual({ outcome: "failed", output: QUERY_TEXT.recordsUnreadable });
      expect(t.fake.calls.filter((c) => c.startsWith("comment"))).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe("not json");
    });
  });

  describe("the checks watch and the time limit of the step (#1891)", () => {
    const pending = (f: Fake) => f.setChecks("acme/app", "feat/x", [chk("a", "pending")]);
    const LINE = "a\tpending\t\n";
    const STEP_TEXT = `${QUERY_TEXT.stepEnded}\n`;

    it("ends before the step's limit with the list and the step text", async () => {
      const t = setup({ mutate: pending });
      const r = await t.ask({ op: "checks", ref: "feat/x" }, { stepEndsAt: performance.now() + CHECKS_STEP_MARGIN_MS + 30 });
      expect(r).toEqual({ outcome: "failed", output: `${LINE}${STEP_TEXT}` });
    });

    it("keeps the 6-hour text when the step's end is far", async () => {
      const t = setup({ mutate: pending });
      const r = await t.ask({ op: "checks", ref: "feat/x" }, { watchMs: 30, stepEndsAt: performance.now() + 24 * 3600_000 });
      expect(r).toEqual({ outcome: "failed", output: `${LINE}${QUERY_TEXT.watchEnded}\n` });
    });

    it("cuts a call that does not answer before the step's end, aborts it and answers with the step text", async () => {
      // a fake clock: the cut happens at an exact time, so no real window can run out before the plugin is called
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        let sawSignal: AbortSignal | undefined;
        const t = setup({
          mutate: (f) => {
            f.platform.checks = (_repo, _ref, sig) => {
              sawSignal = sig;
              return new Promise<never>(() => undefined);
            };
          },
        });
        const asked = t.ask({ op: "checks", ref: "feat/x" }, { stepEndsAt: performance.now() + CHECKS_ANSWER_MS + 300 });
        await vi.advanceTimersByTimeAsync(CHECKS_ANSWER_MS + 300);
        expect(await asked).toEqual({ outcome: "failed", output: STEP_TEXT });
        expect(sawSignal?.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not start another call after the watch bound: the list seen is the answer (#1891 review)", async () => {
      const t = setup({ mutate: pending });
      // the bound is 200 ms ahead; the poll is at once, the pause ends at the bound, and no second call is made
      const r = await t.ask({ op: "checks", ref: "feat/x" }, { stepEndsAt: performance.now() + CHECKS_STEP_MARGIN_MS + 200, pollMs: 60_000 });
      expect(r).toEqual({ outcome: "failed", output: `${LINE}${STEP_TEXT}` });
      expect(t.fake.calls).toEqual(["checks acme/app feat/x"]);
    });

    it("makes no call when the step's end is within the answer time", async () => {
      const t = setup({ mutate: pending });
      const r = await t.ask({ op: "checks", ref: "feat/x" }, { stepEndsAt: performance.now() + CHECKS_ANSWER_MS - 100 });
      expect(r).toEqual({ outcome: "failed", output: STEP_TEXT });
      noCalls(t.fake);
    });

    it("makes one poll for a late request in a short step, then answers", async () => {
      const t = setup({ mutate: pending });
      const r = await t.ask({ op: "checks", ref: "feat/x" }, { stepEndsAt: performance.now() + CHECKS_ANSWER_MS + 3000, pollMs: 60_000 });
      expect(r).toEqual({ outcome: "failed", output: `${LINE}${STEP_TEXT}` });
      expect(t.fake.calls).toEqual(["checks acme/app feat/x"]);
    });

    it("clamps a long pause to the watch bound", async () => {
      const t = setup({ mutate: pending });
      const started = performance.now();
      const r = await t.ask({ op: "checks", ref: "feat/x" }, { stepEndsAt: started + CHECKS_STEP_MARGIN_MS + 50, pollMs: 60_000 });
      expect(r.output).toContain(QUERY_TEXT.stepEnded);
      expect(performance.now() - started).toBeLessThan(2000);
    });

    it("still reports a failure of the platform that is not the step's end", async () => {
      const t = setup({ mutate: (f) => (f.platform.checks = () => { throw new Error("secret detail"); }) });
      const r = await t.ask({ op: "checks", ref: "feat/x" }, { stepEndsAt: performance.now() + 24 * 3600_000 });
      expect(r.outcome).toBe("failed");
      expect(r.output).toContain("checks() failed");
    });
  });

  describe("edit (#1891)", () => {
    const req = (id: number, over: Record<string, unknown> = {}) => ({ op: "edit", id, title: "T2", body: "new text\n", ...over });

    it("changes the title and the text with one plugin call, and keeps no record", async () => {
      const t = setup();
      const { id } = await t.open();
      expect(await t.ask(req(id))).toEqual({ outcome: "done", output: "" });
      expect(t.fake.calls.filter((c) => c.startsWith("updateChange"))).toEqual(["updateChange acme/app 1"]);
      expect(t.fake.changes.get(id)).toMatchObject({ title: "T2", body: "new text\n" });
      expect(existsSync(commentsFile(t.data, t.engine.summary.runId))).toBe(false);
    });

    it("sends an empty text as an empty text, and is the same when run twice", async () => {
      const t = setup();
      const { id } = await t.open();
      for (let i = 0; i < 2; i++) expect(await t.ask(req(id, { body: "" }))).toEqual({ outcome: "done", output: "" });
      expect(t.fake.changes.get(id)).toMatchObject({ title: "T2", body: "" });
    });

    it("fails with a contract text for an unknown change, never the plugin's text", async () => {
      const t = setup();
      const r = await t.ask(req(99));
      expect(r.outcome).toBe("failed");
      expect(r.output).toContain("updateChange() failed");
      expect(r.output).not.toContain("unknown change");
    });

    it("is cancelled by the channel's signal during the call", async () => {
      let called = 0;
      const t = setup({ mutate: (f) => (f.platform.updateChange = () => { called++; return new Promise(() => undefined); }) });
      const { id } = await t.open();
      const ac = new AbortController();
      const asked = servePlatformQuery(t.ctxOf(ac.signal), req(id));
      await vi.waitFor(() => expect(called).toBe(1));
      ac.abort();
      expect(await asked).toEqual({ outcome: "failed", output: QUERY_TEXT.cancelled });
    });

    it("refuses an invalid request without a plugin call", async () => {
      const t = setup();
      for (const bad of [req(1, { title: "" }), req(1, { title: "a\u0007b" }), req(1, { body: "x".repeat(65_537) }), req(1, { body: "a\0b" }), req(0), { ...req(1), repository: "acme/other" }]) {
        expect(await t.ask(bad), JSON.stringify(bad).slice(0, 60)).toEqual({ outcome: "refused", output: QUERY_TEXT.invalid });
      }
      noCalls(t.fake);
      expect(isPlatformQuery({ op: "edit" })).toBe(true);
    });

    it("is refused without a pull-request.write machine grant, with a deploy key and by policy", async () => {
      const noWrite = setup({ engine: { toolProfile: profileOf({ operations: ["pull-request.read"] }) } });
      const user = setup({ engine: { toolProfile: profileOf({ credential: "repository" }) } });
      const key = setup({ access: { kind: "key", key: "k", url: "u" } });
      const denied = setup({ engine: { policy: { at: () => ({ decisions: [], denied: { reason: "no", denial: undefined } }) } } });
      expect(await noWrite.ask(req(1))).toEqual({ outcome: "refused", output: profileRefusal("pull-request.write") });
      expect((await user.ask(req(1))).outcome).toBe("refused");
      expect(await key.ask(req(1))).toEqual({ outcome: "refused", output: QUERY_TEXT.deployKey });
      expect(await denied.ask(req(1))).toEqual({ outcome: "refused", output: QUERY_TEXT.policy });
      for (const t of [noWrite, user, key, denied]) noCalls(t.fake);
    });

    it("is allowed by a declared machine grant", async () => {
      const t = setup({ engine: { toolProfile: profileOf() } });
      const { id } = await t.open();
      expect((await t.ask(req(id))).outcome).toBe("done");
    });
  });

  describe("limits of a declared tool profile", () => {
    it("allows a machine grant", async () => {
      const t = setup({ engine: { toolProfile: profileOf() }, mutate: (f) => f.setChecks("acme/app", "feat/x", [chk("a", "success")]) });
      expect((await t.ask({ op: "checks", ref: "feat/x" })).outcome).toBe("done");
    });

    it("ends a slow call at the grant's timeoutMs with a fixed failure", async () => {
      const t = setup({ engine: { toolProfile: profileOf({ timeoutMs: 50 }) }, mutate: (f) => (f.platform.reviews = () => new Promise(() => undefined)) });
      const { id } = await t.open();
      const r = await t.ask({ op: "reviews", id });
      expect(r.outcome).toBe("failed");
      expect(r.output).toContain("reviews() did not answer within");
    });

    it("caps the answer at outputCapBytes", async () => {
      const t = setup({ engine: { toolProfile: profileOf({ outputCapBytes: 100 }) } });
      const { id } = await t.open();
      t.fake.addReview("acme/app", id, platformReview("r1", { body: "x".repeat(500) }));
      const r = await t.ask({ op: "reviews", id });
      expect(Buffer.byteLength(r.output)).toBeLessThanOrEqual(100);
      expect(r.output).toContain("[cut:");
      const zero = setup({ engine: { toolProfile: profileOf({ outputCapBytes: 0 }) }, mutate: (f) => f.setChecks("acme/app", "feat/x", [chk("a", "success")]) });
      expect(await zero.ask({ op: "checks", ref: "feat/x" })).toEqual({ outcome: "done", output: "" });
    });

    it("refuses a query over maxConcurrent, and counts it down when the first ends", async () => {
      let release: () => void = () => undefined;
      const t = setup({
        engine: { toolProfile: profileOf({ maxConcurrent: 1 }) },
        mutate: (f) => (f.platform.checks = () => new Promise((resolve) => { release = () => resolve([chk("a", "success")]); })),
      });
      const first = t.ask({ op: "checks", ref: "feat/x" });
      await vi.waitFor(() => expect(runningQueries(t.engine)).toBe(1));
      expect((await t.ask({ op: "checks", ref: "feat/x" })).outcome).toBe("refused");
      release();
      expect((await first).outcome).toBe("done");
      expect(runningQueries(t.engine)).toBe(0);
    });
  });

  describe("refusals call no plugin", () => {
    it("refuses an invalid request", async () => {
      const t = setup();
      for (const req of [null, "x", { op: "nope" }, { op: "checks", ref: "feat/x", repository: "acme/other" }, { op: "reviews", id: 0 }, { op: "comment", id: 1, body: "" }, { op: "comment", id: 1, body: "a\0b" }, { op: "ci-last", commit: "xyz" }, { op: "checks", ref: "-bad" }]) {
        expect(await t.ask(req), JSON.stringify(req)).toEqual({ outcome: "refused", output: QUERY_TEXT.invalid });
      }
      noCalls(t.fake);
    });

    it("fails for a GitHub repository and for a platform no plugin supplies", async () => {
      const gh = setup({ repo: "acme/other" });
      expect(await gh.ask({ op: "checks", ref: "feat/x" })).toEqual({ outcome: "failed", output: QUERY_TEXT.github });
      noCalls(gh.fake);
      const missing = setup({ platformOf: "nowhere" });
      expect(await missing.ask({ op: "checks", ref: "feat/x" })).toEqual({ outcome: "failed", output: missingPlatformText("nowhere") });
      noCalls(missing.fake);
    });

    it("refuses a team's run, an owner without access and a deploy key", async () => {
      const held = setup({ engine: { summary: { runDir: "x", workspace: "team-a", runId: "r1", owner: "u1" } } });
      expect(await held.ask({ op: "checks", ref: "feat/x" })).toEqual({ outcome: "refused", output: QUERY_TEXT.held });
      noCalls(held.fake);
      const refused = setup({ access: { kind: "refused", reason: "secret reason" } });
      expect(await refused.ask({ op: "checks", ref: "feat/x" })).toEqual({ outcome: "refused", output: QUERY_TEXT.noAccess });
      const key = setup({ access: { kind: "key", key: "k", url: "u" } });
      expect(await key.ask({ op: "checks", ref: "feat/x" })).toEqual({ outcome: "refused", output: QUERY_TEXT.deployKey });
      noCalls(refused.fake);
      noCalls(key.fake);
    });

    it("refuses when the policy denies, for each operation including comment", async () => {
      const denied = { at: () => ({ decisions: [], denied: { reason: "no", denial: undefined } }) };
      const t = setup({ engine: { policy: denied } });
      await t.open();
      for (const req of [{ op: "checks", ref: "feat/x" }, { op: "reviews", id: 1 }, { op: "comment", id: 1, body: "x" }, { op: "ci-last", commit: SHA }]) {
        expect(await t.ask(req), req.op).toEqual({ outcome: "refused", output: QUERY_TEXT.policy });
      }
      expect(t.fake.calls).toEqual(["openChange acme/app feat/x"]);
      expect(existsSync(commentsFile(t.data, t.engine.summary.runId))).toBe(false);
    });

    it("asks the policy before any plugin call, with the operation's tool name", async () => {
      const seen: unknown[] = [];
      const t = setup({ engine: { policy: { at: (hook: string, facts: unknown) => (seen.push([hook, facts]), { decisions: [], denied: undefined }) } }, mutate: (f) => f.setChecks("acme/app", "feat/x", [chk("a", "success")]) });
      await t.ask({ op: "checks", ref: "feat/x" });
      expect(seen[0]).toMatchObject(["repository.access", { repository: "acme/app", step: "a", credential: "machine" }]);
    });

    it("refuses a declared profile without the operation or without a machine credential", async () => {
      const noOp = setup({ engine: { toolProfile: profileOf({ operations: ["pull-request.write"] }) } });
      expect((await noOp.ask({ op: "checks", ref: "feat/x" })).outcome).toBe("refused");
      expect((await noOp.ask({ op: "ci-last", commit: SHA })).outcome).toBe("refused");
      const user = setup({ engine: { toolProfile: profileOf({ credential: "repository" }) } });
      expect((await user.ask({ op: "reviews", id: 1 })).outcome).toBe("refused");
      expect((await user.ask({ op: "comment", id: 1, body: "x" })).outcome).toBe("refused");
      noCalls(noOp.fake);
      noCalls(user.fake);
    });
  });

  it("passes on only the contract's fixed words when the plugin throws", async () => {
    const t = setup({ mutate: (f) => (f.platform.checks = () => { throw new Error("secret detail"); }) });
    const r = await t.ask({ op: "checks", ref: "feat/x" });
    expect(r.outcome).toBe("failed");
    expect(r.output).toContain(`code platform "${t.name}": checks() failed`);
    expect(r.output).not.toContain("secret detail");
  });
});

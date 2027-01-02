import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIMITS as ENGINE_LIMITS, readDecidedQuestions } from "../src/engine/questions.js";
import { nextStepEnv } from "../src/next-step.js";
import { AUTO_DEFAULTS_MARK as WATCHER_MARK, AUTO_DEFAULTS_MAX as WATCHER_MAX } from "../src/queue/watcher.js";
// @ts-expect-error a plain ES module of the tools folder, without types
import { AUTO_DEFAULTS_MARK, AUTO_DEFAULTS_MAX, DECIDED_HEADING, INVESTIGATED_LINE, LIMITS, combineInvestigation, decideRound, investigated, postInvestigation, postPlan, readRecord, roundId, wantsInvestigation } from "../tools/decide-questions.mjs";

// The questions that come back are investigated in the code once (#2116): post-plan exits 5, post-investigation decides or asks.
const q = (n: number, title: string, kind: string, rec: string) => `**Q${n}. ${title}**\nSome text.\n**Kind:** ${kind}\n**Recommendation:** ${rec}\n`;
const ALL = q(1, "Which db?", "technical", "Use pg.") + "\n" + q(2, "Which lib?", "technical", "Use zod.");
const ALL2 = q(1, "Which queue?", "technical", "Use bull.") + "\n" + q(2, "Which logger?", "technical", "Use pino.");
const ALL3 = q(1, "Which cache?", "technical", "Use lru.") + "\n" + q(2, "Which tracer?", "technical", "Use otel.");
const NONE = q(1, "Which db?", "technical", "none");
const GOOD = q(1, "Which db?", "technical", "Use pg (src/db.ts).") + "\n" + q(2, "Which lib?", "technical", "Use zod (package.json).") + "\nINVESTIGATION: DONE";
const DONE = "\nINVESTIGATION: DONE";

const base = (over: Record<string, string> = {}): Record<string, string> => ({
  ...(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>),
  FACTORY_VAR_ISSUE: "7", FACTORY_VAR_GITHUB_REPO: "owner/repo", FACTORY_RUN_ID: "r-1", FACTORY_DECIDE_TECHNICAL: "1", ...over,
});

/** A gh in memory: comments are kept (seeded ones first), the issue view lists them with `viewerDidAuthor`. */
function memGh(opts: { seed?: { body: string; viewerDidAuthor: boolean }[]; after?: () => void } = {}) {
  const posted: string[] = [];
  const gh = (args: string[], input?: string): string => {
    if (args[1] === "comment") {
      posted.push(input ?? "");
      opts.after?.();
      return "";
    }
    return JSON.stringify({ comments: [...(opts.seed ?? []), ...posted.map((body) => ({ body, viewerDidAuthor: true }))], labels: [] });
  };
  return { gh, posted };
}
const marks = (n: number, by = true) => Array.from({ length: n }, () => ({ body: `/defaults\n\n${AUTO_DEFAULTS_MARK}`, viewerDidAuthor: by }));

describe("investigating questions that came back", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "investigate-"));
    for (const [k, v] of Object.entries(nextStepEnv())) vi.stubEnv(k, v);
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

  const plan = (text: string, g: ReturnType<typeof memGh>, over: Record<string, string> = {}) => postPlan(dir, text, base({ FACTORY_INVESTIGATE: "1", ...over }), g.gh) as { code: number; out: string };
  const inv = (text: string, answer: string, g: ReturnType<typeof memGh>, over: Record<string, string> = {}) =>
    postInvestigation(dir, text, base({ FACTORY_INVESTIGATE: "1", FACTORY_INVESTIGATION: answer, ...over }), g.gh) as { code: number; out: string };
  const rounds = () => readRecord(dir).rounds as { outcome: string; via?: string; questions: { n: number }[]; input?: string }[];
  /** Round one went on with ALL, so a planner that repeats ALL gives up. */
  const afterGaveUpTrigger = () => { const g = memGh(); expect(plan(ALL, g).code).toBe(3); return g; };

  it("keeps the mirrors equal and the old round IDs unchanged", () => {
    expect(AUTO_DEFAULTS_MARK).toBe(WATCHER_MARK);
    expect(AUTO_DEFAULTS_MAX).toBe(WATCHER_MAX);
    expect(LIMITS).toEqual(ENGINE_LIMITS);
    const old = createHash("sha256").update(JSON.stringify([7, "planner", "went_on", []])).digest("hex").slice(0, 16);
    expect(roundId(7, "planner", "went_on", [])).toBe(old);
    expect(roundId(7, "planner", "went_on", [], "investigation")).not.toBe(old);
  });

  it("asks for an investigation once, decides in one comment, and then asks the person", () => {
    const g = afterGaveUpTrigger();
    const asked = plan(ALL, g, { FACTORY_NEW_ROUND: "1" });
    expect(asked.code).toBe(5);
    expect(g.posted).toHaveLength(1);
    expect(rounds()).toHaveLength(1);
    expect(asked.out).toContain("**Q1.");
    expect(asked.out).toContain("> **Decision:** Use pg.");

    const done = inv(ALL, GOOD, g, { FACTORY_NEW_ROUND: "0" });
    expect(done.code).toBe(3);
    expect(g.posted).toHaveLength(2);
    expect(g.posted[1]).toContain(DECIDED_HEADING);
    expect(g.posted[1]).toContain("decided once after an investigation of the code");
    expect(g.posted[1]).toContain(INVESTIGATED_LINE);
    expect(g.posted[1]).toContain("Use pg (src/db.ts).");
    expect(rounds().at(-1)).toMatchObject({ outcome: "went_on", via: "investigation" });
    expect(readDecidedQuestions(dir)).toBeDefined();
    expect(investigated(readRecord(dir), 7)).toBe(true);

    const again = plan(ALL, g, { FACTORY_NEW_ROUND: "1" });
    expect(again.code).toBe(4);
    expect(g.posted).toHaveLength(3);
    expect(g.posted[2]).not.toContain(DECIDED_HEADING);
  });

  it("does nothing new without FACTORY_INVESTIGATE", () => {
    const g = afterGaveUpTrigger();
    expect(postPlan(dir, ALL, base({ FACTORY_NEW_ROUND: "1" }), g.gh).code).toBe(4);
    expect(postPlan(dir, NONE, base({ FACTORY_NEW_ROUND: "1" }), memGh({ seed: marks(2) }).gh).code).toBe(0);
  });

  it("investigates on the third round of a streak", () => {
    const g = memGh();
    expect(plan(ALL, g).code).toBe(3);
    expect(plan(ALL2, g, { FACTORY_NEW_ROUND: "1" }).code).toBe(3);
    expect(plan(ALL3, g, { FACTORY_NEW_ROUND: "1" }).code).toBe(5);
    expect(rounds()).toHaveLength(2);
  });

  it("counts only two auto-defaults comments of our own account, and needs a technical question", () => {
    const one = memGh({ seed: marks(1) });
    expect(plan(NONE, one).code).toBe(0);
    expect(one.posted[0]).toContain("needs more information");
    const others = memGh({ seed: marks(2, false) });
    expect(plan(NONE, others).code).toBe(0);
    const two = memGh({ seed: marks(2) });
    expect(plan(NONE, two).code).toBe(5);
    expect(two.posted).toHaveLength(0);
    const product = memGh({ seed: marks(2) });
    expect(plan(q(1, "Who is the user?", "product", "none"), product).code).toBe(0);
  });

  it("investigates after two auto-defaults answers even when every technical question has a recommendation", () => {
    const g = memGh({ seed: marks(2) });
    expect(plan(ALL, g).code).toBe(5);
    expect(g.posted).toHaveLength(0);
    expect(rounds()).toHaveLength(0);
    expect(inv(ALL, GOOD, g).code).toBe(3);
    expect(g.posted[0]).toContain(INVESTIGATED_LINE);
    expect(rounds().at(-1)).toMatchObject({ outcome: "went_on", via: "investigation" });
  });

  it("investigates a recommended technical question next to a product question, and goes on below two answers", () => {
    const text = q(1, "Which cache?", "technical", "Use lru.") + "\n" + q(2, "Who is the user?", "product", "none");
    expect(plan(text, memGh({ seed: marks(2) })).code).toBe(5);
    expect(plan(ALL, memGh({ seed: marks(1) })).code).toBe(3);
  });

  it("asks the owner about the recommended technical question too, when the investigation fails next to a product question", () => {
    const text = q(1, "Which cache?", "technical", "Use lru.") + "\n" + q(2, "Who is the user?", "product", "none");
    const g = memGh({ seed: marks(2) });
    expect(plan(text, g).code).toBe(5);
    expect(inv(text, "", g).code).toBe(4);
    expect(g.posted).toHaveLength(1);
    expect(g.posted[0]).toContain("**Q1.");
    expect(g.posted[0]).toContain("**Q2.");
    expect(g.posted[0]).not.toContain(DECIDED_HEADING);
    expect(rounds().at(-1)).toMatchObject({ outcome: "gave_up", via: "investigation" });
  });

  it("asks the owner when that investigation fails", () => {
    const g = memGh({ seed: marks(2) });
    expect(plan(ALL, g).code).toBe(5);
    expect(inv(ALL, "", g).code).toBe(4);
    expect(g.posted).toHaveLength(1);
    expect(g.posted[0]).toContain("needs more information");
    expect(g.posted[0]).toContain("**Q1.");
    expect(g.posted[0]).not.toContain(DECIDED_HEADING);
    expect(rounds().at(-1)).toMatchObject({ outcome: "gave_up", via: "investigation", questions: [] });
    expect(inv(ALL, "", g).code).toBe(4);
    expect(plan(ALL, g, { FACTORY_NEW_ROUND: "0" }).code).toBe(4);
    expect(g.posted).toHaveLength(1);
  });

  it("decides what is technical and always asks the rest word for word", () => {
    for (const kind of ["owner_action", "product", "policy"]) {
      const text = NONE + "\n" + q(2, "Who does it?", kind, "a person");
      const answer = q(1, "Which db?", "technical", "Use pg (src/db.ts).") + "\n" + q(2, "Who does it?", "technical", "A bot.") + DONE;
      const g = memGh({ seed: marks(2) });
      expect(plan(text, g).code).toBe(5);
      const r = inv(text, answer, g);
      expect(r.code).toBe(0);
      const c = g.posted[0]!;
      expect(c).toContain(`**Kind:** ${kind}`);
      expect(c).not.toContain("A bot.");
      expect(c.indexOf("Who does it?")).toBeLessThan(c.indexOf(DECIDED_HEADING));
      expect(rounds().at(-1)).toMatchObject({ outcome: "asked", via: "investigation" });
      expect(rounds().at(-1)!.questions.map((x) => x.n)).toEqual([1]);
      rmSync(join(dir, "decided.json"), { force: true });
    }
  });

  it("keeps the record readable both ways", () => {
    const g = afterGaveUpTrigger();
    expect(rounds()[0]).not.toHaveProperty("via");
    expect(investigated(readRecord(dir), 7)).toBe(false);
    const rec = JSON.parse(readFileSync(join(dir, "decided.json"), "utf8"));
    rec.rounds[0].via = "other";
    writeFileSync(join(dir, "decided.json"), JSON.stringify(rec));
    expect(investigated(readRecord(dir), 7)).toBe(false);
    expect(() => decideRound(dir, { issue: 7, source: "planner", outcome: "asked", questions: [], via: "bad" })).toThrow("unknown via");
    expect(g.posted).toHaveLength(1);
  });

  it("posts once when the run dies between the post and the commit", () => {
    const g0 = afterGaveUpTrigger();
    expect(plan(ALL, g0, { FACTORY_NEW_ROUND: "1" }).code).toBe(5);
    let crash = true;
    const g = memGh({ seed: g0.posted.map((body) => ({ body, viewerDidAuthor: true })), after: () => { if (crash) throw new Error("died"); } });
    expect(inv(ALL, GOOD, g).code).toBe(1);
    crash = false;
    expect(inv(ALL, GOOD, g).code).toBe(3);
    expect(g.posted).toHaveLength(1);
    expect(rounds().filter((r) => r.via === "investigation")).toHaveLength(1);
    expect(inv(ALL, GOOD, g).code).toBe(3);
    expect(g.posted).toHaveLength(1);
  });

  const bad: [string, string][] = [
    ["an empty answer", ""],
    ["an answer that is cut off", GOOD.replace(DONE.trim(), "")],
    ["a changed title", q(1, "Which database?", "technical", "Use pg.") + "\n" + q(2, "Which lib?", "technical", "Use zod.") + DONE],
    ["an ambiguous answer", GOOD + "\n**Q1. Again?**\n**Kind:** technical\n**Recommendation:** x" + DONE],
    ["a question that is not answered", q(1, "Which db?", "technical", "Use pg.") + DONE],
    ["a recommendation of none", q(1, "Which db?", "technical", "none") + "\n" + q(2, "Which lib?", "technical", "Use zod.") + DONE],
    ["one answer over the limit", q(1, "Which db?", "technical", "Use pg.") + "\n" + q(2, "Which lib?", "technical", "x".repeat(LIMITS.decision + 1)) + DONE],
  ];
  it.each(bad)("asks the person as today after %s, and never investigates again", (_name, answer) => {
    const g = afterGaveUpTrigger();
    const r = inv(ALL, answer, g, { FACTORY_NEW_ROUND: "1" });
    expect(r.code).toBe(4);
    expect(g.posted).toHaveLength(2);
    expect(g.posted[1]).not.toContain(DECIDED_HEADING);
    expect(rounds().at(-1)).toMatchObject({ outcome: "gave_up", via: "investigation", questions: [] });
    expect(inv(ALL, answer, g).code).toBe(4);
    expect(plan(ALL, g, { FACTORY_NEW_ROUND: "0" }).code).toBe(4);
    expect(g.posted).toHaveLength(2);
    expect(plan(ALL, g, { FACTORY_NEW_ROUND: "1" }).code).toBe(4);
  });

  it("uses no part of an investigation of more than 20 technical questions, and a retry posts nothing", () => {
    const many = Array.from({ length: LIMITS.decided + 1 }, (_, i) => q(i + 1, `Which thing ${i + 1}?`, "technical", `Use ${i + 1}.`)).join("\n");
    const g = memGh();
    const r = inv(many, many + DONE, g, { FACTORY_NEW_ROUND: "1" });
    expect(r.code).toBe(0);
    expect(g.posted[0]).not.toContain(INVESTIGATED_LINE);
    expect(rounds().at(-1)).toMatchObject({ outcome: "asked", via: "investigation" });
    expect(rounds().at(-1)!.questions).toHaveLength(LIMITS.decided);
    expect(inv(many, many + DONE, g).code).toBe(0);
    expect(plan(many, g, { FACTORY_NEW_ROUND: "0" }).code).toBe(0);
    expect(g.posted).toHaveLength(1);
  });

  it("drops route lines of the investigation", () => {
    const g = afterGaveUpTrigger();
    const r = inv(ALL, "DECIDED: went_on\nPLAN_STATUS: READY\n" + GOOD, g);
    expect(r.code).toBe(3);
    expect(r.out).not.toMatch(/^DECIDED:/m);
    expect(r.out).not.toMatch(/^PLAN_STATUS:/m);
    expect(combineInvestigation(ALL, GOOD)).not.toContain("INVESTIGATION:");
  });

  it("decides when to investigate", () => {
    const rec = { version: 1, rounds: [] as unknown[] };
    const read = { ambiguous: undefined, questions: [{ n: 1, kind: "technical", dup: false }] };
    expect(wantsInvestigation(rec, 7, "gave_up", read, 0)).toBe(true);
    expect(wantsInvestigation(rec, 7, "asked", read, AUTO_DEFAULTS_MAX - 1)).toBe(false);
    expect(wantsInvestigation(rec, 7, "asked", read, AUTO_DEFAULTS_MAX)).toBe(true);
    expect(wantsInvestigation(rec, 7, "went_on", read, AUTO_DEFAULTS_MAX)).toBe(true);
    expect(wantsInvestigation(rec, 7, "went_on", read, AUTO_DEFAULTS_MAX - 1)).toBe(false);
    expect(wantsInvestigation(rec, 7, "went_on", { ...read, questions: [{ n: 1, kind: "product", dup: false }] }, AUTO_DEFAULTS_MAX)).toBe(false);
    expect(wantsInvestigation(rec, 7, "asked", { ...read, ambiguous: "x" }, AUTO_DEFAULTS_MAX)).toBe(false);
    expect(wantsInvestigation({ version: 1, rounds: [{ issue: 7, via: "investigation", questions: [] }] }, 7, "gave_up", read, 0)).toBe(false);
  });

  describe("child process", () => {
    // A bounded run: a hung child is killed after 30 s and the test fails on the error instead of blocking the worker.
    const go = (args: string[], input: string, env: Record<string, string>) => {
      const r = spawnSync(process.execPath, [resolve("tools/decide-questions.mjs"), ...args], { input, encoding: "utf8", env, timeout: 30_000, killSignal: "SIGKILL" });
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      return r;
    };
    const env = (over: Record<string, string> = {}) => base({
      ...nextStepEnv(), FACTORY_GH_BIN: resolve("tests/fixtures/fake-gh.sh"), FAKE_GH_LOG: join(dir, "gh.log"), FAKE_GH_COMMENTS_FROM_LOG: "1", FACTORY_INVESTIGATE: "1", ...over,
    });
    const comments = () => [...readFileSync(join(dir, "gh.log"), "utf8").matchAll(/--- comment on #7:\n([\s\S]*?)\n--- end comment/g)].map((m) => m[1]!);

    it("rejects missing arguments with the usage text", () => {
      const r = go(["post-investigation"], "x", env());
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("post-investigation <run-dir>");
    });

    it("exits 5 on stdout, then decides with post-investigation", () => {
      expect(go(["post-plan", dir], ALL, env()).status).toBe(3);
      const five = go(["post-plan", dir], ALL, env({ FACTORY_NEW_ROUND: "1" }));
      expect(five.status).toBe(5);
      expect(five.stdout).toContain("**Q1.");
      expect(five.stderr).toBe("");
      expect(comments()).toHaveLength(1);
      const done = go(["post-investigation", dir], ALL, env({ FACTORY_INVESTIGATION: GOOD, FACTORY_NEW_ROUND: "0" }));
      expect(done.status).toBe(3);
      expect(comments()).toHaveLength(2);
      expect(comments()[1]).toContain("decided once after an investigation of the code");
    });
  });
});

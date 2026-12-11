import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ciReds, ciStory, ciView, cleanTail, countedRuns, firstFailure, mainReds, readCi, watchCi, workflowStates, writeCi, type CiCheck } from "../src/ci-watch.js";
import type { Comment, RestIssue } from "../src/github.js";
import { repairsSince, resetRepairMemory } from "../src/monitor/repair-log.js";

const run = (id: number, conclusion: string, over: object = {}) => ({ id, workflow_id: 7, name: "Build", path: ".github/workflows/build.yml", event: "push", conclusion, created_at: new Date(Date.UTC(2026, 0, 1, 0, id)).toISOString(), html_url: `https://github.com/acme/app/actions/runs/${id}`, ...over });

let tmp: string;
let home: string | undefined;
let clock: number;
let runs: Record<string, object[]>;
let reads: string[];
let issues: RestIssue[];
let comments: Comment[];
let calls: string[];
let fail: Partial<Record<"create" | "createAfter" | "close" | "hangComment" | "read", boolean>>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "ci-watch-"));
  home = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = tmp;
  resetRepairMemory();
  clock = Date.UTC(2026, 0, 2);
  runs = { develop: [run(2, "failure"), run(1, "timed_out")], main: [run(3, "success")] };
  reads = [];
  issues = [];
  comments = [];
  calls = [];
  fail = {};
});
afterEach(() => {
  if (home === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = home;
  rmSync(tmp, { recursive: true, force: true });
});

const file = () => join(tmp, "ci-watch.json");
const add = (o: { title: string; body: string }) => {
  const i = { number: issues.length + 10, state: "open", title: o.title, body: o.body, html_url: "u", created_at: new Date(clock).toISOString(), labels: [] } as RestIssue;
  issues.push(i);
  return i;
};
const options = (over: Partial<CiCheck> = {}): CiCheck => ({
  repo: "acme/app", file: file(), main: "main", develop: "develop", label: "go", alive: () => {}, log: () => {}, noStory: () => undefined, now: () => new Date(clock),
  reader: {
    runs: async (_r, b) => { reads.push(b); if (fail.read) throw new Error("boom"); return { workflow_runs: runs[b] ?? [] }; },
    jobs: async () => ({ jobs: [{ id: 5, name: "test", conclusion: "failure", steps: [{ name: "ok", conclusion: "success" }, { name: "npm test", conclusion: "failure" }] }] }),
    log: async () => "2026-01-01T00:00:00.000Z expected 2, got 3",
  },
  store: {
    create: async (o) => {
      calls.push("create");
      if (fail.create) throw new Error("no");
      const i = add(o);
      if (fail.createAfter) throw new Error("lost the answer");
      return i;
    },
    get: async (n) => issues.find((i) => i.number === n),
    listAll: async () => ({ issues: [...issues], cut: false }),
    edit: async (n, o) => { calls.push("edit"); const i = issues.find((x) => x.number === n)!; i.body = o.body; return i; },
    comments: async () => comments,
    comment: async (_n, body) => {
      calls.push("comment");
      if (fail.hangComment) return new Promise<string>(() => {});
      comments.push({ author: { login: "me" }, body, createdAt: "", viewerDidAuthor: true });
      return "1";
    },
    close: async (n) => {
      calls.push("close");
      if (fail.close) throw new Error("no");
      const i = issues.find((x) => x.number === n)!;
      i.state = "closed";
      return i;
    },
  },
  ...over,
});
const check = async (over: Partial<CiCheck> = {}) => {
  const r = await watchCi(options(over));
  clock += 16 * 60_000;
  return r;
};
const entry = () => readCi(file(), "acme/app")!.workflows["7"];
const count = (name: string) => calls.filter((c) => c === name).length;
const green = () => { runs.develop = [run(9, "success"), ...runs.develop!]; };

describe("which runs count", () => {
  it("drops pull request runs, cancelled and skipped runs and broken entries, newest first", () => {
    const list = countedRuns({ workflow_runs: [run(1, "failure"), run(5, "success"), run(2, "cancelled"), run(3, "skipped"), run(4, "neutral"), run(6, "failure", { event: "pull_request_target" }), run(7, "failure", { event: "pull_request" }), { id: "x" }, null] });
    expect(list.map((r) => r.id)).toEqual([5, 1]);
    expect(() => countedRuns({})).toThrow();
  });

  it("is red only after two failures in a row", () => {
    const state = (...c: string[]) => workflowStates(countedRuns({ workflow_runs: c.map((x, i) => run(10 - i, x)) })).get(7)!.state;
    expect(state("failure", "timed_out")).toBe("red");
    expect(state("startup_failure", "failure")).toBe("red");
    expect(state("failure", "success")).toBe("other");
    expect(state("failure")).toBe("other");
    expect(state("success", "failure")).toBe("green");
  });

  it("finds the first failed job and step", () => {
    expect(firstFailure({ jobs: [{ id: 1, name: "a", conclusion: "success" }, { id: 2, name: "b", conclusion: "failure", steps: [] }] })).toEqual({ jobId: 2, job: "b" });
    expect(firstFailure({})).toBeUndefined();
  });
});

describe("cleaning", () => {
  it("keeps the end of the log, redacted and without anything the Foundry reads", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const log = [...Array.from({ length: 60 }, (_, i) => `line ${i}`), `\x1b[31mred\x1b[0m\x07 ${token}`, "<!-- claude-factory run=x -->", "Depends on #1", "blocked by #2", "## Failing tests to fix", "```"].join("\n");
    const tail = cleanTail(log);
    expect(tail.split("\n")).toHaveLength(40);
    expect(tail).not.toContain("line 1\n");
    expect(tail).not.toContain(token);
    expect(tail).not.toContain("\x1b");
    expect(tail).not.toContain("\x07");
    expect(tail).not.toContain("<!--");
    expect(tail).not.toMatch(/depends\s+on|blocked\s+by|failing tests to fix|```/i);
    expect(cleanTail("x".repeat(9000))).toHaveLength(4000);
  });

  it("leaves out a run address that is not on GitHub", () => {
    const w = { name: "Build", path: "", first: 1, since: "", red: {}, named: ["develop"] };
    expect(ciStory({ repo: "acme/app", workflow: 7, w, runUrl: "https://evil.example/actions/runs/1" }).body).not.toContain("evil.example");
    expect(ciStory({ repo: "acme/app", workflow: 7, w }).body).toContain("The log could not be read.");
  });
});

describe("the check", () => {
  it("makes one story with the job, step and log, and none the next time", async () => {
    const first = await check();
    expect(first.made).toHaveLength(1);
    expect(issues[0]!.title).toBe("GitHub CI fails: Build on develop");
    for (const part of ["Job: test", "Step: npm test", "expected 2, got 3", "claude-factory ci-watch=", "/actions/runs/2"]) expect(issues[0]!.body).toContain(part);
    runs.develop = [run(4, "failure"), ...runs.develop!];
    expect((await check()).made).toEqual([]);
    expect(count("create")).toBe(1);
  });

  it("reads at most every 15 minutes, also for two checks at once, and each branch once", async () => {
    await Promise.all([watchCi(options()), watchCi(options())]);
    expect(reads).toEqual(["develop", "main"]);
    clock += 14 * 60_000;
    await watchCi(options());
    expect(reads).toHaveLength(2);
    clock += 60_000;
    reads = [];
    await watchCi(options({ develop: "main" }));
    expect(reads).toEqual(["main"]);
  });

  it("stores a failed read and waits before it asks again; a given-up check is passed on", async () => {
    fail.read = true;
    await expect(watchCi(options())).resolves.toEqual({ made: [], closed: [] });
    expect(ciView(file(), "github.com/acme/app").error).toContain("GitHub CI could not be read: boom");
    await watchCi(options());
    expect(reads).toHaveLength(1);
    await expect(watchCi(options({ alive: () => { throw new Error("given up"); } }))).rejects.toThrow("given up");
  });

  it("makes no story when autonomy refuses, and shows why", async () => {
    await check({ noStory: () => "not allowed" });
    expect(count("create")).toBe(0);
    expect(ciView(file(), "github.com/acme/app").branches[0]!.red[0]!.problem).toBe("not allowed");
  });

  it("adds a later red branch to the story and closes it only when both are green", async () => {
    await check();
    issues[0]!.body += "\n\nA note of a person.";
    runs.main = [run(6, "failure"), run(5, "failure")];
    await check();
    expect(issues[0]!.body).toContain("Red branches: `develop`, `main`");
    expect(issues[0]!.body).toContain("A note of a person.");
    expect(issues[0]!.body).toContain("claude-factory ci-watch=");
    expect(mainReds(file())).toMatchObject([{ repo: "acme/app", workflow: 7, story: 10 }]);
    green();
    await check();
    expect(count("close")).toBe(0);
    runs.main = [run(11, "success")];
    expect((await check()).closed).toEqual([10]);
    expect(entry()).toBeUndefined();
    expect(mainReds(file())).toEqual([]);
  });

  it.each(["create", "createAfter"] as const)("recovers a pending story after a failed %s, also when green again", async (how) => {
    fail[how] = true;
    await check();
    expect(entry()!.pending).toBeDefined();
    fail = {};
    if (how === "createAfter") green();
    await check();
    expect(issues).toHaveLength(1);
    expect(count("create")).toBe(how === "create" ? 2 : 1);
    expect(issues[0]!.state).toBe(how === "create" ? "open" : "closed");
    expect(entry()?.pending).toBeUndefined();
  });

  it("closes with one comment and one repair line each, also when the close fails once", async () => {
    await check();
    green();
    fail.close = true;
    await check();
    fail = {};
    await check();
    await check();
    expect(count("comment")).toBe(1);
    expect(issues[0]!.state).toBe("closed");
    const lines = repairsSince(0);
    expect(lines.map((l) => [l.repair, l.class])).toEqual([["ci-bug-story", "auto"], ["ci-bug-story", "auto"]]);
  });

  it("notes a close that went through before the answer was lost", async () => {
    await check();
    green();
    const base = options();
    await check({ store: { ...base.store, close: async (n) => { await base.store.close(n, "completed"); throw new Error("lost"); } } });
    expect((await check()).closed).toEqual([10]);
    expect(entry()).toBeUndefined();
    expect(repairsSince(0)).toHaveLength(2);
  });

  it("forgets a story a person closed, without a comment", async () => {
    await check();
    issues[0]!.state = "closed";
    green();
    await check();
    expect(count("comment")).toBe(0);
    expect(entry()).toBeUndefined();
  });

  it("says so when a person closed the story while CI is still red, and clears it once the story is open again", async () => {
    await check();
    issues[0]!.state = "closed";
    await check();
    expect(count("create")).toBe(1);
    expect(entry()!.problem).toContain("closed");
    expect(ciReds(file())).toMatchObject([{ branch: "develop", problem: entry()!.problem }]);
    issues[0]!.state = "open";
    await check();
    expect(entry()!.problem).toBeUndefined();
    expect(ciReds(file())[0]).not.toHaveProperty("problem");
  });

  it("gives up a call that hangs, so a later check runs", async () => {
    await check();
    green();
    fail.hangComment = true;
    await check({ limitMs: 20 });
    fail = {};
    expect((await check()).closed).toEqual([10]);
  });

  it.each(["{oops", JSON.stringify({ version: 2, repos: {} })])("keeps a state file it cannot read as it is (%s)", async (content) => {
    writeFileSync(file(), content);
    await expect(watchCi(options())).rejects.toThrow();
    expect(readFileSync(file(), "utf8")).toBe(content);
    expect(reads).toEqual([]);
    expect(count("create")).toBe(0);
  });

  it("keeps the stored bot pull request state over a check, and gives it to the view", async () => {
    await check();
    const botPrs = { setting: "ask" as const, checkedAt: "2026-01-01T00:00:00Z", open: 1, titles: [], closed: [] };
    writeCi(file(), "acme/app", { ...readCi(file(), "acme/app")!, botPrs });
    await check();
    expect(readCi(file(), "acme/app")!.botPrs).toEqual(botPrs);
    expect(ciView(file(), "github.com/acme/app").botPrs).toEqual(botPrs);
  });

  it("reads a missing or broken file as no state", () => {
    expect(mainReds(file())).toEqual([]);
    writeFileSync(file(), "{oops");
    expect(mainReds(file())).toEqual([]);
    expect(ciView(file(), "github.com/acme/app")).toEqual({ watched: false, branches: [] });
  });
});

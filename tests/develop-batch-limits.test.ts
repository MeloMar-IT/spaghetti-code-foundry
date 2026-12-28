import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error a tool without types
import { counts, held, MAX_TESTS, redLimit, tooLong } from "../tools/develop-batch.mjs";
// @ts-expect-error a tool without types
import { batchStop, countResult, githubTries, noteGithubTry, ranHere, tally, TRIES_FILE, writeHelperFlag } from "../tools/batch-limits.mjs";

// The limits of the batch search (#1864), as plain functions with a fake clock: no git, no shell, no process.
const MIN = 60_000;
const T0 = 1_000_000_000_000;

afterEach(() => {
  delete process.env.FACTORY_BATCH_RED_LIMIT_SEC;
  delete process.env.FACTORY_BATCH_DEADLINE_SEC;
});

describe("batch search: the limits", () => {
  it("stops 30 min after the first red result, and not before", () => {
    const s = { id: "r1", started: T0, redAt: T0 + 10 * MIN, tests: 2 };
    expect(tooLong(s, T0 + 39 * MIN)).toBe("");
    expect(tooLong(s, T0 + 41 * MIN + 1)).toContain("more than 30 min after the first red test run");
  });

  it("with no red result, only the deadline and the run count stop it", () => {
    const s = { id: "r1", started: T0, tests: 1 };
    expect(tooLong(s, T0 + 120 * MIN)).toBe("");
    expect(tooLong(s, T0 + 4 * 60 * MIN + 1)).toBe("the batch took too long");
  });

  it("FACTORY_BATCH_RED_LIMIT_SEC and FACTORY_BATCH_DEADLINE_SEC change the limits; a bad value keeps the default", () => {
    process.env.FACTORY_BATCH_RED_LIMIT_SEC = "60";
    expect(redLimit()).toBe(60_000);
    expect(tooLong({ started: T0, redAt: T0 }, T0 + 61_000)).toContain("more than 1 min");
    process.env.FACTORY_BATCH_RED_LIMIT_SEC = "soon";
    expect(redLimit()).toBe(30 * MIN);
    process.env.FACTORY_BATCH_DEADLINE_SEC = "600";
    expect(tooLong({ started: T0 }, T0 + 11 * MIN)).toBe("the batch took too long");
  });

  it(`stops at ${MAX_TESTS} test runs, and a state without a count is not stopped`, () => {
    expect(MAX_TESTS).toBe(12);
    expect(tooLong({ started: T0, tests: MAX_TESTS }, T0)).toBe(`the search needed ${MAX_TESTS} test runs`);
    expect(tooLong({ started: T0 }, T0)).toBe("");
  });
});

describe("batch search: the held line", () => {
  it("a state saved by an older version has no counts: the line says zero", () => {
    expect(counts({ id: "r1" })).toMatchObject({ tests: 0, runs: { github: 0, here: 0, reused: 0 } });
    expect(held({ id: "r1", started: T0 }, T0 + 5 * MIN)).toBe(
      "batch r1: develop held for 5 min by the batch search, 0 test runs (0 on GitHub, 0 on this computer)",
    );
  });

  it("counts the runs on GitHub, on this computer and the reused answers", () => {
    const s = { id: "r2", started: T0, runs: { github: 2, here: 1, reused: 1 }, tests: 3 };
    expect(held(s, T0 + 3 * MIN)).toBe(
      "batch r2: develop held for 3 min by the batch search, 3 test runs (2 on GitHub, 1 on this computer, 1 answer reused)",
    );
  });
});

// #1867: every full test run counts when it starts. The helper writes a ledger line for each GitHub try, `ran` counts a run here.
describe("batch search: counting every test run", () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), "batch-limits-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      chmodSync(d, 0o700);
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("the ledger counts the tries from `since` on and skips broken lines", () => {
    const d = tmp();
    expect(githubTries(d, T0)).toBe(0); // no file
    noteGithubTry(d, "a".repeat(40), T0 - 1);
    noteGithubTry(d, "b".repeat(40), T0);
    noteGithubTry(d, "c".repeat(40), T0 + 5);
    appendFileSync(join(d, TRIES_FILE), 'not json\n{"at":"soon"}\n{"at":null}\n');
    expect(githubTries(d, T0)).toBe(2);
    expect(githubTries(d, "x")).toBe(0);
  });

  it("a partial last line does not swallow the next entry", () => {
    const d = tmp();
    writeFileSync(join(d, TRIES_FILE), `{"sha":"x","at":${T0}}\n{"sha":"y","at`);
    noteGithubTry(d, "z".repeat(40), T0 + 1);
    expect(githubTries(d, T0)).toBe(2);
  });

  it("a ledger that is a symlink or a folder is refused: nothing is read, a try is not written", () => {
    const d = tmp();
    const real = join(d, "real.jsonl");
    writeFileSync(real, `{"sha":"x","at":${T0}}\n`);
    symlinkSync(real, join(d, TRIES_FILE));
    expect(githubTries(d, T0)).toBe(0);
    expect(() => noteGithubTry(d, "a".repeat(40), T0)).toThrow();
    const f = tmp();
    mkdirSync(join(f, TRIES_FILE));
    expect(githubTries(f, T0)).toBe(0);
    expect(() => noteGithubTry(f, "a".repeat(40), T0)).toThrow();
  });

  it("tally: a state of an older version keeps its saved GitHub count as the baseline", () => {
    const s = tally({ id: "r1", started: T0, runs: { github: 3, here: 1, reused: 0 }, tests: 4 }, 2);
    expect(s.ledgerBase).toBe(3);
    expect(s.runs.github).toBe(5);
    expect(s.tests).toBe(6);
    // Read again after it was saved: the baseline stays, the ledger is not counted twice.
    expect(tally(s, 2).runs.github).toBe(5);
    expect(tally({ id: "r2", started: T0, ledgerBase: 0 }, 1)).toMatchObject({ tests: 1, runs: { github: 1, here: 0 } });
    expect(tally({ id: "r3", started: T0, ledgerBase: -4, runs: { github: "x", here: 2.5 } }, Number.NaN)).toMatchObject({ ledgerBase: 0, tests: 0 });
  });

  it("tally: upgrade, rollback, upgrade keeps what an older version counted for GitHub", () => {
    const save = (x: object) => JSON.parse(JSON.stringify(x));
    let s = save(tally({ id: "r1", started: T0, runs: { github: 0, here: 0, reused: 0 }, ledgerBase: 0, ledgerTries: 0, tests: 0 }, 2));
    expect(s).toMatchObject({ ledgerTries: 2, runs: { github: 2 } });
    s.runs.github++; // an older version counts one GitHub run itself
    s.tests++;
    s = save(tally(s, 2));
    expect(s).toMatchObject({ ledgerBase: 1, runs: { github: 3 }, tests: 3 });
    s = save(tally(s, 3));
    expect(s.runs.github).toBe(4);
    expect(tally(save(s), 3).runs.github).toBe(4);
  });

  it("tally: a state without a valid `ledgerTries` keeps its saved count and counts new ledger tries on top", () => {
    expect(tally({ ledgerBase: 0, runs: { github: 2 } }, 3).runs.github).toBe(5); // ASSUMED over-count, see tally()
    const s = tally({ ledgerBase: 0, runs: { github: 5 } }, 2);
    expect(s).toMatchObject({ ledgerBase: 5, ledgerTries: 2, runs: { github: 7 } });
    for (const bad of [-1, "x", 2.5]) {
      expect(tally({ ledgerBase: 0, ledgerTries: bad, runs: { github: 2 } }, 3).runs.github).toBe(5);
    }
  });

  it("batchStop: a rolled-back state without `ledgerTries` cannot admit a thirteenth run", () => {
    const d = tmp();
    writeFileSync(join(d, "batch.json"), JSON.stringify({ started: T0, ledgerBase: 0, runs: { github: 11, here: 0 } }));
    expect(batchStop(d, T0 + 1000)).toBe(""); // 11 counted: one more try is allowed
    noteGithubTry(d, "a".repeat(40), T0 + 1);
    expect(batchStop(d, T0 + 1000)).toContain("the search needed 12 test runs");
    noteGithubTry(d, "b".repeat(40), T0 + 2); // the ledger grows, the file is not saved again
    const s = JSON.parse(readFileSync(join(d, "batch.json"), "utf8"));
    expect(tally(s, githubTries(d, T0)).tests).toBe(13); // 11 counted by the old version + 2 ledger tries
    expect(batchStop(d, T0 + 1000)).toContain("the search needed 12 test runs");
  });

  it("batchStop: a rolled-back state stops at 12 runs", () => {
    const d = tmp();
    writeFileSync(join(d, "batch.json"), JSON.stringify({ started: T0, ledgerBase: 0, ledgerTries: 0, runs: { github: 11, here: 0 } }));
    expect(batchStop(d, T0 + 1000)).toBe("");
    noteGithubTry(d, "a".repeat(40), T0 + 1);
    expect(batchStop(d, T0 + 1000)).toContain("the search needed 12 test runs");
  });

  it("ranHere then the result counts a run here once; a result without `ran` counts once; github adds nothing", () => {
    const counted = countResult(ranHere({ id: "r1", started: T0 }), "here");
    expect(counted).toMatchObject({ tests: 1, runs: { here: 1 } });
    expect(counted.ran).toBeUndefined();
    expect(countResult(ranHere(ranHere({ id: "r1" })), "here")).toMatchObject({ tests: 2, runs: { here: 2 } }); // a run once more
    expect(countResult({ id: "r1" }, "here")).toMatchObject({ tests: 1, runs: { here: 1 } });
    expect(countResult({ id: "r1" }, "github")).toMatchObject({ tests: 0, runs: { github: 0, here: 0 } });
    expect(countResult({ id: "r1" }, "reused")).toMatchObject({ tests: 0, runs: { reused: 1 } });
  });

  it("batchStop: no batch, a finished batch and a broken record stop nothing; a limit stops", () => {
    const d = tmp();
    expect(batchStop(d, T0)).toBe("");
    writeFileSync(join(d, "batch.json"), "{ broken");
    expect(batchStop(d, T0)).toBe("");
    writeFileSync(join(d, "batch.json"), "[1]");
    expect(batchStop(d, T0)).toBe("");
    writeFileSync(join(d, "batch.json"), JSON.stringify({ id: "r1", started: T0, done: true }));
    expect(batchStop(d, T0 + 5 * 60 * MIN)).toBe("");
    writeFileSync(join(d, "batch.json"), JSON.stringify({ id: "r1", started: T0, runs: { github: 0, here: 0, reused: 0 }, ledgerBase: 0, tests: 0 }));
    expect(batchStop(d, T0 + MIN)).toBe("");
    expect(batchStop(d, T0 + 5 * 60 * MIN)).toBe("the batch took too long");
  });

  it("batchStop counts the ledger: 12 tries stop the search, tries before the batch started do not", () => {
    const d = tmp();
    writeFileSync(join(d, "batch.json"), JSON.stringify({ id: "r1", started: T0 }));
    noteGithubTry(d, "a".repeat(40), T0 - 10);
    for (let i = 0; i < 11; i++) noteGithubTry(d, "a".repeat(40), T0 + i);
    expect(batchStop(d, T0 + MIN)).toBe("");
    noteGithubTry(d, "b".repeat(40), T0 + 20);
    expect(batchStop(d, T0 + MIN)).toBe(`the search needed ${MAX_TESTS} test runs`);
  });

  it("develop-batch ran: counts the run, and exits non-zero when it cannot be recorded", () => {
    const d = tmp();
    const env = { ...process.env, FACTORY_RUN_ID: "r1", FACTORY_TOOLS: resolve("tools") };
    const ran = () => spawnSync("node", [resolve("tools/develop-batch.mjs"), "ran", d], { env, encoding: "utf8" });
    writeFileSync(join(d, "batch.json"), JSON.stringify({ id: "r1", started: Date.now(), items: [] }));
    expect(ran().status).toBe(0);
    expect(JSON.parse(readFileSync(join(d, "batch.json"), "utf8"))).toMatchObject({ tests: 1, runs: { here: 1 } });
    chmodSync(d, 0o500); // the batch record cannot be replaced
    const failed = ran();
    chmodSync(d, 0o700);
    if (process.getuid?.() !== 0) {
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain("could not be counted");
    }
  });
});

// #1867 (review): a link planted at a file the helper writes is never written through; a local run is not started past a limit.
describe("batch search: links and the limits of a local run", () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), "batch-links-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("the helper flag replaces a planted link and never writes through it", () => {
    const d = tmp();
    const target = join(d, "keep.txt");
    writeFileSync(target, "untouched\n");
    symlinkSync(target, join(d, "batch-github-helper"));
    writeHelperFlag(d);
    expect(readFileSync(target, "utf8")).toBe("untouched\n");
    expect(lstatSync(join(d, "batch-github-helper")).isFile()).toBe(true);
    writeHelperFlag(d); // written again: an existing flag is fine
    expect(existsSync(join(d, "batch-github-helper"))).toBe(true);
  });

  it("a ledger that is a link is refused, and the file behind it is not written", () => {
    const d = tmp();
    const target = join(d, "keep.txt");
    writeFileSync(target, "untouched\n");
    symlinkSync(target, join(d, TRIES_FILE));
    expect(() => noteGithubTry(d, "a".repeat(40), T0)).toThrow();
    expect(readFileSync(target, "utf8")).toBe("untouched\n");
  });

  it("a local run is refused once the deadline has passed, and its count is not raised", () => {
    const d = tmp();
    const env = { ...process.env, FACTORY_RUN_ID: "r1", FACTORY_TOOLS: resolve("tools") };
    const ran = () => spawnSync("node", [resolve("tools/develop-batch.mjs"), "ran", d], { env, encoding: "utf8" });
    writeFileSync(join(d, "batch.json"), JSON.stringify({ id: "r1", started: Date.now() - 5 * 3600_000, items: [] }));
    const r = ran();
    expect(r.status).toBe(6);
    expect(r.stdout).toContain("the batch took too long");
    expect(JSON.parse(readFileSync(join(d, "batch.json"), "utf8")).runs).toBeUndefined();
  });

  it("a local retry is refused when the run count is at its limit (the 12th run is the last one)", () => {
    const d = tmp();
    const env = { ...process.env, FACTORY_RUN_ID: "r1", FACTORY_TOOLS: resolve("tools") };
    const ran = () => spawnSync("node", [resolve("tools/develop-batch.mjs"), "ran", d], { env, encoding: "utf8" });
    writeFileSync(join(d, "batch.json"), JSON.stringify({ id: "r1", started: Date.now(), ledgerBase: 0, runs: { github: 0, here: 11, reused: 0 }, tests: 11 }));
    expect(ran().status).toBe(0); // the 12th run
    const refused = ran(); // its retry
    expect(refused.status).toBe(6);
    expect(refused.stdout).toContain(`the search needed ${MAX_TESTS} test runs`);
    expect(JSON.parse(readFileSync(join(d, "batch.json"), "utf8")).runs.here).toBe(12);
  });
});

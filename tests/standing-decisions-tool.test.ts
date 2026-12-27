// The tool of the standing decisions (#1758): the parser of static.log, the record, the follow-up stories, the list of findings and the
// wiring in the generated flow. Unit tests first; the follow-up chain runs the real story tool against the fake gh. The gates run
// through the harness in standing-decisions-gates.test.ts.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { flowPath } from "./helpers/fake-github.js";
import * as tool from "../tools/standing-decisions.mjs";
import * as findings from "../tools/findings-list.mjs";

// The tools are plain JavaScript (as in tests/affected-tests.test.ts): their shapes are asserted by the tests below.
const T = tool;
const F = findings;
const TOOL = resolve("tools/standing-decisions.mjs");
const NOW = Date.parse("2026-12-25T10:00:00.000Z");
// The subprocesses read the real clock: the decision must stay valid whatever the date of the run, so it is ten days from now.
const UNTIL = new Date(Date.now() + 10 * 86_400_000).toISOString();
const UNTIL_DAY = UNTIL.slice(0, 10);
const QUEUE = (dir: string) => join(dir, "queue");
const AT = "2026-12-25T09:00:00.000Z";
const entry = (rule: string, until = UNTIL, active = true) => ({ rule, until, at: AT, active });
const env = (...e: ReturnType<typeof entry>[]) => JSON.stringify(e);
const decisions = (...e: ReturnType<typeof entry>[]) => T.activeDecisions(env(...e), NOW);

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "standing-tool-"))); // the real path: a place is relative to the real working folder
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SEMI = ["/work/src/a.js", "  1:10  error  Missing semicolon  semi", "  4:2   error  Missing semicolon  semi", "", "✖ 2 problems (2 errors, 0 warnings)", "  2 errors and 0 warnings potentially fixable with the `--fix` option.", ""].join("\n");
const verdict = (log: string, d = decisions(entry("eslint:semi")), workdir = "/work") => T.staticVerdict(log, d, workdir);

describe("staticVerdict", () => {
  it("accepts ESLint errors of an active rule, with counts and relative places", () => {
    const v = verdict(SEMI);
    expect(v).toMatchObject({ accepted: true, unknown: 0, other: 0, ended: [] });
    expect(v.rules).toEqual([{ rule: "eslint:semi", count: 2, until: UNTIL, at: AT }]);
    expect(v.places).toEqual([{ file: "src/a.js", line: 1, rule: "eslint:semi" }, { file: "src/a.js", line: 4, rule: "eslint:semi" }]);
  });

  it("drops a place outside the working folder, and keeps at most 20", () => {
    expect(verdict(SEMI.replace("/work/src/a.js", "/etc/passwd.js")).places).toEqual([]);
    expect(verdict(SEMI.replace("/work/src/a.js", "/work/../x.js")).places).toEqual([]);
    const many = ["a.js", ...Array.from({ length: 30 }, (_, i) => `  ${i + 1}:1  error  Missing semicolon  semi`)].join("\n");
    const v = verdict(many);
    expect(v.accepted).toBe(true);
    expect(v.places).toHaveLength(20);
    expect(v.rules[0].count).toBe(30);
  });

  it("does not accept a TypeScript error beside the lint errors", () => {
    const v = verdict(`${SEMI}src/a.ts(1,2): error TS2322: Type 'string' is not assignable to type 'number'.\n`);
    expect(v).toMatchObject({ accepted: false, unknown: 1 });
  });

  it("does not accept an error or a warning of another rule", () => {
    expect(verdict(`${SEMI}  9:1  error  'x' is unused  no-unused-vars\n`)).toMatchObject({ accepted: false, other: 1 });
    expect(verdict(`${SEMI}  9:1  warning  Unexpected console statement  no-console\n`)).toMatchObject({ accepted: false, other: 1 });
    // a security warning next to an accepted style error: `eslint --max-warnings 0` fails on it, and ESLint does not say so when errors exist
    expect(verdict(`${SEMI}  9:1  warning  Possible command injection  security/detect-child-process\n`)).toMatchObject({ accepted: false, other: 1 });
    // a warning of an accepted rule is accepted like its errors
    expect(verdict(`${SEMI}  9:1  warning  Missing semicolon  semi\n`)).toMatchObject({ accepted: true, other: 0 });
    expect(verdict("a.js\n  9:1  error  Parsing error: Unexpected token\n")).toMatchObject({ accepted: false, other: 1 });
  });

  it("does not accept a failure made by too many warnings", () => {
    const log = "/work/a.js\n  1:1  warning  Unexpected console statement  no-console\n\nESLint found too many warnings (maximum: 0).\n";
    expect(verdict(log)).toMatchObject({ accepted: false, unknown: 1 });
    expect(verdict(`${SEMI}ESLint found too many warnings (maximum: 0).\n`).accepted).toBe(false);
  });

  it("knows the npm and yarn wrapper lines, and no other npm line", () => {
    const wrapped = ["> app@1.0.0 lint", "> eslint .", "", SEMI, "npm ERR! code ELIFECYCLE", "npm ERR! errno 1", "npm ERR! app@1.0.0 lint: `eslint .`", "npm ERR! Exit status 1", "npm error Lifecycle script `lint` failed with error:", "yarn run v1.22.0", "$ eslint .", "error Command failed with exit code 1.", "info Visit https://yarnpkg.com/en/docs/cli/run for documentation about this command."].join("\n");
    expect(verdict(wrapped).accepted).toBe(true);
    expect(verdict(`${SEMI}npm error something else went wrong\n`)).toMatchObject({ accepted: false, unknown: 1 });
    expect(verdict(`${SEMI}Error.\n`).accepted).toBe(false);
  });

  it("reads flake8 and ruff lines: format codes of an active rule are accepted, S101 is not", () => {
    const d = decisions(entry("python:E501"));
    const log = "src/a.py:3:80: E501 line too long (100 > 79 characters)\nsrc/b.py:9:1: E501 [*] line too long\nFound 2 errors.\n[*] 1 fixable with the `--fix` option.\n";
    const v = T.staticVerdict(log, d, "/work");
    expect(v).toMatchObject({ accepted: true });
    expect(v.rules[0]).toMatchObject({ rule: "python:E501", count: 2 });
    expect(v.places[0]).toEqual({ file: "src/a.py", line: 3, rule: "python:E501" });
    expect(T.staticVerdict(`${log}src/c.py:1:1: S101 Use of assert\n`, d, "/work")).toMatchObject({ accepted: false, other: 1 });
  });

  it("does not accept an ended decision, and says it is the only thing in the way", () => {
    const d = decisions(entry("eslint:semi", "2026-12-01T00:00:00.000Z", false));
    expect(d.ended.has("eslint:semi")).toBe(true);
    expect(T.staticVerdict(SEMI, d, "/work")).toMatchObject({ accepted: false, onlyEnded: true, ended: ["eslint:semi"] });
    // an entry that says active but whose end has passed counts as ended
    expect(decisions(entry("eslint:semi", "2026-12-01T00:00:00.000Z", true)).ended.has("eslint:semi")).toBe(true);
    // a mixed failure: the ended rule keeps the checks on (exit 3), whatever else is in it
    expect(verdict(`${SEMI}  9:1  error  x  quotes\n`, d)).toMatchObject({ accepted: false, onlyEnded: true, other: 1 });
  });

  it("does not accept an empty log, and reads bad environment text as no decisions", () => {
    expect(verdict("")).toMatchObject({ accepted: false });
    expect(verdict("\n\n")).toMatchObject({ accepted: false });
    for (const text of ["", "{", "{}", "null", "[1]", JSON.stringify([{ rule: "eslint:semi" }]), JSON.stringify([{ rule: "tests", until: UNTIL, at: AT, active: true }]), JSON.stringify([{ rule: "eslint:a--b", until: UNTIL, at: AT, active: true }])]) {
      const d = T.activeDecisions(text, NOW);
      expect([d.active.size, d.ended.size]).toEqual([0, 0]);
    }
  });

  it("says a limit stopped the reading, so an ended decision may be in the rest", () => {
    const ended = decisions(entry("eslint:semi", "2026-12-01T00:00:00.000Z", false));
    expect(verdict("a.js\n" + "  1:1  error  Missing semicolon  semi\n".repeat(21_000)).incomplete).toBe(true);
    expect(verdict(`${SEMI}${"x".repeat(200_000)}\n`).incomplete).toBe(true);
    expect(verdict("x".repeat(5 * 1024 * 1024)).incomplete).toBe(true);
    expect(T.staticVerdict(SEMI, ended, "/work").incomplete).toBe(false);
  });

  it("finishes fast on a very long line, and refuses a huge log", () => {
    const t0 = Date.now();
    expect(verdict(`${SEMI}${"x".repeat(200_000)}\n`).accepted).toBe(false);
    expect(verdict(`  1:1${" ".repeat(200_000)}error\n`).accepted).toBe(false);
    expect(verdict("a.js\n" + "  1:1  error  Missing semicolon  semi\n".repeat(21_000)).accepted).toBe(false);
    expect(verdict("x".repeat(5 * 1024 * 1024)).accepted).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

describe("the record of accepted rules", () => {
  it("adds to the file over several static runs, and reads it back", () => {
    expect(T.readAccepted(dir)).toBeUndefined();
    T.writeAccepted(dir, verdict(SEMI));
    T.writeAccepted(dir, T.staticVerdict("a.py:1:80: E501 long\n", decisions(entry("python:E501")), "/work"));
    const data = T.readAccepted(dir);
    expect(data.rules.map((r: { rule: string }) => r.rule)).toEqual(["eslint:semi", "python:E501"]);
    expect(data.places).toHaveLength(3);
    T.writeAccepted(dir, verdict(SEMI));
    expect(T.readAccepted(dir).places).toHaveLength(3);
    expect(T.readAccepted(dir).rules[0].count).toBe(2);
  });

  it("throws for a broken file and leaves it, so the static failure is kept", () => {
    writeFileSync(join(dir, "static-accepted.json"), "{ broken");
    expect(() => T.readAccepted(dir)).toThrow("not valid JSON");
    expect(() => T.writeAccepted(dir, verdict(SEMI))).toThrow();
    expect(readFileSync(join(dir, "static-accepted.json"), "utf8")).toBe("{ broken");
  });
});

describe("the command line", () => {
  const run = (cmd: string, e: Record<string, string>, cwd = "/work") => {
    try {
      const out = execFileSync(process.execPath, [TOOL, cmd, dir], { env: { PATH: process.env.PATH ?? "", ...e }, cwd: existsSync(cwd) ? cwd : tmpdir(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { code: 0, out };
    } catch (x) {
      const err = x as { status: number; stdout: string };
      return { code: err.status, out: err.stdout };
    }
  };

  it("exits 0 and writes the file when accepted, 1 when not, 3 for an ended rule, 2 for a bad call", () => {
    writeFileSync(join(dir, "static.log"), SEMI.replace("/work/", `${dir}/`));
    const ok = run("static", { FACTORY_STANDING_DECISIONS: env(entry("eslint:semi")) }, dir);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`eslint:semi (2) until ${UNTIL_DAY}`);
    expect(T.readAccepted(dir).rules[0].rule).toBe("eslint:semi");
    expect(T.readAccepted(dir).places[0].file).toBe("src/a.js");
    rmSync(join(dir, "static-accepted.json"));
    expect(run("static", { FACTORY_STANDING_DECISIONS: "" }, dir).code).toBe(1);
    expect(run("static", { FACTORY_STANDING_DECISIONS: env(entry("eslint:quotes")) }, dir).code).toBe(1);
    expect(run("static", { FACTORY_STANDING_DECISIONS: env(entry("eslint:semi")), FACTORY_STATIC_CMD: "a\nb" }, dir).code).toBe(1);
    const ended = run("static", { FACTORY_STANDING_DECISIONS: env(entry("eslint:semi", "2026-12-01T00:00:00.000Z", false)) }, dir);
    expect(ended).toMatchObject({ code: 3 });
    expect(ended.out).toContain("ended 2026-12-01");
    expect(existsSync(join(dir, "static-accepted.json"))).toBe(false);
    expect(run("nothing", {}, dir).code).toBe(2);
  });

  it("exits 4, which keeps the static checks on, when the record cannot be written or the log cannot be read", () => {
    writeFileSync(join(dir, "static.log"), SEMI.replace("/work/", `${dir}/`));
    mkdirSync(join(dir, "static-accepted.json"));
    expect(run("static", { FACTORY_STANDING_DECISIONS: env(entry("eslint:semi")) }, dir)).toMatchObject({ code: 4 });
    rmSync(join(dir, "static.log"));
    expect(run("static", { FACTORY_STANDING_DECISIONS: env(entry("eslint:semi")) }, dir)).toMatchObject({ code: 4 });
    // a log over the line limit: an ended decision could be in the lines not read
    writeFileSync(join(dir, "static.log"), "a.js\n" + "  1:1  error  Missing semicolon  semi\n".repeat(20_001));
    expect(run("static", { FACTORY_STANDING_DECISIONS: env(entry("eslint:semi", "2026-12-01T00:00:00.000Z", false)) }, dir)).toMatchObject({ code: 4 });
  });

  it("never accepts a command marked NOACCEPT (an npm script), but still finds an ended decision in its failure", () => {
    writeFileSync(join(dir, "static.log"), SEMI.replace("/work/", `${dir}/`));
    expect(run("static", { FACTORY_STANDING_DECISIONS: env(entry("eslint:semi")), FACTORY_STATIC_NOACCEPT: "1" }, dir).code).toBe(1);
    expect(existsSync(join(dir, "static-accepted.json"))).toBe(false);
    const ended = run("static", { FACTORY_STANDING_DECISIONS: env(entry("eslint:semi", "2026-12-01T00:00:00.000Z", false)), FACTORY_STATIC_NOACCEPT: "1" }, dir);
    expect(ended.code).toBe(3);
  });
});

describe("fileFollowUps", () => {
  const rules = [{ rule: "eslint:semi", count: 2, until: UNTIL, at: AT }];
  const places = [{ file: "src/a.js", line: 1, rule: "eslint:semi" }];
  const run = (deps: { openStories: () => string; create: (t: string, b: string) => string }) =>
    T.fileFollowUps({ rules, places, env: { FACTORY_RUN_ID: "r-1", FACTORY_VAR_ISSUE: "5" }, runDir: dir, queueDir: QUEUE(dir) }, deps);
  const queued = () => JSON.parse(readFileSync(T.queueFile(QUEUE(dir), ""), "utf8")).pending as Array<Record<string, unknown>>;
  const marker = `<!-- claude-factory standing-decision rule=eslint:semi decision=${AT} -->`;

  it("files one story with the marker, and a second call finds it", () => {
    const made: { title: string; body: string }[] = [];
    const stories: unknown[] = [];
    const deps = {
      openStories: () => JSON.stringify(stories),
      create: (title: string, body: string) => {
        made.push({ title, body });
        stories.push({ number: 12, title, body, state: "OPEN" });
        return "https://github.com/acme/app/issues/12\n";
      },
    };
    expect(run(deps)).toEqual(["standing decision eslint:semi: follow-up story #12"]);
    expect(run(deps)).toEqual(["standing decision eslint:semi: follow-up story #12 exists"]);
    expect(made).toHaveLength(1);
    expect(made[0]!.title).toBe(`Style: fix the eslint:semi findings (accepted until ${UNTIL_DAY})`);
    expect(made[0]!.body).toContain(marker);
    expect(made[0]!.body).toContain("`src/a.js:1`");
    expect(made[0]!.body).toContain("- Story: #5");
    expect(made[0]!.body).not.toContain(dir);
    expect(readFileSync(join(dir, "standing-accepted.md"), "utf8")).toContain("### Accepted by a standing decision");
    expect(readFileSync(join(dir, "standing-accepted.md"), "utf8")).toContain(`\`eslint:semi\`, accepted until ${UNTIL_DAY}: follow-up story #12`);
    expect(existsSync(T.queueFile(QUEUE(dir), ""))).toBe(false);
  });

  it("files nothing when a closed story already carries the marker of the same decision, but files a new decision", () => {
    let created = 0;
    const closed = [{ number: 7, title: "x", body: `text\n${marker}\n`, state: "CLOSED" }];
    const deps = { openStories: () => JSON.stringify(closed), create: () => { created++; return "https://github.com/acme/app/issues/8"; } };
    expect(run(deps)[0]).toContain("#7 exists");
    expect(created).toBe(0);
    const renewed = T.fileFollowUps({ rules: [{ ...rules[0], at: "2027-01-02T00:00:00.000Z" }], places, env: {}, runDir: dir }, deps);
    expect(renewed[0]).toContain("#8");
    expect(created).toBe(1);
  });

  it("creates nothing and keeps the entry pending when the stories cannot be listed", () => {
    let created = 0;
    const lines = run({ openStories: () => { throw Object.assign(new Error("x"), { killed: true }); }, create: () => { created++; return ""; } });
    expect(created).toBe(0);
    expect(lines[0]).toContain("pending — the stories could not be listed (timed out)");
    expect(queued()).toMatchObject([{ rule: "eslint:semi", at: AT, until: UNTIL, attempts: 1, runId: "r-1", issue: "5" }]);
    expect(readFileSync(join(dir, "standing-accepted.md"), "utf8")).toContain("follow-up story pending");
  });

  it("keeps a failed creation pending, counts the attempts and stops after three", () => {
    let created = 0;
    const deps = { openStories: () => "[]", create: () => { created++; throw Object.assign(new Error("x"), { status: 1 }); } };
    for (const n of [1, 2, 3]) {
      expect(run(deps)[0]).toContain("pending — the story could not be filed (exit 1)");
      expect(queued()[0]!.attempts).toBe(n);
    }
    // the fourth call (in any run of the repository) gives up and drops the entry from the queue
    expect(run(deps)[0]).toContain("gave up after 3 attempts");
    expect(created).toBe(3);
    expect(existsSync(T.queueFile(QUEUE(dir), ""))).toBe(false);
  });

  it("saves the queue before the first call to GitHub, so a crash during the calls loses nothing", () => {
    let seen: Array<Record<string, unknown>> = [];
    run({ openStories: () => { seen = queued(); return "[]"; }, create: () => "https://github.com/acme/app/issues/3" });
    expect(seen).toMatchObject([{ rule: "eslint:semi", at: AT, attempts: 0 }]);
    expect(existsSync(T.queueFile(QUEUE(dir), ""))).toBe(false);
  });

  it("throws, and calls GitHub for nothing, when the queue cannot be saved", () => {
    mkdirSync(QUEUE(dir), { recursive: true });
    // the temporary file of the atomic write is a folder: the save fails
    mkdirSync(`${T.queueFile(QUEUE(dir), "")}.tmp`);
    let calls = 0;
    expect(() => run({ openStories: () => { calls++; return "[]"; }, create: () => { calls++; return ""; } })).toThrow();
    expect(calls).toBe(0);
    expect(readFileSync(join(`${T.queueFile(QUEUE(dir), "")}.lock`, "1"), "utf8")).toBe("released");
  });

  const doneFile = () => `${T.queueFile(QUEUE(dir), "")}.done`;
  const records = () => JSON.parse(readFileSync(doneFile(), "utf8")).done as Array<Record<string, unknown>>;

  it("remembers a filed story with its number: a later run neither searches nor creates", () => {
    let created = 0;
    let listed = 0;
    expect(run({ openStories: () => "[]", create: () => { created++; return "https://github.com/acme/app/issues/12"; } })[0]).toContain("#12");
    expect(records()).toMatchObject([{ rule: "eslint:semi", at: AT, outcome: "filed", number: 12 }]);
    const lines = run({ openStories: () => { listed++; return "[]"; }, create: () => { created++; return ""; } });
    expect(lines).toEqual(["standing decision eslint:semi: follow-up story #12 exists"]);
    expect([created, listed]).toEqual([1, 0]);
  });

  it("remembers a story found by its marker", () => {
    let listed = 0;
    const found = [{ number: 7, body: marker }];
    run({ openStories: () => { listed++; return JSON.stringify(found); }, create: () => "" });
    run({ openStories: () => { listed++; return "[]"; }, create: () => "" });
    expect(listed).toBe(1);
    expect(records()).toMatchObject([{ outcome: "filed", number: 7 }]);
  });

  it("remembers that it gave up: the same decision is not started again, a new one is", () => {
    let created = 0;
    const fail = { openStories: () => "[]", create: () => { created++; throw Object.assign(new Error("x"), { status: 1 }); } };
    for (let i = 0; i < 4; i++) run(fail);
    expect(records()).toMatchObject([{ outcome: "gave-up", attempts: 3 }]);
    expect(created).toBe(3);
    const again = run(fail);
    expect(again[0]).toContain("gave up after 3 attempts");
    expect(created).toBe(3);
    expect(existsSync(T.queueFile(QUEUE(dir), ""))).toBe(false);
    // the renewal of the decision (a later `until`, the same `at`) does not restart either
    const renewed = T.fileFollowUps({ rules: [{ ...rules[0], until: "2099-01-01T00:00:00.000Z" }], places, env: {}, runDir: dir, queueDir: QUEUE(dir) }, fail);
    expect(renewed[0]).toContain("gave up");
    expect(records()[0]!.until).toBe("2099-01-01T00:00:00.000Z");
    expect(created).toBe(3);
  });

  it("applies the limit to a lookup that fails, too", () => {
    mkdirSync(QUEUE(dir), { recursive: true });
    const entry = { rule: "eslint:semi", at: AT, until: UNTIL, attempts: 3, places: [], runId: "", issue: "" };
    writeFileSync(T.queueFile(QUEUE(dir), ""), JSON.stringify({ version: 1, pending: [entry] }));
    let created = 0;
    const lines = T.fileFollowUps({ rules: [], env: {}, runDir: dir, queueDir: QUEUE(dir) }, { openStories: () => { throw new Error("x"); }, create: () => { created++; return ""; } });
    expect(lines[0]).toContain("gave up");
    expect(created).toBe(0);
    expect(records()).toMatchObject([{ outcome: "gave-up", attempts: 3 }]);
  });

  it("saves the attempt before the call, so a crash during the call cannot give a fourth try", () => {
    let seen = -1;
    run({ openStories: () => "[]", create: () => { seen = queued()[0]!.attempts as number; throw new Error("x"); } });
    expect(seen).toBe(1);
  });

  it("keeps an entry queued when the created story has no number in its address", () => {
    expect(run({ openStories: () => "[]", create: () => "created" })[0]).toBe("standing decision eslint:semi: follow-up story filed");
    expect(queued()).toMatchObject([{ attempts: 1 }]);
    expect(existsSync(doneFile())).toBe(false);
  });

  it("lets a failed save after a created story throw; the attempt stays queued and nothing is marked done", () => {
    const file = T.queueFile(QUEUE(dir), "");
    // the temporary file of the completion record is a folder: the save after the creation fails
    expect(() => run({ openStories: () => "[]", create: () => { mkdirSync(`${file}.done.tmp`); return "https://github.com/acme/app/issues/12"; } })).toThrow();
    expect(queued()).toMatchObject([{ rule: "eslint:semi", attempts: 1 }]);
    expect(existsSync(`${file}.done`)).toBe(false);
    rmSync(`${file}.done.tmp`, { recursive: true, force: true });
  });

  it("keeps every record that gave up, however many there are", () => {
    const now = Date.parse("2027-03-01T00:00:00Z");
    const gaveUp = Array.from({ length: 1100 }, (_, i) => ({ rule: `eslint:g${i}`, at: AT, until: UNTIL, outcome: "gave-up", attempts: 3 }));
    expect(T.pruneDone(gaveUp as never, now)).toHaveLength(1100);
  });

  it("reads the number of the local store's address", () => {
    expect(T.numberOf("/tmp/stories#12\n")).toBe(12);
    expect(T.numberOf("https://github.com/acme/app/issues/9\n")).toBe(9);
    expect(T.numberOf("nothing")).toBe(0);
    expect(T.numberOf("https://github.com/acme/app/issues/0")).toBe(0);
  });

  it("files a queued entry for a run without accepted rules, and writes no report", () => {
    mkdirSync(QUEUE(dir), { recursive: true });
    const entry = { rule: "eslint:semi", at: AT, until: UNTIL, attempts: 1, places: [], runId: "", issue: "" };
    writeFileSync(T.queueFile(QUEUE(dir), ""), JSON.stringify({ version: 1, pending: [entry] }));
    const lines = T.fileFollowUps({ rules: [], env: {}, runDir: dir, queueDir: QUEUE(dir) }, { openStories: () => "[]", create: () => "https://github.com/acme/app/issues/5" });
    expect(lines).toEqual(["standing decision eslint:semi: follow-up story #5"]);
    expect(records()).toMatchObject([{ outcome: "filed", number: 5 }]);
    expect(existsSync(join(dir, "standing-accepted.md"))).toBe(false);
  });

  it("drops a queued copy of a decision that is done (an older writer put it back)", () => {
    run({ openStories: () => "[]", create: () => "https://github.com/acme/app/issues/12" });
    const entry = { rule: "eslint:semi", at: AT, until: UNTIL, attempts: 0, places: [], runId: "", issue: "" };
    writeFileSync(T.queueFile(QUEUE(dir), ""), JSON.stringify({ version: 1, pending: [entry] }));
    let calls = 0;
    const lines = T.fileFollowUps({ rules: [], env: {}, runDir: dir, queueDir: QUEUE(dir) }, { openStories: () => { calls++; return "[]"; }, create: () => { calls++; return ""; } });
    expect(lines[0]).toContain("#12 exists");
    expect(calls).toBe(0);
    expect(existsSync(T.queueFile(QUEUE(dir), ""))).toBe(false);
  });

  it("keeps the queue file in the old shape and the records in a file an older writer does not touch", () => {
    run({ openStories: () => "[]", create: () => { throw new Error("x"); } });
    const data = JSON.parse(readFileSync(T.queueFile(QUEUE(dir), ""), "utf8"));
    expect(Object.keys(data).sort()).toEqual(["pending", "version"]);
    expect(data.version).toBe(1);
    // an older writer rewrites or deletes the queue only: the records survive
    run({ openStories: () => "[]", create: () => "https://github.com/acme/app/issues/12" });
    rmSync(T.queueFile(QUEUE(dir), ""), { force: true });
    expect(records()).toMatchObject([{ outcome: "filed", number: 12 }]);
  });

  it("throws and calls nothing when the records are broken", () => {
    mkdirSync(QUEUE(dir), { recursive: true });
    writeFileSync(doneFile(), JSON.stringify({ version: 1, done: [{ rule: "eslint:semi", at: AT, until: UNTIL, outcome: "x", attempts: 0 }] }));
    let calls = 0;
    expect(() => run({ openStories: () => { calls++; return "[]"; }, create: () => { calls++; return ""; } })).toThrow();
    expect(calls).toBe(0);
  });

  it("prunes filed records 30 days after the decision ended (at most 200), and keeps those that gave up", () => {
    const day = 86_400_000;
    const now = Date.parse("2027-03-01T00:00:00Z");
    const rec = (n: number, outcome: string, ago: number) => ({ rule: `eslint:r${n}`, at: AT, until: new Date(now - ago * day).toISOString(), outcome, attempts: 1 });
    const kept = T.pruneDone([rec(1, "filed", 31), rec(2, "filed", 29), rec(3, "gave-up", 400)] as never, now) as Array<{ rule: string }>;
    expect(kept.map((d) => d.rule).sort()).toEqual(["eslint:r2", "eslint:r3"]);
    const many = Array.from({ length: 205 }, (_, i) => rec(i, "filed", 1 + i / 100));
    expect(T.pruneDone(many as never, now)).toHaveLength(200);
  });

  it("creates with a time limit and lists every story without a page limit", () => {
    expect(T.createArgs("T", "Factory_go")).toEqual(["create", "--title", "T", "--label", "Factory_go", "--timeout-sec", "60"]);
    expect(T.createArgs("T", undefined)).toEqual(["create", "--title", "T", "--timeout-sec", "60"]);
    const list = T.listArgs();
    expect(list).toContain("--state");
    expect(list).toContain("all");
    expect(list).not.toContain("--limit");
  });

  it("holds the repository's lock from the lookup to the last write, and frees it afterwards", () => {
    let other = "";
    run({
      openStories: () => {
        // a second run of the repository, while this one is looking: it cannot get in
        try {
          T.fileFollowUps({ rules, places, env: {}, runDir: dir, queueDir: QUEUE(dir), lock: { waitMs: 300 } }, { openStories: () => "[]", create: () => "" });
        } catch (e) {
          other = (e as Error).message;
        }
        return "[]";
      },
      create: () => "https://github.com/acme/app/issues/3",
    });
    expect(other).toBe("the queue of follow-ups is busy");
    expect(run({ openStories: () => "[]", create: () => "https://github.com/acme/app/issues/4" })).toHaveLength(1);
  });
});

describe("the follow-up chain with story and the fake gh", () => {
  it("files exactly one story for two runs, and none after it is closed", () => {
    const log = join(dir, "gh.log");
    const gh = resolve("tests/fixtures/fake-gh.sh");
    chmodSync(gh, 0o755);
    const e = { PATH: process.env.PATH ?? "", FACTORY_GH_BIN: gh, FAKE_GH_LOG: log, FAKE_GH_CLI_ISSUES: "1", FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_VAR_ISSUE: "5", FACTORY_RUN_ID: "r-1", FACTORY_VAR_TRIGGER_LABEL: "Factory_go" };
    const call = (runDir: string) => {
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "static-accepted.json"), JSON.stringify({ version: 1, rules: [{ rule: "eslint:semi", count: 2, until: UNTIL, at: AT }], places: [{ file: "src/a.js", line: 1, rule: "eslint:semi" }] }));
      return execFileSync(process.execPath, [TOOL, "followups", runDir], { env: e, encoding: "utf8" });
    };
    expect(call(join(dir, "run1"))).toContain("follow-up story #101");
    expect(call(join(dir, "run2"))).toContain("#101 exists");
    const stored = JSON.parse(readFileSync(`${log}.cli-issues.json`, "utf8")) as { state: string; body: string; title: string; labels: unknown[] }[];
    expect(stored).toHaveLength(1);
    expect(stored[0]!.labels).toEqual([{ name: "Factory_go" }]);
    expect(stored[0]!.body).toContain(`decision=${AT}`);
    writeFileSync(`${log}.cli-issues.json`, JSON.stringify(stored.map((s) => ({ ...s, state: "CLOSED" }))));
    expect(call(join(dir, "run3"))).toContain("#101 exists");
    expect(JSON.parse(readFileSync(`${log}.cli-issues.json`, "utf8"))).toHaveLength(1);
    expect(readFileSync(join(dir, "run3", "standing-accepted.md"), "utf8")).toContain("follow-up story #101");
  });

  it("keeps the entry in the repository's queue when gh fails, and a later run of another story files it", () => {
    const log = join(dir, "gh.log");
    const gh = resolve("tests/fixtures/fake-gh.sh");
    const base = { PATH: process.env.PATH ?? "", FACTORY_GH_BIN: gh, FAKE_GH_LOG: log, FAKE_GH_CLI_ISSUES: "1", FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_STANDING_QUEUE: QUEUE(dir) };
    const folder = (name: string) => {
      const d = join(dir, name);
      mkdirSync(d);
      writeFileSync(join(d, "static-accepted.json"), JSON.stringify({ version: 1, rules: [{ rule: "eslint:semi", count: 1, until: UNTIL, at: AT }], places: [] }));
      return d;
    };
    const first = folder("run1");
    const out = execFileSync(process.execPath, [TOOL, "followups", first], { env: { ...base, FACTORY_RUN_ID: "r-1", FAKE_GH_FAIL: "issue create" }, encoding: "utf8" });
    expect(out).toContain("pending — the story could not be filed");
    // the queue is in the shared folder, not in the run's folder: the next run (another folder) sees it
    expect(existsSync(join(first, "standing-followups-pending.json"))).toBe(false);
    expect(existsSync(T.queueFile(QUEUE(dir), "acme/app"))).toBe(true);
    const second = folder("run2");
    const again = execFileSync(process.execPath, [TOOL, "followups", second], { env: { ...base, FACTORY_RUN_ID: "r-2" }, encoding: "utf8" });
    expect(again).toContain("follow-up story #101");
    expect(existsSync(T.queueFile(QUEUE(dir), "acme/app"))).toBe(false);
  });

  const chainEnv = (extra: Record<string, string> = {}) => {
    const gh = resolve("tests/fixtures/fake-gh.sh");
    const log = join(dir, "gh.log");
    return { PATH: process.env.PATH ?? "", FACTORY_GH_BIN: gh, FAKE_GH_LOG: log, FAKE_GH_CLI_ISSUES: "1", FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_STANDING_QUEUE: QUEUE(dir), FACTORY_RUN_ID: "r-1", ...extra };
  };
  const plainRun = (name: string, e: Record<string, string>) => {
    const d = join(dir, name);
    mkdirSync(d);
    return { d, out: execFileSync(process.execPath, [TOOL, "followups", d], { env: e, encoding: "utf8" }) };
  };

  it("a run without accepted rules files the entry an earlier run left, and a third run does not file it again", () => {
    const first = join(dir, "run1");
    mkdirSync(first);
    writeFileSync(join(first, "static-accepted.json"), JSON.stringify({ version: 1, rules: [{ rule: "eslint:semi", count: 1, until: UNTIL, at: AT }], places: [] }));
    execFileSync(process.execPath, [TOOL, "followups", first], { env: chainEnv({ FAKE_GH_FAIL: "issue create" }), encoding: "utf8" });
    const second = plainRun("run2", chainEnv());
    expect(second.out).toContain("follow-up story #101");
    expect(existsSync(join(second.d, "standing-accepted.md"))).toBe(false);
    const queue = T.queueFile(QUEUE(dir), "acme/app");
    expect(existsSync(queue)).toBe(false);
    expect(JSON.parse(readFileSync(`${queue}.done`, "utf8")).done).toMatchObject([{ rule: "eslint:semi", outcome: "filed", number: 101 }]);
    // the story is gone from the list (outside any window): the record still stops a second filing
    writeFileSync(`${join(dir, "gh.log")}.cli-issues.json`, "[]");
    const third = plainRun("run3", chainEnv());
    expect(third.out).toBe("");
    const again = join(dir, "run4");
    mkdirSync(again);
    writeFileSync(join(again, "static-accepted.json"), JSON.stringify({ version: 1, rules: [{ rule: "eslint:semi", count: 1, until: UNTIL, at: AT }], places: [] }));
    expect(execFileSync(process.execPath, [TOOL, "followups", again], { env: chainEnv(), encoding: "utf8" })).toContain("#101 exists");
    expect(JSON.parse(readFileSync(`${join(dir, "gh.log")}.cli-issues.json`, "utf8"))).toHaveLength(0);
  });

  it("a run without rules and without a queue calls nothing and takes no lock", () => {
    const r = plainRun("run1", chainEnv());
    expect(r.out).toBe("");
    expect(existsSync(join(dir, "gh.log"))).toBe(false);
    expect(existsSync(QUEUE(dir))).toBe(false);
  });

  it("a run without rules whose queue is broken says so and exits 0", () => {
    mkdirSync(QUEUE(dir), { recursive: true });
    writeFileSync(T.queueFile(QUEUE(dir), "acme/app"), "{broken");
    const r = plainRun("run1", chainEnv());
    expect(r.out).toContain("was not looked at");
    expect(readFileSync(T.queueFile(QUEUE(dir), "acme/app"), "utf8")).toBe("{broken");
  });

  it("finds the marker on a later page of the full list", () => {
    const issues = Array.from({ length: 120 }, (_, i) => ({ number: i + 1, title: "x", body: i + 1 === 110 ? `<!-- claude-factory standing-decision rule=eslint:semi decision=${AT} -->` : "", state: "closed" }));
    const d = join(dir, "run1");
    mkdirSync(d);
    writeFileSync(join(d, "static-accepted.json"), JSON.stringify({ version: 1, rules: [{ rule: "eslint:semi", count: 1, until: UNTIL, at: AT }], places: [] }));
    const out = execFileSync(process.execPath, [TOOL, "followups", d], { env: chainEnv({ FAKE_GH_ISSUES: JSON.stringify(issues) }), encoding: "utf8" });
    expect(out).toContain("#110 exists");
    expect(existsSync(`${join(dir, "gh.log")}.cli-issues.json`)).toBe(false);
  });
});

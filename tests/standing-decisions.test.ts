// Standing decisions for style findings (#1758): the catalogue, the checks of the PUT body, the store and the env of a run.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CATALOGUE } from "../src/data/catalogue.js";
import { writeBundle } from "../src/data/bundle.js";
import { RepoError } from "../src/auth/repo-url.js";
import {
  STYLE_RULES, checkStandingInput, readStandingDecisions, refusedKind, standingAuditDetail, standingDecisionsEnv, standingDecisionsPath,
  standingKeyOf, standingKeyOfName, standingView, writeStandingDecisions, type StandingDecision,
} from "../src/repos/standing-decisions.js";

const NOW = new Date("2026-12-25T10:00:00.000Z");
const DAY = 86_400_000;
const days = (d: StandingDecision) => Math.round((Date.parse(d.until) - NOW.getTime()) / DAY);
const check = (rules: unknown[], current: StandingDecision[] = []) => checkStandingInput({ rules }, current, NOW);
const refused = (body: unknown, current: StandingDecision[] = []): string => {
  try {
    checkStandingInput(body, current, NOW);
  } catch (e) {
    expect(e).toBeInstanceOf(RepoError);
    expect((e as RepoError).code).toBe("bad-settings");
    return (e as Error).message;
  }
  throw new Error("not refused");
};

describe("the catalogue", () => {
  it("holds layout rules only, in both ESLint forms, and the Python format codes", () => {
    for (const id of ["eslint:semi", "eslint:@stylistic/semi", "eslint:prettier/prettier", "eslint:quotes", "python:E501", "python:W291", "python:I001"]) expect(STYLE_RULES.has(id)).toBe(true);
    for (const id of ["eslint:no-unused-vars", "eslint:no-eval", "python:S101", "python:E999", "tests"]) expect(STYLE_RULES.has(id)).toBe(false);
  });

  it("never holds an id that the refusal would name as a test, security or data finding", () => {
    expect([...STYLE_RULES].filter((id) => refusedKind(id) !== undefined)).toEqual([]);
  });
});

describe("checkStandingInput", () => {
  it("ends a new decision after 14 days by default and takes 1 to 30 days", () => {
    const [d] = check([{ rule: "eslint:semi" }]);
    expect(d).toEqual({ rule: "eslint:semi", until: "2027-01-08T10:00:00.000Z", at: NOW.toISOString() });
    expect(check([{ rule: "eslint:semi", days: 1 }]).map(days)).toEqual([1]);
    expect(check([{ rule: "eslint:semi", days: 30 }]).map(days)).toEqual([30]);
  });

  it("refuses days outside 1 to 30 and a day that is not whole", () => {
    for (const d of [0, 31, 1.5, "7", -1, null]) expect(refused({ rules: [{ rule: "eslint:semi", days: d }] })).toContain("days");
  });

  it("names the kind of an id that can never be accepted", () => {
    expect(refused({ rules: [{ rule: "tests" }] })).toContain("a failing test can never be accepted");
    expect(refused({ rules: [{ rule: "tests:x" }] })).toContain("a failing test");
    expect(refused({ rules: [{ rule: "security/detect-eval-with-expression" }] })).toContain("a security finding can never be accepted");
    expect(refused({ rules: [{ rule: "eslint:no-eval" }] })).toContain("a security finding");
    expect(refused({ rules: [{ rule: "python:S101" }] })).toContain("a security finding can never be accepted");
    expect(refused({ rules: [{ rule: "data:migration" }] })).toContain("a data finding can never be accepted");
  });

  it("refuses a rule outside the catalogue that is no refused kind", () => {
    expect(refused({ rules: [{ rule: "eslint:no-unused-vars" }] })).toContain("not a style rule of the catalogue");
    expect(refused({ rules: [{ rule: "" }] })).toContain("rule");
    expect(refused({ rules: [{ rule: 5 }] })).toContain("rule");
  });

  it("refuses duplicates, more than 50 entries, unknown keys and a body of the wrong shape", () => {
    expect(refused({ rules: [{ rule: "eslint:semi" }, { rule: "ESLINT:semi" }] })).toContain("twice");
    const many = [...STYLE_RULES].filter((r) => r.startsWith("eslint:")).slice(0, 51).map((rule) => ({ rule }));
    expect(refused({ rules: many })).toContain("at most 50");
    expect(refused({ rules: [{ rule: "eslint:semi", until: "2030-01-01" }] })).toContain("takes `rule` and `days` only");
    expect(refused({ rules: [], extra: 1 })).toContain("`rules` only");
    for (const body of [null, [], "x", 3, { rules: "eslint:semi" }]) expect(() => checkStandingInput(body, [], NOW)).toThrow(RepoError);
  });

  it("keeps the end date of an entry that comes without days and renews one that comes with days", () => {
    const old: StandingDecision = { rule: "eslint:semi", until: "2026-12-30T00:00:00.000Z", at: "2026-12-20T00:00:00.000Z" };
    expect(check([{ rule: "eslint:semi" }], [old])).toEqual([old]);
    const [renewed] = check([{ rule: "eslint:semi", days: 7 }], [old]);
    expect(days(renewed!)).toBe(7);
    // a renewal is not a new decision: the follow-up story is looked up by `at`
    expect(renewed!.at).toBe(old.at);
  });

  it("accepts an empty list (it clears the decisions) and sorts the rules", () => {
    expect(check([])).toEqual([]);
    expect(check([{ rule: "python:E501" }, { rule: "eslint:semi" }]).map((d) => d.rule)).toEqual(["eslint:semi", "python:E501"]);
    expect(check([{ rule: "python:e501" }]).map((d) => d.rule)).toEqual(["python:E501"]);
  });
});

describe("the keys of a repository", () => {
  it("is the lower-case GitHub name or the local name", () => {
    expect(standingKeyOf({ id: "1", url: "https://github.com/Acme/App.git" })).toBe("acme/app");
    expect(standingKeyOf({ id: "abcdef0123456789", url: "/home/me/My Project", method: "local" })).toMatch(/^local:my-project-abcdef01$/);
    expect(standingKeyOf({ id: "1", url: "https://example.invalid/x/y" })).toBeUndefined();
    expect(standingKeyOfName("Acme/App")).toBe("acme/app");
    expect(standingKeyOfName("local:my-project-abcdef01")).toBe("local:my-project-abcdef01");
    expect(standingKeyOfName("")).toBeUndefined();
    expect(standingKeyOfName(undefined)).toBeUndefined();
  });
});

describe("the store", () => {
  const A: StandingDecision = { rule: "eslint:semi", until: "2027-01-08T10:00:00.000Z", at: NOW.toISOString() };
  const B: StandingDecision = { rule: "python:E501", until: "2027-01-02T10:00:00.000Z", at: NOW.toISOString() };

  it("round-trips two repositories, and an empty list removes the key", () => {
    writeStandingDecisions("acme/app", [A]);
    writeStandingDecisions("acme/other", [B]);
    expect(readStandingDecisions("acme/app")).toEqual([A]);
    expect(readStandingDecisions("acme/other")).toEqual([B]);
    expect(readStandingDecisions("acme/none")).toEqual([]);
    writeStandingDecisions("acme/app", []);
    expect(readStandingDecisions("acme/app")).toEqual([]);
    expect(JSON.parse(readFileSync(standingDecisionsPath(), "utf8"))).toEqual({ version: 1, repos: { "acme/other": [B] } });
  });

  it("reads a key such as __proto__ as empty", () => {
    expect(readStandingDecisions("__proto__")).toEqual([]);
  });

  it("throws for a broken file, and the env is then empty (nothing is accepted)", () => {
    writeFileSync(standingDecisionsPath(), "{ broken");
    expect(() => readStandingDecisions("acme/app")).toThrow();
    expect(standingDecisionsEnv("acme/app", NOW)).toBe("");
    expect(() => writeStandingDecisions("acme/app", [A])).toThrow();
    expect(readFileSync(standingDecisionsPath(), "utf8")).toBe("{ broken");
    rmSync(standingDecisionsPath());
  });
});

describe("standingDecisionsEnv", () => {
  const list: StandingDecision[] = [
    { rule: "eslint:semi", until: "2027-01-08T10:00:00.000Z", at: "2026-12-25T10:00:00.000Z" },
    { rule: "eslint:quotes", until: "2026-12-01T10:00:00.000Z", at: "2026-11-17T10:00:00.000Z" },
  ];
  const read = (key: string) => (key === "acme/app" ? list : []);

  it("lists the active and the ended entries with `active` set", () => {
    expect(JSON.parse(standingDecisionsEnv("acme/app", NOW, read))).toEqual([
      { rule: "eslint:semi", until: list[0]!.until, at: list[0]!.at, active: true },
      { rule: "eslint:quotes", until: list[1]!.until, at: list[1]!.at, active: false },
    ]);
  });

  it("matches a GitHub name in any case and is empty for an unknown or an empty repository", () => {
    expect(standingDecisionsEnv("ACME/App", NOW, read)).not.toBe("");
    expect(standingDecisionsEnv("acme/none", NOW, read)).toBe("");
    expect(standingDecisionsEnv("", NOW, read)).toBe("");
    expect(standingDecisionsEnv(undefined, NOW, read)).toBe("");
    expect(standingDecisionsEnv("acme/app", NOW, () => { throw new Error("broken"); })).toBe("");
  });

  it("reads a local name too", () => {
    expect(standingDecisionsEnv("local:my-project-abcdef01", NOW, (k) => (k === "local:my-project-abcdef01" ? list : []))).not.toBe("");
  });
});

describe("standingView and the audit line", () => {
  it("answers the rules with `active`, the catalogue, the default and the maximum", () => {
    const d: StandingDecision = { rule: "eslint:semi", until: "2027-01-08T10:00:00.000Z", at: NOW.toISOString() };
    const v = standingView("acme/app", [d], NOW);
    expect(v).toMatchObject({ repository: "acme/app", rules: [{ rule: "eslint:semi", active: true }], defaultDays: 14, maxDays: 30 });
    expect(v.catalogue).toContain("eslint:semi");
    expect(v.catalogue).toEqual([...v.catalogue].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(standingAuditDetail([d])).toBe("standing decisions: eslint:semi until 2027-01-08");
    expect(standingAuditDetail([])).toBe("standing decisions: cleared");
  });
});

describe("the data folder", () => {
  it("has a catalogue item for the file: essential, so an export keeps it", async () => {
    const item = CATALOGUE.find((i) => i.id === "standing-decisions.json");
    expect(item).toMatchObject({ kind: "essential", scope: "install" });
    const root = mkdtempSync(join(tmpdir(), "standing-bundle-"));
    try {
      const home = join(root, "home");
      mkdirSync(home);
      const text = JSON.stringify({ version: 1, repos: { "acme/app": [{ rule: "eslint:semi", until: "2027-01-08T10:00:00.000Z", at: "2026-12-25T10:00:00.000Z" }] } });
      writeFileSync(join(home, "standing-decisions.json"), text);
      const out = join(root, "bundle.tar");
      const sel = { version: 1 as const, history: { runs: "none", audit: "none", usage: "none", telemetry: "none", digests: "none", findings: "none" } as const, state: true, rebuildable: false };
      const r = await writeBundle({ home, out, selection: sel, stateIncluded: true, now: NOW.getTime(), foundry: { version: "1.0.0", commit: null }, host: "box" });
      expect(r.check.ok).toBe(true);
      expect(existsSync(out)).toBe(true);
      expect(readFileSync(out).includes("eslint:semi")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

afterEach(() => {
  if (existsSync(standingDecisionsPath())) rmSync(standingDecisionsPath());
});

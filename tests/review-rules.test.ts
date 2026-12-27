// The review rules (#1733): the body check, the file, the lookups for a run and the variables of its steps. Unit tests.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { olderVersionReads } from "./fixtures/workspace-schema-before-1733.js";
import { addRepo } from "../src/auth/repos.js";
import { RepoError } from "../src/auth/repo-url.js";
import {
  checkReviewRulesBody, readReviewRules, repoReviewRulesFor, reviewRulesEnv, reviewRulesPath, setRepoReviewRules, teamReviewRules, validRulesText,
} from "../src/auth/review-rules.js";
import { loadConfig } from "../src/config.js";
import { disposeWorkspaces, supplyWorkspaces, WorkspaceSchema, type Workspace } from "../src/workspaces/list.js";

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "review-rules-")));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const U1 = randomUUID();
const U2 = randomUUID();
const add = (owner: string, url: string) => addRepo(owner, { url, method: "none" }, { ownerOk: () => true });
const written = () => JSON.parse(readFileSync(reviewRulesPath(), "utf8")) as { version: number; repos: Record<string, string> };
const bad = (body: unknown) => {
  try {
    checkReviewRulesBody(body);
  } catch (e) {
    expect(e).toBeInstanceOf(RepoError);
    return (e as RepoError).code;
  }
  return "no error";
};

describe("checkReviewRulesBody", () => {
  it("makes line ends LF, trims the end, and reads an empty text or null as a clear", () => {
    expect(checkReviewRulesBody({ reviewRules: "a\r\nb\r\n\r\n" })).toBe("a\nb");
    expect(checkReviewRulesBody({ reviewRules: "  \n" })).toBeNull();
    expect(checkReviewRulesBody({ reviewRules: "" })).toBeNull();
    expect(checkReviewRulesBody({ reviewRules: null })).toBeNull();
  });
  it("accepts 8000 characters and refuses 8001", () => {
    expect(checkReviewRulesBody({ reviewRules: "x".repeat(8000) })).toHaveLength(8000);
    expect(bad({ reviewRules: "x".repeat(8001) })).toBe("bad-settings");
  });
  it("refuses a control character, keeps tab and line ends, and refuses a wrong shape", () => {
    expect(bad({ reviewRules: "a\u0007b" })).toBe("bad-settings");
    expect(checkReviewRulesBody({ reviewRules: "a\tb\nc" })).toBe("a\tb\nc");
    expect(bad({ reviewRules: 5 })).toBe("bad-settings");
    expect(bad({ reviewRules: "x", other: 1 })).toBe("bad-settings");
    expect(bad({})).toBe("bad-settings");
    expect(bad("x")).toBe("bad-settings");
    expect(bad(null)).toBe("bad-settings");
    expect(bad([])).toBe("bad-settings");
    expect(validRulesText("ok")).toBe(true);
    expect(validRulesText(3)).toBe(false);
  });
});

describe("the file", () => {
  it("is empty when missing, and clearing with nothing stored creates no file", () => {
    const rec = add(U1, "https://github.com/acme/app");
    expect(readReviewRules()).toEqual({});
    expect(setRepoReviewRules(rec.id, null)).toEqual({ reviewRules: null, changed: false });
    expect(existsSync(reviewRulesPath())).toBe(false);
  });
  it("sets, reports no change for the same text, and clears", () => {
    const rec = add(U1, "https://github.com/acme/app");
    expect(setRepoReviewRules(rec.id, "RULE")).toEqual({ reviewRules: "RULE", changed: true });
    expect(written()).toEqual({ version: 1, repos: { [rec.id]: "RULE" } });
    expect(setRepoReviewRules(rec.id, "RULE").changed).toBe(false);
    expect(setRepoReviewRules(rec.id, null)).toEqual({ reviewRules: null, changed: true });
    expect(readReviewRules()).toEqual({});
  });
  it("refuses an unknown id", () => {
    expect(() => setRepoReviewRules(randomUUID(), "x")).toThrow(/no such repository/);
  });
  it("drops the entry of a record that is gone at the next write", () => {
    const a = add(U1, "https://github.com/acme/a");
    const b = add(U1, "https://github.com/acme/b");
    writeFileSync(reviewRulesPath(), JSON.stringify({ version: 1, repos: { gone: "OLD", [a.id]: "A" } }));
    setRepoReviewRules(b.id, "B");
    expect(written().repos).toEqual({ [a.id]: "A", [b.id]: "B" });
  });
  it("throws for a broken file, and a write leaves it as it was", () => {
    const rec = add(U1, "https://github.com/acme/app");
    writeFileSync(reviewRulesPath(), "{ not json");
    expect(() => readReviewRules()).toThrow();
    expect(() => setRepoReviewRules(rec.id, "x")).toThrow();
    expect(readFileSync(reviewRulesPath(), "utf8")).toBe("{ not json");
  });
});

describe("repoReviewRulesFor", () => {
  const recs = [
    { id: "r1", url: "https://github.com/acme/app", owner: U1 },
    { id: "r2", url: "https://github.com/Acme/App", owner: U2 },
    { id: "r3", url: "https://github.com/acme/other", owner: U1 },
  ];
  const deps = (stored: Record<string, string>) => ({ read: () => stored, records: () => recs, findLocal: (n: string) => (n === "local:x-12345678" ?{ id: "r3" } : undefined) });
  it("prefers the run owner's record, then another record that has rules", () => {
    expect(repoReviewRulesFor("acme/app", U2, deps({ r1: "ONE", r2: "TWO" }))).toEqual({ text: "TWO" });
    expect(repoReviewRulesFor("acme/app", U1, deps({ r1: "ONE", r2: "TWO" }))).toEqual({ text: "ONE" });
    expect(repoReviewRulesFor("acme/app", U1, deps({ r2: "TWO" }))).toEqual({ text: "TWO" });
    expect(repoReviewRulesFor("acme/app", undefined, deps({ r2: "TWO" }))).toEqual({ text: "TWO" });
  });
  it("finds a local record by its name, and gives nothing for an unknown or empty name", () => {
    expect(repoReviewRulesFor("local:x-12345678", U1, deps({ r3: "LOCAL" }))).toEqual({ text: "LOCAL" });
    expect(repoReviewRulesFor("local:y-87654321", U1, deps({ r3: "LOCAL" }))).toEqual({});
    expect(repoReviewRulesFor("nobody/none", U1, deps({ r1: "ONE" }))).toEqual({});
    expect(repoReviewRulesFor("", U1, deps({ r1: "ONE" }))).toEqual({});
    expect(repoReviewRulesFor(undefined, U1, deps({ r1: "ONE" }))).toEqual({});
  });
  it("says error for an unreadable store, and never throws", () => {
    const broken = { ...deps({}), read: () => { throw new Error("broken"); } };
    expect(repoReviewRulesFor("acme/app", U1, broken)).toEqual({ error: true });
  });
  it("reads the real file through the real records", () => {
    const rec = add(U1, "https://github.com/acme/app");
    setRepoReviewRules(rec.id, "REAL");
    expect(repoReviewRulesFor("acme/app", U1)).toEqual({ text: "REAL" });
    writeFileSync(reviewRulesPath(), "{ not json");
    expect(repoReviewRulesFor("acme/app", U1)).toEqual({ error: true });
  });
});

describe("teamReviewRules", () => {
  const ws = (id: string, review_rules?: string): Workspace => WorkspaceSchema.parse({ id, name: id, ...(review_rules ? { review_rules } : {}) });
  const config = (list: Workspace[]) => ({ supplied: () => undefined, load: () => ({ workspaces: list }) });
  it("gives the text of the workspace, and nothing for default, an unknown id or no text", () => {
    const d = config([ws("team-x", "NO RAW SQL"), ws("team-y")]);
    expect(teamReviewRules("team-x", d)).toEqual({ text: "NO RAW SQL" });
    expect(teamReviewRules("team-y", d)).toEqual({});
    expect(teamReviewRules("team-z", d)).toEqual({});
    expect(teamReviewRules("default", d)).toEqual({});
    expect(teamReviewRules(undefined, d)).toEqual({});
  });
  it("prefers the plugin's list, and says error when it or the config cannot be read", () => {
    expect(teamReviewRules("team-x", { supplied: () => ({ ok: true, list: [ws("team-x", "FROM PLUGIN")] }), load: () => { throw new Error("no config"); } })).toEqual({ text: "FROM PLUGIN" });
    expect(teamReviewRules("team-x", { supplied: () => ({ ok: false }), load: () => ({ workspaces: [] }) })).toEqual({ error: true });
    expect(teamReviewRules("team-x", { supplied: () => undefined, load: () => { throw new Error("no config"); } })).toEqual({ error: true });
  });
  it("says error while the rules are saved aside and config.yaml has none (#2011)", () => {
    const list = [ws("team-x"), ws("team-y")];
    const d = (saved: () => ReadonlySet<string>) => ({ supplied: () => undefined, load: () => ({ workspaces: list }), saved });
    expect(teamReviewRules("team-x", d(() => new Set(["team-x"])))).toEqual({ error: true });
    expect(teamReviewRules("team-y", d(() => new Set(["team-x"])))).toEqual({});
    expect(teamReviewRules("team-x", { supplied: () => undefined, load: () => ({ workspaces: [ws("team-x", "T")] }), saved: () => new Set(["team-x"]) })).toEqual({ text: "T" });
    expect(teamReviewRules("team-x", d(() => { throw new Error("unreadable"); }))).toEqual({ error: true });
    expect(teamReviewRules("team-x", { supplied: () => ({ ok: true, list }), load: () => ({ workspaces: [] }), saved: () => new Set(["team-x"]) })).toEqual({});
  });
});

describe("reviewRulesEnv", () => {
  const team = (t?: string) => () => (t ? { text: t } : {});
  const repo = (t?: string) => () => (t ? { text: t } : {});
  it("sets the team and the repository variables when there is text", () => {
    expect(reviewRulesEnv({ workspace: "team-x" }, { team: team("T"), repo: repo("R") })).toEqual({ FACTORY_REVIEW_RULES_TEAM: "T", FACTORY_REVIEW_RULES_REPO: "R" });
  });
  it("gives the repository variable alone, and nothing when nothing is set", () => {
    expect(reviewRulesEnv({ workspace: "default" }, { team: team(), repo: repo("R") })).toEqual({ FACTORY_REVIEW_RULES_REPO: "R" });
    expect(reviewRulesEnv({}, { team: team(), repo: repo() })).toEqual({});
  });
  it("sets the error variable, and no variable for that source, when a lookup fails or throws", () => {
    expect(reviewRulesEnv({}, { team: () => ({ error: true }), repo: repo("R") })).toEqual({ FACTORY_REVIEW_RULES_REPO: "R", FACTORY_REVIEW_RULES_ERROR: "1" });
    expect(reviewRulesEnv({}, { team: team("T"), repo: () => { throw new Error("x"); } })).toEqual({ FACTORY_REVIEW_RULES_TEAM: "T", FACTORY_REVIEW_RULES_ERROR: "1" });
  });
  it("reads the real store: a repair after a broken file clears the error", () => {
    const rec = add(U1, "https://github.com/acme/app");
    setRepoReviewRules(rec.id, "R");
    const i = { githubRepo: "acme/app", owner: U1 };
    expect(reviewRulesEnv(i)).toEqual({ FACTORY_REVIEW_RULES_REPO: "R" });
    writeFileSync(reviewRulesPath(), "{ not json");
    expect(reviewRulesEnv(i)).toEqual({ FACTORY_REVIEW_RULES_ERROR: "1" });
    writeFileSync(reviewRulesPath(), JSON.stringify({ version: 1, repos: {} }));
    expect(reviewRulesEnv(i)).toEqual({});
  });
});

describe("a workspace's review_rules", () => {
  const parse = (review_rules: string) => WorkspaceSchema.safeParse({ id: "team-x", name: "X", review_rules }).success;
  it("accepts 8000 characters, and refuses more or a control character", () => {
    expect(parse("x".repeat(8000))).toBe(true);
    expect(parse("x".repeat(8001))).toBe(false);
    expect(parse("a\u0007b")).toBe(false);
    expect(parse("a\tb\nc")).toBe(true);
  });
});

// Going back to a version before #1733 and forward again (#1894): that version refuses the whole list when one workspace has review_rules.
describe("a rollback to a version that does not know review_rules", () => {
  const olderReads = olderVersionReads;
  const RULES = "NO RAW SQL\nNO SECRETS IN LOGS\n";

  it("config.yaml: with the field taken out both versions read it, and putting it back restores the team's rules", () => {
    const path = join(home, "config.yaml");
    const without = "# our teams\nworkspaces:\n  - id: team-x\n    name: X\n    hosts: [example.invalid]\n";
    const withRules = `${without}    review_rules: |\n      NO RAW SQL\n      NO SECRETS IN LOGS\n`;
    const inFile = () => (parse(readFileSync(path, "utf8")) as { workspaces: unknown }).workspaces;

    writeFileSync(path, withRules);
    expect(teamReviewRules("team-x")).toEqual({ text: RULES });
    expect(olderReads(inFile())).toBe(false);

    writeFileSync(path, without);
    expect(olderReads(inFile())).toBe(true);
    expect(teamReviewRules("team-x")).toEqual({});
    expect(loadConfig().workspaces.map((w) => [w.id, w.hosts])).toEqual([["team-x", ["example.invalid"]]]);

    writeFileSync(path, withRules);
    expect(teamReviewRules("team-x")).toEqual({ text: RULES });
  });

  it("a plugin's list: the older version reads it only without the field, this version reads both", () => {
    const plain = { id: "team-x", name: "X" };
    let list: unknown[] = [{ ...plain, review_rules: RULES }];
    const problems: string[] = [];
    expect(supplyWorkspaces({ owner: "t", plugin: "t", store: { list: () => list }, report: (r) => void problems.push(r) })).toBe("ok");
    try {
      expect(teamReviewRules("team-x")).toEqual({ text: RULES });
      expect(olderReads(list)).toBe(false);
      list = [plain];
      expect(teamReviewRules("team-x")).toEqual({});
      expect(olderReads(list)).toBe(true);
      expect(problems).toEqual([]);
    } finally {
      disposeWorkspaces("t");
    }
  });
});

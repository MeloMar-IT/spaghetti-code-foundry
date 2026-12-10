import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import { decideTechnicalEnv } from "../src/engine/runner.js";
import { RepoSettingsSchema, botPrsOf, checkRepoSettings,closedToServices, decideTechnicalFor, decidesTechnical, skillLibraryFor, type RepoSettings, validBranchName, validBranchPattern, validDocPath } from "../src/auth/repo-settings.js";
import { PERSONAL_METHODS, REPO_BOUND_METHODS, REPO_LIMIT, REPO_METHODS, RepoError, type TransferOptions, addRepo, listAllRepos, listRepos, ownsRepo, removeGithubRepo, removeRepo, reposPath, setRepoAuth, setRepoSettings, transferRepo, watchersRemovedDetail } from "../src/auth/repos.js";
import { StoreError } from "../src/auth/store.js";
import { AuditEntrySchema, DETAIL_MAX } from "../src/auth/audit.js";
import { addRepoWatcher, listRepoWatchers, repoWatchersPath } from "../src/repos/watchers.js";
import { TEST_PASSWORD } from "./helpers/session.js";
import { createUser, setStatus } from "../src/auth/users.js";
import { credentialsPath, listCredentials, readSecret, removeCredential } from "../src/credentials/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { fakeKeygen, type FakeKeygen } from "./helpers/ssh-keygen.js";

const ANN = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const OK = { ownerOk: () => true };
const TOKEN = ["github", "pat", ""].join("_") + "Zx9".repeat(12);
let home: string;
let saved: string | undefined;
let kc: FakeKeychain;

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "repos-admin-"));
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
});
afterEach(() => {
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof RepoError ? e.code : e;
  }
  return undefined;
};
const message = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return undefined;
};
const add = (user: string, url: string, extra: object = {}) => addRepo(user, { url, ...extra }, OK);
const tokenRepo = (user: string, url = "acme/app") => add(user, url, { method: "github-token", token: TOKEN });
const owners: Record<string, { id: string; status: "active" | "blocked" }> = { "bob@example.com": { id: BOB, status: "active" } };
const findOwner = (email: string) => owners[email];
const raw = () => readFileSync(reposPath(), "utf8");
const rawCreds = () => readFileSync(credentialsPath(), "utf8");
const file = () => JSON.parse(raw()) as { version: number; repos: Record<string, unknown>[] };

describe("validBranchName", () => {
  it.each(["main", "feature/x-1", "release/1.0", "user@fix", "@/x"])("accepts %s", (n) => expect(validBranchName(n)).toBe(true));
  it.each(["", "-x", "a b", "a..b", "a~b", "a:b", "a*", "a?", "a[b", "a\\b", "/a", "a/", "a.", "a//b", ".a", "a/.b", "a.lock", "HEAD", "a@{b", "a\u0007b"])(
    "refuses %j by git's rules",
    (n) => expect(validBranchName(n)).toBe(false),
  );
  it("refuses a lone @ by the choice made here", () => expect(validBranchName("@")).toBe(false));
  it("refuses 201 characters by the limit chosen here", () => {
    expect(validBranchName("a".repeat(200))).toBe(true);
    expect(validBranchName("a".repeat(201))).toBe(false);
  });
});

describe("validBranchPattern", () => {
  it.each(["*", "release/*", "fix-?", "v?.*"])("accepts %s", (p) => expect(validBranchPattern(p)).toBe(true));
  it.each(["", "rel/[ab]", "a b", "a\\*", "/*", "*/", "a..*", "-*", "*.lock", "@"])("refuses %j", (p) => expect(validBranchPattern(p)).toBe(false));
});

describe("validDocPath", () => {
  it.each(["docs/CHANGELOG.md", "README.md", "docs/User Guide.md"])("accepts %s", (p) => expect(validDocPath(p)).toBe(true));
  it.each(["/abs", "~/x", "-x", "a/../b", "./a", "a//b", "a\\b", "a\u0007b"])("refuses %j", (p) => expect(validDocPath(p)).toBe(false));
  it("refuses 301 characters", () => {
    expect(validDocPath("a".repeat(300))).toBe(true);
    expect(validDocPath("a".repeat(301))).toBe(false);
  });
});

describe("checkRepoSettings", () => {
  it("trims, drops empty entries and repeats, and drops a final slash", () => {
    expect(
      checkRepoSettings({ testCommand: "  npm test ", docs: [" docs/ ", "", "docs", "README.md"], protectedBranches: [" main ", "main", "  "], mainBranch: " main ", developBranch: " dev" }),
    ).toEqual({ testCommand: "npm test", docs: ["docs", "README.md"], protectedBranches: ["main"], mainBranch: "main", developBranch: "dev" });
  });

  it("gives {} for {} and for nulls and empty values", () => {
    expect(checkRepoSettings({})).toEqual({});
    expect(checkRepoSettings({ testCommand: null, docs: null, protectedBranches: null, mainBranch: null, developBranch: null })).toEqual({});
    expect(checkRepoSettings({ testCommand: " ", docs: [], mainBranch: "" })).toEqual({});
  });

  it.each([undefined, null, {}, { decide_technical: true }, { decide_technical: null }])("stores nothing for questions %j", (questions) => {
    expect(checkRepoSettings({ questions })).toEqual({});
  });

  it("stores services none (#869); all and null clear it; anything else is refused", () => {
    expect(checkRepoSettings({ services: "none" })).toEqual({ services: "none" });
    expect(checkRepoSettings({ services: "all" })).toEqual({});
    expect(checkRepoSettings({ services: null })).toEqual({});
    expect(() => checkRepoSettings({ services: "some" })).toThrowError(expect.objectContaining({ code: "bad-settings" }));
    expect(() => checkRepoSettings({ services: true })).toThrowError(expect.objectContaining({ code: "bad-settings" }));
    expect(closedToServices({ services: "none" })).toBe(true);
    expect(closedToServices({})).toBe(false);
    expect(closedToServices(undefined)).toBe(false);
  });

  it("stores sonar only as off (#1223)", () => {
    expect(checkRepoSettings({ sonar: "off" })).toEqual({ sonar: "off" });
    expect(checkRepoSettings({ sonar: "on" })).toEqual({});
    expect(checkRepoSettings({ sonar: null })).toEqual({});
    expect(() => checkRepoSettings({ sonar: "maybe" })).toThrowError(expect.objectContaining({ code: "bad-settings" }));
    expect(RepoSettingsSchema.safeParse({ sonar: "off" }).success).toBe(true);
    expect(RepoSettingsSchema.safeParse({ sonar: "on" }).success).toBe(false);
  });

  it("keeps services none in the record, and clears it with all", () => {
    const id = addRepo(ANN, "acme/svc", OK).id;
    setRepoSettings(id, { services: "none", mainBranch: "main" });
    expect(listAllRepos().find((r) => r.id === id)?.settings).toEqual({ services: "none", mainBranch: "main" });
    setRepoSettings(id, { services: "all", mainBranch: "main" });
    expect(listAllRepos().find((r) => r.id === id)?.settings).toEqual({ mainBranch: "main" });
  });

  it("stores bot_prs close and keep; ask is the default and is not stored (#1100)", () => {
    expect(checkRepoSettings({ bot_prs: "close" })).toEqual({ bot_prs: "close" });
    expect(checkRepoSettings({ bot_prs: "keep" })).toEqual({ bot_prs: "keep" });
    expect(checkRepoSettings({ bot_prs: "ask" })).toEqual({});
    expect(checkRepoSettings({ bot_prs: null })).toEqual({});
    for (const bot_prs of ["x", true]) expect(() => checkRepoSettings({ bot_prs })).toThrowError(expect.objectContaining({ code: "bad-settings" }));
    expect(botPrsOf(undefined)).toBe("ask");
    const id = addRepo(ANN, "acme/bots", OK).id;
    setRepoSettings(id, { bot_prs: "close" });
    expect(botPrsOf(listAllRepos().find((r) => r.id === id)?.settings)).toBe("close");
  });

  it("stores only the off value of decide_technical", () => {
    expect(checkRepoSettings({ questions: { decide_technical: false } })).toEqual({ questions: { decide_technical: false } });
    expect(checkRepoSettings({ mainBranch: "main", questions: { decide_technical: false } })).toEqual({ mainBranch: "main", questions: { decide_technical: false } });
  });

  it.each([
    ["not an object", "x", "the settings must be an object"],
    ["null", null, "the settings must be an object"],
    ["an array", [], "the settings must be an object"],
    ["an unknown key", { nope: 1 }, "unknown setting"],
    ["a number as command", { testCommand: 5 }, "testCommand must be text"],
    ["a command with a line break", { testCommand: "a\nb" }, "one line"],
    ["a command of 501 characters", { testCommand: "a".repeat(501) }, "at most 500"],
    ["docs as a string", { docs: "docs" }, "docs must be a list"],
    ["51 entries", { docs: Array.from({ length: 51 }, (_, i) => `d${i}`) }, "at most 50"],
    ["a bad doc path", { docs: ["../x"] }, "not a path"],
    ["a bad pattern", { protectedBranches: ["a[b]"] }, '"*" matches any text, "?" one character'],
    ["a bad branch", { mainBranch: "a b" }, "valid git branch name"],
    ["a branch that is not text", { developBranch: 1 }, "developBranch must be text"],
    ["questions as text", { questions: "x" }, "questions must be an object"],
    ["questions as a list", { questions: [] }, "questions must be an object"],
    ["questions as a number", { questions: 1 }, "questions must be an object"],
    ["an unknown question setting", { questions: { nope: 1 } }, 'unknown setting "questions.nope"'],
    ["an unknown key before a bad value", { questions: { nope: 1, decide_technical: "x" } }, 'unknown setting "questions.nope"'],
    ["a text for decide_technical", { questions: { decide_technical: "no" } }, "questions.decide_technical must be true or false"],
    ["a number for decide_technical", { questions: { decide_technical: 0 } }, "questions.decide_technical must be true or false"],
  ])("refuses %s", (_n, input, text) => {
    expect(code(() => checkRepoSettings(input))).toBe("bad-settings");
    expect(message(() => checkRepoSettings(input))).toContain(text);
  });
});

describe("settings in the store", () => {
  const S = { testCommand: "npm test", docs: ["docs/CHANGELOG.md"], protectedBranches: ["release/*"], mainBranch: "main", developBranch: "develop" };

  it("stores settings; listAllRepos has them, listRepos and the returns of addRepo and setRepoAuth do not", () => {
    const a = add(ANN, "acme/app");
    expect("settings" in a).toBe(false);
    expect(setRepoSettings(a.id, S).repo.settings).toEqual(S);
    expect(listAllRepos()[0]!.settings).toEqual(S);
    expect(listRepos(ANN).every((r) => !("settings" in r))).toBe(true);
    const changed = setRepoAuth(ANN, a.id, { method: "github-token", token: TOKEN }, OK);
    expect("settings" in changed.repo).toBe(false);
    expect(file().repos[0]!.settings).toEqual(S);
  });

  it("setRepoAuth keeps the settings for a user name, a token and a change to none", () => {
    const a = add(ANN, "acme/app", { method: "https-token", username: "ann", token: TOKEN });
    setRepoSettings(a.id, S);
    setRepoAuth(ANN, a.id, { username: "ann2" }, OK);
    expect(file().repos[0]!.settings).toEqual(S);
    setRepoAuth(ANN, a.id, { token: TOKEN + "x" }, OK);
    expect(file().repos[0]!.settings).toEqual(S);
    setRepoAuth(ANN, a.id, { method: "none" }, OK);
    expect(file().repos[0]!.settings).toEqual(S);
  });

  it("does not write the file for the same user name on a record with settings", () => {
    const a = add(ANN, "acme/app", { method: "https-token", username: "ann", token: TOKEN });
    setRepoSettings(a.id, S);
    const text = raw();
    const mtime = statSync(reposPath()).mtimeMs;
    setRepoAuth(ANN, a.id, { username: "ann" }, OK);
    expect(raw()).toBe(text);
    expect(statSync(reposPath()).mtimeMs).toBe(mtime);
  });

  it("stores questions off and removes them again with true", () => {
    const a = add(ANN, "acme/app");
    const off = setRepoSettings(a.id, { questions: { decide_technical: false } });
    expect(off.changed).toEqual(["questions"]);
    expect(listAllRepos()[0]!.settings).toEqual({ questions: { decide_technical: false } });
    const on = setRepoSettings(a.id, { questions: { decide_technical: true } });
    expect(on.changed).toEqual(["questions"]);
    expect("settings" in file().repos[0]!).toBe(false);
  });

  it("removes the key for {}; an unknown id is not-found; the file keeps mode 0600", () => {
    const a = add(ANN, "acme/app");
    setRepoSettings(a.id, S);
    expect(statSync(reposPath()).mode & 0o777).toBe(0o600);
    expect("settings" in setRepoSettings(a.id, {}).repo).toBe(false);
    expect("settings" in file().repos[0]!).toBe(false);
    expect(code(() => setRepoSettings("33333333-3333-4333-8333-333333333333", S))).toBe("not-found");
    expect(code(() => setRepoSettings(a.id, { nope: 1 }))).toBe("bad-settings");
  });

  it("writes a file without settings as version 2 with the same keys; a version 1 file becomes version 2 with its ids", () => {
    const a = add(ANN, "acme/app");
    expect(file().version).toBe(2);
    expect(Object.keys(file().repos[0]!).sort()).toEqual(["added", "id", "method", "owner", "url"]);
    writeFileSync(reposPath(), JSON.stringify({ version: 1, repos: { [BOB]: ["acme/web"] } }));
    const id = listRepos(BOB)[0]!.id;
    setRepoSettings(id, { mainBranch: "main" });
    expect(file().version).toBe(2);
    expect(file().repos.find((r) => r.owner === BOB)!.id).toBe(id);
    expect(a.id).toBeTruthy();
  });

  it.each([
    ["empty settings", {}],
    ["an unknown settings key", { nope: "x" }],
    ["a bad branch", { mainBranch: "a b" }],
  ])("refuses a file with %s", (_n, settings) => {
    const a = add(ANN, "acme/app");
    const f = file();
    f.repos[0]!.settings = settings;
    writeFileSync(reposPath(), JSON.stringify(f));
    try {
      listRepos(ANN);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(StoreError);
      expect((e as StoreError).kind).toBe("wrong-format");
    }
    expect(a.id).toBeTruthy();
  });
});

describe("the kind of a repository", () => {
  const rec = (url: string, settings?: RepoSettings) => ({ url, settings });
  const LIB: RepoSettings = { kind: "skill-library" };

  it("stores only skill-library; code and the empty text mean no kind", () => {
    expect(checkRepoSettings({ kind: "skill-library" })).toEqual(LIB);
    expect(checkRepoSettings({ kind: " skill-library ", mainBranch: "main" })).toEqual({ kind: "skill-library", mainBranch: "main" });
    for (const k of ["code", "", "  ", null, undefined]) expect(checkRepoSettings({ kind: k })).toEqual({});
  });

  it("refuses unknown kinds and a skill library with a test command, develop branch or release recipe", () => {
    for (const k of ["skills", "Skill-Library", 5, true]) expect(() => checkRepoSettings({ kind: k })).toThrow(/kind/);
    for (const extra of [{ testCommand: "npm test" }, { developBranch: "develop" }, { releaseRecipe: "builds: []" }]) {
      expect(() => checkRepoSettings({ kind: "skill-library", ...extra })).toThrow(/skill library has no/);
    }
    expect(checkRepoSettings({ kind: "code", testCommand: "npm test" })).toEqual({ testCommand: "npm test" });
  });

  it("reads old settings without a kind and the strict schema takes only skill-library", () => {
    expect(RepoSettingsSchema.safeParse({ testCommand: "npm test" }).success).toBe(true);
    expect(RepoSettingsSchema.safeParse(LIB).success).toBe(true);
    expect(RepoSettingsSchema.safeParse({ kind: "code" }).success).toBe(false);
  });

  it("skillLibraryFor needs a record, matches by GitHub name, and every record must say so", () => {
    expect(skillLibraryFor("acme/skills", [])).toBe(false);
    expect(skillLibraryFor("Acme/Skills.git", [rec("https://github.com/acme/skills", LIB)])).toBe(true);
    expect(skillLibraryFor("acme/skills", [rec("https://github.com/acme/skills", LIB), rec("git@github.com:acme/skills.git")])).toBe(false);
    expect(skillLibraryFor("acme/skills", [rec("https://github.com/acme/other", LIB)])).toBe(false);
    expect(skillLibraryFor("", [rec("https://github.com/acme/skills", LIB)])).toBe(false);
    expect(skillLibraryFor("acme/skills", [rec("https://example.com/acme/skills", LIB)])).toBe(false);
  });
});

describe("deciding technical questions", () => {
  const OFF = { questions: { decide_technical: false } };
  const rec = (url: string, settings?: RepoSettings) => ({ url, settings });

  it("the schema is strict inside questions", () => {
    expect(RepoSettingsSchema.safeParse({ questions: { decide_technical: true, x: 1 } }).success).toBe(false);
    expect(RepoSettingsSchema.safeParse({ questions: { decide_technical: false } }).success).toBe(true);
  });

  it("decidesTechnical is on unless switched off", () => {
    expect(decidesTechnical()).toBe(true);
    expect(decidesTechnical({})).toBe(true);
    expect(decidesTechnical({ mainBranch: "main" })).toBe(true);
    expect(decidesTechnical(OFF)).toBe(false);
  });

  it("decideTechnicalFor matches by GitHub name and lets any off record win", () => {
    expect(decideTechnicalFor("acme/app", [])).toBe(true);
    expect(decideTechnicalFor("acme/app", [rec("https://github.com/other/app", OFF)])).toBe(true);
    expect(decideTechnicalFor("Acme/App.git", [rec("https://github.com/acme/app", OFF)])).toBe(false);
    expect(decideTechnicalFor("acme/app", [rec("https://github.com/acme/app.git", OFF)])).toBe(false);
    expect(decideTechnicalFor("acme/app", [rec("https://github.com/acme/app"), rec("https://github.com/acme/app", { mainBranch: "main" })])).toBe(true);
    expect(decideTechnicalFor("acme/app", [rec("https://github.com/acme/app"), rec("git@github.com:acme/app.git", OFF)])).toBe(false);
    expect(decideTechnicalFor("", [rec("https://github.com/acme/app", OFF)])).toBe(true);
    expect(decideTechnicalFor("acme/app", [rec("https://example.com/acme/app", OFF)])).toBe(true);
  });

  it("decideTechnicalFor normalizes both sides the same way (repeated .git, a repository named .git)", () => {
    expect(decideTechnicalFor("acme/app.git.git", [rec("https://github.com/acme/app", OFF)])).toBe(false);
    expect(decideTechnicalFor("acme/app", [rec("https://github.com/acme/app.git.git", OFF)])).toBe(false);
    expect(decideTechnicalFor("acme/.git", [rec("https://github.com/acme/.git", OFF)])).toBe(false);
  });

  it("decideTechnicalEnv reads the store and asks (0) on any error", () => {
    const a = add(ANN, "acme/app");
    expect(decideTechnicalEnv("acme/app")).toBe("1");
    setRepoSettings(a.id, OFF);
    expect(decideTechnicalEnv("acme/app")).toBe("0");
    expect(decideTechnicalEnv("acme/other")).toBe("1");
    expect(decideTechnicalEnv(undefined)).toBe("1");
    expect(decideTechnicalEnv("acme/app", () => { throw new Error("x"); })).toBe("0");
  });
});

describe("what a change reports (for the audit log)", () => {
  it("setRepoSettings names the fields that differ; setRepoAuth says whether it changed; transferRepo says whether it moved", () => {
    const a = add(ANN, "acme/app");
    expect(setRepoSettings(a.id, { testCommand: "npm test", mainBranch: "main" }).changed).toEqual(["mainBranch", "testCommand"]);
    expect(setRepoSettings(a.id, { testCommand: "npm test", mainBranch: "main" }).changed).toEqual([]);
    expect(setRepoSettings(a.id, {}).changed).toEqual(["mainBranch", "testCommand"]);
    expect(setRepoAuth(ANN, a.id, { method: "none" }, { ownerOk: () => true }).changed).toBe(false);
    expect(setRepoAuth(ANN, a.id, { url: "git@github.com:acme/app.git" }, { ownerOk: () => true }).changed).toBe(true);
    expect(transferRepo(a.id, "bob@example.com", { findOwner }).moved).toBe(true);
    expect(transferRepo(a.id, "bob@example.com", { findOwner }).moved).toBe(false);
  });
});

describe("transferRepo", () => {
  it("moves a token record to a user: method none, token gone, settings kept", () => {
    const a = tokenRepo(ANN);
    setRepoSettings(a.id, { mainBranch: "trunk" });
    const keyBefore = JSON.parse(rawCreds()).keyId;
    const r = transferRepo(a.id, "bob@example.com", { findOwner });
    expect(r.oldKeysLeft).toBe(0);
    expect(r.repo).toMatchObject({ id: a.id, owner: BOB, method: "none", settings: { mainBranch: "trunk" } });
    expect("credentialId" in r.repo || "username" in r.repo).toBe(false);
    expect(listCredentials(ANN)).toEqual([]);
    expect(JSON.parse(rawCreds()).keyId).not.toBe(keyBefore);
    expect(listRepos(ANN)).toEqual([]);
    expect(listRepos(BOB).map((x) => x.id)).toEqual([a.id]);
    expect(ownsRepo(BOB, "acme/app")).toBe(true);
    expect(ownsRepo(ANN, "acme/app")).toBe(false);
  });

  it("moves an https-token record the same way", () => {
    const a = add(ANN, "https://git.example.com/o/r", { method: "https-token", username: "ann", token: TOKEN });
    const r = transferRepo(a.id, "bob@example.com", { findOwner });
    expect(r.repo).toMatchObject({ owner: BOB, method: "none" });
    expect(listCredentials(ANN)).toEqual([]);
  });

  it("moves a token record to an admin: method none, token gone", () => {
    const a = tokenRepo(ANN);
    const admin = "44444444-4444-4444-8444-444444444444";
    const r = transferRepo(a.id, "root@example.com", { findOwner: () => ({ id: admin, status: "active" }) });
    expect(r.repo).toMatchObject({ owner: admin, method: "none" });
    expect(listCredentials(ANN)).toEqual([]);
  });

  it("moves a none record with no Keychain call", () => {
    const a = add(ANN, "acme/app");
    kc.clearLog();
    transferRepo(a.id, "bob@example.com", { findOwner });
    expect(kc.calls()).toEqual([]);
    expect(listRepos(BOB)).toHaveLength(1);
  });

  it("matches the e-mail of real accounts in any case, with spaces, and accepts a long raw text", async () => {
    const bob = await createUser({ name: "Bob", email: "bob@example.com", password: TEST_PASSWORD, role: "user" });
    const a = add(ANN, "acme/app");
    expect(transferRepo(a.id, "  BOB@Example.COM ").repo.owner).toBe(bob.id);
    const b = add(ANN, "acme/web");
    expect(transferRepo(b.id, `${" ".repeat(300)}bob@example.com${" ".repeat(300)}`).repo.owner).toBe(bob.id);
  });

  it("refuses with bad-owner for a missing e-mail", () => {
    const a = add(ANN, "acme/app");
    for (const v of [undefined, null, "", "   ", 5]) {
      expect(code(() => transferRepo(a.id, v, { findOwner }))).toBe("bad-owner");
      expect(message(() => transferRepo(a.id, v, { findOwner }))).toBe("give the e-mail of the new owner");
    }
  });

  it("refuses with bad-owner for a bad address without asking for the account", () => {
    const a = add(ANN, "acme/app");
    let asked = 0;
    const spy = () => (asked++, undefined);
    for (const v of ["not-an-email", "a b@x.io", "a\u0007@x.io", `${"a".repeat(250)}@x.io`]) {
      expect(code(() => transferRepo(a.id, v, { findOwner: spy })), v).toBe("bad-owner");
      expect(message(() => transferRepo(a.id, v, { findOwner: spy }))).toBe("that is not a valid e-mail address");
    }
    expect(asked).toBe(0);
  });

  it("refuses an unknown account, a blocked one, a full one, a duplicate and an unknown id, and changes no file", () => {
    const a = tokenRepo(ANN);
    const before = [raw(), rawCreds()];
    const same = () => expect([raw(), rawCreds()]).toEqual(before);
    expect(code(() => transferRepo(a.id, "nobody@example.com", { findOwner }))).toBe("no-owner");
    same();
    expect(code(() => transferRepo(a.id, "bob@example.com", { findOwner: () => ({ id: BOB, status: "blocked" }) }))).toBe("blocked");
    same();
    expect(code(() => transferRepo("33333333-3333-4333-8333-333333333333", "bob@example.com", { findOwner }))).toBe("not-found");
    same();
    for (let i = 0; i < REPO_LIMIT; i++) add(BOB, `acme/r${i}`);
    const full = [raw(), rawCreds()];
    expect(code(() => transferRepo(a.id, "bob@example.com", { findOwner }))).toBe("limit");
    expect([raw(), rawCreds()]).toEqual(full);
  });

  it("refuses a real blocked account", async () => {
    const bob = await createUser({ name: "Bob", email: "bob@example.com", password: TEST_PASSWORD, role: "user" });
    const a = add(ANN, "acme/app");
    await setStatus(bob.id, "blocked");
    expect(code(() => transferRepo(a.id, "bob@example.com"))).toBe("blocked");
  });

  it("refuses a repository both accounts hold in a version 1 file", () => {
    writeFileSync(reposPath(), JSON.stringify({ version: 1, repos: { [ANN]: ["acme/app"], [BOB]: ["acme/app"] } }));
    const before = raw();
    expect(code(() => transferRepo(listRepos(ANN)[0]!.id, "bob@example.com", { findOwner }))).toBe("duplicate");
    expect(raw()).toBe(before);
  });

  it("changes nothing for the same owner and returns the record", () => {
    const a = add(BOB, "acme/app");
    const before = raw();
    expect(transferRepo(a.id, "bob@example.com", { findOwner }).repo).toMatchObject({ id: a.id, owner: BOB });
    expect(raw()).toBe(before);
  });

  it("does not remove or move an ordinary credential a hand-edited record names", () => {
    const a = tokenRepo(ANN);
    const f = file();
    f.repos[0]!.credentialId = "55555555-5555-4555-8555-555555555555";
    writeFileSync(reposPath(), JSON.stringify(f));
    const creds = rawCreds();
    transferRepo(a.id, "bob@example.com", { findOwner });
    expect(listCredentials(ANN)).toHaveLength(1);
    expect(listCredentials(BOB)).toEqual([]);
    expect(rawCreds()).toBe(creds);
  });

  it("changes nothing when the wipe fails", () => {
    const a = tokenRepo(ANN);
    tokenRepo(ANN, "acme/web");
    const before = [raw(), rawCreds()];
    kc.fail("find");
    expect(() => transferRepo(a.id, "bob@example.com", { findOwner })).toThrow();
    kc.fail();
    expect([raw(), rawCreds()]).toEqual(before);
  });

  it("leaves the owner and a gone token when the record write fails; the repeat finishes", () => {
    const a = tokenRepo(ANN);
    mkdirSync(`${reposPath()}.tmp`);
    expect(() => transferRepo(a.id, "bob@example.com", { findOwner })).toThrow();
    rmSync(`${reposPath()}.tmp`, { recursive: true, force: true });
    expect(listRepos(ANN)).toHaveLength(1);
    expect(listCredentials(ANN)).toEqual([]);
    expect(transferRepo(a.id, "bob@example.com", { findOwner }).repo).toMatchObject({ owner: BOB, method: "none" });
  });

  it("reports an old key that stays; the repeat to the same owner cleans it", () => {
    const a = tokenRepo(ANN);
    kc.fail("delete");
    expect(transferRepo(a.id, "bob@example.com", { findOwner }).oldKeysLeft).toBe(1);
    kc.fail();
    expect(transferRepo(a.id, "bob@example.com", { findOwner }).oldKeysLeft).toBe(0);
  });
});

describe("a deploy key moves with its repository", () => {
  const deployRepo = (user: string, url = "git@github.com:acme/app.git") => add(user, url, { method: "ssh-deploy-key" });
  let kg: FakeKeygen;
  beforeEach(() => {
    kg = fakeKeygen();
  });
  afterEach(() => kg.remove());

  it("is kept for the new owner, with the same key", () => {
    const a = deployRepo(ANN);
    const pair = kg.pairs()[0]!;
    const out = transferRepo(a.id, "bob@example.com", { findOwner });
    expect(out.repo).toMatchObject({ owner: BOB, method: "ssh-deploy-key", publicKey: a.publicKey, credentialId: a.credentialId });
    expect(listCredentials(ANN)).toEqual([]);
    expect(listCredentials(BOB).map((c) => [c.id, c.type, c.name])).toEqual([[a.credentialId, "ssh-key", `repo:${a.id}`]]);
    expect(readSecret(BOB, a.credentialId!)).toBe(pair.privateKey);
    expect(listRepos(BOB)).toHaveLength(1);
    expect(listRepos(ANN)).toEqual([]);
    expect(kg.calls()).toHaveLength(1);
  });

  it("the repeat after a failed record write finishes the transfer", () => {
    const a = deployRepo(ANN);
    mkdirSync(`${reposPath()}.tmp`);
    expect(() => transferRepo(a.id, "bob@example.com", { findOwner })).toThrow();
    rmSync(`${reposPath()}.tmp`, { recursive: true, force: true });
    expect(listRepos(ANN)).toHaveLength(1);
    expect(transferRepo(a.id, "bob@example.com", { findOwner }).repo).toMatchObject({ owner: BOB, method: "ssh-deploy-key", publicKey: a.publicKey });
    expect(readSecret(BOB, a.credentialId!)).toBe(kg.pairs()[0]!.privateKey);
  });

  it("is refused with no-credential when the key is missing, and nothing changes", () => {
    const a = deployRepo(ANN);
    removeCredential(ANN, a.credentialId!);
    const before = raw();
    expect(code(() => transferRepo(a.id, "bob@example.com", { findOwner }))).toBe("no-credential");
    expect(raw()).toBe(before);
    expect(listRepos(ANN)).toHaveLength(1);
  });
});

describe("what a transfer does to a sign-in", () => {
  it("lists the methods: personal ones are wiped, repository-bound ones move", () => {
    expect([...PERSONAL_METHODS].sort()).toEqual(["github-token", "https-token"]);
    // Before a method is listed here, add transfer tests with a real record of it: kept for the new owner, the repeat after
    // a failed record write, and a missing credential refused with "no-credential" (see "a deploy key moves with its repository").
    // an app record has no credential of its own: it moves with its installation id (see the transfer tests)
    expect(REPO_BOUND_METHODS).toEqual(["ssh-deploy-key", "github-app"]);
    // "local" is a folder on this machine: no secret, only the owner changes (see tests/local-repo.test.ts)
    expect([...PERSONAL_METHODS, ...REPO_BOUND_METHODS, "none", "local"].sort()).toEqual([...REPO_METHODS].sort());
  });

  it("takes no option that changes what happens to a credential", () => {
    expectTypeOf<keyof TransferOptions>().toEqualTypeOf<"findOwner">();
  });
});

describe("removing a repository removes its watchers", () => {
  const ids = () => listRepoWatchers().map((w) => w.id);
  const setUp = () => {
    const a = addRepo(ANN, "acme/one", OK);
    const b = addRepo(ANN, "acme/two", OK);
    addRepoWatcher(a.id, { id: "a1" });
    addRepoWatcher(a.id, { id: "a2" });
    addRepoWatcher(b.id, { id: "b1" });
    return { a, b };
  };

  it("removeRepo and removeGithubRepo return the ids, and another repository keeps its watchers", () => {
    const { a } = setUp();
    expect(removeRepo(ANN, a.id)).toMatchObject({ watchers: ["a1", "a2"] });
    expect(ids()).toEqual(["b1"]);
    expect(removeGithubRepo(ANN, "acme/two")).toMatchObject({ watchers: ["b1"] });
    expect(ids()).toEqual([]);
    const c = addRepo(ANN, "acme/three", OK);
    expect(removeRepo(ANN, c.id).watchers).toEqual([]);
  });

  it("stops on a broken watcher file and keeps the record and its token", () => {
    const rec = addRepo(ANN, { url: "acme/tok", method: "github-token", token: TOKEN }, OK);
    writeFileSync(repoWatchersPath(), "not json");
    expect(() => removeRepo(ANN, rec.id)).toThrow(StoreError);
    expect(listRepos(ANN).map((r) => r.id)).toContain(rec.id);
    expect(listCredentials(ANN)).toHaveLength(1);
  });

  it("puts the watchers back when repos.json cannot be written, and removes them when it works", () => {
    const { a } = setUp();
    const before = listRepoWatchers();
    mkdirSync(reposPath() + ".tmp");
    expect(() => removeRepo(ANN, a.id)).toThrow(expect.objectContaining({ kind: "cannot-write" }));
    expect(listRepos(ANN).map((r) => r.id)).toContain(a.id);
    expect(listRepoWatchers()).toEqual(before);
    rmSync(reposPath() + ".tmp", { recursive: true });
    expect(removeRepo(ANN, a.id).watchers).toEqual(["a1", "a2"]);
  });

  it("puts the watchers back when the token cannot be removed", () => {
    const rec = addRepo(ANN, { url: "acme/tok", method: "github-token", token: TOKEN }, OK);
    addRepoWatcher(rec.id, { id: "t1" });
    addRepo(ANN, { url: "acme/tok2", method: "github-token", token: TOKEN }, OK); // a credential is left, so the key is needed
    kc.fail("find");
    expect(() => removeRepo(ANN, rec.id)).toThrow();
    kc.fail();
    expect(ids()).toEqual(["t1"]);
    expect(listRepos(ANN).map((r) => r.id)).toContain(rec.id);
  });

  it("a transfer leaves the watcher file as it is", () => {
    const { a } = setUp();
    const before = readFileSync(repoWatchersPath(), "utf8");
    transferRepo(a.id, "bob@example.com", { findOwner });
    expect(readFileSync(repoWatchersPath(), "utf8")).toBe(before);
  });

  it("writes the audit detail in short form and cuts a long list to what the log accepts", () => {
    expect(watchersRemovedDetail(["a", "b"])).toBe("watchers removed: a, b");
    const long = watchersRemovedDetail(Array.from({ length: 200 }, (_, i) => `watcher-${i}`));
    expect(long.length).toBeLessThanOrEqual(DETAIL_MAX);
    expect(long.endsWith("…")).toBe(true);
    const entry = { action: "repo-change", by: "cli", time: new Date().toISOString(), result: "ok", target: ANN, detail: long };
    expect(AuditEntrySchema.safeParse(entry).success).toBe(true);
  });
});

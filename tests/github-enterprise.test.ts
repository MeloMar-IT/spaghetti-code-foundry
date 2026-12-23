// GitHub Enterprise Server (#1729): the config list, the address helpers, host-aware repository lookups and the run gate.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENTERPRISE_TOKEN_USER, RepoError, addRepo, checkNewRepo, findOwnedRepo, hasStoredSignIn, listRepos, ownerEnterpriseRecord, ownsRepo, readRepoSecret, repoIdsOf, reposPath, setRepoAuth } from "../src/auth/repos.js";
import { enterpriseHostOf, githubKey, githubKeyOn, githubRepoOf } from "../src/auth/repo-url.js";
import { ConfigSchema } from "../src/config.js";
import { ENTERPRISE_RUNS_LATER, githubHostRefused, stepRepoAccess } from "../src/engine/repo-access.js";
import { TOKEN_UNREADABLE } from "../src/auth/repos.js";
import { withStoredEnterprise, configView } from "../src/server/config-view.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const ANN = "11111111-1111-4111-8111-111111111111";
const OK = { ownerOk: () => true };
const HOST = "ghe.example.com";
const HOSTS = [HOST];
// clearly fake placeholders: only the prefixes and a length that pass the validation
const PAT = `ghp_${"EXAMPLE".repeat(6)}`;
const FINE = `github_pat_${"EXAMPLE".repeat(6)}`;
const ENT = `https://${HOST}/acme/app`;

let home: string;
let saved: string | undefined;
let kc: FakeKeychain;

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "ghe-"));
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
});
afterEach(() => {
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const problem = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof RepoError ? e.message : String(e);
  }
  return undefined;
};

describe("the github_enterprise list", () => {
  const parse = (list: unknown) => ConfigSchema.safeParse({ github_enterprise: list });
  it("is empty by default and takes a host with or without a CA file", () => {
    expect(ConfigSchema.parse({}).github_enterprise).toEqual([]);
    expect(parse([{ host: HOST }, { host: "git.corp.example", ca_file: "/etc/ssl/ghe.pem" }]).success).toBe(true);
  });
  it.each([
    ["github.com", [{ host: "github.com" }]],
    ["a Cloud host", [{ host: "acme.ghe.com" }]],
    ["upper case", [{ host: "GHE.example.com" }]],
    ["a port", [{ host: "ghe.example.com:8443" }]],
    ["a scheme", [{ host: "https://ghe.example.com" }]],
    ["a relative CA file", [{ host: HOST, ca_file: "ghe.pem" }]],
    ["a control character in the CA file", [{ host: HOST, ca_file: "/etc/\u0007x.pem" }]],
    ["a host twice", [{ host: HOST }, { host: HOST }]],
    ["an unknown key", [{ host: HOST, token: "x" }]],
    ["21 hosts", Array.from({ length: 21 }, (_, i) => ({ host: `h${i}.example.com` }))],
  ])("refuses %s", (_name, list) => {
    expect(parse(list).success).toBe(false);
  });
  it("never shows in the settings view; a save keeps the stored list", () => {
    const cfg = ConfigSchema.parse({ github_enterprise: [{ host: HOST, ca_file: "/etc/ssl/ghe.pem" }] });
    expect(JSON.stringify(configView(cfg))).not.toContain("github_enterprise");
    expect(JSON.stringify(configView(cfg))).not.toContain("/etc/ssl/ghe.pem");
    const body = { concurrency: 2 };
    expect(withStoredEnterprise(body, cfg.github_enterprise)).toEqual({ concurrency: 2, github_enterprise: cfg.github_enterprise });
    expect(withStoredEnterprise(body, [])).toBe(body);
    expect(body).toEqual({ concurrency: 2 });
  });
});

describe("addresses", () => {
  it("githubKeyOn lowercases and strips .git; githubKey is unchanged", () => {
    expect(githubKeyOn("GHE.example.com", "Acme/App.git")).toBe("ghe.example.com/acme/app");
    expect(githubKey("Acme/App.git")).toBe("github.com/acme/app");
  });
  it("githubRepoOf reads github.com always and an Enterprise host only when it is listed", () => {
    for (const u of ["acme/app", "https://github.com/Acme/App.git", "git@github.com:acme/app.git", "ssh://git@github.com/acme/app"]) {
      expect(githubRepoOf(u, []), u).toMatchObject({ host: "github.com", name: expect.stringMatching(/^acme\/app$/i) });
    }
    expect(githubRepoOf(ENT, HOSTS)).toEqual({ host: HOST, name: "acme/app" });
    expect(githubRepoOf(`git@${HOST}:acme/app.git`, HOSTS)).toEqual({ host: HOST, name: "acme/app" });
    expect(githubRepoOf("https://GHE.example.com/Acme/App", ["GHE.example.com"])).toEqual({ host: HOST, name: "acme/app" });
    expect(githubRepoOf(ENT, [])).toBeUndefined();
    expect(githubRepoOf(ENT, ["other.example.com"])).toBeUndefined();
    expect(githubRepoOf(`https://${HOST}:8443/acme/app`, HOSTS)).toBeUndefined();
    expect(githubRepoOf(`https://${HOST}/a/b/c`, HOSTS)).toBeUndefined();
    expect(githubRepoOf(`https://${HOST}/owner/repo`, HOSTS)).toBeUndefined();
    expect(githubRepoOf("not an address", HOSTS)).toBeUndefined();
  });
  it("enterpriseHostOf gives the list entry and never one for github.com", () => {
    const list = [{ host: HOST, ca_file: "/x.pem" }];
    expect(enterpriseHostOf(ENT, list)).toBe(list[0]);
    expect(enterpriseHostOf("acme/app", list)).toBeUndefined();
    expect(enterpriseHostOf(ENT, [])).toBeUndefined();
  });
});

describe("the repository list with an Enterprise host", () => {
  it("accepts github-token (both token kinds) and none on a listed host", () => {
    const a = addRepo(ANN, { url: ENT, method: "github-token", token: PAT }, { ...OK, enterpriseHosts: HOSTS });
    expect(a).toMatchObject({ method: "github-token", url: ENT });
    const b = addRepo(ANN, { url: `https://${HOST}/acme/two`, method: "github-token", token: FINE }, { ...OK, enterpriseHosts: HOSTS });
    expect(b.method).toBe("github-token");
    expect(addRepo(ANN, { url: `https://${HOST}/acme/three`, method: "none" }, { ...OK, enterpriseHosts: HOSTS }).method).toBe("none");
  });
  it("refuses what is not allowed, and names the admin setting without a list", () => {
    const m = problem(() => checkNewRepo(ANN, { url: ENT, method: "github-token", token: PAT }, OK));
    expect(m).toContain("github_enterprise");
    expect(problem(() => checkNewRepo(ANN, { url: ENT, method: "github-token", token: "xyz_EXAMPLEtoken1" }, { ...OK, enterpriseHosts: HOSTS }))).toContain("ghp_");
    expect(problem(() => checkNewRepo(ANN, { url: `https://${HOST}/a/b/c`, method: "github-token", token: PAT }, { ...OK, enterpriseHosts: HOSTS }))).toContain("github_enterprise");
    expect(problem(() => checkNewRepo(ANN, { url: ENT, method: "github-app" }, { ...OK, enterpriseHosts: HOSTS }))).toContain("github.com");
    // github.com still wants a fine-grained token
    expect(problem(() => checkNewRepo(ANN, { url: "acme/app", method: "github-token", token: PAT }, OK))).toContain("github_pat_");
  });
  it("https-token on an Enterprise address works as before", () => {
    expect(addRepo(ANN, { url: ENT, method: "https-token", username: "bob", token: PAT }, OK).method).toBe("https-token");
  });
  it("a stored Enterprise github-token record still reads when the host is no longer listed", () => {
    addRepo(ANN, { url: ENT, method: "github-token", token: PAT }, { ...OK, enterpriseHosts: HOSTS });
    expect(listRepos(ANN)).toHaveLength(1);
    expect(findOwnedRepo(ANN, "acme/app", HOST)).toBeDefined();
    expect(ownerEnterpriseRecord(ANN, "acme/app")).toBe(true);
  });
  it("a token change on the record needs the host listed", () => {
    const r = addRepo(ANN, { url: ENT, method: "github-token", token: PAT }, { ...OK, enterpriseHosts: HOSTS });
    const next = `ghp_${"SAMPLE".repeat(6)}`;
    expect(problem(() => setRepoAuth(ANN, r.id, { token: next }, OK))).toContain("github_enterprise");
    expect(setRepoAuth(ANN, r.id, { token: next }, { ...OK, enterpriseHosts: HOSTS }).repo.method).toBe("github-token");
  });
  it("the same name on github.com and on the host stays two records, found separately", () => {
    const gh = addRepo(ANN, { url: "acme/app", method: "none" }, OK);
    const en = addRepo(ANN, { url: ENT, method: "github-token", token: PAT }, { ...OK, enterpriseHosts: HOSTS });
    expect(gh.id).not.toBe(en.id);
    expect(findOwnedRepo(ANN, "acme/app")?.id).toBe(gh.id);
    expect(findOwnedRepo(ANN, "acme/app", HOST)?.id).toBe(en.id);
    expect(ownsRepo(ANN, "acme/app")).toBe(true);
    expect(ownsRepo(ANN, "acme/app", HOST)).toBe(true);
    expect(repoIdsOf("acme/app")).toEqual([gh.id]);
    expect(repoIdsOf("acme/app", HOST)).toEqual([en.id]);
    expect(hasStoredSignIn(ANN, "acme/app")).toBe(false);
    expect(hasStoredSignIn(ANN, "acme/app", HOST)).toBe(true);
  });
  it("a lookup without a host never matches an Enterprise record", () => {
    addRepo(ANN, { url: ENT, method: "github-token", token: PAT }, { ...OK, enterpriseHosts: HOSTS });
    expect(findOwnedRepo(ANN, "acme/app")).toBeUndefined();
    expect(ownsRepo(ANN, "acme/app")).toBe(false);
    expect(repoIdsOf("acme/app")).toEqual([]);
    expect(hasStoredSignIn(ANN, "acme/app")).toBe(false);
  });
  it("writes an Enterprise github-token record in a form the previous reader accepts, and reads it back as github-token", () => {
    const r = addRepo(ANN, { url: ENT, method: "github-token", token: PAT }, { ...OK, enterpriseHosts: HOSTS });
    addRepo(ANN, { url: "acme/plain", method: "none" }, OK);
    const stored = JSON.parse(readFileSync(reposPath(), "utf8")) as { version: number; repos: { id: string; url: string; method: string; username?: string; credentialId?: string }[] };
    expect(stored.version).toBe(2);
    const row = stored.repos.find((x) => x.id === r.id)!;
    // the previous schema: "github-token" only on github.com, "https-token" with an https address and a user name that fits its pattern
    expect(row.method).toBe("https-token");
    expect(row.username).toBe(ENTERPRISE_TOKEN_USER);
    expect(row.username).toMatch(/^[A-Za-z0-9._@+-]{1,100}$/);
    expect(row.url.startsWith("https://")).toBe(true);
    expect(row.credentialId).toBeDefined();
    expect(stored.repos.some((x) => x.method === "github-token")).toBe(false);
    // this version sees the logical record: no user name, the method github-token, and the token is still read
    const back = findOwnedRepo(ANN, "acme/app", HOST)!;
    expect(back).toMatchObject({ id: r.id, method: "github-token" });
    expect(back.username).toBeUndefined();
    expect(readRepoSecret(back)).toBe(PAT);
    expect(hasStoredSignIn(ANN, "acme/app", HOST)).toBe(true);
  });
  it("a user's own https-token record keeps its name, also on an Enterprise address", () => {
    addRepo(ANN, { url: ENT, method: "https-token", username: "bob", token: PAT }, OK);
    expect(listRepos(ANN)[0]).toMatchObject({ method: "https-token", username: "bob" });
    expect(JSON.parse(readFileSync(reposPath(), "utf8")).repos[0]).toMatchObject({ method: "https-token", username: "bob" });
  });
  it("reads a repos.json of the previous format unchanged", () => {
    const file = { version: 2, repos: [{ id: "33333333-3333-4333-8333-333333333333", owner: ANN, url: "https://github.com/acme/old", method: "none", added: "2025-01-01T00:00:00.000Z" }] };
    writeFileSync(reposPath(), JSON.stringify(file));
    expect(listRepos(ANN).map((r) => [r.url, r.method])).toEqual([["https://github.com/acme/old", "none"]]);
    expect(ownerEnterpriseRecord(ANN, "acme/old")).toBe(false);
  });
});

describe("githubHostRefused", () => {
  const none = () => false;
  it("refuses a github_host other than github.com, with no owner", () => {
    expect(githubHostRefused({ github_host: HOST }, undefined, none)).toBe(ENTERPRISE_RUNS_LATER);
    expect(githubHostRefused({ github_host: "GitHub.com" }, ANN, none)).toBeUndefined();
    expect(githubHostRefused({}, ANN, none)).toBeUndefined();
    expect(githubHostRefused(undefined, ANN, none)).toBeUndefined();
  });
  it("refuses an owner who has the name only on an Enterprise host, whatever the config lists", () => {
    addRepo(ANN, { url: ENT, method: "github-token", token: PAT }, { ...OK, enterpriseHosts: HOSTS });
    expect(githubHostRefused({ github_repo: "acme/app" }, ANN)).toBe(ENTERPRISE_RUNS_LATER);
    expect(githubHostRefused({ github_repo: "acme/app" }, undefined)).toBeUndefined();
    expect(githubHostRefused({ github_repo: "owner/repo" }, ANN)).toBeUndefined();
    expect(githubHostRefused({ github_repo: "acme/other" }, ANN)).toBeUndefined();
  });
  it("lets a run go on when the owner also has the github.com repository", () => {
    addRepo(ANN, { url: "acme/app", method: "none" }, OK);
    addRepo(ANN, { url: ENT, method: "github-token", token: PAT }, { ...OK, enterpriseHosts: HOSTS });
    expect(githubHostRefused({ github_repo: "acme/app" }, ANN)).toBeUndefined();
  });
  it("fails closed when the records cannot be read, with or without a configured host", () => {
    writeFileSync(reposPath(), "{ not json");
    expect(githubHostRefused({ github_repo: "acme/app" }, ANN)).toBe(TOKEN_UNREADABLE);
    // a refinement run signs in only through stepRepoAccess, which refuses the unreadable list at its step
    const refinement = "refinement 6b1c1d52-1111-4111-8111-111111111111";
    expect(githubHostRefused({ github_repo: "acme/app" }, ANN, undefined, refinement)).toBeUndefined();
    expect(githubHostRefused({ github_repo: "acme/app", github_host: HOST }, ANN, undefined, refinement)).toBe(ENTERPRISE_RUNS_LATER);
    // no owner or no usable repository name: nothing is looked up
    expect(githubHostRefused({ github_repo: "acme/app" }, undefined)).toBeUndefined();
    expect(githubHostRefused({ github_repo: "owner/repo" }, ANN)).toBeUndefined();
  });
  it("a token step is refused for an Enterprise github_host", () => {
    const step = { id: "clone", type: "shell", repo_access: true } as const;
    const access = stepRepoAccess(step, 0, "any", { source: undefined, owner: ANN }, { github_repo: "acme/app", github_host: HOST });
    expect(access).toEqual({ kind: "refused", reason: ENTERPRISE_RUNS_LATER });
  });
});

// test-budget: one case starts a child process (tsx) that stops itself between the two writes of an add; a real stop cannot be faked
// Restart recovery of a repository add (#1860): a process stopped between the record and the token, and the pending record
// settled in process. The child is tests/fixtures/repo-add-stop.ts.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RepoError, addRepo, checkNewRepo, listRepos, readRepoSecret, reposPath } from "../src/auth/repos.js";
import { repoAddPendingPath } from "../src/auth/repo-add-pending.js";
import { listCredentials } from "../src/credentials/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const ANN = "11111111-1111-4111-8111-111111111111";
const OK = { ownerOk: () => true };
// a clearly fake placeholder: only the prefix and a length that pass the validation
const TOKEN = `github_pat_${"EXAMPLE".repeat(6)}`;
const CRED = "22222222-2222-4222-8222-222222222222";
const CRED_OTHER = "33333333-3333-4333-8333-333333333333";

let home: string;
let saved: string | undefined;
let kc: FakeKeychain;

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "repo-add-recovery-")));
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
});
afterEach(() => {
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

/** Runs the add in a child that stops itself; resolves with the signal and what it printed. Never waits for ever. */
async function stopDuringAdd(url: string): Promise<{ signal: NodeJS.Signals | null; output: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", resolve("tests/fixtures/repo-add-stop.ts"), ANN, url, TOKEN], {
    env: { ...process.env, FACTORY_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise((done, fail) => {
      timer = setTimeout(() => fail(new Error(`the child did not stop in time: ${output}`)), 30_000);
      child.once("error", fail);
      child.once("close", (_code, signal) => done({ signal, output }));
    });
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
  }
}

/** A record that names a credential nobody saved, and the pending file for it: what a stopped add leaves. */
function halfAdd(url: string, pendingCredential: string = CRED): string {
  const r = addRepo(ANN, { url, method: "none" }, OK);
  const file = JSON.parse(readFileSync(reposPath(), "utf8")) as { repos: { id: string; method: string; username?: string; credentialId?: string }[] };
  const row = file.repos.find((x) => x.id === r.id)!;
  Object.assign(row, { method: "https-token", username: "bob", credentialId: CRED });
  writeFileSync(reposPath(), JSON.stringify(file));
  writeFileSync(repoAddPendingPath(), JSON.stringify({ version: 1, repoId: r.id, owner: ANN, credentialId: pendingCredential }));
  return r.id;
}

describe("a process stopped between the record and the token", () => {
  it("the next read takes the record back and the same add works", async () => {
    expect(await stopDuringAdd("acme/app")).toEqual({ signal: "SIGKILL", output: "" });
    const text = readFileSync(repoAddPendingPath(), "utf8");
    expect(Object.keys(JSON.parse(text) as object).sort((a, b) => (a < b ? -1 : 1))).toEqual(["credentialId", "owner", "repoId", "version"]);
    expect(text).not.toContain(TOKEN);
    expect(listRepos(ANN)).toEqual([]);
    expect(existsSync(repoAddPendingPath())).toBe(false);
    expect(listCredentials(ANN)).toEqual([]);
    const again = addRepo(ANN, { url: "acme/app", method: "github-token", token: TOKEN }, OK);
    expect(readRepoSecret({ ...again, owner: ANN })).toBe(TOKEN);
    expect(listCredentials(ANN)).toHaveLength(1);
    expect(existsSync(repoAddPendingPath())).toBe(false);
  }, 40_000);
});

describe("the pending record settled in process", () => {
  it("the token is there: the record stays and the pending file goes", () => {
    const r = addRepo(ANN, { url: "acme/app", method: "github-token", token: TOKEN }, OK);
    writeFileSync(repoAddPendingPath(), JSON.stringify({ version: 1, repoId: r.id, owner: ANN, credentialId: r.credentialId }));
    expect(listRepos(ANN).map((x) => x.id)).toEqual([r.id]);
    expect(existsSync(repoAddPendingPath())).toBe(false);
  });
  it("no record of that id: the records stay and the pending file goes", () => {
    addRepo(ANN, { url: "acme/app", method: "none" }, OK);
    writeFileSync(repoAddPendingPath(), JSON.stringify({ version: 1, repoId: "44444444-4444-4444-8444-444444444444", owner: ANN, credentialId: CRED }));
    expect(listRepos(ANN)).toHaveLength(1);
    expect(existsSync(repoAddPendingPath())).toBe(false);
  });
  it("the record names another credential: it stays and the pending file goes", () => {
    halfAdd("acme/app", CRED_OTHER);
    expect(listRepos(ANN)).toHaveLength(1);
    expect(existsSync(repoAddPendingPath())).toBe(false);
  });
  it("a broken pending file is removed and the records stay", () => {
    addRepo(ANN, { url: "acme/app", method: "none" }, OK);
    writeFileSync(repoAddPendingPath(), "{ not json");
    expect(listRepos(ANN)).toHaveLength(1);
    expect(existsSync(repoAddPendingPath())).toBe(false);
  });
  it("a check of a new add after a left-over half add does not say duplicate", () => {
    halfAdd("acme/app");
    expect(() => checkNewRepo(ANN, { url: "acme/app", method: "none" }, OK)).not.toThrow();
    expect(listRepos(ANN)).toEqual([]);
  });
  it("a recovery that cannot be written refuses the next add and keeps the pending record; it works after the block", () => {
    const a = halfAdd("acme/first");
    const pending = readFileSync(repoAddPendingPath(), "utf8");
    // a folder in the place of the temporary file: no write of repos.json can succeed
    mkdirSync(`${reposPath()}.tmp`);
    let error: unknown;
    try {
      addRepo(ANN, { url: "acme/second", method: "github-token", token: TOKEN }, OK);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(RepoError);
    expect((error as RepoError).code).toBe("unfinished");
    expect(readFileSync(repoAddPendingPath(), "utf8")).toBe(pending);
    rmSync(`${reposPath()}.tmp`, { recursive: true, force: true });
    const b = addRepo(ANN, { url: "acme/second", method: "github-token", token: TOKEN }, OK);
    expect(listRepos(ANN).map((x) => x.id)).toEqual([b.id]);
    expect(listRepos(ANN).some((x) => x.id === a)).toBe(false);
    expect(readRepoSecret({ ...b, owner: ANN })).toBe(TOKEN);
    expect(existsSync(repoAddPendingPath())).toBe(false);
  });
});

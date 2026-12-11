import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addRepo, allowRemotePush, getRepo, listAllRepos, removeRepo, removeReposLocked, reposPath, setRepoBudget, setRepoSettings } from "../src/auth/repos.js";
import { sonarOffPath } from "../src/auth/sonar-switch.js";
import { StoreError, withAuthLock } from "../src/auth/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const ANN = "11111111-1111-4111-8111-111111111111";
const OK = { ownerOk: () => true };

let home: string;
let saved: string | undefined;
let kc: FakeKeychain;

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "sonar-switch-"));
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
});
afterEach(() => {
  vi.restoreAllMocks();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const add = (name = "acme/widgets") => addRepo(ANN, name, OK).id;
const raw = () => readFileSync(reposPath(), "utf8");
const rawRecord = (id: string) => (JSON.parse(raw()) as { repos: Array<{ id: string; settings?: Record<string, unknown> }> }).repos.find((r) => r.id === id);
const offIds = () => (JSON.parse(readFileSync(sonarOffPath(), "utf8")) as { off: string[] }).off;
/** A folder where the temporary file goes: the write of `path` fails. */
const blockWrite = (path: string) => mkdirSync(join(`${path}.tmp`, "x"), { recursive: true });
const unblockWrite = (path: string) => rmSync(`${path}.tmp`, { recursive: true });
/** What #1223 wrote: the switch on the record itself. */
const writeLegacy = (id: string, settings: Record<string, unknown>) => {
  const file = JSON.parse(raw()) as { repos: Array<Record<string, unknown>> };
  writeFileSync(reposPath(), JSON.stringify({ ...file, repos: file.repos.map((r) => (r.id === id ? { ...r, settings } : r)) }));
};

describe("the SonarQube switch", () => {
  it("is stored in sonar-off.json, not in repos.json", () => {
    const id = add();
    setRepoSettings(id, { sonar: "off" });
    expect(raw()).not.toContain('"sonar"');
    expect(rawRecord(id)?.settings).toBeUndefined();
    expect(offIds()).toEqual([id]);
    expect(getRepo(id)?.settings).toEqual({ sonar: "off" });
  });

  it("keeps the other settings in repos.json, and turning it on removes the id", () => {
    const id = add();
    setRepoSettings(id, { sonar: "off", mainBranch: "main" });
    expect(rawRecord(id)?.settings).toEqual({ mainBranch: "main" });
    expect(setRepoSettings(id, {}).changed).toContain("sonar");
    expect(offIds()).toEqual([]);
    expect(getRepo(id)?.settings).toBeUndefined();
  });

  it("stays off when turning it on cannot be saved", () => {
    const id = add();
    setRepoSettings(id, { sonar: "off" });
    blockWrite(reposPath());
    expect(() => setRepoSettings(id, { mainBranch: "main" })).toThrow(StoreError);
    expect(getRepo(id)?.settings).toEqual({ sonar: "off" });
  });

  it("is read from a #1223 repos.json and moves at the next write", () => {
    const id = add();
    writeLegacy(id, { sonar: "off", mainBranch: "main" });
    expect(getRepo(id)?.settings).toEqual({ sonar: "off", mainBranch: "main" });
    setRepoBudget(id, 5);
    expect(raw()).not.toContain('"sonar"');
    expect(offIds()).toEqual([id]);
    expect(getRepo(id)?.settings?.sonar).toBe("off");
  });

  it("turns a #1223 switch on, and keeps it off when that write fails", () => {
    const id = add();
    writeLegacy(id, { sonar: "off" });
    blockWrite(reposPath());
    expect(() => setRepoSettings(id, {})).toThrow(StoreError);
    expect(getRepo(id)?.settings?.sonar).toBe("off");
    unblockWrite(reposPath());
    setRepoSettings(id, {});
    expect(getRepo(id)?.settings).toBeUndefined();
  });

  it("goes with a removed repository", () => {
    const id = add();
    setRepoSettings(id, { sonar: "off" });
    removeRepo(ANN, id);
    expect(offIds()).toEqual([]);
  });

  it.each([
    ["one repository", (id: string) => void removeRepo(ANN, id)],
    ["all of an account", () => void withAuthLock(() => removeReposLocked(ANN))],
  ])("stays off when the removal of %s cannot be saved", (_name, remove) => {
    const id = add();
    setRepoSettings(id, { sonar: "off" });
    blockWrite(reposPath());
    expect(() => remove(id)).toThrow(StoreError);
    expect(getRepo(id)?.settings?.sonar).toBe("off");
    expect(offIds()).toEqual([id]);
    unblockWrite(reposPath());
    remove(id);
    expect(getRepo(id)).toBeUndefined();
    expect(offIds()).toEqual([]);
  });

  it("ignores the id of a repository that is gone and drops it at the next write", () => {
    const id = add();
    writeFileSync(sonarOffPath(), JSON.stringify({ version: 1, off: ["gone"], later: true }));
    expect(listAllRepos().map((r) => r.settings)).toEqual([undefined]);
    setRepoBudget(id, 5);
    expect(offIds()).toEqual([]);
  });

  it("is stored for a local project when the push is allowed", () => {
    const id = add();
    const file = JSON.parse(raw()) as { repos: Array<Record<string, unknown>> };
    writeFileSync(reposPath(), JSON.stringify({ ...file, repos: file.repos.map((r) => ({ ...r, method: "local", url: "/tmp/not-there/proj" })) }));
    allowRemotePush(id, ANN, { sonar: "off" });
    expect(offIds()).toEqual([id]);
    expect(rawRecord(id)?.settings).toEqual({ pushRemote: true });
  });

  it("stops reads when the file is broken, and leaves repos.json alone", () => {
    const id = add();
    const before = raw();
    writeFileSync(sonarOffPath(), "{");
    expect(() => listAllRepos()).toThrow(StoreError);
    expect(() => setRepoBudget(id, 5)).toThrow(/sonar-off\.json/);
    expect(raw()).toBe(before);
  });

  it("is not rewritten by other saves, and not made without a switch", () => {
    const id = add();
    expect(existsSync(sonarOffPath())).toBe(false);
    setRepoSettings(add("acme/b"), { sonar: "off" });
    utimesSync(sonarOffPath(), new Date(0), new Date(0));
    setRepoBudget(id, 5);
    expect(statSync(sonarOffPath()).mtimeMs).toBe(0);
  });
});

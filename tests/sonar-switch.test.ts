import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addRepo, allowRemotePush, backfillSonarSwitch, getRepo, listAllRepos, removeRepo, removeReposLocked, reposPath, setRepoBudget, setRepoSettings } from "../src/auth/repos.js";
import { checkRepoSettings } from "../src/auth/repo-settings.js";
import { sonarHoldPath, sonarHoldPendingPath, sonarOffPath } from "../src/auth/sonar-switch.js";
import { StoreError, withAuthLock } from "../src/auth/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

/** Runs before each file write of the store, to make a fault appear between two writes of one save. */
const hook = vi.hoisted(() => ({ beforeWrite: undefined as ((path: string) => void) | undefined }));
vi.mock("../src/auth/store.js", async (importOriginal) => {
  const store = await importOriginal<typeof import("../src/auth/store.js")>();
  return {
    ...store,
    writeJsonFile: (...args: Parameters<typeof store.writeJsonFile>) => {
      hook.beforeWrite?.(args[0]);
      store.writeJsonFile(...args);
    },
  };
});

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
  hook.beforeWrite = undefined;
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
  it("is stored in both files during the transition", () => {
    const id = add();
    setRepoSettings(id, { sonar: "off" });
    expect(rawRecord(id)?.settings).toEqual({ sonar: "off" });
    expect(offIds()).toEqual([id]);
    expect(getRepo(id)?.settings).toEqual({ sonar: "off" });
  });

  it("keeps the other settings, and turning it on removes it from both files", () => {
    const id = add();
    setRepoSettings(id, { sonar: "off", mainBranch: "main" });
    expect(rawRecord(id)?.settings).toEqual({ sonar: "off", mainBranch: "main" });
    expect(setRepoSettings(id, {}).changed).toContain("sonar");
    expect(rawRecord(id)?.settings).toBeUndefined();
    expect(offIds()).toEqual([]);
    expect(getRepo(id)?.settings).toBeUndefined();
  });

  it("stays off for the #1223 build, which reads only repos.json (rollback)", () => {
    const id = add();
    setRepoSettings(id, { sonar: "off" });
    rmSync(sonarOffPath());
    expect(rawRecord(id)?.settings?.sonar).toBe("off");
    expect(getRepo(id)?.settings?.sonar).toBe("off");
  });

  it("gives a #1350 file (switch only in sonar-off.json) its inline field at the next write", () => {
    const id = add();
    writeFileSync(sonarOffPath(), JSON.stringify({ version: 1, off: [id] }));
    expect(rawRecord(id)?.settings).toBeUndefined();
    setRepoBudget(id, 5);
    expect(rawRecord(id)?.settings?.sonar).toBe("off");
    expect(offIds()).toEqual([id]);
  });

  it("backfills the inline field of an #1350 install at start-up, so a rollback keeps it off", () => {
    const id = add();
    writeFileSync(sonarOffPath(), JSON.stringify({ version: 1, off: [id] }));
    expect(backfillSonarSwitch()).toBe(true);
    expect(rawRecord(id)?.settings?.sonar).toBe("off");
    rmSync(sonarOffPath());
    expect(rawRecord(id)?.settings?.sonar).toBe("off");
    expect(getRepo(id)?.settings?.sonar).toBe("off");
  });

  it("the start-up backfill writes nothing when the field is there already, and does not turn on a switch that is off", () => {
    const id = add();
    setRepoSettings(id, { sonar: "off" });
    const before = raw();
    expect(backfillSonarSwitch()).toBe(false);
    expect(raw()).toBe(before);
    expect(getRepo(id)?.settings?.sonar).toBe("off");
  });

  it("the start-up backfill keeps the record unchanged when its write fails, and the next start retries", () => {
    const id = add();
    writeFileSync(sonarOffPath(), JSON.stringify({ version: 1, off: [id] }));
    const before = raw();
    blockWrite(reposPath());
    expect(() => backfillSonarSwitch()).toThrow(StoreError);
    expect(raw()).toBe(before);
    expect(getRepo(id)?.settings?.sonar).toBe("off");
    unblockWrite(reposPath());
    expect(backfillSonarSwitch()).toBe(true);
    expect(rawRecord(id)?.settings?.sonar).toBe("off");
  });

  it("stays off when the #1223 build switched it on and the sidecar still lists it", () => {
    const id = add();
    setRepoSettings(id, { sonar: "off" });
    writeLegacy(id, { mainBranch: "main" });
    expect(getRepo(id)?.settings?.sonar).toBe("off");
  });

  it("stays off when turning it on cannot be saved", () => {
    const id = add();
    setRepoSettings(id, { sonar: "off" });
    blockWrite(reposPath());
    expect(() => setRepoSettings(id, { mainBranch: "main" })).toThrow(StoreError);
    expect(getRepo(id)?.settings).toEqual({ sonar: "off" });
  });

  it("is read from a #1223 repos.json and also put in sonar-off.json at the next write", () => {
    const id = add();
    writeLegacy(id, { sonar: "off", mainBranch: "main" });
    expect(getRepo(id)?.settings).toEqual({ sonar: "off", mainBranch: "main" });
    setRepoBudget(id, 5);
    expect(rawRecord(id)?.settings?.sonar).toBe("off");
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
    expect(rawRecord(id)?.settings).toEqual({ pushRemote: true, sonar: "off" });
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

describe("the release hold switch (#1536)", () => {
  const holdIds = () => (JSON.parse(readFileSync(sonarHoldPath(), "utf8")) as { on: string[] }).on;

  it("stores only on, off clears it, and anything else is refused", () => {
    expect(checkRepoSettings({ sonar_draft: "on" })).toEqual({ sonar_draft: "on" });
    expect(Object.keys(checkRepoSettings({ sonar_draft: "off" }))).toEqual([]);
    expect(() => checkRepoSettings({ sonar_draft: "yes" })).toThrow('sonar_draft must be "on" or "off"');
  });

  it("is kept in sonar-hold.json and never in repos.json, which an older version reads", () => {
    const id = add();
    setRepoSettings(id, { sonar_draft: "on" });
    expect(holdIds()).toEqual([id]);
    expect(rawRecord(id)?.settings).toBeUndefined();
    expect(getRepo(id)?.settings).toEqual({ sonar_draft: "on" });
    setRepoSettings(id, { sonar_draft: "on", mainBranch: "main" });
    setRepoBudget(id, 5);
    expect(rawRecord(id)?.settings).toEqual({ mainBranch: "main" });
    expect(raw()).not.toContain("sonar_draft");
    expect(setRepoSettings(id, {}).changed).toContain("sonar_draft");
    expect(holdIds()).toEqual([]);
    expect(getRepo(id)?.settings).toBeUndefined();
  });

  it("reads as off when the file is broken, keeps other saves working, and is repaired by turning it on", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const id = add();
    const broken = "not json";
    writeFileSync(sonarHoldPath(), broken);
    expect(listAllRepos().map((r) => r.settings)).toEqual([undefined]);
    setRepoBudget(id, 5);
    expect(readFileSync(sonarHoldPath(), "utf8")).toBe(broken);
    setRepoSettings(id, { sonar_draft: "on" });
    expect(holdIds()).toEqual([id]);
  });

  it("changes nothing when the switch cannot be written", () => {
    const id = add();
    const before = raw();
    blockWrite(sonarHoldPath());
    expect(() => setRepoSettings(id, { sonar_draft: "on" })).toThrow(StoreError);
    expect(raw()).toBe(before);
    expect(getRepo(id)?.settings).toBeUndefined();
  });

  it("stays on when turning it off cannot be saved (also a stop between the writes)", () => {
    const id = add();
    setRepoSettings(id, { sonar_draft: "on" });
    blockWrite(reposPath());
    expect(() => setRepoSettings(id, { mainBranch: "main" })).toThrow(StoreError);
    expect(getRepo(id)?.settings).toEqual({ sonar_draft: "on" });
    expect(holdIds()).toEqual([id]);
    expect(rawRecord(id)?.settings).toBeUndefined();
    unblockWrite(reposPath());
    setRepoSettings(id, { mainBranch: "main" });
    expect(holdIds()).toEqual([]);
    expect(getRepo(id)?.settings).toEqual({ mainBranch: "main" });
  });

  it("is not left on by a rejected update", () => {
    const id = add();
    const before = raw();
    blockWrite(reposPath());
    // another setting too, so repos.json has to be written
    expect(() => setRepoSettings(id, { sonar_draft: "on", mainBranch: "main" })).toThrow(StoreError);
    expect(raw()).toBe(before);
    expect(getRepo(id)?.settings).toBeUndefined();
    expect(holdIds()).toEqual([]);
    expect(existsSync(sonarHoldPendingPath())).toBe(false);
  });

  it("keeps the first error and the old holds when the rollback fails too, and a retry completes it", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const held = add();
    const id = add("acme/b");
    setRepoSettings(held, { sonar_draft: "on" });
    blockWrite(reposPath());
    // the hold file breaks after its first write, before the records are written
    hook.beforeWrite = (path) => {
      if (path === reposPath()) blockWrite(sonarHoldPath());
    };
    expect(() => setRepoSettings(id, { sonar_draft: "on", mainBranch: "main" })).toThrow(/repos\.json/);
    expect(logged).toHaveBeenCalledWith("sonar: sonar-hold.json not rolled back");
    expect(getRepo(held)?.settings).toEqual({ sonar_draft: "on" });
    expect(holdIds()).toContain(held);
    // the record of the change stays, so the failed call has not turned its hold on
    expect(existsSync(sonarHoldPendingPath())).toBe(true);
    expect(getRepo(id)?.settings).toBeUndefined();
    hook.beforeWrite = undefined;
    unblockWrite(reposPath());
    unblockWrite(sonarHoldPath());
    setRepoSettings(id, { sonar_draft: "on", mainBranch: "main" });
    expect(getRepo(id)?.settings).toEqual({ sonar_draft: "on", mainBranch: "main" });
    expect(holdIds()).toHaveLength(2);
  });

  it("stays on when the hold file cannot be cleaned up, and a retry completes it", () => {
    const id = add();
    setRepoSettings(id, { sonar_draft: "on" });
    blockWrite(sonarHoldPath());
    expect(() => setRepoSettings(id, { mainBranch: "main" })).toThrow(StoreError);
    expect(getRepo(id)?.settings?.sonar_draft).toBe("on");
    expect(rawRecord(id)?.settings).toEqual({ mainBranch: "main" });
    unblockWrite(sonarHoldPath());
    setRepoSettings(id, { mainBranch: "main" });
    expect(holdIds()).toEqual([]);
  });

  it("does not stop the removal of a held repository when the hold file cannot be cleaned up", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const id = add();
    setRepoSettings(id, { sonar_draft: "on" });
    blockWrite(sonarHoldPath());
    expect(() => removeRepo(ANN, id)).not.toThrow();
    expect(getRepo(id)).toBeUndefined();
    expect(logged).toHaveBeenCalledWith("sonar: sonar-hold.json not cleaned up");
    expect(holdIds()).toEqual([id]);
  });
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addRepo, getRepo, removeRepo, setRepoSettings, type RepoRecord } from "../src/auth/repos.js";
import { setSonarToken } from "../src/sonar.js";
import {
  ensureSonarProject,
  readSonarProjects,
  sonarOn,
  sonarProjectKey,
  sonarProjectName,
  sonarProjectView,
  sonarProjectsPath,
  sonarProjectsSettled,
  startSonarProject,
} from "../src/sonar-project.js";
import { type FakeSonar, startFakeSonar } from "./helpers/fake-sonar.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const ANN = "11111111-1111-4111-8111-111111111111";
const OK = { ownerOk: () => true };
// Built at run time, so this file holds no token-shaped string.
const token = "not-a-real-sonar-token-placeholder";

let home: string;
let saved: string | undefined;
let kc: FakeKeychain;
let fake: FakeSonar;
let other: FakeSonar;
const logs: string[] = [];
const cfg = (url: string | undefined) => ({ sonar: { url, scanner: "docker" as const, scanner_image: "x" } });

beforeAll(async () => {
  fake = await startFakeSonar();
  other = await startFakeSonar();
});
afterAll(async () => {
  await fake.close();
  await other.close();
});
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "sonar-project-"));
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
  fake.reset();
  other.reset();
  logs.length = 0;
  setSonarToken(token);
});
afterEach(() => {
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const add = (name = "acme/widgets"): RepoRecord => {
  const id = addRepo(ANN, name, OK).id;
  return getRepo(id) as RepoRecord;
};
const creates = (f: FakeSonar) => f.requests.filter((r) => r.path === "/api/projects/create").length;
const log = (m: string) => void logs.push(m);

describe("key, name and switch", () => {
  it("builds the key from the id, so two ids never share one", () => {
    const a = add("acme/one");
    const b = add("acme/two");
    expect(sonarProjectKey(a.id)).toBe(`scf-repo-${a.id}`);
    expect(sonarProjectKey(a.id)).not.toBe(sonarProjectKey(b.id));
  });

  it("names a GitHub repository owner/name, a local one by its local name, and cuts the length", () => {
    expect(sonarProjectName({ id: "x", url: "https://github.com/acme/widgets", method: "github-token" })).toBe("acme/widgets");
    const local = sonarProjectName({ id: "abcdef12-0000-4000-8000-000000000000", url: "/Users/someone/secret-folder/proj", method: "local" });
    expect(local).toBe("local:proj-abcdef12");
    expect(local).not.toContain("secret-folder");
    expect(sonarProjectName({ id: "x", url: `https://example.invalid/${"a".repeat(900)}`, method: "none" }).length).toBeLessThanOrEqual(500);
  });

  it("is on only with a server and without sonar off", () => {
    expect(sonarOn(cfg(undefined))).toBe(false);
    expect(sonarOn(cfg(""))).toBe(false);
    expect(sonarOn(cfg(fake.base))).toBe(true);
    expect(sonarOn(cfg(fake.base), { sonar: "off" })).toBe(false);
    expect(sonarOn(cfg(fake.base), { mainBranch: "main" })).toBe(true);
  });

  it("shows each state", () => {
    const rec = { id: "r1", settings: undefined };
    const entry = { key: "k", server: fake.base, state: "created" as const, at: "2026-01-01T00:00:00.000Z" };
    expect(sonarProjectView(rec, cfg(undefined), {})).toEqual({ state: "no-server" });
    expect(sonarProjectView({ id: "r1", settings: { sonar: "off" } }, cfg(fake.base), { r1: entry })).toEqual({ state: "off" });
    expect(sonarProjectView(rec, cfg(fake.base), {})).toEqual({ state: "not-made" });
    expect(sonarProjectView(rec, cfg(fake.base), { r1: entry })).toEqual({ state: "created", key: "k", at: entry.at });
    expect(sonarProjectView(rec, cfg(other.base), { r1: entry })).toEqual({ state: "not-made" });
    expect(sonarProjectView(rec, cfg(fake.base), { r1: { ...entry, state: "failed", message: "why" } })).toMatchObject({ state: "failed", message: "why" });
  });
});

describe("ensureSonarProject", () => {
  it("makes the project once and records the server", async () => {
    const rec = add();
    const v = await ensureSonarProject(rec, cfg(fake.base), { log });
    expect(v).toMatchObject({ state: "created", key: sonarProjectKey(rec.id) });
    expect(readSonarProjects()[rec.id]?.server).toBe(fake.base);
    const before = fake.requests.length;
    expect(await ensureSonarProject(rec, cfg(fake.base), { log })).toMatchObject({ state: "created" });
    expect(fake.requests.slice(before).map((r) => r.path.split("?")[0])).toEqual(["/api/components/show"]);
    expect(creates(fake)).toBe(1);
  });

  it("makes a project that was deleted on the server again", async () => {
    const rec = add();
    await ensureSonarProject(rec, cfg(fake.base), { log });
    fake.projects.delete(sonarProjectKey(rec.id));
    expect(await ensureSonarProject(rec, cfg(fake.base), { log })).toMatchObject({ state: "created" });
    expect(creates(fake)).toBe(2);
    expect(logs).toContain(`sonar: project ${rec.id} missing on the server, making it again`);
  });

  it("keeps the recorded project when the server cannot be asked", async () => {
    const rec = add();
    let makes = 0;
    const create = async () => {
      makes++;
      return { ok: true as const, existed: false };
    };
    const made = await ensureSonarProject(rec, cfg(fake.base), { log, create, find: async () => "found" });
    const stored = readSonarProjects()[rec.id];
    expect(await ensureSonarProject(rec, cfg(fake.base), { log, create, find: async () => "unknown" })).toEqual({ ...made, unverified: true });
    expect(await ensureSonarProject(rec, cfg(fake.base), { log, create, find: () => Promise.reject(new Error("no")) })).toEqual({ ...made, unverified: true });
    expect(readSonarProjects()[rec.id]).toEqual(stored);
    expect(makes).toBe(1);
    expect(logs).toContain(`sonar: project ${rec.id} not checked`);
  });

  it("names why a recorded project could not be checked, with the real check and the fake server", async () => {
    const rec = add();
    const made = await ensureSonarProject(rec, cfg(fake.base), { log });
    expect(made).toMatchObject({ state: "created" });
    const stored = readSonarProjects()[rec.id];
    const makes = creates(fake);
    fake.set("/api/components/show", { status: 401 });
    expect(await ensureSonarProject(rec, cfg(fake.base), { log })).toEqual({ ...made, unverified: true, uncheckedWhy: "token-refused" });
    fake.set("/api/components/show", { hang: true });
    expect(await ensureSonarProject(rec, cfg(fake.base), { log, timeoutMs: 200 })).toEqual({ ...made, unverified: true, uncheckedWhy: "timeout" });
    expect(logs).toContain(`sonar: project ${rec.id} not checked (token-refused)`);
    expect(logs).toContain(`sonar: project ${rec.id} not checked (timeout)`);
    expect(readSonarProjects()[rec.id]).toEqual(stored);
    expect(creates(fake)).toBe(makes);

    // a server that was there when the project was made, and is closed now
    const gone = await startFakeSonar();
    try {
      const madeThere = await ensureSonarProject(rec, cfg(gone.base), { log });
      await gone.close();
      expect(await ensureSonarProject(rec, cfg(gone.base), { log })).toEqual({ ...madeThere, unverified: true, uncheckedWhy: "no-answer" });
    } finally {
      // closing twice is harmless: the callback runs with an error and the promise still resolves
      await gone.close();
    }
  });

  it("checks again on the next call after an unverified one", async () => {
    const rec = add();
    let makes = 0;
    const create = async () => {
      makes++;
      return { ok: true as const, existed: false };
    };
    await ensureSonarProject(rec, cfg(fake.base), { log, create, find: async () => "found" });
    expect(await ensureSonarProject(rec, cfg(fake.base), { log, create, find: async () => "unknown" })).toHaveProperty("unverified", true);
    const again = await ensureSonarProject(rec, cfg(fake.base), { log, create, find: async () => "found" });
    expect(again).not.toHaveProperty("unverified");
    const remade = await ensureSonarProject(rec, cfg(fake.base), { log, create, find: async () => "missing" });
    expect(remade).toMatchObject({ state: "created" });
    expect(remade).not.toHaveProperty("unverified");
    expect(makes).toBe(2);
  });

  /** A folder where the temporary file goes: the save fails. */
  const blockSave = () => mkdirSync(join(`${sonarProjectsPath()}.tmp`, "x"), { recursive: true });
  const unblockSave = () => rmSync(`${sonarProjectsPath()}.tmp`, { recursive: true });

  it.each([
    [{ ok: true as const, existed: false }, { state: "created" }],
    [{ ok: false as const, message: "x" }, { state: "failed", message: "x" }],
  ])("returns this call's result when it cannot be saved, and saves at the next call (%o)", async (result, view) => {
    const a = add("acme/a");
    const b = add("acme/b");
    const ok = async () => ({ ok: true as const, existed: false });
    await ensureSonarProject(a, cfg(fake.base), { log, create: ok });
    const failing = await ensureSonarProject(b, cfg(fake.base), {
      log,
      create: async () => {
        blockSave();
        return result;
      },
    });
    expect(failing).toMatchObject({ ...view, notSaved: true });
    expect(Object.keys(readSonarProjects())).toEqual([a.id]);
    unblockSave();
    expect(await ensureSonarProject(b, cfg(fake.base), { log, create: ok })).not.toHaveProperty("notSaved");
    expect(readSonarProjects()[b.id]?.state).toBe("created");
  });

  it("keeps the old entry when saving a remade project fails, and finds the project at the next call", async () => {
    const rec = add();
    let makes = 0;
    const create = async () => {
      makes++;
      return { ok: true as const, existed: false };
    };
    await ensureSonarProject(rec, cfg(fake.base), { log, create, find: async () => "found" });
    // the project is gone on the server: the remake's save fails
    const failing = await ensureSonarProject(rec, cfg(fake.base), {
      log,
      find: async () => "missing",
      create: async () => {
        blockSave();
        makes++;
        return { ok: true as const, existed: false };
      },
    });
    expect(failing).toMatchObject({ state: "created", notSaved: true });
    unblockSave();
    expect(await ensureSonarProject(rec, cfg(fake.base), { log, create, find: async () => "found" })).toMatchObject({ state: "created" });
    expect(makes).toBe(2);
    expect(readSonarProjects()[rec.id]?.state).toBe("created");
  });

  it("counts a key that exists on the server as made", async () => {
    const rec = add();
    fake.projects.add(sonarProjectKey(rec.id));
    expect(await ensureSonarProject(rec, cfg(fake.base), { log })).toMatchObject({ state: "created" });
    expect(logs).toContain(`sonar: project ${rec.id} exists`);
  });

  it("stores a failure with a fixed message and retries later", async () => {
    const rec = add();
    fake.set("/api/projects/create", { status: 500, body: "server words" });
    const v = await ensureSonarProject(rec, cfg(fake.base), { log });
    expect(v).toMatchObject({ state: "failed", message: "the server answered HTTP 500" });
    fake.set("/api/projects/create", { status: 200, body: JSON.stringify({ project: { key: sonarProjectKey(rec.id) } }) });
    expect(await ensureSonarProject(rec, cfg(fake.base), { log })).toMatchObject({ state: "created" });
    expect(creates(fake)).toBe(2);
    const text = readFileSync(sonarProjectsPath(), "utf8") + logs.join("\n");
    expect(text).not.toContain(token);
    expect(text).not.toContain("server words");
  });

  it("makes a new project on a new server and shows not-made until then", async () => {
    const rec = add();
    await ensureSonarProject(rec, cfg(fake.base), { log });
    expect(sonarProjectView(rec, cfg(other.base), readSonarProjects())).toEqual({ state: "not-made" });
    expect(await ensureSonarProject(rec, cfg(other.base), { log })).toMatchObject({ state: "created" });
    expect(creates(other)).toBe(1);
  });

  it("does not let a call for the old server count for the new one", async () => {
    const rec = add();
    let now = cfg(fake.base);
    const v = await ensureSonarProject(rec, now, {
      log,
      current: () => now,
      create: async () => {
        now = cfg(other.base); // the address changes while the call runs
        return { ok: true, existed: false };
      },
    });
    expect(v).toEqual({ state: "not-made" });
    expect(readSonarProjects()[rec.id]).toBeUndefined();
    expect(await ensureSonarProject(rec, now, { log })).toMatchObject({ state: "created" });
    expect(creates(other)).toBe(1);
  });

  it("makes no request when off or without a server", async () => {
    const rec = add();
    expect(await ensureSonarProject(rec, cfg(undefined), { log })).toEqual({ state: "no-server" });
    expect(await ensureSonarProject({ ...rec, settings: { sonar: "off" } }, cfg(fake.base), { log })).toEqual({ state: "off" });
    expect(fake.requests.length).toBe(0);
    expect(existsSync(sonarProjectsPath())).toBe(false);
  });

  it("leaves no entry for a repository removed during the call", async () => {
    const rec = add();
    await ensureSonarProject(rec, cfg(fake.base), {
      log,
      create: async () => {
        removeRepo(ANN, rec.id);
        return { ok: true, existed: false };
      },
    });
    expect(readSonarProjects()[rec.id]).toBeUndefined();
  });

  it("drops the entries of removed repositories at the next write", async () => {
    const a = add("acme/a");
    const b = add("acme/b");
    await ensureSonarProject(a, cfg(fake.base), { log });
    removeRepo(ANN, a.id);
    await ensureSonarProject(b, cfg(fake.base), { log });
    expect(Object.keys(readSonarProjects())).toEqual([b.id]);
  });

  it("reads a broken file as empty, logs it and fixes it with the next write", async () => {
    const rec = add();
    writeFileSync(sonarProjectsPath(), "{not json");
    expect(readSonarProjects(log)).toEqual({});
    expect(logs).toContain("sonar: sonar-projects.json unreadable");
    expect(await ensureSonarProject(rec, cfg(fake.base), { log })).toMatchObject({ state: "created" });
    expect(readSonarProjects()[rec.id]?.state).toBe("created");
  });

  it("makes one request for two parallel calls", async () => {
    const rec = add();
    const [x, y] = await Promise.all([ensureSonarProject(rec, cfg(fake.base)), ensureSonarProject(rec, cfg(fake.base))]);
    expect(x).toEqual(y);
    expect(creates(fake)).toBe(1);
  });

  it("does not make a project for a repository switched off with the settings route's call", async () => {
    const rec = add();
    setRepoSettings(rec.id, { sonar: "off" });
    expect(await ensureSonarProject(getRepo(rec.id) as RepoRecord, cfg(fake.base))).toEqual({ state: "off" });
    expect(creates(fake)).toBe(0);
  });
});

describe("startSonarProject", () => {
  it("returns before the work, and the work needs no await by the caller", async () => {
    const rec = add();
    let started = false;
    let release!: () => void;
    const gate = new Promise<void>((ok) => (release = ok));
    startSonarProject(() => cfg(fake.base), rec.id, log, {
      create: async () => {
        started = true;
        await gate;
        return { ok: true, existed: false };
      },
    });
    expect(started).toBe(false); // deferred: the caller's answer goes first
    await new Promise<void>((ok) => setImmediate(() => setImmediate(ok)));
    expect(started).toBe(true);
    release();
    await sonarProjectsSettled();
    expect(readSonarProjects()[rec.id]?.state).toBe("created");
  });

  it("makes the project for a repository that is on", async () => {
    const rec = add();
    startSonarProject(() => cfg(fake.base), rec.id, log);
    await sonarProjectsSettled();
    expect(creates(fake)).toBe(1);
  });

  it("does nothing for a missing repository, a switch that is off or no server", async () => {
    const rec = add();
    setRepoSettings(rec.id, { sonar: "off" });
    startSonarProject(() => cfg(fake.base), rec.id, log);
    startSonarProject(() => cfg(fake.base), "no-such-id", log);
    startSonarProject(() => cfg(undefined), add("acme/b").id, log);
    await sonarProjectsSettled();
    expect(fake.requests.length).toBe(0);
  });
});

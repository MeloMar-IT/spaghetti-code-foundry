import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import type { RepoEnvironments } from "../src/environments/config.js";
import {
  BAD_ANSWER, BAD_SHA, CALL_FAILED, EnvironmentCache, FAILED_MS, GOOD_MS, HOST_LOGIN, MAX_CACHED, NOT_GITHUB, NO_ANSWER, PAGE_LIMIT, PER_PAGE, SIGN_IN,
  STATUS_FAILED, TIME_LIMIT, clearEnvironmentReads, environmentReadsCached, ghDeploymentReader, readDeployed, repoEnvironments,
  type DeploymentReader, type EnvironmentState, type Read, type SignIn,
} from "../src/environments/read.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

// A placeholder that is clearly not a token. The token check needs the GitHub prefix, so the value is that prefix plus the word
// "placeholder"; the credential check accepts only this exact value, so no secret-shaped value appears in the tests.
const PLACEHOLDER = "github_pat_placeholder-not-a-real-token";
vi.mock("../src/credentials/store.js", async (orig) => {
  const m = await orig<typeof import("../src/credentials/store.js")>();
  return { ...m, checkSecret: (type: Parameters<typeof m.checkSecret>[0], input: unknown) => (input === PLACEHOLDER ? input : m.checkSecret(type, input)) };
});

// The sign-in of the default path can be made to hang: its preparation is released by the test (a fake identity, no folder).
const hang = vi.hoisted(() => ({ on: false, disposed: 0, release: undefined as (() => void) | undefined }));
vi.mock("../src/queue/gh-identity.js", async (orig) => {
  const m = await orig<typeof import("../src/queue/gh-identity.js")>();
  return {
    ...m,
    repoGhIdentity: (id: string, o: Parameters<typeof m.repoGhIdentity>[1]) =>
      hang.on
        ? {
            prepare: () => new Promise((resolve) => { hang.release = () => resolve({ stamp: "late" }); }),
            usesHostLogin: () => false,
            dispose: () => { hang.disposed++; },
          }
        : m.repoGhIdentity(id, o),
  };
});

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OK = [{ state: "success", created_at: "2026-01-02T03:04:05Z", environment_url: "https://app.example.invalid" }];
const dep = (id: number, sha = SHA) => ({ id, sha, created_at: "2026-01-01T00:00:00Z" });
const sign: SignIn = async (fn) => ({ ok: true, value: await fn() });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

/** A fake reader: `pages` by page number, `statuses` by deployment id (a missing one is an empty list). */
function fake(pages: Record<number, unknown>, statuses: Record<number, unknown> = {}, onCall?: () => void) {
  const calls = { deployments: [] as number[], statuses: [] as number[], timeouts: [] as number[] };
  const reader: DeploymentReader = {
    deployments: async (_r, _e, page, ms) => { calls.deployments.push(page); calls.timeouts.push(ms); onCall?.(); return pages[page] ?? []; },
    statuses: async (_r, id, ms) => { calls.statuses.push(id); calls.timeouts.push(ms); onCall?.(); return statuses[id] ?? []; },
  };
  return { reader, calls };
}
const clock = (deadline = 30_000, callMs = 10_000) => {
  const c = { t: 0 };
  return { c, o: { deadline, now: () => c.t, callMs } };
};
const fullPage = (from: number) => Array.from({ length: PER_PAGE }, (_, i) => dep(from + i));
const state = (s: string) => [{ state: s }];
const read = (r: DeploymentReader, c = clock()) => readDeployed("acme/app", "production", r, c.o);

describe("readDeployed", () => {
  it("finds the newest success on the first page, with its time and address", async () => {
    const { reader } = fake({ 1: [dep(1, SHA.toUpperCase())] }, { 1: OK });
    expect(await read(reader)).toEqual({ state: "deployed", sha: SHA, at: "2026-01-02T03:04:05Z", url: "https://app.example.invalid" });
  });

  it("finds a success on page 2", async () => {
    const statuses: Record<number, unknown> = {};
    for (let i = 1; i <= PER_PAGE; i++) statuses[i] = state(i % 2 ? "failure" : "inactive");
    statuses[PER_PAGE + 3] = OK;
    const { reader, calls } = fake({ 1: fullPage(1), 2: [dep(PER_PAGE + 3, "b".repeat(40))] }, statuses);
    expect(await read(reader)).toMatchObject({ state: "deployed", sha: "b".repeat(40) });
    expect(calls.deployments).toEqual([1, 2]);
  });

  it("skips a newer in_progress or queued deployment, and one without a status", async () => {
    const { reader } = fake({ 1: [dep(1), dep(2), dep(3), dep(4, "c".repeat(40))] }, { 1: state("in_progress"), 2: state("queued"), 4: OK });
    expect(await read(reader)).toMatchObject({ state: "deployed", sha: "c".repeat(40) });
  });

  it("is none for a short page without a success, and for no deployment", async () => {
    expect(await read(fake({ 1: [dep(1), dep(2)] }, { 1: state("failure"), 2: state("error") }).reader)).toEqual({ state: "none" });
    expect(await read(fake({}).reader)).toEqual({ state: "none" });
  });

  it("is unknown at the page limit, and reads no sixth page", async () => {
    const pages: Record<number, unknown> = {};
    const statuses: Record<number, unknown> = {};
    for (let p = 1; p <= 6; p++) pages[p] = fullPage((p - 1) * PER_PAGE + 1);
    for (let i = 1; i <= 6 * PER_PAGE; i++) statuses[i] = state("failure");
    const { reader, calls } = fake(pages, statuses);
    expect(await read(reader)).toEqual({ state: "unknown", reason: PAGE_LIMIT });
    expect(calls.deployments).toEqual([1, 2, 3, 4, 5]);
  });

  it("is unknown, never none, when the time is up", async () => {
    const c = clock();
    const { reader } = fake({ 1: fullPage(1), 2: fullPage(21) }, {}, () => { c.c.t += 11_000; });
    expect(await read(reader, c)).toEqual({ state: "unknown", reason: TIME_LIMIT });
  });

  it("gives each call at most 10 s, and what is left of the time", async () => {
    const c = clock(30_000, 10_000);
    c.c.t = 25_000;
    const { reader, calls } = fake({ 1: [] });
    await read(reader, c);
    expect(calls.timeouts).toEqual([5000]);
    const d = fake({ 1: [] });
    await read(d.reader);
    expect(d.calls.timeouts[0]).toBe(10_000);
  });

  it("is unknown when a reader hangs past the call limit, or was killed", async () => {
    const hanging: DeploymentReader = { deployments: () => new Promise(() => {}), statuses: async () => [] };
    expect(await readDeployed("acme/app", "p", hanging, { deadline: Date.now() + 60_000, now: Date.now, callMs: 20 })).toEqual({ state: "unknown", reason: NO_ANSWER });
    const killed: DeploymentReader = { deployments: () => Promise.reject(Object.assign(new Error("x"), { killed: true })), statuses: async () => [] };
    expect(await read(killed)).toEqual({ state: "unknown", reason: NO_ANSWER });
  });

  it("gives a fixed one-line reason for a failed call, without the text of gh", async () => {
    const boom = () => Promise.reject(new Error("HTTP 500 secret-ish text\nsecond line"));
    const a = await read({ deployments: boom, statuses: async () => [] });
    const b = await read({ deployments: async () => [dep(1)], statuses: boom });
    expect([a, b]).toEqual([{ state: "unknown", reason: CALL_FAILED }, { state: "unknown", reason: STATUS_FAILED }]);
    for (const r of [a, b]) expect(JSON.stringify(r)).not.toMatch(/secret-ish|\\n/);
  });

  it("is unknown for an answer that is not a list", async () => {
    expect(await read(fake({ 1: { message: "x" } }).reader)).toEqual({ state: "unknown", reason: BAD_ANSWER });
    expect(await read(fake({ 1: [dep(1)] }, { 1: { message: "x" } }).reader)).toEqual({ state: "unknown", reason: BAD_ANSWER });
  });

  it.each(["abc", "a".repeat(39), "a".repeat(41), `${"a".repeat(39)}g`])("is unknown for the commit id %s", async (sha) => {
    expect(await read(fake({ 1: [dep(1, sha)] }, { 1: OK }).reader)).toEqual({ state: "unknown", reason: BAD_SHA });
  });

  it("keeps only a short http(s) address", async () => {
    const urlOf = async (u: string) => {
      const r = await read(fake({ 1: [dep(1)] }, { 1: [{ state: "success", environment_url: u }] }).reader);
      return r.state === "deployed" ? r.url : "not deployed";
    };
    expect(await urlOf("javascript:alert(1)")).toBeUndefined();
    expect(await urlOf(`https://example.invalid/${"a".repeat(600)}`)).toBeUndefined();
    expect(await urlOf("https://app.example.invalid")).toBe("https://app.example.invalid");
  });
});

const entry = (...names: string[]): RepoEnvironments => ({
  id: "r1",
  environments: names.map((n, i) => ({ name: n, github_environment: `gh-${n}`, ...(i === 0 ? { production: true } : {}) })),
});
const rec = { id: "r1", url: "https://github.com/acme/app", method: "github-token" as const };

describe("repoEnvironments", () => {
  it("answers an empty list for no entry, and passes an error through, without a read", async () => {
    const { reader, calls } = fake({});
    expect(await repoEnvironments(rec, undefined, { reader, signIn: sign, cache: new EnvironmentCache() })).toEqual({ environments: [], list: [] });
    expect(await repoEnvironments(rec, { id: "r1", error: "bad" }, { reader, signIn: sign })).toEqual({ environments: [], list: [], error: "bad" });
    expect(calls.deployments).toEqual([]);
  });

  it("is unknown for a local record and for the server's own login, without sign-in or reader", async () => {
    const { reader, calls } = fake({ 1: [dep(1)] }, { 1: OK });
    const signIn = vi.fn(sign);
    const local = await repoEnvironments({ id: "r1", url: "/tmp/x", method: "local" }, entry("a", "b"), { reader, signIn });
    const none = await repoEnvironments({ ...rec, method: "none" }, entry("a"), { reader, signIn });
    expect(local.environments.map((e) => e.deployed)).toEqual([{ state: "unknown", reason: NOT_GITHUB }, { state: "unknown", reason: NOT_GITHUB }]);
    expect(none.environments.map((e) => e.deployed)).toEqual([{ state: "unknown", reason: HOST_LOGIN }]);
    expect(signIn).not.toHaveBeenCalled();
    expect(calls.deployments).toEqual([]);
  });

  it("is unknown for each environment when the sign-in does not work", async () => {
    const { reader, calls } = fake({});
    const signIn: SignIn = async () => ({ ok: false, reason: SIGN_IN });
    const a = await repoEnvironments(rec, entry("a", "b"), { reader, signIn, cache: new EnvironmentCache() });
    expect(a.environments.map((e) => e.deployed)).toEqual([{ state: "unknown", reason: SIGN_IN }, { state: "unknown", reason: SIGN_IN }]);
    expect(calls.deployments).toEqual([]);
  });

  it("keeps names, order and production, and the saved list", async () => {
    const { reader } = fake({ 1: [dep(1)] }, { 1: OK });
    const e = entry("prod", "qa");
    const a = await repoEnvironments(rec, e, { reader, signIn: sign, cache: new EnvironmentCache() });
    expect(a.environments.map((x) => [x.name, x.github_environment, x.production, x.deployed.state])).toEqual([["prod", "gh-prod", true, "deployed"], ["qa", "gh-qa", false, "deployed"]]);
    expect(a.list).toEqual("environments" in e ? e.environments : []);
    expect(typeof a.readAt).toBe("string");
  });

  it("runs without an options argument", async () => {
    expect(await repoEnvironments(rec, undefined)).toEqual({ environments: [], list: [] });
    const a = await repoEnvironments(rec, entry("a"));
    expect(a.environments[0]!.deployed).toEqual({ state: "unknown", reason: SIGN_IN });
    clearEnvironmentReads();
  });

  it("gives up a sign-in that outlives its budget, and removes its folder only once the preparation has settled", async () => {
    hang.on = true;
    hang.disposed = 0;
    hang.release = undefined;
    try {
      const cfg = () => ConfigSchema.parse({ protected_branches: [] });
      const a = await repoEnvironments(rec, entry("a"), { config: cfg, cache: new EnvironmentCache(), callMs: 20, repoMs: 60 });
      expect(a.environments[0]!.deployed).toEqual({ state: "unknown", reason: SIGN_IN });
      expect(hang.disposed).toBe(0); // the preparation is still running: its folder is not removed yet
      hang.release?.();
      await flush();
      expect(hang.disposed).toBe(1);
    } finally {
      hang.on = false;
    }
  });
});

describe("the cache", () => {
  const made = (failed = false): Read => ({ environments: [] as EnvironmentState[], readAt: "x", failed });
  const counted = (failed = false) => { const n = { calls: 0 }; return { n, make: async () => { n.calls++; return made(failed); } }; };

  it("keeps a good read 5 minutes", async () => {
    const cache = new EnvironmentCache();
    const { n, make } = counted();
    let t = 1000;
    await cache.read("k", () => t, make);
    t += GOOD_MS - 1;
    await cache.read("k", () => t, make);
    expect(n.calls).toBe(1);
    t += 2;
    await cache.read("k", () => t, make);
    expect(n.calls).toBe(2);
  });

  it("keeps a failed read 60 seconds", async () => {
    const cache = new EnvironmentCache();
    const { n, make } = counted(true);
    let t = 0;
    await cache.read("k", () => t, make);
    t = FAILED_MS - 1000;
    await cache.read("k", () => t, make);
    expect(n.calls).toBe(1);
    t = FAILED_MS + 1000;
    await cache.read("k", () => t, make);
    expect(n.calls).toBe(2);
  });

  it("is emptied by clear(), and shares a read that is running", async () => {
    const cache = new EnvironmentCache();
    const { n, make } = counted();
    await Promise.all([cache.read("k", () => 0, make), cache.read("k", () => 0, make)]);
    expect(n.calls).toBe(1);
    cache.clear();
    await cache.read("k", () => 0, make);
    expect(n.calls).toBe(2);
  });

  it("does not store a read that started before a clear", async () => {
    const cache = new EnvironmentCache();
    const done: ((r: Read) => void)[] = [];
    const slow = () => new Promise<Read>((resolve) => { done.push(resolve); });
    const a = cache.read("k", () => 0, slow);
    cache.clear();
    const b = cache.read("k", () => 0, slow);
    expect(done).toHaveLength(2);
    done[1]!({ ...made(), readAt: "B" });
    expect((await b).readAt).toBe("B");
    done[0]!({ ...made(), readAt: "A" });
    expect((await a).readAt).toBe("A");
    const { n, make } = counted();
    expect((await cache.read("k", () => 0, make)).readAt).toBe("B");
    expect(n.calls).toBe(0);
  });

  it("does not store anything from a read in flight at a clear", async () => {
    const cache = new EnvironmentCache();
    let finish: (r: Read) => void = () => {};
    const a = cache.read("k", () => 0, () => new Promise<Read>((resolve) => { finish = resolve; }));
    cache.clear();
    finish(made());
    await a;
    expect(cache.size).toBe(0);
  });

  it("keeps at most 200 keys, the oldest dropped first", async () => {
    const cache = new EnvironmentCache();
    const { n, make } = counted();
    for (let i = 0; i <= MAX_CACHED; i++) await cache.read(`k${i}`, () => 0, make);
    expect(cache.size).toBe(MAX_CACHED);
    await cache.read("k0", () => 0, make);
    expect(n.calls).toBe(MAX_CACHED + 2);
  });

  it("is the shared cache that clearEnvironmentReads() empties", async () => {
    const { reader } = fake({ 1: [dep(1)] }, { 1: OK });
    await repoEnvironments({ ...rec, id: "shared" }, entry("a"), { reader, signIn: sign });
    expect(environmentReadsCached()).toBeGreaterThan(0);
    clearEnvironmentReads();
    expect(environmentReadsCached()).toBe(0);
  });

  it("makes no reader call for a second read inside the window", async () => {
    const { reader, calls } = fake({ 1: [dep(1)] }, { 1: OK });
    const cache = new EnvironmentCache();
    const o = { reader, signIn: sign, cache, now: () => 5000 };
    await repoEnvironments(rec, entry("a"), o);
    const after = calls.deployments.length;
    await repoEnvironments(rec, entry("a"), o);
    expect(calls.deployments.length).toBe(after);
  });
});

describe("the reader over gh", () => {
  it("refuses bad arguments before any call", async () => {
    const reader = ghDeploymentReader();
    await expect(Promise.resolve().then(() => reader.deployments("a; rm", "p", 1, 1000))).rejects.toThrow("not a GitHub repository");
    await expect(Promise.resolve().then(() => reader.statuses("acme/app", 0, 1000))).rejects.toThrow("not a deployment id");
    await expect(Promise.resolve().then(() => reader.statuses("acme/app", 1.5, 1000))).rejects.toThrow("not a deployment id");
  });
});

// The one real-gh case: a stored credential is used for the read, and the page-2 success is found through the real gh().
describe("with the fake gh", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let kc: FakeKeychain | undefined;
  let log: ReturnType<ReturnType<typeof fakeGithub>["authLog"]>;
  let repo: ReturnType<typeof addRepo>;
  const config = () => ConfigSchema.parse({ protected_branches: [] });

  beforeAll(async () => {
    gh = fakeGithub();
    process.env.FAKE_GH_DEPLOYMENTS = JSON.stringify({
      "acme/app": { "staging eu": Array.from({ length: 25 }, (_, i) => ({ id: i + 1, sha: SHA, created_at: "2026-01-01T00:00:00Z", statuses: [{ state: i + 1 === 23 ? "success" : "failure", environment_url: "https://eu.example.invalid" }] })) },
    });
    process.env.FACTORY_HOME = join(gh.tmp, "home");
    mkdirSync(process.env.FACTORY_HOME, { recursive: true });
    kc = fakeKeychain();
    const user = await createUser({ name: "User", email: "user@example.invalid", password: TEST_PASSWORD, role: "user" });
    repo = addRepo(user.id, { url: "acme/app", method: "github-token", token: PLACEHOLDER });
    log = gh.authLog();
  });

  afterEach(() => {
    hang.on = false;
  });

  afterAll(() => {
    delete process.env.FAKE_GH_DEPLOYMENTS;
    kc?.remove();
    kc = undefined;
    gh.restore();
  });

  it("reads page 2 through the real gh() with the stored credential, and sends only read calls", async () => {
    const e: RepoEnvironments = { id: repo.id, environments: [{ name: "eu", github_environment: "staging eu" }] };
    const a = await repoEnvironments(repo, e, { config, cache: new EnvironmentCache() });
    expect(a.environments[0]!.deployed).toMatchObject({ state: "deployed", sha: SHA, url: "https://eu.example.invalid" });
    const rows = log.rows().filter((r) => r.args.includes("deployments"));
    expect(rows.some((r) => r.args.includes("deployments?environment=staging%20eu&per_page=20&page=2"))).toBe(true);
    for (const r of rows) expect([r.token, r.args.includes("--method GET")]).toEqual([PLACEHOLDER, true]);
  });
});

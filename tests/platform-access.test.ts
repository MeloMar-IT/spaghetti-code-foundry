import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { platformLoginsPath } from "../src/auth/platform-logins.js";
import type { RepoRecord } from "../src/auth/repos.js";
import { withAuthLock } from "../src/auth/store.js";
import { writeUsersFileLocked } from "../src/auth/users.js";
import {
  FAILED_MS, GOOD_MS, NO_ACCESS, READ_ONLY, disposePlatformAccess, ghPermissionReader, levelOf, platformAllows, platformRefusal, preparePlatformAccess, refreshStream, usePlatformAccess,
  type PermissionReader, type ReadOptions,
} from "../src/server/platform-access.js";

// The repositories of the store are these; the rest (users, links) is the real code on a real folder.
// The overrides are off unless a test sets them: warm-up, the store's permission call and the sign-in identity (its prepare and dispose).
const fake = vi.hoisted(() => ({
  repos: [] as unknown[],
  warm: undefined as undefined | ((ms: number) => Promise<void>),
  store: undefined as undefined | { permission: (login: string, ms: number) => Promise<string> },
  identity: undefined as undefined | { prepare: () => Promise<{ stamp: string }>; dispose: () => void },
}));
vi.mock("../src/auth/repos.js", async (orig) => ({ ...(await orig<object>()), listAllRepos: () => fake.repos }));
vi.mock("../src/credentials/store.js", async (orig) => {
  const real = await orig<typeof import("../src/credentials/store.js")>();
  return { ...real, warmCredentialKey: (ms?: number) => (fake.warm ? fake.warm(ms ?? 0) : real.warmCredentialKey(ms)) };
});
vi.mock("../src/stories/store.js", async (orig) => {
  const real = await orig<typeof import("../src/stories/store.js")>();
  return { ...real, storeFor: (repo: string) => (fake.store ? { ...real.storeFor(repo), ...fake.store } : real.storeFor(repo)) };
});
vi.mock("../src/queue/gh-identity.js", async (orig) => {
  const real = await orig<typeof import("../src/queue/gh-identity.js")>();
  return { ...real, repoGhIdentity: (...a: Parameters<typeof real.repoGhIdentity>) => (fake.identity ? { ...real.repoGhIdentity(...a), ...fake.identity } : real.repoGhIdentity(...a)) };
});

const ANN = "11111111-1111-4111-8111-111111111111";
const ADM = "99999999-9999-4999-8999-999999999999";
const base = { status: "active" as const, created: "2026-01-01T00:00:00.000Z", lastSignIn: null };
const ann = { id: ANN, role: "user" as const };
const admin = { id: ADM, role: "admin" as const };

let n = 0;
const repo = (x: Partial<RepoRecord> = {}): RepoRecord => {
  n++;
  const id = `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
  return { id, owner: ANN, url: `https://github.com/acme/app-${n}`, method: "none", added: "2026-01-01T00:00:00.000Z", ...x } as RepoRecord;
};
const link = (login: string | undefined) =>
  writeFileSync(platformLoginsPath(), JSON.stringify({ version: 1, logins: login === undefined ? {} : { [ANN]: login }, pending: [] }));
const deferred = () => {
  let resolve!: (v: string) => void;
  let reject!: (e: Error) => void;
  const p = new Promise<string>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { p, resolve, reject };
};

let home: string;
let saved: string | undefined;
let on = true;
let clock = 1_000_000;
let logs: string[] = [];
const use = (reader: PermissionReader, limits: Parameters<typeof usePlatformAccess>[0]["limits"] = {}) =>
  usePlatformAccess({ config: () => ({ platform_access: { enabled: on } }) as never, reader, now: () => clock, log: (m) => logs.push(m), limits });

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "platform-access-"));
  process.env.FACTORY_HOME = home;
  on = true;
  clock = 1_000_000;
  logs = [];
  fake.repos = [];
  fake.warm = undefined;
  fake.store = undefined;
  fake.identity = undefined;
  withAuthLock(() =>
    writeUsersFileLocked({
      version: 1,
      users: [
        { id: ANN, name: "Ann", email: "ann@example.com", role: "user", ...base },
        { id: ADM, name: "Adm", email: "adm@example.com", role: "admin", ...base },
      ],
    }),
  );
  link("ann-gh");
});
afterEach(async () => {
  await disposePlatformAccess();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("levelOf", () => {
  it("maps GitHub's words to three levels and everything else to none", () => {
    for (const p of ["admin", "maintain", "write"]) expect(levelOf(p), p).toBe("write");
    for (const p of ["triage", "read"]) expect(levelOf(p), p).toBe("read");
    for (const p of ["none", "", "weird", "WRITE"]) expect(levelOf(p), p).toBe("none");
  });
});

describe("platformRefusal", () => {
  it("refuses nothing and reads nothing while the setting is off, or for an admin", async () => {
    const reader = vi.fn(async () => "write");
    use(reader);
    const r = repo();
    on = false;
    expect(platformRefusal(ann, { rec: r }, "write")).toBeUndefined();
    await preparePlatformAccess(ann);
    on = true;
    expect(platformRefusal(admin, { rec: r }, "write")).toBeUndefined();
    fake.repos = [r];
    await preparePlatformAccess(admin);
    expect(reader).not.toHaveBeenCalled();
  });

  it("gives no access without a link and makes no call", async () => {
    const reader = vi.fn(async () => "write");
    use(reader);
    const r = repo();
    fake.repos = [r];
    link(undefined);
    await preparePlatformAccess(ann);
    expect(platformRefusal(ann, { rec: r }, "read")).toBe(NO_ACCESS);
    expect(reader).not.toHaveBeenCalled();
  });

  it("does not check a local project or a call with no target, and refuses a GitHub name that has no record", () => {
    use(vi.fn(async () => "write"));
    expect(platformRefusal(ann, { rec: repo({ method: "local", url: "local:app-12345678" }) }, "write")).toBeUndefined();
    expect(platformRefusal(ann, undefined, "write")).toBeUndefined();
    expect(platformRefusal(ann, { name: "local:app-12345678" }, "write")).toBeUndefined();
    expect(platformRefusal(ann, { name: "acme/gone" }, "write")).toBe(NO_ACCESS);
  });

  it("gives no access for a GitHub App repository, without a call and with one fixed log line", async () => {
    const reader = vi.fn(async () => "write");
    use(reader);
    const r = repo({ method: "github-app", installationId: "12345" });
    fake.repos = [r];
    await preparePlatformAccess(ann);
    expect(platformRefusal(ann, { rec: r }, "read")).toBe(NO_ACCESS);
    expect(platformRefusal(ann, { rec: r }, "read")).toBe(NO_ACCESS);
    expect(reader).not.toHaveBeenCalled();
    expect(logs).toEqual(["platform access: a repository with the GitHub App sign-in gives no access"]);
  });

  it("lets read pass read and gets READ_ONLY for write; write passes both; a missing answer is no access", async () => {
    const answers = new Map<string, string>();
    use(async (rec) => answers.get(rec.id) ?? "none");
    const r = repo();
    const w = repo();
    answers.set(r.id, "read");
    answers.set(w.id, "maintain");
    fake.repos = [r, w, repo()];
    expect(platformRefusal(ann, { rec: r }, "read")).toBe(NO_ACCESS); // not read yet
    await preparePlatformAccess(ann);
    expect(platformRefusal(ann, { rec: r }, "read")).toBeUndefined();
    expect(platformRefusal(ann, { rec: r }, "write")).toBe(READ_ONLY);
    expect(platformAllows(ann, { rec: w }, "read")).toBe(true);
    expect(platformAllows(ann, { rec: w }, "write")).toBe(true);
    expect(platformRefusal(ann, { rec: fake.repos[2] as RepoRecord }, "read")).toBe(NO_ACCESS);
  });

  it("checks a repository of another account too: it has no answer for this account, so it is refused", async () => {
    use(async () => "write");
    const other = repo({ owner: "22222222-2222-4222-8222-222222222222" });
    fake.repos = [other];
    await preparePlatformAccess(ann);
    expect(platformRefusal(ann, { rec: other }, "read")).toBe(NO_ACCESS);
  });
});

describe("the cache", () => {
  it("reuses a good answer for 5 minutes and reads again after", async () => {
    const reader = vi.fn(async () => "write");
    use(reader);
    const r = repo();
    fake.repos = [r];
    await preparePlatformAccess(ann);
    clock += GOOD_MS - 1;
    await preparePlatformAccess(ann);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(platformAllows(ann, { rec: r }, "write")).toBe(true);
    clock += 1;
    expect(platformRefusal(ann, { rec: r }, "read")).toBe(NO_ACCESS);
    await preparePlatformAccess(ann);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it("reads a failure again after 60 seconds, and counts it as no access", async () => {
    let fail = true;
    const reader = vi.fn(async () => {
      if (fail) throw new Error("Bad Gateway secret-ish");
      return "write";
    });
    use(reader);
    const r = repo();
    fake.repos = [r];
    await preparePlatformAccess(ann);
    expect(platformRefusal(ann, { rec: r }, "read")).toBe(NO_ACCESS);
    clock += FAILED_MS - 1;
    await preparePlatformAccess(ann);
    expect(reader).toHaveBeenCalledTimes(1);
    fail = false;
    clock += 1;
    await preparePlatformAccess(ann);
    expect(reader).toHaveBeenCalledTimes(2);
    expect(platformAllows(ann, { rec: r }, "write")).toBe(true);
    expect(logs.join("\n")).not.toContain("secret-ish");
    expect(logs).toEqual(["platform access: a read failed"]);
  });

  it("reads again after a change of login, method or credential", async () => {
    const reader = vi.fn(async () => "write");
    use(reader);
    const r = repo();
    fake.repos = [r];
    await preparePlatformAccess(ann);
    link("ann-other");
    await preparePlatformAccess(ann);
    expect(reader).toHaveBeenCalledTimes(2);
    fake.repos = [{ ...r, method: "github-token", credentialId: "bbbbbbbb-0000-4000-8000-000000000001" }];
    await preparePlatformAccess(ann);
    expect(reader).toHaveBeenCalledTimes(3);
    fake.repos = [{ ...r, method: "github-token", credentialId: "bbbbbbbb-0000-4000-8000-000000000002" }];
    await preparePlatformAccess(ann);
    expect(reader).toHaveBeenCalledTimes(4);
  });

  it("is cleared by a new use, and a read in flight then stores nothing", async () => {
    const d = deferred();
    const started = deferred();
    use(() => {
      started.resolve("");
      return d.p;
    });
    const r = repo();
    fake.repos = [r];
    const prep = preparePlatformAccess(ann);
    await started.p; // the read has started, and is still in flight
    use(async () => "write"); // the old state is closed
    d.resolve("write");
    await prep;
    expect(platformRefusal(ann, { rec: r }, "read")).toBe(NO_ACCESS);
  });

  it("is cleared by disposePlatformAccess", async () => {
    use(async () => "write");
    const r = repo();
    fake.repos = [r];
    await preparePlatformAccess(ann);
    expect(platformAllows(ann, { rec: r }, "write")).toBe(true);
    await disposePlatformAccess();
    expect(platformRefusal(ann, { rec: r }, "read")).toBe(NO_ACCESS);
  });
});

describe("the reads", () => {
  it("merges the same key at the same time into one call", async () => {
    const d = deferred();
    const reader = vi.fn(() => d.p);
    use(reader);
    fake.repos = [repo()];
    const a = preparePlatformAccess(ann);
    const b = preparePlatformAccess(ann);
    await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(1));
    d.resolve("write");
    await Promise.all([a, b]);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it("runs at most 4 reads at once, and starts the fifth when one is done", async () => {
    const ds = Array.from({ length: 6 }, () => deferred());
    let i = 0;
    const reader = vi.fn(() => ds[i++]!.p);
    use(reader, { prepareMs: 5_000 });
    fake.repos = Array.from({ length: 6 }, () => repo());
    const prep = preparePlatformAccess(ann);
    await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(4));
    // the fifth can only start when a read is released: nothing else starts a read, so this is already the answer
    expect(reader).toHaveBeenCalledTimes(4);
    ds[0]!.resolve("write");
    await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(5));
    for (const d of ds) d.resolve("write");
    await prep;
    expect(reader).toHaveBeenCalledTimes(6);
  });

  it("drops a waiter after queueMs and refuses new reads past maxWaiting", async () => {
    const ds = Array.from({ length: 4 }, () => deferred());
    let i = 0;
    const reader = vi.fn(() => (ds[i] ? ds[i++]!.p : Promise.resolve("write")));
    use(reader, { maxAtOnce: 2, maxWaiting: 1, queueMs: 30, prepareMs: 1_000 });
    const [a, b, c, e] = [repo(), repo(), repo(), repo()];
    fake.repos = [a, b, c, e];
    const prep = preparePlatformAccess(ann);
    await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(2));
    // one waits, the fourth finds the queue full and fails at once; the waiter times out after 30 ms
    await vi.waitFor(() => expect(logs.length).toBeGreaterThanOrEqual(2));
    expect(logs.every((m) => m === "platform access: a read failed")).toBe(true);
    for (const d of ds) d.resolve("write");
    await prep;
    expect(reader).toHaveBeenCalledTimes(2);
    expect([a, b, c, e].filter((r) => platformAllows(ann, { rec: r }, "read"))).toHaveLength(2);
  });

  it("returns after prepareMs while a read is pending, and stores the later answer", async () => {
    const d = deferred();
    use(() => d.p, { prepareMs: 20 });
    const r = repo();
    fake.repos = [r];
    await preparePlatformAccess(ann);
    expect(platformRefusal(ann, { rec: r }, "read")).toBe(NO_ACCESS);
    d.resolve("write");
    await vi.waitFor(() => expect(platformAllows(ann, { rec: r }, "write")).toBe(true));
  });

  it("makes a reader slower than callMs a failed entry, with the log timed out", async () => {
    use(() => new Promise<string>(() => undefined), { callMs: 20 });
    const r = repo();
    fake.repos = [r];
    await preparePlatformAccess(ann);
    expect(platformRefusal(ann, { rec: r }, "read")).toBe(NO_ACCESS);
    expect(logs).toEqual(["platform access: a read timed out"]);
  });
});

describe("refreshStream", () => {
  it("is true while access holds, and false once the link is removed", async () => {
    use(async () => "read");
    const r = repo();
    fake.repos = [r];
    expect(await refreshStream(ann, { rec: r }, "read")).toBe(true);
    link(undefined);
    expect(await refreshStream(ann, { rec: r }, "read")).toBe(false);
  });

  it("is true for an admin and while the setting is off", async () => {
    use(async () => "none");
    expect(await refreshStream(admin, { rec: repo() }, "read")).toBe(true);
    on = false;
    expect(await refreshStream(ann, { rec: repo() }, "read")).toBe(true);
  });
});

describe("shutdown", () => {
  it("rejects the waiters, waits for the read in flight, and refuses afterwards", async () => {
    const d = deferred();
    const reader = vi.fn(() => d.p);
    use(reader, { maxAtOnce: 1, prepareMs: 5_000, callMs: 5_000 });
    const [a, b] = [repo(), repo()];
    fake.repos = [a, b];
    const prep = preparePlatformAccess(ann);
    await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(1));
    let closed = false;
    const closing = disposePlatformAccess().then(() => {
      closed = true;
    });
    // disposal waits for the read in flight, which only settles when the test resolves it
    expect(closed).toBe(false);
    d.resolve("write");
    await closing;
    expect(closed).toBe(true);
    await prep;
    expect(reader).toHaveBeenCalledTimes(1); // the waiter was rejected, not started
    expect(platformRefusal(ann, { rec: a }, "read")).toBe(NO_ACCESS);
    expect(platformRefusal(ann, { rec: b }, "read")).toBe(NO_ACCESS);
  });

  it("gives the reader the call limit and a stop signal", async () => {
    let seen: ReadOptions | undefined;
    use(async (_r, _n, _l, o) => ((seen = o), "write"), { callMs: 4_321 });
    fake.repos = [repo()];
    await preparePlatformAccess(ann);
    expect(seen?.ms).toBe(4_321);
    expect(seen?.signal?.aborted).toBe(false);
  });

  it("aborts the signal of a read in flight and waits until it has cleaned up", async () => {
    let signal: AbortSignal | undefined;
    let cleaned = false;
    const reader: PermissionReader = (_r, _n, _l, o) =>
      new Promise<string>((_resolve, reject) => {
        signal = o?.signal;
        signal?.addEventListener("abort", () => {
          void Promise.resolve().then(() => {
            cleaned = true;
            reject(new Error("stopped"));
          });
        });
      });
    use(reader, { callMs: 5_000, prepareMs: 5_000 });
    fake.repos = [repo()];
    const prep = preparePlatformAccess(ann);
    await vi.waitFor(() => expect(signal).toBeDefined());
    await disposePlatformAccess();
    expect(signal?.aborted).toBe(true);
    expect(cleaned).toBe(true);
    await prep;
    expect(logs).not.toContain("platform access: a read failed");
  });

  it("logs one fixed line when a read does not end within the close time, and still returns", async () => {
    const d = deferred(); // a reader that ignores the stop signal
    use(() => d.p, { callMs: 20, prepareMs: 5_000 });
    fake.repos = [repo()];
    const prep = preparePlatformAccess(ann);
    await vi.waitFor(() => expect(logs).toContain("platform access: a read timed out"));
    await prep;
    await disposePlatformAccess(); // waits callMs + CLOSE_GRACE_MS at most
    expect(logs.filter((m) => m === "platform access: cleanup incomplete")).toHaveLength(1);
    d.resolve("read");
  });
});

describe("ghPermissionReader", () => {
  it("refuses a bad login or a bad name before any call", async () => {
    const read = ghPermissionReader(() => ({}) as never);
    await expect(read(repo(), "acme/app", "-bad")).rejects.toThrow();
    await expect(read(repo(), "not a name", "ann-gh")).rejects.toThrow();
    await expect(read(repo(), "acme/app", "a b")).rejects.toThrow();
  });

  it("fails a record that is now a GitHub App without asking for an app token", async () => {
    const config = vi.fn(() => ({}) as never);
    const read = ghPermissionReader(config);
    await expect(read(repo({ method: "github-app", installationId: "1" }), "acme/app", "ann-gh")).rejects.toThrow("not checked");
    expect(config).not.toHaveBeenCalled();
  });

  it("fails before any sign-in once the stop signal has fired or no time is left", async () => {
    const config = vi.fn(() => ({}) as never);
    const read = ghPermissionReader(config);
    const ac = new AbortController();
    ac.abort();
    await expect(read(repo({ method: "none" }), "acme/app", "ann-gh", { signal: ac.signal })).rejects.toThrow("stopped");
    await expect(read(repo({ method: "none" }), "acme/app", "ann-gh", { ms: 0 })).rejects.toThrow("no time left");
    expect(config).not.toHaveBeenCalled();
  });

  it("shares one time limit: a slow warm-up leaves the GitHub call only the rest, and the sign-in is cleaned before the read ends", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      fake.warm = async (ms) => {
        expect(ms).toBe(10_000);
        vi.setSystemTime(Date.now() + 7_000); // the warm-up is slow: 7 s of the 10 s limit go
      };
      const dispose = vi.fn();
      fake.identity = { prepare: async () => ({ stamp: "test" }), dispose };
      const permission = vi.fn(async (_login: string, ms: number) => {
        expect(ms).toBe(3_000); // exactly what is left, not a new 10 s
        return "write";
      });
      fake.store = { permission };
      const read = ghPermissionReader(() => ({}) as never);
      const r = await read(repo({ method: "github-token", credentialId: "c1" }), "acme/app", "ann-gh", { ms: 10_000 });
      expect(r).toBe("write");
      expect(permission).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1); // cleanup ran before the read resolved
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs the fixed cleanup line through the server's wiring when removing a sign-in folder fails, and no path", async () => {
    fake.identity = {
      prepare: () => Promise.reject(new Error("no sign-in")),
      dispose: () => {
        throw new Error("cannot remove /private/secret/path");
      },
    };
    usePlatformAccess({ config: () => ({ platform_access: { enabled: on } }) as never, now: () => clock, log: (m) => logs.push(m) });
    fake.repos = [repo()];
    await preparePlatformAccess(ann);
    expect(logs).toContain("platform access: cleanup incomplete");
    expect(logs.join("\n")).not.toContain("/private/secret/path");
  });
});

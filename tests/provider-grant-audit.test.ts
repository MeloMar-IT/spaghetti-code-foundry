import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath, purgeAudit } from "../src/auth/audit.js";
import { auditMark, searchAuditLocked, type AuditMark } from "../src/auth/audit-tail.js";
import { REPLAY_BYTES, REPLAY_LINES, replayGrantLinesLocked } from "../src/auth/grant-lines.js";
import { refreshProviderSession, startProviderSession, type ProviderIdentity } from "../src/auth/provider-users.js";
import { replayRoleAudits } from "../src/auth/roles.js";
import { sessionId } from "../src/auth/sessions.js";
import { withAuthLock } from "../src/auth/store.js";
import { prepareDowngrade } from "../src/auth/users-downgrade.js";
import { getUser, publicUser, readUsersFile, usersPath, type Grant } from "../src/auth/users.js";

// A write that fails on purpose: `fail.file` names the file (by its last path part) and `fail.nth` which write of it throws.
// With `sticky` every write of it from the nth on throws, not only the nth.
const fail = vi.hoisted(() => ({ file: "", nth: 0, seen: 0, sticky: false }));
vi.mock("../src/auth/store.js", async (orig) => {
  const real = await orig<typeof import("../src/auth/store.js")>();
  return {
    ...real,
    writeJsonFile: (path: string, data: unknown, before?: (tmp: string) => void) => {
      if (fail.file && path.endsWith(fail.file) && (++fail.seen === fail.nth || (fail.sticky && fail.seen > fail.nth))) throw new real.StoreError("cannot-write", path, "cannot be written (ENOSPC)");
      real.writeJsonFile(path, data, before);
    },
  };
});

const ANN = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const A: Grant = { role: "user", workspace: "default" };
const B: Grant = { role: "user", workspace: "team-b" };
const oldLine = JSON.stringify({ time: "2020-01-01T00:00:00.000Z", by: BOB, action: "sign-in", result: "ok", target: "identity-provider" });

let home: string;
let saved: string | undefined;

const who = (id: string, grants: Grant[]): ProviderIdentity => ({ id, name: "Person", role: "user", workspace: "default", groups: { grants, workspaces: ["default"] } });
const lines = (): { action: string; target?: string; detail?: string; time: string }[] =>
  existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { action: string; time: string }) : [];
const grantLines = (target: string) => lines().filter((l) => l.action === "grant-change" && l.target === target);
const lockLog = () => {
  writeFileSync(auditPath(), readFileSync(auditPath(), "utf8"), { mode: 0o400 });
  chmodSync(auditPath(), 0o400);
};
const unlockLog = () => chmodSync(auditPath(), 0o600);
const grantsOf = (id: string) => readUsersFile().users.find((u) => u.id === id)?.grants;
/** The lines the account still owes (kept on its record in users.json). */
const owed = (id: string) => readUsersFile().users.find((u) => u.id === id)?.owedAudit ?? [];
/** Signs in with two group grants (log writable) and returns the session key. */
function signIn(id: string): string {
  const r = startProviderSession(who(id, [A, B]));
  if (r.kind !== "ok") throw new Error("sign-in failed");
  return sessionId(r.token);
}

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "provider-grant-audit-"));
  process.env.FACTORY_HOME = home;
  fail.file = "";
  fail.nth = 0;
  fail.seen = 0;
  fail.sticky = false;
});
afterEach(() => {
  vi.useRealTimers();
  if (existsSync(auditPath())) chmodSync(auditPath(), 0o600);
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("a group grant change while the audit log is down", () => {
  it("applies, reports auditFailed, keeps the line owed on the account, and writes it later with the time of the change", () => {
    const key = signIn(ANN);
    lockLog();
    expect(refreshProviderSession(key, who(ANN, [A]))).toMatchObject({ kind: "ok", auditFailed: true });
    expect(grantsOf(ANN)).toEqual([A]);
    const [entry] = owed(ANN);
    expect(entry?.detail.startsWith("from groups: ")).toBe(true);
    unlockLog();
    const before = grantLines(ANN).length;
    expect(startProviderSession(who(BOB, [A])).kind).toBe("ok");
    expect(grantLines(ANN)).toHaveLength(before + 1);
    expect(grantLines(ANN).at(-1)?.time).toBe(entry?.time);
    expect(owed(ANN)).toEqual([]);
  });

  it("keeps the line of 'groups no longer decide' and writes it once", () => {
    const key = signIn(ANN);
    lockLog();
    expect(refreshProviderSession(key, { id: ANN, name: "Person", role: "user", workspace: "default" })).toMatchObject({ kind: "ok", auditFailed: true });
    expect(readUsersFile().users.find((u) => u.id === ANN)?.groupAccess).toBeUndefined();
    replayRoleAudits(); // the log is still down: the line stays owed
    expect(owed(ANN).map((o) => o.detail)).toEqual(["groups no longer decide"]);
    unlockLog();
    const before = grantLines(ANN).length;
    replayRoleAudits();
    expect(grantLines(ANN)).toHaveLength(before + 1);
    expect(grantLines(ANN).at(-1)?.detail).toBe("groups no longer decide");
    replayRoleAudits();
    expect(grantLines(ANN)).toHaveLength(before + 1);
    expect(owed(ANN)).toEqual([]);
  });

  it("returns to the original grants while the first line is owed, and writes both lines once each", () => {
    const key = signIn(ANN); // grants [A, B]
    const before = grantLines(ANN).length;
    lockLog();
    refreshProviderSession(key, who(ANN, [A]));
    expect(refreshProviderSession(key, who(ANN, [A, B]))).toMatchObject({ kind: "ok", auditFailed: true });
    expect(grantsOf(ANN)).toEqual([A, B]);
    expect(owed(ANN)).toHaveLength(2);
    unlockLog();
    replayRoleAudits();
    expect(grantLines(ANN)).toHaveLength(before + 2);
    expect(owed(ANN)).toEqual([]);
  });

  it("gives two changes in the same millisecond with the same detail their own lines", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T10:00:00.000Z"));
    const key = signIn(ANN); // grants [A, B]
    const before = grantLines(ANN).length;
    lockLog();
    refreshProviderSession(key, who(ANN, [A]));
    refreshProviderSession(key, who(ANN, [A, B]));
    refreshProviderSession(key, who(ANN, [A]));
    const times = owed(ANN).map((o) => o.time);
    expect(times).toHaveLength(3);
    expect(new Set(times).size).toBe(3);
    unlockLog();
    replayRoleAudits();
    expect(grantLines(ANN)).toHaveLength(before + 3);
    expect(grantLines(ANN).slice(before).map((l) => l.time)).toEqual(times);
  });

  it("signs in with a token, reports auditFailed and keeps the line owed", () => {
    writeFileSync(auditPath(), "", { mode: 0o400 });
    chmodSync(auditPath(), 0o400);
    const r = startProviderSession(who(ANN, [A]));
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") {
      expect(r.token.length).toBeGreaterThan(0);
      expect(r.auditFailed).toBe(true);
    }
    expect(owed(ANN)).toHaveLength(1);
  });

  it("reports auditFailed for a sign-in with no change while lines are owed", () => {
    const key = signIn(ANN);
    lockLog();
    refreshProviderSession(key, who(ANN, [A]));
    expect(startProviderSession(who(ANN, [A]))).toMatchObject({ kind: "ok", auditFailed: true });
  });

  it("reports auditFailed on unchanged refreshes while a line is owed, and clears it after recovery", () => {
    const key = signIn(ANN);
    const before = grantLines(ANN).length;
    lockLog();
    refreshProviderSession(key, who(ANN, [A])); // the change; its line is owed
    expect(refreshProviderSession(key, who(ANN, [A]))).toMatchObject({ kind: "ok", auditFailed: true });
    expect(refreshProviderSession(key, who(ANN, [A]))).toMatchObject({ kind: "ok", auditFailed: true });
    unlockLog();
    const after = refreshProviderSession(key, who(ANN, [A]));
    expect(after.kind === "ok" && after.auditFailed).toBeFalsy();
    expect(grantLines(ANN)).toHaveLength(before + 1);
    expect(owed(ANN)).toEqual([]);
  });
});

describe("a write that fails", () => {
  it("throws when users.json cannot be written: nothing changes and no line is owed", () => {
    const key = signIn(ANN);
    const before = grantLines(ANN).length;
    fail.file = "users.json";
    fail.nth = 1;
    expect(() => refreshProviderSession(key, who(ANN, [A]))).toThrow();
    expect(grantsOf(ANN)).toEqual([A, B]);
    expect(owed(ANN)).toEqual([]);
    replayRoleAudits();
    expect(grantLines(ANN)).toHaveLength(before);
  });

  it("writes the line once when the users file cannot be written after the line (the entry stays and is not written twice)", () => {
    const key = signIn(ANN);
    const before = grantLines(ANN).length;
    fail.file = "users.json";
    fail.nth = 2; // the write that removes the entry, after the line is written
    expect(refreshProviderSession(key, who(ANN, [A]))).toMatchObject({ kind: "ok", auditFailed: true });
    expect(grantLines(ANN)).toHaveLength(before + 1);
    expect(owed(ANN)).toHaveLength(1);
    fail.file = "";
    replayRoleAudits();
    expect(grantLines(ANN)).toHaveLength(before + 1);
    expect(owed(ANN)).toEqual([]);
  });

  it("keeps every line of a long outage, and writes each once after recovery", () => {
    const key = signIn(ANN);
    const before = grantLines(ANN).length;
    lockLog();
    const changes = 2 * REPLAY_LINES + 1;
    for (let n = 0; n < changes; n++) refreshProviderSession(key, who(ANN, n % 2 ? [A, B] : [A]));
    const times = owed(ANN).map((o) => o.time);
    expect(times).toHaveLength(changes);
    unlockLog();
    // one request does a limited part and still reports the rest
    expect(refreshProviderSession(key, who(ANN, [A]))).toMatchObject({ kind: "ok", auditFailed: true });
    expect(owed(ANN)).toHaveLength(changes - REPLAY_LINES);
    replayRoleAudits(); // the start of the server writes all that is left
    expect(owed(ANN)).toEqual([]);
    expect(grantLines(ANN).slice(before).map((l) => l.time)).toEqual(times);
  });

  it("does not write a line twice when a clean-up moved it after a failed removal of its entry", () => {
    writeFileSync(auditPath(), `${oldLine}\n`.repeat(20));
    const key = signIn(ANN);
    const before = grantLines(ANN).length;
    fail.file = "users.json";
    fail.nth = 2;
    refreshProviderSession(key, who(ANN, [A]));
    fail.file = "";
    expect(owed(ANN)).toHaveLength(1);
    expect(purgeAudit(180)).toBe(20);
    replayRoleAudits();
    expect(owed(ANN)).toEqual([]);
    expect(grantLines(ANN)).toHaveLength(before + 1);
  });

  it("writes the line once through repeated failed clean-ups, and reports auditFailed on unchanged refreshes until users.json can be written", () => {
    const key = signIn(ANN);
    const before = grantLines(ANN).length;
    fail.file = "users.json";
    fail.nth = 2; // the record with its entry is written; the clean-up and every later write fail
    fail.sticky = true;
    expect(refreshProviderSession(key, who(ANN, [A]))).toMatchObject({ kind: "ok", auditFailed: true });
    expect(grantLines(ANN)).toHaveLength(before + 1);
    expect(owed(ANN)).toHaveLength(1);
    for (let n = 0; n < 2; n++) {
      expect(refreshProviderSession(key, who(ANN, [A]))).toMatchObject({ kind: "ok", auditFailed: true });
      expect(grantLines(ANN)).toHaveLength(before + 1);
    }
    fail.file = "";
    const after = refreshProviderSession(key, who(ANN, [A]));
    expect(after.kind === "ok" && after.auditFailed).toBeFalsy();
    expect(owed(ANN)).toEqual([]);
    expect(grantLines(ANN)).toHaveLength(before + 1);
  });

  it("writes the line of a first sign-in once when its clean-up fails; the next sign-in only removes the entry", () => {
    fail.file = "users.json";
    fail.nth = 2;
    expect(startProviderSession(who(ANN, [A, B]))).toMatchObject({ kind: "ok", auditFailed: true });
    expect(grantLines(ANN)).toHaveLength(1);
    expect(owed(ANN)).toHaveLength(1);
    fail.file = "";
    const next = startProviderSession(who(ANN, [A, B]));
    expect(next.kind).toBe("ok");
    expect(next.kind === "ok" && next.auditFailed).toBeFalsy();
    expect(grantLines(ANN)).toHaveLength(1);
    expect(owed(ANN)).toEqual([]);
  });

  it("does not wait on a log that is a named pipe: the change applies and its line stays owed", () => {
    const key = signIn(ANN);
    rmSync(auditPath());
    execFileSync("mkfifo", [auditPath()]);
    expect(refreshProviderSession(key, who(ANN, [A]))).toMatchObject({ kind: "ok", auditFailed: true });
    expect(grantsOf(ANN)).toEqual([A]);
    rmSync(auditPath());
    replayRoleAudits();
    expect(grantLines(ANN)).toHaveLength(1);
    expect(owed(ANN)).toEqual([]);
  });

  it("does not show the owed lines in the public view of an account", () => {
    const key = signIn(ANN);
    lockLog();
    refreshProviderSession(key, who(ANN, [A]));
    const stored = getUser(ANN);
    if (!stored) throw new Error("no account");
    expect(stored).toHaveProperty("owedAudit");
    expect(publicUser(stored)).not.toHaveProperty("owedAudit");
  });

  it("refuses a downgrade while a line is owed, and changes nothing", () => {
    const key = signIn(ANN);
    lockLog();
    refreshProviderSession(key, who(ANN, [A]));
    const text = readFileSync(usersPath(), "utf8");
    expect(() => prepareDowngrade()).toThrow(/audit line/);
    expect(readFileSync(usersPath(), "utf8")).toBe(text);
  });
});

describe("the bounded read of the audit log", () => {
  const row = (n: number) => `${JSON.stringify({ time: `T${n}`, action: "grant-change", detail: "é".repeat(1000) })}\n`;
  const rows = Array.from({ length: 200 }, (_, n) => row(n));
  const bytes = (from: number, to: number) => Buffer.byteLength(rows.slice(from, to).join(""));
  const want = (time: string, mark: AuditMark) => ({ mark, matches: (l: Record<string, unknown>) => l.time === time });

  it("finds a line at or after its mark across chunk boundaries, and not one before it", () => {
    writeFileSync(auditPath(), rows.join(""));
    const mark = { ...auditMark(), logAt: bytes(0, 40) };
    const r = searchAuditLocked([want("T39", mark), want("T40", mark), want("T199", mark)], REPLAY_BYTES);
    expect(r.found).toEqual([false, true, true]);
    expect(r.complete).toBe(true);
  });

  it("starts at the beginning when the mark belongs to another file", () => {
    writeFileSync(auditPath(), rows.join(""));
    expect(searchAuditLocked([want("T3", { logFile: "none", logAt: bytes(0, 40) })], REPLAY_BYTES).found).toEqual([true]);
  });

  it("stops at its budget and goes on from the returned mark", () => {
    writeFileSync(auditPath(), rows.join(""));
    let mark: AuditMark = { ...auditMark(), logAt: 0 };
    const first = searchAuditLocked([want("T199", mark)], 100_000);
    expect(first).toMatchObject({ found: [false], complete: false });
    let calls = 1;
    let last = first;
    while (!last.complete && calls < 20) {
      mark = last.marks[0] ?? mark;
      last = searchAuditLocked([want("T199", mark)], 100_000);
      calls++;
    }
    expect(last.found).toEqual([true]);
    expect(calls).toBeGreaterThan(2);
  });

  it("skips a line that is too long, also when the budget ends inside it", () => {
    writeFileSync(auditPath(), `${"x".repeat(300_000)}\n${row(1)}`);
    const start = { ...auditMark(), logAt: 0 };
    expect(searchAuditLocked([want("T1", start)], REPLAY_BYTES).found).toEqual([true]);
    const part = searchAuditLocked([want("T1", start)], 100_000);
    expect(part.complete).toBe(false);
    expect(part.marks[0]?.logAt).toBeGreaterThanOrEqual(100_000);
  });

  it("does not append while the log is only partly searched, and keeps how far it got", () => {
    const key = signIn(ANN);
    fail.file = "users.json";
    fail.nth = 2; // the line is written, its entry stays
    refreshProviderSession(key, who(ANN, [A]));
    fail.file = "";
    const before = grantLines(ANN).length;
    writeFileSync(auditPath(), rows.join("") + readFileSync(auditPath(), "utf8")); // other lines come before it now
    const from = owed(ANN)[0]?.logAt ?? 0;
    expect(withAuthLock(() => replayGrantLinesLocked({ bytes: 100_000 }))).toEqual({ left: 1, more: true });
    expect(owed(ANN)[0]?.logAt).toBeGreaterThan(from);
    replayRoleAudits();
    expect(owed(ANN)).toEqual([]);
    expect(lines().filter((l) => l.target === ANN && l.action === "grant-change")).toHaveLength(before);
  });

  /**
   * An owed line whose stored mark moved forward through old lines; the line is then appended but its entry stays; recent lines follow it;
   * then retention removes the old ones. The file is a new one, still larger than the stored offset, so only its identity can tell.
   */
  function purgedAfterMarkMoved() {
    const key = signIn(ANN);
    const before = grantLines(ANN).length;
    lockLog();
    refreshProviderSession(key, who(ANN, [A])); // the log is down: the line is owed
    unlockLog();
    const from = owed(ANN)[0]?.logAt ?? 0;
    appendFileSync(auditPath(), `${oldLine}\n`.repeat(3000));
    expect(withAuthLock(() => replayGrantLinesLocked({ bytes: 100_000 }))).toEqual({ left: 1, more: true });
    const moved = owed(ANN)[0]?.logAt ?? 0;
    expect(moved).toBeGreaterThan(from);
    fail.file = "users.json";
    fail.nth = 1;
    fail.seen = 0;
    expect(() => withAuthLock(() => replayGrantLinesLocked())).toThrow(); // appended, entry stays
    fail.file = "";
    expect(grantLines(ANN)).toHaveLength(before + 1);
    const recent = JSON.stringify({ time: new Date().toISOString(), by: BOB, action: "sign-in", result: "ok", target: "identity-provider" });
    appendFileSync(auditPath(), `${recent}\n`.repeat(3000));
    const oldFile = auditMark().logFile;
    expect(purgeAudit(180)).toBe(3000);
    return { key, before, moved, oldFile };
  }

  it("does not write a line again when a clean-up removed old lines after the stored mark had moved forward", () => {
    const { before, moved, oldFile } = purgedAfterMarkMoved();
    const now = auditMark();
    expect(now.logFile).not.toBe(oldFile);
    expect(now.logAt).toBeGreaterThan(moved); // a size check alone would not restart the search
    expect(readFileSync(auditPath()).lastIndexOf('"grant-change"')).toBeLessThan(moved); // the line is below the stored offset
    expect(owed(ANN)[0]?.logAt).toBe(moved);
    replayRoleAudits();
    expect(owed(ANN)).toEqual([]);
    expect(grantLines(ANN)).toHaveLength(before + 1);
  });

  it("clears the entry through an unchanged refresh after such a clean-up, with no new line", () => {
    const { key, before, moved, oldFile } = purgedAfterMarkMoved();
    expect(auditMark().logFile).not.toBe(oldFile);
    expect(auditMark().logAt).toBeGreaterThan(moved);
    expect(readFileSync(auditPath()).lastIndexOf('"grant-change"')).toBeLessThan(moved);
    const r = refreshProviderSession(key, who(ANN, [A]));
    expect(r.kind === "ok" && r.auditFailed).toBeFalsy();
    expect(owed(ANN)).toEqual([]);
    expect(grantLines(ANN)).toHaveLength(before + 1);
  });
});

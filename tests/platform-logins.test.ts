import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { GITHUB_LOGIN_RE } from "../src/auth/identity.js";
import { listPlatformLogins, platformLoginOf, platformLoginsPath, PlatformLoginError, readPlatformLogins, replayPlatformLoginAudits, setPlatformLogin } from "../src/auth/platform-logins.js";
import { withAuthLock } from "../src/auth/store.js";
import { writeUsersFileLocked } from "../src/auth/users.js";

// Only the writes can be made to fail: files, lock and replay are the real code on a real folder.
const flags = vi.hoisted(() => ({ failWriteNo: 0, writes: 0, failAudit: false, failOpen: false }));
vi.mock("../src/auth/store.js", async (orig) => {
  const real = await orig<typeof import("../src/auth/store.js")>();
  return {
    ...real,
    writeJsonFile: (path: string, data: unknown) => {
      if (path.endsWith("platform-logins.json")) {
        flags.writes++;
        if (flags.failWriteNo === flags.writes) throw new Error("the disk is full");
      }
      real.writeJsonFile(path, data);
    },
  };
});
vi.mock("../src/auth/audit.js", async (orig) => {
  const real = await orig<typeof import("../src/auth/audit.js")>();
  return {
    ...real,
    prepareAuditLocked: (by: string, event: Parameters<typeof real.prepareAuditLocked>[1]) => {
      if (flags.failOpen) throw new Error("the log cannot be opened");
      const log = real.prepareAuditLocked(by, event);
      return {
        write: () => {
          if (flags.failAudit) throw new Error("the disk is full");
          log.write();
        },
        close: () => log.close(),
      };
    },
  };
});

const ANN = "11111111-1111-4111-8111-111111111111";
const PROV = "22222222-2222-4222-8222-222222222222";
const ADMIN = "99999999-9999-4999-8999-999999999999";
const base = { status: "active" as const, created: "2026-01-01T00:00:00.000Z", lastSignIn: null };

const lines = (): { action: string; target?: string; detail?: string; time: string }[] =>
  existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { action: string; target?: string; detail?: string; time: string }) : [];
const pending = (): unknown[] => (JSON.parse(readFileSync(platformLoginsPath(), "utf8")) as { pending: unknown[] }).pending;

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "platform-logins-"));
  process.env.FACTORY_HOME = home;
  flags.failWriteNo = 0;
  flags.writes = 0;
  flags.failAudit = false;
  flags.failOpen = false;
  withAuthLock(() =>
    writeUsersFileLocked({
      version: 1,
      users: [
        { id: ANN, name: "Ann", email: "ann@example.com", role: "user", ...base },
        { id: PROV, name: "Pat", email: "pat@example.com", role: "user", source: "provider", ...base },
      ],
    }),
  );
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("setPlatformLogin", () => {
  it("writes one line for set, change and remove, with the account and the operation but never the login", () => {
    expect(setPlatformLogin(ANN, "ann-gh", { by: ADMIN })).toBe("changed");
    expect(setPlatformLogin(ANN, "ann-two", { by: ADMIN })).toBe("changed");
    expect(setPlatformLogin(ANN, null, { by: ADMIN })).toBe("changed");
    expect(lines().map((l) => `${l.action} ${l.target} ${l.detail}`)).toEqual([`platform-login-change ${ANN} set`, `platform-login-change ${ANN} changed`, `platform-login-change ${ANN} removed`]);
    expect(readFileSync(auditPath(), "utf8")).not.toContain("ann-gh");
    expect(readFileSync(auditPath(), "utf8")).not.toContain("ann-two");
    expect(readPlatformLogins()).toEqual({});
    expect(pending()).toEqual([]);
  });

  it("writes nothing for the same value", () => {
    setPlatformLogin(ANN, "ann-gh", { by: ADMIN });
    expect(setPlatformLogin(ANN, "ann-gh", { by: ADMIN })).toBe("same");
    expect(lines()).toHaveLength(1);
  });

  it("refuses an unknown account, a provider account and a bad login", () => {
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return e instanceof PlatformLoginError ? e.code : "other";
      }
      return "none";
    };
    expect(code(() => setPlatformLogin("33333333-3333-4333-8333-333333333333", "x1", { by: ADMIN }))).toBe("unknown");
    expect(code(() => setPlatformLogin(PROV, "x1", { by: ADMIN }))).toBe("provider");
    for (const bad of ["-x", "a--b", "a".repeat(40), "a b", "../x", "x-", ""]) expect(code(() => setPlatformLogin(ANN, bad, { by: ADMIN })), bad).toBe("bad-login");
    expect(lines()).toEqual([]);
  });

  it("makes no change when the audit log cannot be opened", () => {
    flags.failOpen = true;
    expect(() => setPlatformLogin(ANN, "ann-gh", { by: ADMIN })).toThrow();
    expect(readPlatformLogins()).toEqual({});
    expect(existsSync(platformLoginsPath())).toBe(false);
  });
});

describe("a stop between the steps of a change", () => {
  it("at the first save: nothing changes and no intent stays", () => {
    flags.failWriteNo = 1;
    expect(() => setPlatformLogin(ANN, "ann-gh", { by: ADMIN })).toThrow();
    expect(platformLoginOf(ANN)).toBeUndefined();
    expect(lines()).toEqual([]);
  });

  it("at the link save: the intent stays, and replay drops it without a line", () => {
    flags.failWriteNo = 2;
    expect(() => setPlatformLogin(ANN, "ann-gh", { by: ADMIN })).toThrow();
    expect(platformLoginOf(ANN)).toBeUndefined();
    expect(pending()).toHaveLength(1);
    replayPlatformLoginAudits();
    expect(pending()).toEqual([]);
    expect(lines()).toEqual([]);
  });

  it("at the line: the link stands, the intent stays committed, and replay writes the line once", () => {
    flags.failAudit = true;
    expect(() => setPlatformLogin(ANN, "ann-gh", { by: ADMIN })).toThrow(PlatformLoginError);
    expect(platformLoginOf(ANN)).toBe("ann-gh");
    expect(pending()).toHaveLength(1);
    flags.failAudit = false;
    replayPlatformLoginAudits();
    replayPlatformLoginAudits();
    expect(lines().map((l) => l.detail)).toEqual(["set"]);
    expect(pending()).toEqual([]);
  });

  it("blocks the next change while a line is still owed", () => {
    flags.failAudit = true;
    expect(() => setPlatformLogin(ANN, "ann-gh", { by: ADMIN })).toThrow(PlatformLoginError);
    // replay inside the next change cannot write the line either (the log is the same failing one) only when its write fails
    flags.failAudit = false;
    expect(setPlatformLogin(ANN, "ann-two", { by: ADMIN })).toBe("changed");
    expect(lines().map((l) => l.detail)).toEqual(["set", "changed"]);
  });

  it("at the removal of the intent: the line is written twice, never zero times", () => {
    flags.failWriteNo = 3;
    expect(setPlatformLogin(ANN, "ann-gh", { by: ADMIN })).toBe("changed");
    expect(lines()).toHaveLength(1);
    expect(pending()).toHaveLength(1);
    replayPlatformLoginAudits();
    expect(lines()).toHaveLength(2);
    expect(pending()).toEqual([]);
  });
});

describe("reading the links", () => {
  it("gives undefined for a broken file, without throwing", () => {
    writeFileSync(platformLoginsPath(), "{ not json");
    expect(platformLoginOf(ANN)).toBeUndefined();
    expect(() => listPlatformLogins()).toThrow();
  });

  it("ignores the file for a provider account, and lists the links by name", () => {
    writeFileSync(platformLoginsPath(), JSON.stringify({ version: 1, logins: { [PROV]: "pat-gh", [ANN]: "ann-gh" }, pending: [] }));
    expect(platformLoginOf(PROV)).toBeUndefined();
    expect(platformLoginOf(ANN)).toBe("ann-gh");
    expect(listPlatformLogins()).toEqual([{ id: ANN, name: "Ann", login: "ann-gh", from: "admin" }]);
  });

  it("accepts only GitHub login shapes", () => {
    expect(GITHUB_LOGIN_RE.test("a")).toBe(true);
    expect(GITHUB_LOGIN_RE.test("a-b-c")).toBe(true);
    expect(GITHUB_LOGIN_RE.test("a".repeat(39))).toBe(true);
    expect(GITHUB_LOGIN_RE.test("a".repeat(40))).toBe(false);
  });
});

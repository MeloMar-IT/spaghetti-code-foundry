import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { intentsPath, readIntents, saveIntentsLocked } from "../src/auth/role-audit.js";
import { AuditPendingError, RoleError, createRole, deleteRole, readRolesFile, replayRoleAudits, setGrants, updateRole } from "../src/auth/roles.js";
import { withAuthLock } from "../src/auth/store.js";
import { deleteUser, getUser, writeUsersFileLocked } from "../src/auth/users.js";
import { roleHttpError } from "../src/server/api-roles.js";

// Only the write of the audit line is made to fail: everything else (files, lock, replay) is the real code on a real folder.
const flags = vi.hoisted(() => ({ failWrite: false, failReplay: false, failMark: false }));
// The save that marks an intent as committed can fail too (a full disk): the others still work.
vi.mock("../src/auth/role-audit.js", async (orig) => {
  const real = await orig<typeof import("../src/auth/role-audit.js")>();
  return {
    ...real,
    saveIntentsLocked: (list: Parameters<typeof real.saveIntentsLocked>[0]) => {
      if (flags.failMark && list.some((i) => i.committed)) throw new Error("the disk is full");
      real.saveIntentsLocked(list);
    },
  };
});
vi.mock("../src/auth/audit.js", async (orig) => {
  const real = await orig<typeof import("../src/auth/audit.js")>();
  return {
    ...real,
    prepareAuditBatchLocked: (by: string, events: Parameters<typeof real.prepareAuditBatchLocked>[1], time?: string) => {
      const log = real.prepareAuditBatchLocked(by, events, time);
      return {
        write: () => {
          if (flags.failReplay) throw new Error("the disk is full");
          log.write();
        },
        close: () => log.close(),
      };
    },
    prepareAuditLocked: (by: string, event: Parameters<typeof real.prepareAuditLocked>[1]) => {
      const log = real.prepareAuditLocked(by, event);
      return {
        write: () => {
          if (flags.failWrite) throw new Error("the disk is full");
          log.write();
        },
        close: () => log.close(),
      };
    },
  };
});

const ANN = "11111111-1111-4111-8111-111111111111";
const ADMIN = "99999999-9999-4999-8999-999999999999";

const lines = (): { action: string; target?: string; detail?: string; time: string }[] =>
  existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { action: string; target?: string; detail?: string; time: string }) : [];

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "role-audit-"));
  process.env.FACTORY_HOME = home;
  flags.failWrite = false;
  flags.failReplay = false;
  flags.failMark = false;
  const ann = { id: ANN, name: "Ann", email: "ann@example.com", role: "user" as const, status: "active" as const, created: "2026-01-01T00:00:00.000Z", lastSignIn: null };
  withAuthLock(() => writeUsersFileLocked({ version: 1, users: [ann] }));
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("an audit line that cannot be written", () => {
  it("keeps the change and its line, says so, and writes the line at the next start with the time of the change", () => {
    flags.failWrite = true;
    expect(() => createRole("reader", ["see-work"], { by: ADMIN })).toThrowError(AuditPendingError);
    expect(readRolesFile().roles.map((r) => r.name)).toEqual(["reader"]); // the change stands
    expect(lines()).toEqual([]);
    const [pending] = readIntents();
    expect(pending).toMatchObject({ action: "role-create", target: "reader" });
    flags.failWrite = false;
    replayRoleAudits();
    expect(lines()).toMatchObject([{ action: "role-create", target: "reader", detail: "see-work", time: pending!.time }]);
    expect(readIntents()).toEqual([]);
    replayRoleAudits();
    expect(lines()).toHaveLength(1); // nothing is written twice
  });

  it("is repaired by a retry that changes nothing", () => {
    flags.failWrite = true;
    expect(() => createRole("reader", ["see-work"], { by: ADMIN })).toThrowError(AuditPendingError);
    flags.failWrite = false;
    expect(updateRole("reader", ["see-work"], { by: ADMIN }).changed).toBe(false);
    expect(lines().map((l) => l.action)).toEqual(["role-create"]);
    expect(readIntents()).toEqual([]);
  });

  it("is written before the next change, so the lines keep their order", () => {
    flags.failWrite = true;
    expect(() => createRole("reader", ["see-work"], { by: ADMIN })).toThrowError(AuditPendingError);
    flags.failWrite = false;
    updateRole("reader", ["see-work", "approve"], { by: ADMIN });
    expect(lines().map((l) => l.action)).toEqual(["role-create", "role-change"]);
  });

  it("blocks the next change while an earlier line cannot be written, so no line is lost, also after a restart", () => {
    createRole("reader", ["see-work"], { by: ADMIN });
    flags.failWrite = true;
    expect(() => updateRole("reader", ["see-work", "approve"], { by: ADMIN })).toThrowError(AuditPendingError); // A: saved, line pending
    flags.failWrite = false;
    flags.failReplay = true; // the log still cannot take the pending line
    const blocked = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return e instanceof AuditPendingError && e.earlier;
      }
      return false;
    };
    // B would replace the state that proves A happened, so none of these may change anything
    expect(blocked(() => updateRole("reader", [], { by: ADMIN }))).toBe(true);
    expect(blocked(() => createRole("second", [], { by: ADMIN }))).toBe(true);
    expect(blocked(() => setGrants(ANN, [{ role: "reader", workspace: "default" }], { by: ADMIN }))).toBe(true);
    expect(blocked(() => deleteRole("reader", { by: ADMIN }))).toBe(true);
    expect(readRolesFile().roles.map((r) => `${r.name}:${r.permissions.join("+")}`)).toEqual(["reader:see-work+approve"]);
    expect(getUser(ANN)?.grants).toBeUndefined();
    expect(readIntents()).toHaveLength(1);
    // a restart: the log works again, A's line is written first, and then changes go on
    flags.failReplay = false;
    replayRoleAudits();
    expect(lines().map((l) => `${l.action} ${l.detail ?? ""}`.trim())).toEqual(["role-create see-work", "role-change see-work -> see-work, approve"]);
    updateRole("reader", [], { by: ADMIN });
    expect(lines().map((l) => l.action)).toEqual(["role-create", "role-change", "role-change"]);
  });

  it("still writes the line of a grant after the account was deleted, also after a restart", () => {
    createRole("reader", ["see-work"], { by: ADMIN });
    flags.failWrite = true;
    expect(() => setGrants(ANN, [{ role: "reader", workspace: "default" }], { by: ADMIN })).toThrowError(AuditPendingError);
    expect(readIntents()[0]).toMatchObject({ action: "grant-change", committed: true });
    flags.failWrite = false;
    deleteUser(ANN, {}); // the account (and with it the state that proves the change) is gone before the line is written
    expect(getUser(ANN)).toBeUndefined();
    replayRoleAudits();
    expect(lines().map((l) => `${l.action} ${l.target ?? ""}`.trim())).toEqual(["role-create reader", `grant-change ${ANN}`]);
    expect(readIntents()).toEqual([]);
  });

  it("writes the line before an account is deleted, when the mark and the line both failed", () => {
    createRole("reader", ["see-work"], { by: ADMIN });
    flags.failWrite = true;
    flags.failMark = true;
    expect(() => setGrants(ANN, [{ role: "reader", workspace: "default" }], { by: ADMIN })).toThrowError(AuditPendingError);
    expect(readIntents()[0]?.committed).toBeUndefined(); // not marked: only the state proves that it happened
    flags.failWrite = false;
    flags.failMark = false;
    deleteUser(ANN, {}); // the deletion writes the line that is owed while the account is still there
    expect(getUser(ANN)).toBeUndefined();
    expect(lines().map((l) => `${l.action} ${l.target ?? ""}`.trim())).toEqual(["role-create reader", `grant-change ${ANN}`]);
    expect(readIntents()).toEqual([]);
  });

  it("does not delete an account while a line is owed and cannot be written", () => {
    createRole("reader", ["see-work"], { by: ADMIN });
    flags.failWrite = true;
    expect(() => setGrants(ANN, [{ role: "reader", workspace: "default" }], { by: ADMIN })).toThrowError(AuditPendingError);
    flags.failWrite = false;
    flags.failReplay = true;
    expect(() => deleteUser(ANN, {})).toThrowError(/waits for its audit line/);
    expect(getUser(ANN)?.id).toBe(ANN);
    expect(readIntents()).toHaveLength(1);
  });

  it("covers a grant and a delete too", () => {
    createRole("reader", ["see-work"], { by: ADMIN });
    flags.failWrite = true;
    expect(() => setGrants(ANN, [{ role: "reader", workspace: "default" }], { by: ADMIN })).toThrowError(AuditPendingError);
    expect(getUser(ANN)?.grants).toEqual([{ role: "reader", workspace: "default" }]);
    flags.failWrite = false;
    setGrants(ANN, [], { by: ADMIN });
    expect(lines().map((l) => `${l.action} ${l.detail ?? ""}`.trim())).toEqual(["role-create see-work", "grant-change reader@workspace:default", "grant-change none"]);
    flags.failWrite = true;
    expect(() => deleteRole("reader", { by: ADMIN })).toThrowError(AuditPendingError);
    expect(readRolesFile().roles).toEqual([]);
    flags.failWrite = false;
    replayRoleAudits();
    expect(lines().at(-1)).toMatchObject({ action: "role-delete", target: "reader" });
  });

  it("keeps the line while the log cannot be used, and writes it when it can", () => {
    flags.failWrite = true;
    expect(() => createRole("reader", [], { by: ADMIN })).toThrowError(AuditPendingError);
    flags.failWrite = false;
    flags.failReplay = true;
    const messages: string[] = [];
    replayRoleAudits((m) => void messages.push(m));
    expect(readIntents()).toHaveLength(1);
    expect(messages).toEqual(["roles: 1 audit line(s) still pending"]);
    flags.failReplay = false;
    replayRoleAudits();
    expect(lines().map((l) => l.action)).toEqual(["role-create"]);
  });
});

describe("an intent whose change did not happen", () => {
  it("is dropped without a line", () => {
    const intent = {
      id: randomUUID(), by: ADMIN, time: "2026-01-01T00:00:00.000Z", action: "role-create" as const, target: "ghost", detail: "see-work",
      expect: { role: "ghost", permissions: ["see-work"] },
    };
    withAuthLock(() => saveIntentsLocked([intent]));
    replayRoleAudits();
    expect(lines()).toEqual([]);
    expect(readIntents()).toEqual([]);
  });
});

describe("an intent that cannot be saved", () => {
  it("stops the change before anything changes", () => {
    writeFileSync(intentsPath(), "{ not json");
    expect(() => createRole("reader", [], { by: ADMIN })).toThrow();
    expect(existsSync(join(home, "roles.json"))).toBe(false);
    expect(lines()).toEqual([]);
  });
  it("is not needed without an actor: no line, no intent", () => {
    createRole("reader", []);
    expect(existsSync(intentsPath())).toBe(false);
    expect(lines()).toEqual([]);
  });
});

describe("the answer of the API", () => {
  it("says that a change was made while its line is pending, and keeps the 4xx of a bad request", () => {
    const pending = roleHttpError(new AuditPendingError());
    expect(pending?.status).toBe(500);
    expect(pending?.message).toContain("the change was made");
    expect(roleHttpError(new RoleError("bad-name", "no"))?.status).toBe(400);
    expect(roleHttpError(new RoleError("in-use", "no"))?.status).toBe(409);
    expect(roleHttpError(new Error("other"))).toBeUndefined();
  });
});

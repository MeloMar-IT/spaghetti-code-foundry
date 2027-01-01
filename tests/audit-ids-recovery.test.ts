import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditPath, prepareAuditBatchLocked, prepareAuditLocked, purgeAudit } from "../src/auth/audit.js";
import { auditIdsPath } from "../src/auth/audit-ids.js";
import {
  AMBIGUOUS_LOG,
  AuditIdsAmbiguousError,
  auditCommand,
  auditIdsIntentPath,
  auditIdsKeeperLocked,
  intentEvidence,
  replayAuditIdsChange,
  setAuditIds,
  settleAuditIds,
  type AuditIdsIntent,
} from "../src/auth/audit-ids-cli.js";
import { authLockPath, withAuthLock } from "../src/auth/store.js";

// Recovery of a pending audit-ids change (#2187): what the switch proves, and how the log is looked at.
let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "audit-ids-recovery-"));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const T0 = "2026-09-30T12:00:00.000Z";
const T1 = "2026-10-01T12:00:00.000Z";
const T2 = "2026-10-02T12:00:00.000Z";
const by = randomUUID();
const signIn = { action: "sign-in", result: "ok", target: "a1" } as const;

const journal = (o: { was: boolean; on: boolean; eventId?: string; time?: string }) =>
  writeFileSync(auditIdsIntentPath(), JSON.stringify({ version: 1, by: "cli", time: T1, ...o }));
const sw = (on: boolean, changed = T1) => writeFileSync(auditIdsPath(), JSON.stringify({ version: 1, on, changed }));
const ownText = (o: { was: boolean; on: boolean; eventId?: string }, time = T1) =>
  JSON.stringify({ time, by: "cli", action: "settings-change", result: "ok", target: "audit-ids", detail: `${o.was ? "on" : "off"} -> ${o.on ? "on" : "off"}`, ...(o.eventId ? { id: o.eventId } : {}) }) + "\n";
const logLines = () => (existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter((l) => l !== "") : []).map((l) => JSON.parse(l) as { time: string; id?: string; detail?: string; action: string });
const settings = () => logLines().filter((l) => l.action === "settings-change");

/** What a version before #2168 does: switch and line, no journal, its own clock. */
function olderCliChange(on: boolean, time: string): void {
  withAuthLock(() => {
    const log = prepareAuditLocked("cli", { action: "settings-change", result: "ok", target: "audit-ids", detail: `${on ? "off" : "on"} -> ${on ? "on" : "off"}` }, time, on);
    try {
      sw(on, time);
      log.write();
    } finally {
      log.close();
    }
  });
}

/** An older line replayed after the owed one (a role-change replay writes with its intent's time). */
function replayedOlderLine(time: string, ids: boolean): void {
  withAuthLock(() => {
    const p = prepareAuditBatchLocked(by, [signIn], time, ids);
    try {
      p.write();
    } finally {
      p.close();
    }
  });
}

const intent = (on: boolean): AuditIdsIntent => ({ version: 1, by: "cli", time: T1, was: !on, on });

describe("waiting for the lock of another process (#2187)", () => {
  it("keeps the event loop running while the recovery waits for a lock another live process holds", async () => {
    const o = { was: false, on: true, eventId: randomUUID() };
    journal(o);
    sw(true);
    writeFileSync(auditPath(), ownText(o));
    // the lock as another live scf process leaves it: the auth.lock folder with its pid (the parent of this test run)
    const lock = authLockPath();
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(process.ppid));
    let ticks = 0;
    const timer = setInterval(() => {
      ticks++;
    }, 5);
    try {
      const said: string[] = [];
      const done = replayAuditIdsChange((m) => said.push(m));
      let finished = false;
      void done.then(() => {
        finished = true;
      });
      // wait for timers to run while the lock is still held (an event, not a fixed time)
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (ticks < 3) return;
          clearInterval(check);
          resolve();
        }, 5);
      });
      expect(finished).toBe(false);
      rmSync(lock, { recursive: true, force: true });
      await done;
      expect(said).toEqual([]);
      expect(settings()).toHaveLength(1); // only the owed line that was already there: nothing new is written
      expect(existsSync(auditIdsIntentPath())).toBe(false);
    } finally {
      clearInterval(timer);
      rmSync(lock, { recursive: true, force: true });
    }
  });
});

describe("intentEvidence", () => {
  it("only a missing file or an exact match proves something", () => {
    expect(intentEvidence(intent(true), undefined)).toBe("never");
    expect(intentEvidence(intent(true), { version: 1, on: true, changed: T1 })).toBe("shown");
    expect(intentEvidence(intent(true), { version: 1, on: true, changed: T0 })).toBe("ambiguous");
    expect(intentEvidence(intent(true), { version: 1, on: true, changed: T2 })).toBe("ambiguous");
    expect(intentEvidence(intent(true), { version: 1, on: false, changed: T2 })).toBe("ambiguous");
    expect(intentEvidence(intent(true), { version: 1, on: false, changed: T1 })).toBe("ambiguous");
  });
});

describe("a switch that cannot prove the journal", () => {
  it("keeps the journal and refuses a change when an older version turned the switch off later", async () => {
    const eventId = randomUUID();
    journal({ was: false, on: true, eventId });
    sw(true);
    olderCliChange(false, T2);
    expect(await settleAuditIds()).toBe("ambiguous");
    expect(existsSync(auditIdsIntentPath())).toBe(true);
    expect(logLines().some((l) => l.id === eventId)).toBe(false);

    const before = readFileSync(auditIdsPath(), "utf8");
    await expect(setAuditIds(true)).rejects.toBeInstanceOf(AuditIdsAmbiguousError);
    expect(readFileSync(auditIdsPath(), "utf8")).toBe(before);

    const out: string[] = [];
    await auditCommand({ positionals: ["ids", "status"], values: {} }, { out: (m: string) => out.push(m) });
    expect(out[1]).toContain("cannot be confirmed");
    expect(out[1]).toContain(T1);
    expect(out[1]).toContain(T2);
    expect(out[1]).toContain("audit-ids-intent.json");

    const said: string[] = [];
    await replayAuditIdsChange((m) => said.push(m));
    expect(said).toEqual([AMBIGUOUS_LOG]);

    purgeAudit(30, { now: Date.parse("2030-01-01T00:00:00.000Z"), keepLocked: () => auditIdsKeeperLocked() });
    expect(settings()).toHaveLength(1);

    rmSync(auditIdsIntentPath());
    expect(await setAuditIds(true)).toBe("changed");
  });

  it("keeps the journal when the switch write failed and an older version made the same change later", async () => {
    journal({ was: false, on: true, eventId: randomUUID() });
    olderCliChange(true, T2);
    expect(await settleAuditIds()).toBe("ambiguous");
    expect(existsSync(auditIdsIntentPath())).toBe(true);
  });

  it("keeps the journal when an older version overwrote the switch with an earlier time", async () => {
    const eventId = randomUUID();
    journal({ was: false, on: true, eventId });
    sw(true);
    olderCliChange(false, T0);
    expect(await settleAuditIds()).toBe("ambiguous");
    expect(existsSync(auditIdsIntentPath())).toBe(true);
    expect(logLines().some((l) => l.id === eventId)).toBe(false);
  });

  it("keeps the journal when the switch still holds an earlier state, and drops it when there is no switch file", async () => {
    journal({ was: false, on: true, eventId: randomUUID() });
    sw(false, T0);
    expect(await settleAuditIds()).toBe("ambiguous");
    await expect(setAuditIds(true)).rejects.toThrow("cannot be confirmed");
    rmSync(auditIdsPath());
    expect(await settleAuditIds()).toBe("dropped");
    expect(existsSync(auditIdsIntentPath())).toBe(false);
    expect(existsSync(auditPath())).toBe(false);
  });
});

describe("an older replayed line after the owed line", () => {
  it("finds the owed line with ids on, and writes nothing", async () => {
    const o = { was: false, on: true, eventId: randomUUID() };
    journal(o);
    sw(true);
    writeFileSync(auditPath(), ownText(o));
    replayedOlderLine(T0, true);
    expect(await settleAuditIds()).toBe("found");
    expect(settings()).toHaveLength(1);
    expect(existsSync(auditIdsIntentPath())).toBe(false);
  });

  it("finds the owed line with ids off, and writes nothing", async () => {
    const o = { was: true, on: false };
    journal(o);
    sw(false);
    writeFileSync(auditPath(), ownText(o));
    replayedOlderLine(T0, false);
    expect(await settleAuditIds()).toBe("found");
    expect(settings().filter((l) => l.detail === "on -> off")).toHaveLength(1);
  });

  it("writes the line once when only the older line is there", async () => {
    journal({ was: false, on: true, eventId: randomUUID() });
    sw(true);
    replayedOlderLine(T0, true);
    expect(await settleAuditIds()).toBe("written");
    expect(settings()).toHaveLength(1);
    expect(await settleAuditIds()).toBe("none");
  });
});

describe("the look at the log", () => {
  const setup = () => {
    const o = { was: false, on: true, eventId: randomUUID() };
    journal(o);
    sw(true);
    return o;
  };
  const filler = JSON.stringify({ time: T2, by: "cli", action: "sign-in", result: "ok", target: "x" }) + "\n";

  it("stops when it finds the line, although the log is larger than the byte limit", async () => {
    const o = setup();
    writeFileSync(auditPath(), ownText(o) + filler.repeat(400));
    expect(await settleAuditIds({ maxBytes: 1024, chunk: 256 })).toBe("found");
    expect(settings()).toHaveLength(1);
  });

  it("keeps the journal at the byte limit, and at a deadline that has fired", async () => {
    setup();
    writeFileSync(auditPath(), filler.repeat(400));
    expect(await settleAuditIds({ maxBytes: 1024, chunk: 256 })).toBe("unchecked");
    expect(existsSync(auditIdsIntentPath())).toBe(true);
    expect(settings()).toHaveLength(0);
    const before = readFileSync(auditIdsPath(), "utf8");
    await expect(setAuditIds(false, new Date(), { maxBytes: 1024, chunk: 256 })).rejects.toThrow("could not be checked");
    expect(readFileSync(auditIdsPath(), "utf8")).toBe(before);
    expect(await settleAuditIds({ signal: AbortSignal.abort() })).toBe("unchecked");
    expect(existsSync(auditIdsIntentPath())).toBe(true);
    expect(await settleAuditIds()).toBe("written");
  });

  it("finds a line appended between the look and the lock through the tail", async () => {
    const o = setup();
    writeFileSync(auditPath(), filler);
    expect(await settleAuditIds({ beforeLock: () => appendFileSync(auditPath(), ownText(o)) })).toBe("found");
    expect(settings()).toHaveLength(1);
  });

  it("looks again when the log was replaced between the look and the lock", async () => {
    const o = setup();
    writeFileSync(auditPath(), filler);
    let calls = 0;
    const r = await settleAuditIds({
      beforeLock: () => {
        calls++;
        if (calls > 1) return;
        const fresh = `${home}-fresh-log`; // beside the data folder, so the catalogue check sees nothing
        writeFileSync(fresh, ownText(o));
        renameSync(fresh, auditPath());
      },
    });
    expect(r).toBe("found");
    expect(calls).toBe(2);
    expect(settings()).toHaveLength(1);
  });

  it("does not settle from a stale look when the journal was replaced, in any of 3 attempts", async () => {
    setup();
    let calls = 0;
    let written = "";
    const r = await settleAuditIds({
      beforeLock: () => {
        calls++;
        const time = new Date(Date.parse(T2) + calls * 1000).toISOString();
        journal({ was: false, on: true, eventId: randomUUID(), time });
        written = readFileSync(auditIdsIntentPath(), "utf8");
        sw(true, time);
      },
    });
    expect(r).toBe("unchecked");
    expect(calls).toBe(3);
    expect(readFileSync(auditIdsIntentPath(), "utf8")).toBe(written);
    expect(existsSync(auditPath())).toBe(false);
  });
});

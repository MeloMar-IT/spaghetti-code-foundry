import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { auditPath, prepareAuditBatchLocked, purgeAudit, scanAudit, writeAudit, type AuditRecord } from "../src/auth/audit.js";
import { auditIdsOn, auditIdsPath, auditIdsProblem } from "../src/auth/audit-ids.js";
import { AUDIT_IDS_USAGE, CONFIRM_OPTION, auditCommand, auditIdsIntentPath, auditIdsKeeperLocked, replayAuditIdsChange, setAuditIds, settleAuditIds } from "../src/auth/audit-ids-cli.js";
import { replayAuditsLocked } from "../src/auth/roles.js";
import { saveIntentsLocked, type Intent } from "../src/auth/role-audit.js";
import { StoreError, withAuthLock } from "../src/auth/store.js";
import { madeByTest } from "./setup-data-catalogue.js";
import { OldAuditEntrySchema } from "./fixtures/audit-schema-before-2132.js";

// Audit line ids (#2132): read always, written only while audit-ids.json is on.
let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "audit-ids-"));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const by = randomUUID();
const lines = () => readFileSync(auditPath(), "utf8").split("\n").filter((l) => l !== "");
const all = async () => {
  const out: AuditRecord[] = [];
  for await (const r of scanAudit()) out.push(r);
  return out;
};
const signIn = { action: "sign-in", result: "ok", target: "a1" } as const;
const TIME = "2026-10-01T12:00:00.000Z";

describe("audit line ids", () => {
  it("writes no id while the switch is off, in today's key order", () => {
    writeAudit(by, signIn);
    const line = JSON.parse(lines()[0]!) as Record<string, unknown>;
    expect(Object.keys(line)).toEqual(["time", "by", "action", "result", "target"]);
  });

  it("writes a UUID id on each line while it is on, and the reader returns it", async () => {
    await setAuditIds(true);
    writeAudit(by, signIn);
    writeAudit(by, { action: "create", userId: randomUUID() });
    const [, ...written] = lines();
    for (const l of written) expect(z.uuid().safeParse((JSON.parse(l) as { id?: string }).id).success).toBe(true);
    const records = await all();
    expect(records.map((r) => r.id)).toEqual([expect.any(String), expect.any(String), expect.any(String)]);
    expect(records[1]!.id).toBe((JSON.parse(written[0]!) as { id: string }).id);
    expect(Object.keys(JSON.parse(written[0]!) as object).at(-1)).toBe("id");
  });

  it("gives two byte-identical events two different ids", async () => {
    await setAuditIds(true);
    withAuthLock(() => {
      const p = prepareAuditBatchLocked(by, [signIn, signIn], TIME);
      try {
        p.write();
      } finally {
        p.close();
      }
    });
    const [a, b] = lines().slice(1).map((l) => JSON.parse(l) as { id: string });
    expect(a!.id).not.toBe(b!.id);
    const { id: _a, ...restA } = a!;
    const { id: _b, ...restB } = b!;
    expect(restA).toEqual(restB);
  });

  it("reads old and new lines together, skips a bad id, and the clean-up removes lines with an id", async () => {
    const base = { time: TIME, by, result: "ok", target: "t" };
    const id = randomUUID();
    const text = [
      JSON.stringify({ ...base, action: "run-start" }),
      JSON.stringify({ ...base, action: "run-start", id }),
      JSON.stringify({ time: TIME, by, action: "create", userId: randomUUID(), id: randomUUID() }),
      JSON.stringify({ ...base, action: "run-start", id: "not-a-uuid" }),
      JSON.stringify({ ...base, action: "run-start", id: 123 }),
    ];
    writeFileSync(auditPath(), `${text.join("\n")}\n`);
    const records = await all();
    expect(records).toHaveLength(3);
    expect(records.map((r) => r.id === undefined)).toEqual([true, false, false]);
    expect(records[1]!.id).toBe(id);
    expect(purgeAudit(1, { now: Date.parse("2030-01-01T00:00:00.000Z") })).toBe(3);
    expect(lines()).toEqual([text[3], text[4]]);
  });

  it("treats a damaged switch file as off, writes without an id and refuses to turn on, leaving the file", async () => {
    writeFileSync(auditIdsPath(), "{");
    expect(auditIdsOn()).toBe(false);
    writeAudit(by, signIn);
    expect(lines()).toHaveLength(1);
    expect((JSON.parse(lines()[0]!) as { id?: string }).id).toBeUndefined();
    let caught: unknown;
    try {
      await setAuditIds(true);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(StoreError);
    expect(readFileSync(auditIdsPath(), "utf8")).toBe("{");
  });

  it("audits each change of the switch once, and nothing when the state is the same", async () => {
    expect(await setAuditIds(true)).toBe("changed");
    expect(await setAuditIds(true)).toBe("unchanged");
    writeAudit(by, signIn);
    expect(await setAuditIds(false)).toBe("changed");
    expect(await setAuditIds(false)).toBe("unchanged");
    writeAudit(by, signIn);
    const l = lines().map((x) => JSON.parse(x) as { action: string; target: string; detail?: string; id?: string });
    expect(l.map((x) => x.detail)).toEqual(["off -> on", undefined, "on -> off", undefined]);
    expect(l.map((x) => x.action)).toEqual(["settings-change", "sign-in", "settings-change", "sign-in"]);
    expect(l[0]!.target).toBe("audit-ids");
    expect(l.map((x) => x.id !== undefined)).toEqual([true, true, false, false]);
    expect(auditIdsOn()).toBe(false);
  });

  it("keeps the switch file absent until a change is made", async () => {
    expect(existsSync(auditIdsPath())).toBe(false);
    expect(await setAuditIds(false)).toBe("unchanged");
    expect(existsSync(auditIdsPath())).toBe(false);
  });

  it("auditCommand shows the state, changes it, and refuses a bad command line", async () => {
    const out: string[] = [];
    const io = { out: (s: string) => void out.push(s) };
    expect(await auditCommand({ positionals: ["ids", "status"], values: {} }, io)).toBe(0);
    expect(out.at(-1)).toBe("audit ids: off");
    expect(await auditCommand({ positionals: ["ids", "on"], values: { [CONFIRM_OPTION]: true } }, io)).toBe(0);
    await auditCommand({ positionals: ["ids", "status"], values: {} }, io);
    expect(out.at(-1)).toMatch(/^audit ids: on \(since \d{4}-/);
    out.length = 0;
    await auditCommand({ positionals: ["ids", "on"], values: {} }, io);
    expect(out).toEqual(["audit ids are already on; nothing was changed"]);
    for (const positionals of [["ids", "maybe"], ["x"], ["ids", "on", "extra"], []]) {
      await expect(auditCommand({ positionals, values: {} }, io)).rejects.toThrow(AUDIT_IDS_USAGE);
    }
    await expect(auditCommand({ positionals: ["ids", "on"], values: { force: true } }, io)).rejects.toThrow(AUDIT_IDS_USAGE);
    await expect(auditCommand({ positionals: ["ids", "off"], values: { [CONFIRM_OPTION]: true } }, io)).rejects.toThrow(AUDIT_IDS_USAGE);
  });

  it("turning ids on needs the reader confirmation: without it nothing is written", async () => {
    const io = { out: () => undefined };
    await expect(auditCommand({ positionals: ["ids", "on"], values: {} }, io)).rejects.toThrow("A version before this one skips lines with an id");
    expect(existsSync(auditIdsPath())).toBe(false);
    expect(auditIdsOn()).toBe(false);
  });

  it("an older reader reads the lines written while ids are off, and skips each line written with an id", async () => {
    writeAudit(by, signIn);
    for (const l of lines()) expect(OldAuditEntrySchema.safeParse(JSON.parse(l)).success).toBe(true);
    await setAuditIds(true); // the settings line of the change carries an id
    writeAudit(by, signIn);
    const withId = lines().slice(1);
    expect(withId).toHaveLength(2);
    for (const l of withId) expect(OldAuditEntrySchema.safeParse(JSON.parse(l)).success).toBe(false);
  });

  it("a replayed role-change line keeps the id of its intent, so two writes of it share one id", async () => {
    await setAuditIds(true);
    const eventId = randomUUID();
    const intent: Intent = {
      id: randomUUID(),
      by,
      time: TIME,
      action: "role-change",
      target: "viewer",
      expect: { role: "viewer", permissions: null },
      committed: true,
      eventId,
    };
    // a restart after the line was written and before the intent was removed: the same intent is replayed again
    for (let round = 0; round < 2; round++) {
      withAuthLock(() => saveIntentsLocked([intent]));
      withAuthLock(() => replayAuditsLocked());
    }
    const written = lines().map((l) => JSON.parse(l) as { id?: string; target?: string });
    const replayed = written.filter((l) => l.target === "viewer");
    expect(replayed).toHaveLength(2);
    expect(replayed.map((l) => l.id)).toEqual([eventId, eventId]);
  });
});

describe("a journaled change of the switch (#2168)", () => {
  const T1 = "2026-10-01T12:00:00.000Z";
  const T2 = "2026-10-02T12:00:00.000Z";
  const settings = () => (existsSync(auditPath()) ? lines() : []).map((l) => JSON.parse(l) as { time: string; id?: string; detail?: string; action: string }).filter((l) => l.action === "settings-change");
  const journal = (o: { was: boolean; on: boolean; eventId?: string }) =>
    writeFileSync(auditIdsIntentPath(), JSON.stringify({ version: 1, by: "cli", time: T1, ...o }));
  const sw = (on: boolean) => writeFileSync(auditIdsPath(), JSON.stringify({ version: 1, on, changed: T1 }));
  const failingLog = () => ({ write: () => { throw new StoreError("cannot-write", "x", "y"); }, close: () => undefined });

  it("drops a journal whose switch change never happened, then writes one line for the next change", async () => {
    journal({ was: false, on: true, eventId: randomUUID() });
    expect(await setAuditIds(true, new Date(T2))).toBe("changed");
    expect(settings()).toHaveLength(1);
    expect(settings()[0]!.time).toBe(T2);
    expect(existsSync(auditIdsIntentPath())).toBe(false);
  });

  it("writes the owed line once after a crash between the switch and the line", async () => {
    const eventId = randomUUID();
    journal({ was: false, on: true, eventId });
    sw(true);
    expect(await setAuditIds(true)).toBe("unchanged");
    expect(settings()).toEqual([expect.objectContaining({ time: T1, id: eventId, detail: "off -> on" })]);
    expect(existsSync(auditIdsIntentPath())).toBe(false);
    expect(await setAuditIds(true)).toBe("unchanged");
    expect(settings()).toHaveLength(1);
  });

  it("writes nothing when the line is already in the log, and removes the journal", async () => {
    const eventId = randomUUID();
    journal({ was: false, on: true, eventId });
    sw(true);
    writeFileSync(auditPath(), JSON.stringify({ time: T1, by: "cli", action: "settings-change", result: "ok", target: "audit-ids", detail: "off -> on", id: eventId }) + "\n");
    expect(await settleAuditIds()).toBe("found");
    expect(settings()).toHaveLength(1);
    expect(existsSync(auditIdsIntentPath())).toBe(false);
  });

  it("does not take an earlier line of another change with the same time for the owed one", async () => {
    const eventId = randomUUID();
    journal({ was: false, on: true, eventId });
    sw(true);
    writeFileSync(auditPath(), JSON.stringify({ time: T1, by: "cli", action: "settings-change", result: "ok", target: "audit-ids", detail: "off -> on", id: randomUUID() }) + "\n");
    expect(await settleAuditIds()).toBe("written");
    expect(settings().map((l) => l.id)).toContain(eventId);
  });

  it("replays a change to off without an id", async () => {
    journal({ was: true, on: false });
    sw(false);
    expect(await settleAuditIds()).toBe("written");
    expect(settings()).toEqual([expect.objectContaining({ time: T1, detail: "on -> off" })]);
    expect(settings()[0]).not.toHaveProperty("id");
  });

  it("keeps the journal when the line cannot be written, and the retry writes it once", async () => {
    await expect(setAuditIds(true, new Date(T1), { prepareAudit: failingLog })).rejects.toThrow("the audit line could not be written now");
    expect(auditIdsOn()).toBe(true);
    expect(existsSync(auditIdsIntentPath())).toBe(true);
    expect(settings()).toHaveLength(0);
    expect(await setAuditIds(true)).toBe("unchanged");
    expect(settings()).toHaveLength(1);
    expect(existsSync(auditIdsIntentPath())).toBe(false);
  });

  it("writes no line when the switch cannot be saved, and the retry writes one", async () => {
    mkdirSync(`${auditIdsPath()}.tmp`);
    writeFileSync(join(`${auditIdsPath()}.tmp`, "x"), "x");
    await expect(setAuditIds(true)).rejects.toThrow("audit ids were not changed");
    expect(auditIdsOn()).toBe(false);
    expect(settings()).toHaveLength(0);
    expect(existsSync(auditIdsIntentPath())).toBe(false);
    rmSync(`${auditIdsPath()}.tmp`, { recursive: true });
    expect(await setAuditIds(true)).toBe("changed");
    expect(settings()).toHaveLength(1);
  });

  it("stops on a damaged journal and changes nothing", async () => {
    writeFileSync(auditIdsIntentPath(), "{");
    await expect(setAuditIds(true)).rejects.toThrow(StoreError);
    expect(existsSync(auditIdsPath())).toBe(false);
    expect(existsSync(auditPath())).toBe(false);
  });

  it("replayAuditIdsChange never throws and logs one fixed line", async () => {
    const said: string[] = [];
    await replayAuditIdsChange((m) => said.push(m));
    expect(said).toEqual([]);
    writeFileSync(auditIdsIntentPath(), "{");
    await replayAuditIdsChange((m) => said.push(m));
    expect(said).toEqual(["audit ids: the pending change cannot be settled"]);
    journal({ was: false, on: true, eventId: randomUUID() });
    sw(true);
    await replayAuditIdsChange((m) => said.push(m));
    expect(said).toHaveLength(1);
    expect(settings()).toHaveLength(1);
  });

  it("stops the recovery read at its limit, keeps the journal, and settles on the retry", async () => {
    const eventId = randomUUID();
    journal({ was: false, on: true, eventId });
    sw(true);
    // lines without the owed one, more than the byte limit: the whole log is not read, so nothing is guessed
    const newer = JSON.stringify({ time: T2, by: "cli", action: "sign-in", result: "ok", target: "x" }) + "\n";
    writeFileSync(auditPath(), newer.repeat(20));
    expect(await settleAuditIds({ maxBytes: 64, chunk: 256 })).toBe("unchecked");
    expect(existsSync(auditIdsIntentPath())).toBe(true);
    expect(settings()).toHaveLength(0);
    expect(await settleAuditIds()).toBe("written");
    expect(settings().map((l) => l.id)).toEqual([eventId]);
  });

  it("keeps the line of a pending change through the clean-up, and removes it once the journal is gone", () => {
    const eventId = randomUUID();
    journal({ was: false, on: true, eventId });
    sw(true);
    writeFileSync(auditPath(), JSON.stringify({ time: T1, by: "cli", action: "settings-change", result: "ok", target: "audit-ids", detail: "off -> on", id: eventId }) + "\n");
    const now = Date.parse("2027-06-01T00:00:00Z");
    purgeAudit(30, { now, keepLocked: () => auditIdsKeeperLocked() });
    expect(settings()).toHaveLength(1);
    rmSync(auditIdsIntentPath());
    purgeAudit(30, { now, keepLocked: () => auditIdsKeeperLocked() });
    expect(existsSync(auditPath()) ? settings() : []).toHaveLength(0);
  });

  it("status says that a change waits for its line", async () => {
    journal({ was: false, on: true });
    sw(true);
    const out: string[] = [];
    await auditCommand({ positionals: ["ids", "status"], values: {} }, { out: (m: string) => out.push(m) });
    expect(out[1]).toContain("a change to on waits for its audit line");
    expect(existsSync(auditIdsIntentPath())).toBe(true);
  });
});

describe("auditIdsProblem (#2168)", () => {
  it("names a damaged or unreadable file with a stable since, and clears after a good read", () => {
    expect(auditIdsProblem()).toBeUndefined();
    writeFileSync(auditIdsPath(), "{");
    const first = auditIdsProblem();
    expect(first?.kind).toBe("not-json");
    expect(auditIdsOn()).toBe(false);
    expect(auditIdsProblem()?.since).toBe(first?.since);
    rmSync(auditIdsPath());
    expect(auditIdsProblem()).toBeUndefined();
    // a directory where the switch belongs: the Foundry never makes one, so the data catalogue check is told
    madeByTest("audit-ids.json");
    mkdirSync(auditIdsPath());
    expect(auditIdsProblem()?.kind).toBe("unreadable");
    rmSync(auditIdsPath(), { recursive: true });
    writeFileSync(auditIdsPath(), JSON.stringify({ version: 1, on: true, changed: "2026-10-01T12:00:00.000Z" }));
    expect(auditIdsProblem()).toBeUndefined();
    expect(auditIdsOn()).toBe(true);
  });
});

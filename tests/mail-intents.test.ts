import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StoreError, withAuthLock } from "../src/auth/store.js";
import {
  beginMailIntentLocked,
  endMailIntentLocked,
  intentRef,
  MAIL_INTENT_STALE_MS,
  mailIntentsPath,
  resolveMailIntents,
  resolveMailIntentsLocked,
  UNKNOWN_OUTCOME,
} from "../src/mail/intents.js";

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "mail-intents-"));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const stored = () => (JSON.parse(readFileSync(mailIntentsPath(), "utf8")) as { intents: { id: string; pid: number }[] }).intents;
const audit = () => {
  const p = join(home, "audit.jsonl");
  return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { action: string; result: string; by: string; target: string; detail: string }) : [];
};
const NEVER = () => false;
const ALWAYS = () => true;
/** Adds an intent of another process (or this one) directly. */
const plant = (id: string, pid: number, time = new Date().toISOString(), action = "mail-test") => {
  const old = existsSync(mailIntentsPath()) ? stored() : [];
  writeFileSync(mailIntentsPath(), JSON.stringify({ version: 1, intents: [...old, { id, action, by: "cli", pid, time }] }));
};
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const C = "cccccccc-3333-4333-8333-333333333333";
const line = (detail: string) => JSON.stringify({ time: new Date().toISOString(), by: "cli", action: "mail-test", result: "ok", target: "smtp", detail }) + "\n";

describe("mail intents", () => {
  it("begin then end leaves none", () => {
    withAuthLock(() => {
      const id = beginMailIntentLocked("mail-test", "cli");
      expect(stored().map((i) => i.id)).toEqual([id]);
      endMailIntentLocked(id);
    });
    expect(stored()).toEqual([]);
  });

  it("turns an intent of a stopped process into one failed line and drops it", () => {
    plant(A, 4242, undefined, "mail-password-set");
    expect(withAuthLock(() => resolveMailIntentsLocked(Date.now(), NEVER))).toBe(1);
    expect(stored()).toEqual([]);
    expect(audit()).toEqual([
      { time: expect.any(String), by: "cli", action: "mail-password-set", result: "failed", target: "smtp", detail: `${UNKNOWN_OUTCOME["mail-password-set"]} ${intentRef(A)}` },
    ]);
  });

  it("keeps a live foreign intent under one hour, expires an old one, and never expires its own by age", () => {
    const now = Date.now();
    const old = new Date(now - MAIL_INTENT_STALE_MS - 1000).toISOString();
    plant(A, 4242, new Date(now - 1000).toISOString());
    plant(B, 4243, old);
    plant(C, process.pid, old);
    expect(withAuthLock(() => resolveMailIntentsLocked(now, ALWAYS))).toBe(1);
    expect(stored().map((i) => i.id)).toEqual([A, C]);
    expect(audit()).toHaveLength(1);
  });

  it("drops an intent whose reference is already in the audit log, without a second line", () => {
    plant(A, 4242);
    writeFileSync(join(home, "audit.jsonl"), line(intentRef(A)));
    withAuthLock(() => resolveMailIntentsLocked(Date.now(), NEVER));
    expect(stored()).toEqual([]);
    expect(audit()).toHaveLength(1);
  });

  it("is repeatable", () => {
    plant(A, 4242);
    plant(B, 4243);
    withAuthLock(() => resolveMailIntentsLocked(Date.now(), NEVER));
    withAuthLock(() => resolveMailIntentsLocked(Date.now(), NEVER));
    expect(audit()).toHaveLength(2);
    expect(stored()).toEqual([]);
  });

  it("keeps the rest and does not repeat the first when the audit log fails on the second", () => {
    plant(A, 4242);
    plant(B, 4243);
    plant(C, 4244);
    // the audit log turns into a folder once the first intent is handled
    let calls = 0;
    const alive = (): boolean => {
      calls++;
      if (calls === 2) {
        rmSync(join(home, "audit.jsonl"), { force: true });
        mkdirSync(join(home, "audit.jsonl"));
      }
      return false;
    };
    expect(() => withAuthLock(() => resolveMailIntentsLocked(Date.now(), alive))).toThrow();
    expect(stored().map((i) => i.id)).toEqual([B, C]);
    rmSync(join(home, "audit.jsonl"), { recursive: true });
    writeFileSync(join(home, "audit.jsonl"), line(`x ${intentRef(A)}`));
    withAuthLock(() => resolveMailIntentsLocked(Date.now(), NEVER));
    expect(stored()).toEqual([]);
    expect(audit().filter((l) => l.detail.includes(intentRef(A)))).toHaveLength(1);
  });

  it("keeps the intent when the audit log cannot be written", () => {
    plant(A, 4242);
    mkdirSync(join(home, "audit.jsonl"));
    expect(() => withAuthLock(() => resolveMailIntentsLocked(Date.now(), NEVER))).toThrow();
    expect(stored().map((i) => i.id)).toEqual([A]);
  });

  it("refuses to begin on a broken file and leaves it as it is", () => {
    writeFileSync(mailIntentsPath(), "{ not json");
    expect(() => withAuthLock(() => beginMailIntentLocked("mail-test", "cli"))).toThrow(StoreError);
    expect(readFileSync(mailIntentsPath(), "utf8")).toBe("{ not json");
  });

  it("resolveMailIntents never throws and logs fixed words", () => {
    writeFileSync(mailIntentsPath(), "{ not json");
    const logs: string[] = [];
    expect(() => resolveMailIntents((m) => logs.push(m))).not.toThrow();
    expect(logs).toEqual(["mail: unfinished actions could not be resolved"]);
  });

  it("chain: an interruption after the intent, and one after the outcome line, each end with one line and no repeat", () => {
    // interrupted after the intent: no outcome line, the process is gone
    const gone = 2 ** 22 - 1; // a pid no process has
    plant(A, gone);
    // interrupted after the outcome line but before the removal
    plant(B, gone);
    writeFileSync(join(home, "audit.jsonl"), line(intentRef(B)));
    resolveMailIntents(); // the restart, with the real liveness check
    resolveMailIntents(); // and a second one
    expect(stored()).toEqual([]);
    const lines = audit();
    expect(lines.filter((l) => l.detail.includes(intentRef(A)))).toHaveLength(1);
    expect(lines.filter((l) => l.detail.includes(intentRef(B)))).toHaveLength(1);
  });
});

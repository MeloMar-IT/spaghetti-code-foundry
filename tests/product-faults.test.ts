import { createHmac, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StoreError } from "../src/auth/store.js";
import { ConfigSchema } from "../src/config.js";
import { addCredential } from "../src/credentials/store.js";
import {
  AlertInputError, FaultsFullError, MAX_FAULT_TEXT, faultDue, faultFingerprint, faultSummary, faultsToInvestigate, firstFrame, mergeAlert, parseAlert, signatureOk,
  type FaultAlert, type FaultInvestigation, type ProductFault,
} from "../src/product-faults/model.js";
import { RedactionUnavailableError, investigationsFile, keepDamaged, readProductFaults, recentLoss, recordAlert, saveFaultInvestigation } from "../src/product-faults/store.js";
import { listProductFaults } from "../src/product-faults/story-files.js";
import { SecretCache, WindowLimiter, readRawBody, recordUnder, type LockFn } from "../src/server/api-product-faults.js";
import { HttpError } from "../src/server/http.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

// The product alert webhook (#1799): the pure model, the file store, the limiter, the secret cache and the body reader.

const KEY = "placeholder-key-not-a-real-value";
const sign = (key: string, body: string) => "sha256=" + createHmac("sha256", key).update(body).digest("hex");
const same = (s: string) => (s === "" ? "" : s);
const alert = (over: Partial<FaultAlert> = {}): FaultAlert => ({ repo: "acme/shop", title: "TypeError: x", frame: "at f (app.js:1:2)", text: "boom", ...over });
const AT = new Date("2026-01-01T00:00:00.000Z");
const LATER = new Date("2026-01-02T00:00:00.000Z");

describe("signatureOk", () => {
  const body = Buffer.from('{"title":"x"}');
  const good = sign(KEY, body.toString());
  it("accepts the right HMAC, with upper-case hex digits too", () => {
    expect(signatureOk(KEY, body, good)).toBe(true);
    expect(signatureOk(KEY, body, "sha256=" + good.slice(7).toUpperCase())).toBe(true);
  });
  it("refuses a wrong key, a changed body and every bad header, and never throws", () => {
    expect(signatureOk("other-key", body, good)).toBe(false);
    expect(signatureOk(KEY, Buffer.from('{"title":"y"}'), good)).toBe(false);
    for (const h of [undefined, 5, ["a"], "", "sha1=" + good.slice(7), "SHA256=" + good.slice(7), good.slice(0, -1), good + "0", "sha256=" + "zz".repeat(32), good.slice(7)]) {
      expect(signatureOk(KEY, body, h)).toBe(false);
    }
  });
});

describe("firstFrame", () => {
  it("finds the first frame line of a JS stack and of a Python traceback", () => {
    expect(firstFrame("TypeError: x\n  at f (app.js:1:2)\n  at g (app.js:3:4)", undefined)).toBe("at f (app.js:1:2)");
    expect(firstFrame(undefined, 'Traceback:\n  File "a.py", line 3, in f\n  boom')).toBe('File "a.py", line 3, in f');
  });
  it("falls back to the first line of a given stack, and to empty without one", () => {
    expect(firstFrame("\n  something odd\nmore", undefined)).toBe("something odd");
    expect(firstFrame(undefined, "no frames here")).toBe("");
    expect(firstFrame(undefined, undefined)).toBe("");
  });
});

describe("faultFingerprint", () => {
  it("is 64 hex digits, deterministic, and changes with repository, title or frame", () => {
    const a = faultFingerprint("acme/shop", "T", "at f");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(faultFingerprint("acme/shop", "T", "at f")).toBe(a);
    expect(faultFingerprint("acme/other", "T", "at f")).not.toBe(a);
    expect(faultFingerprint("acme/shop", "U", "at f")).not.toBe(a);
    expect(faultFingerprint("acme/shop", "T", "at g")).not.toBe(a);
  });
  it("ignores spaces around the title", () => {
    expect(faultFingerprint("a/b", "  T ", "f")).toBe(faultFingerprint("a/b", "T", "f"));
  });
});

describe("parseAlert", () => {
  it("reads title, text and stack and ignores other fields", () => {
    const a = parseAlert("Acme/Shop", { title: " T ", text: "t", stack: "at f (x:1:1)", other: { deep: 1 } });
    expect(a).toEqual({ repo: "acme/shop", title: "T", frame: "at f (x:1:1)", text: "t\nat f (x:1:1)" });
  });
  it("refuses what is not an alert, with a sentence that does not repeat the input", () => {
    const bad: unknown[] = [null, [], "x", 5, {}, { title: "" }, { title: "   " }, { title: "x".repeat(501) }, { title: 3 }, { title: "T", text: 5 }, { title: "T", stack: {} }];
    for (const b of bad) {
      expect(() => parseAlert("a/b", b)).toThrow(AlertInputError);
    }
    try {
      parseAlert("a/b", { title: "T", text: "LEAK-MARKER".length });
    } catch (e) {
      expect((e as Error).message).not.toContain("LEAK-MARKER");
    }
  });
});

describe("mergeAlert", () => {
  it("makes a new open fault with count 1", () => {
    const r = mergeAlert([], alert(), AT, same);
    expect(r.created).toBe(true);
    expect(r.fault).toMatchObject({ count: 1, firstSeen: AT.toISOString(), lastSeen: AT.toISOString(), state: "open", repo: "acme/shop", text: "boom" });
    expect(r.fault.id).toBe(faultFingerprint("acme/shop", "TypeError: x", "at f (app.js:1:2)"));
  });
  it("counts the same key again, keeps firstSeen, takes the newest text, and does not change its input", () => {
    const first = mergeAlert([], alert(), AT, same).faults;
    const copy = JSON.stringify(first);
    const r = mergeAlert(first, alert({ text: "newer" }), LATER, same);
    expect(JSON.stringify(first)).toBe(copy);
    expect(r.created).toBe(false);
    expect(r.faults).toHaveLength(1);
    expect(r.fault).toMatchObject({ count: 2, firstSeen: AT.toISOString(), lastSeen: LATER.toISOString(), text: "newer", id: first[0]!.id });
  });
  it("makes a second record for another frame", () => {
    const first = mergeAlert([], alert(), AT, same).faults;
    expect(mergeAlert(first, alert({ frame: "at g (app.js:9:9)" }), LATER, same).faults).toHaveLength(2);
  });
  it("refuses a new fault at the limit, drops nothing, and still counts a known fault", () => {
    let faults: ProductFault[] = [];
    for (let i = 0; i < 3; i++) faults = mergeAlert(faults, alert({ title: `T${i}` }), new Date(AT.getTime() + i * 1000), same, 3).faults;
    expect(() => mergeAlert(faults, alert({ title: "T3" }), LATER, same, 3)).toThrow(FaultsFullError);
    expect(faults.map((f) => f.title).sort((a, b) => a.localeCompare(b))).toEqual(["T0", "T1", "T2"]);
    const again = mergeAlert(faults, alert({ title: "T0" }), LATER, same, 3);
    expect(again.fault.count).toBe(2);
    expect(again.faults).toHaveLength(3);
  });
  it("redacts before it cuts: a secret that straddles the limit leaves no part of it", () => {
    const secret = "fake-test-value";
    const text = "x".repeat(MAX_FAULT_TEXT - 5) + secret + "tail";
    const r = mergeAlert([], alert({ text }), AT, (t) => t.split(secret).join("[hidden]"));
    expect(r.fault.text).not.toContain("S3CRET");
    expect(r.fault.text).not.toContain("ABCDEFGH");
    expect(Array.from(r.fault.text).length).toBe(MAX_FAULT_TEXT);
  });
  it("removes control characters but keeps newline and tab, and uses the title when there is no text", () => {
    expect(mergeAlert([], alert({ text: "a\u0000b\u0007c\nd\te" }), AT, same).fault.text).toBe("abc\nd\te");
    expect(mergeAlert([], alert({ text: "" }), AT, same).fault.text).toBe("TypeError: x");
  });
  it("gives a summary without text", () => {
    expect(faultSummary(mergeAlert([], alert(), AT, same).fault)).not.toHaveProperty("text");
  });
});

describe("the fault file", () => {
  let dir: string;
  let kc: FakeKeychain;
  let n = 0;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "product-faults-"));
    kc = fakeKeychain();
  });
  afterAll(() => {
    kc.remove();
    rmSync(dir, { recursive: true, force: true });
  });
  const fresh = () => join(dir, `faults-${n++}.json`);

  it("reads a missing file as empty, and records, counts and lists newest first", () => {
    const f = fresh();
    expect(readProductFaults(f)).toEqual({ file: { version: 1, faults: [] }, broken: false });
    expect(recordAlert(alert(), AT, f)).toMatchObject({ created: true, partial: false, fault: { count: 1 } });
    expect(recordAlert(alert(), LATER, f).fault.count).toBe(2);
    recordAlert(alert({ title: "Other" }), new Date("2026-02-01T00:00:00.000Z"), f);
    recordAlert(alert({ repo: "acme/else", title: "Else" }), AT, f);
    const l = listProductFaults("ACME/shop", f);
    expect(l.partial).toBe(false);
    expect(l.faults.map((x) => x.title)).toEqual(["Other", "TypeError: x"]);
    for (const x of l.faults) expect(x).not.toHaveProperty("text");
    expect(readFileSync(f, "utf8")).toContain('"version": 1');
  });

  /** The recovery copies of a fault file, oldest name first. */
  const backups = (f: string) => readdirSync(dirname(f)).filter((x) => x.startsWith(`${basename(f).replace(/\.json$/, "")}.broken-`)).sort((a, b) => a.localeCompare(b)).map((x) => join(dirname(f), x));

  it("keeps a file that is not version 1 as a .broken copy and still records", () => {
    const f = fresh();
    writeFileSync(f, JSON.stringify({ version: 2, faults: [] }));
    expect(readProductFaults(f).broken).toBe(true);
    expect(recordAlert(alert(), AT, f).fault.count).toBe(1);
    const [copy, ...more] = backups(f);
    expect(more).toEqual([]);
    expect(JSON.parse(readFileSync(copy!, "utf8"))).toEqual({ version: 2, faults: [] });
  });

  it("keeps every recovery copy: a second damaged file does not replace the first", () => {
    const f = fresh();
    const first = JSON.stringify({ version: 2, first: true });
    const second = JSON.stringify({ version: 3, second: true });
    writeFileSync(f, first);
    recordAlert(alert(), AT, f);
    writeFileSync(f, second);
    recordAlert(alert(), AT, f); // the same time on purpose: the names still differ
    expect(backups(f).map((c) => readFileSync(c, "utf8")).sort((a, b) => a.localeCompare(b))).toEqual([first, second]);
  });

  it("keeps the valid records of a partly damaged file, saves the original as .broken and says so once", () => {
    const f = fresh();
    recordAlert(alert(), AT, f);
    const good = (JSON.parse(readFileSync(f, "utf8")) as { faults: unknown[] }).faults[0];
    const damaged = JSON.stringify({ version: 1, faults: [good, { id: "nope" }, 7] });
    writeFileSync(f, damaged);
    expect(listProductFaults("acme/shop", f)).toMatchObject({ partial: true, faults: [{ count: 1 }] });
    const r = recordAlert(alert({ title: "Next" }), LATER, f);
    expect(r.partial).toBe(true);
    expect(backups(f).map((c) => readFileSync(c, "utf8"))).toEqual([damaged]);
    expect(listProductFaults("acme/shop", f).faults).toHaveLength(2);
    expect(recordAlert(alert({ title: "Third" }), LATER, f).partial).toBe(false);
    expect(backups(f)).toHaveLength(1);
    expect(existsSync(`${f}.lost`)).toBe(true);
    expect(r.reset).toBe(false);
  });

  it("a sound file leaves no mark and no reset", () => {
    const f = fresh();
    const r = recordAlert(alert(), AT, f);
    expect(r).toMatchObject({ partial: false, reset: false });
    expect(existsSync(`${f}.lost`)).toBe(false);
    expect(listProductFaults("acme/shop", f, AT)).not.toHaveProperty("lostAt");
  });

  it("a record that is not JSON is reset: the answer says so, a mark is left and the lists report it for 7 days", () => {
    const f = fresh();
    writeFileSync(f, "not json");
    expect(recordAlert(alert(), AT, f)).toMatchObject({ partial: true, reset: true });
    expect(backups(f)).toHaveLength(1);
    expect(statSync(`${f}.lost`).mtimeMs).toBe(AT.getTime());
    expect(listProductFaults("acme/shop", f, AT)).toMatchObject({ partial: true, lostAt: AT.toISOString() });
    const later = listProductFaults("acme/shop", f, new Date(AT.getTime() + 8 * 86_400_000));
    expect(later.partial).toBe(false);
    expect(later).not.toHaveProperty("lostAt");
  });

  it("a mark with no record file (a restart between the move and the write) is still reported", () => {
    const f = fresh();
    writeFileSync(`${f}.lost`, "");
    utimesSync(`${f}.lost`, AT, AT);
    expect(listProductFaults("acme/shop", f, LATER)).toMatchObject({ partial: true, lostAt: AT.toISOString() });
  });

  it("an unreadable mark makes the list partial", () => {
    const f = fresh();
    writeFileSync(f, "x");
    expect(recentLoss(`${f}/x`, AT)).toEqual({ unsure: true }); // ENOTDIR, not ENOENT
    expect(recentLoss(f, AT)).toEqual({ unsure: false });
  });

  it("keepDamaged with both flags moves the file once and does not throw", () => {
    const f = fresh();
    writeFileSync(f, "not json");
    expect(() => keepDamaged(f, true, true, AT)).not.toThrow();
    expect(existsSync(f)).toBe(false);
    const kept = readdirSync(dirname(f)).filter((n) => n.startsWith(`${basename(f).replace(/\.json$/, "")}.broken-`));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(dirname(f), kept[0]!), "utf8")).toBe("not json");
  });

  it("moves nothing when the mark cannot be written", () => {
    const f = fresh();
    writeFileSync(f, "not json");
    mkdirSync(`${f}.lost`);
    expect(() => recordAlert(alert(), AT, f)).toThrow();
    expect(readFileSync(f, "utf8")).toBe("not json");
    expect(backups(f)).toEqual([]);
  });

  it("keeps the damaged file and the earlier copy when the new copy cannot be made", () => {
    const folder = join(dir, "backup-fails");
    mkdirSync(folder, { recursive: true });
    const f = join(folder, "product-faults.json");
    recordAlert(alert(), AT, f);
    const good = (JSON.parse(readFileSync(f, "utf8")) as { faults: unknown[] }).faults[0];
    const earlier = JSON.stringify({ version: 1, faults: [good, "bad-one"] });
    writeFileSync(f, earlier);
    recordAlert(alert({ title: "Next" }), LATER, f); // makes the first copy
    const [copy] = backups(f);
    const damaged = JSON.stringify({ version: 1, faults: [good, "another-bad-one"] });
    writeFileSync(f, damaged);
    chmodSync(folder, 0o500); // no new file can be made: neither the temporary copy nor the new one
    try {
      expect(() => recordAlert(alert({ title: "Third" }), LATER, f)).toThrow();
    } finally {
      chmodSync(folder, 0o700);
    }
    expect(readFileSync(f, "utf8")).toBe(damaged);
    expect(backups(f)).toEqual([copy]);
    expect(readFileSync(copy!, "utf8")).toBe(earlier);
    expect(readdirSync(folder).filter((x) => x.endsWith(".tmp"))).toEqual([]);
  });

  it("writes nothing when the stored credentials cannot be read, even with a warm redactor", () => {
    const f = fresh();
    // a stored token, so the redactor has something to read; recording once warms the cache of the redactor
    const anyOwner = { ownerOk: () => true };
    const userId = randomUUID();
    addCredential({ userId, type: "token", name: "t-one", secret: "placeholder-token-one-not-real-0001" }, anyOwner);
    recordAlert(alert({ text: "first" }), AT, f);
    const before = readFileSync(f, "utf8");
    // a change of the credential store makes the redactor read the Keychain again, and that now fails
    addCredential({ userId, type: "token", name: "t-two", secret: "placeholder-token-two-not-real-0002" }, anyOwner);
    kc.fail("find");
    try {
      expect(() => recordAlert(alert({ text: "second" }), LATER, f)).toThrow(RedactionUnavailableError);
    } finally {
      kc.fail();
    }
    expect(readFileSync(f, "utf8")).toBe(before);
    expect(recordAlert(alert({ text: "third" }), LATER, f).fault.count).toBe(2);
  });

  it("keeps the existing record and leaves no temporary file when replacing it fails", () => {
    const folder = join(dir, "read-only");
    mkdirSync(folder, { recursive: true });
    const f = join(folder, "product-faults.json");
    recordAlert(alert(), AT, f);
    const before = readFileSync(f, "utf8");
    chmodSync(folder, 0o500); // no new file can be made in the folder, so the replacement of the existing one fails
    try {
      expect(() => recordAlert(alert(), LATER, f)).toThrow();
    } finally {
      chmodSync(folder, 0o700);
    }
    expect(readFileSync(f, "utf8")).toBe(before);
    expect(readdirSync(folder)).toEqual(["product-faults.json"]);
  });

  it("returns the committed record when the lock is not released afterwards, and logs it", () => {
    const logs: string[] = [];
    // a lock that runs the work, then reports a failed release the way withAuthLock does
    const lock: LockFn = (fn, _wait, onUnlockFailed) => {
      const value = fn();
      onUnlockFailed?.(new StoreError("cannot-write", "lock", "cannot be unlocked (EIO)"));
      return value;
    };
    const r = recordUnder(lock, alert(), AT, (m) => logs.push(m));
    expect(r.created).toBe(true);
    expect(logs).toEqual(["product-signals: the fault was recorded, but the lock was not released (cannot-write)"]);
  });

  it("stores the alert text redacted", () => {
    const f = fresh();
    mkdirSync(dir, { recursive: true });
    const r = recordAlert(alert({ text: "plain words" }), AT, f);
    expect(r.fault.text).toBe("plain words");
  });
});

describe("WindowLimiter", () => {
  it("lets 60 through, refuses the 61st with a retry time, and opens again after the window", () => {
    const l = new WindowLimiter(60, 60_000);
    for (let i = 0; i < 60; i++) expect(l.take("k", 1000 + i)).toEqual({ ok: true });
    const refused = l.take("k", 2000);
    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.retryAfterS).toBeGreaterThanOrEqual(1);
    expect(l.take("other", 2000)).toEqual({ ok: true });
    expect(l.take("k", 1000 + 60_000 + 100)).toEqual({ ok: true });
  });
  it("drops the key used longest ago when it holds too many keys", () => {
    const l = new WindowLimiter(1, 60_000, 2);
    l.take("a", 1);
    l.take("b", 2);
    l.take("c", 3);
    expect(l.take("a", 4)).toEqual({ ok: true }); // forgotten
    expect(l.take("c", 5).ok).toBe(false); // still counted
  });
});

describe("SecretCache", () => {
  it("reads once for 60 calls, again after the time, and never keeps a miss", () => {
    const c = new SecretCache(30_000);
    let reads = 0;
    const load = () => (reads++, "value");
    for (let i = 0; i < 60; i++) expect(c.get("a/b", 1000 + i, load)).toBe("value");
    expect(reads).toBe(1);
    expect(c.get("a/b", 1000 + 30_001, load)).toBe("value");
    expect(reads).toBe(2);
    let misses = 0;
    expect(c.get("c/d", 1, () => (misses++, undefined))).toBeUndefined();
    expect(c.get("c/d", 2, () => (misses++, undefined))).toBeUndefined();
    expect(misses).toBe(2);
  });
  it("does not keep a value when the lookup fails", () => {
    const c = new SecretCache(30_000);
    expect(() => c.get("a/b", 1, () => { throw new Error("down"); })).toThrow("down");
    expect(c.get("a/b", 2, () => "back")).toBe("back");
  });
});

describe("readRawBody", () => {
  class Fake extends EventEmitter {
    paused = false;
    pause() {
      this.paused = true;
    }
  }
  const listeners = (f: Fake) => ["data", "end", "close", "error"].reduce((n, e) => n + f.listenerCount(e), 0);

  it("joins the chunks and leaves no listener behind", async () => {
    const f = new Fake();
    const p = readRawBody(f, 100);
    f.emit("data", Buffer.from("ab"));
    f.emit("data", Buffer.from("cd"));
    f.emit("end");
    expect((await p).toString()).toBe("abcd");
    expect(listeners(f)).toBe(0);
  });
  it("stops at the first chunk past the limit with 413, without waiting for the end", async () => {
    const f = new Fake();
    const p = readRawBody(f, 5);
    f.emit("data", Buffer.from("abc"));
    f.emit("data", Buffer.from("def"));
    await expect(p).rejects.toMatchObject({ status: 413 });
    expect(f.paused).toBe(true);
    expect(f.listenerCount("data")).toBe(0);
  });
  it("answers 400 for an upload that is cut short, and leaves no listener behind", async () => {
    const f = new Fake();
    const p = readRawBody(f, 100);
    f.emit("data", Buffer.from("ab"));
    f.emit("close");
    await expect(p).rejects.toBeInstanceOf(HttpError);
    await expect(p).rejects.toMatchObject({ status: 400 });
    expect(listeners(f)).toBe(0);
  });
});

describe("the product_signals setting", () => {
  const parse = (product_signals: unknown) => ConfigSchema.safeParse({ product_signals });
  const entry = (secret: string) => ({ repositories: { "acme/shop": { webhook: { secret } } } });

  it("defaults to no repositories", () => {
    const c = ConfigSchema.parse({});
    expect(c.product_signals).toEqual({ repositories: {} });
  });
  it("takes a name and an owner", () => {
    const r = parse({ repositories: { "acme/shop": { webhook: { secret: "shop-alerts", owner: "me@example.invalid" } } } });
    expect(r.success).toBe(true);
  });
  it("refuses an upper-case key, bad secret names and too many repositories", () => {
    expect(parse({ repositories: { "Acme/Shop": {} } }).success).toBe(false);
    expect(parse(entry("")).success).toBe(false);
    expect(parse(entry("x".repeat(101))).success).toBe(false);
    expect(parse(entry("bad\u0007name")).success).toBe(false);
    expect(parse(entry("repo:x")).success).toBe(false);
    expect(parse(entry("Repo:x")).success).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`acme/r${i}`, {}]));
    expect(parse({ repositories: many }).success).toBe(false);
  });
});

describe("the investigation of a fault (#1803)", () => {
  const SHA = "a".repeat(40);
  const INV: FaultInvestigation = {
    at: "2026-01-01T00:00:00.000Z", base: SHA, verdict: "bug", commit: SHA, cause: "The parser drops the last line.",
    evidence: [{ kind: "observed", text: "The fault names the parser." }], files: ["src/app.js"],
  };
  const fault = (over: Partial<ProductFault> = {}): ProductFault => ({ ...mergeAlert([], alert(), AT, same).fault, ...over });
  const HOUR = 3_600_000;
  const REPO_LOWER = "acme/shop";
  const at = (iso: string) => Date.parse(iso);
  let dir: string;
  let n = 0;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "product-faults-inv-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  /** A file holding the given faults as they are, the way an older or newer version wrote them. */
  const fresh = (): string => join(dir, `inv-${n++}.json`);
  const written = (faults: unknown[]): string => {
    const f = join(dir, `inv-${n++}.json`);
    writeFileSync(f, JSON.stringify({ version: 1, faults }));
    return f;
  };

  it("a repeated alert keeps the investigation and counts up", () => {
    const r = mergeAlert([fault({ investigation: INV })], alert(), LATER, same);
    expect(r.fault).toMatchObject({ count: 2, lastSeen: LATER.toISOString(), investigation: INV });
    expect(faultSummary(r.fault)).not.toHaveProperty("investigation");
  });

  it("keeps a fault whose investigation is malformed, and drops only the investigation", () => {
    const bad = [
      { ...INV, verdict: "maybe" }, { ...INV, commit: "a".repeat(41) }, { ...INV, files: Array.from({ length: 8 }, (_, i) => `f${i}.js`) },
      { ...INV, at: "not a time" }, { ...INV, why: "other" }, { ...INV, evidence: [{ kind: "guess", text: "x" }] }, { ...INV, cause: "" }, "text",
    ];
    for (const investigation of bad) {
      const r = readProductFaults(written([{ ...fault(), investigation }]));
      expect(r.file.faults).toHaveLength(1);
      expect(r.file.faults[0]).not.toHaveProperty("investigation");
      expect(r.partial).toBeUndefined();
    }
    expect(readProductFaults(written([{ ...fault(), investigation: INV }])).file.faults[0]!.investigation).toEqual(INV);
  });

  it("saves to the right fault only while the stored investigation is the one that was selected", () => {
    const a = fault();
    const b = fault({ id: "b".repeat(64), title: "Other" });
    const f = written([a, b]);
    expect(saveFaultInvestigation("c".repeat(64), INV, undefined, AT, f)).toBe(false);
    expect(saveFaultInvestigation(b.id, INV, undefined, AT, f)).toBe(true);
    expect(readProductFaults(f).file.faults.map((x) => x.investigation?.at)).toEqual([undefined, INV.at]);
    // Another run saved first: the stored one is not the one that was selected.
    const newer = { ...INV, at: "2026-01-03T00:00:00.000Z", verdict: "one-off" as const };
    expect(saveFaultInvestigation(b.id, newer, undefined, AT, f)).toBe(false);
    expect(saveFaultInvestigation(b.id, newer, INV.at, AT, f)).toBe(true);
    expect(readProductFaults(f).file.faults[1]!.investigation).toMatchObject({ verdict: "one-off" });
  });

  /** What the version before #1803 does with a fault record: it keeps only the fields it knows, and writes the whole file. */
  const oldWriter = (f: string): void => {
    const j = JSON.parse(readFileSync(f, "utf8")) as { version: 1; faults: Record<string, unknown>[] };
    const known = ["id", "repo", "title", "frame", "text", "count", "firstSeen", "lastSeen", "state"];
    const faults = j.faults.map((x) => Object.fromEntries(Object.entries(x).filter(([k]) => known.includes(k))));
    writeFileSync(f, JSON.stringify({ version: 1, faults }));
  };

  it("never writes the fault record, and an older writer that rewrites it drops no investigation", () => {
    const a = fault();
    const f = written([a]);
    const before = readFileSync(f, "utf8");
    expect(saveFaultInvestigation(a.id, INV, undefined, AT, f)).toBe(true);
    // The record is as it was; the investigation is in the file beside it.
    expect(readFileSync(f, "utf8")).toBe(before);
    expect(existsSync(investigationsFile(f))).toBe(true);
    oldWriter(f);
    expect(readProductFaults(f).file.faults[0]!.investigation).toEqual(INV);
    // Upgraded again: the next save still sees the stored one as the selected state.
    const next = { ...INV, at: "2026-01-04T00:00:00.000Z", verdict: "one-off" as const };
    expect(saveFaultInvestigation(a.id, next, INV.at, LATER, f)).toBe(true);
    expect(readProductFaults(f).file.faults[0]!.investigation).toMatchObject({ verdict: "one-off" });
  });

  it("keeps the investigation through a real alert write, leaves out an entry whose fault is gone, and ignores a damaged file", () => {
    // Its own data folder and keychain: the credentials the tests above left belong to a keychain that is gone.
    const savedHome = process.env.FACTORY_HOME;
    const home = mkdtempSync(join(dir, "home-"));
    process.env.FACTORY_HOME = home;
    const kc = fakeKeychain();
    try {
      const f = fresh();
      const first = recordAlert(alert(), AT, f).fault;
      expect(saveFaultInvestigation(first.id, INV, undefined, AT, f)).toBe(true);
      expect(recordAlert(alert(), LATER, f).fault).toMatchObject({ count: 2, investigation: INV });
      expect(readProductFaults(f).file.faults[0]).toMatchObject({ count: 2, investigation: INV });
      // An entry of a fault that is not in the record is dropped at the next save.
      const other = recordAlert(alert({ title: "Other" }), LATER, f).fault;
      writeFileSync(f, JSON.stringify({ version: 1, faults: JSON.parse(readFileSync(f, "utf8")).faults.filter((x: { id: string }) => x.id !== first.id) }));
      expect(saveFaultInvestigation(other.id, INV, undefined, LATER, f)).toBe(true);
      expect(Object.keys((JSON.parse(readFileSync(investigationsFile(f), "utf8")) as { investigations: object }).investigations)).toEqual([other.id]);
      // A file beside the record that is not JSON: no investigation, and no throw.
      writeFileSync(investigationsFile(f), "{ not json");
      expect(readProductFaults(f).file.faults[0]!.investigation).toBeUndefined();
      expect(readProductFaults(f).broken).toBe(false);
    } finally {
      kc.remove();
      if (savedHome === undefined) delete process.env.FACTORY_HOME;
      else process.env.FACTORY_HOME = savedHome;
    }
  });

  const backups = (f: string): string[] => readdirSync(dirname(f)).filter((n) => n.startsWith(`${basename(f, ".json")}.investigations.broken-`));

  it("keeps a damaged investigation file under a new name before the next save, and keeps the good entries of a partly damaged one", () => {
    const a = fault();
    const b = fault({ id: "b".repeat(64), title: "Other" });
    const f = written([a, b]);
    // Not JSON: no investigation is read; the save moves the original aside and writes a fresh file.
    writeFileSync(investigationsFile(f), "{ not json");
    expect(readProductFaults(f).file.faults[0]!.investigation).toBeUndefined();
    expect(saveFaultInvestigation(a.id, INV, undefined, AT, f)).toBe(true);
    expect(backups(f)).toHaveLength(1);
    expect(readFileSync(join(dirname(f), backups(f)[0]!), "utf8")).toBe("{ not json");
    expect(readProductFaults(f).file.faults[0]!.investigation).toEqual(INV);
    // One entry bad, one good: the good one stays, the whole file is copied aside first.
    const damaged = JSON.stringify({ version: 1, investigations: { [a.id]: INV, [b.id]: { ...INV, verdict: "maybe" } } });
    writeFileSync(investigationsFile(f), damaged);
    expect(saveFaultInvestigation(b.id, INV, undefined, LATER, f)).toBe(true);
    expect(backups(f)).toHaveLength(2);
    expect(backups(f).map((n) => readFileSync(join(dirname(f), n), "utf8"))).toContain(damaged);
    expect(readProductFaults(f).file.faults.map((x) => x.investigation?.at)).toEqual([INV.at, INV.at]);
  });

  it("writes nothing when the damaged file cannot be kept or read", () => {
    const a = fault();
    const f = written([a]);
    // A folder where the file should be: not readable as a file, so the save stops instead of writing over it.
    mkdirSync(investigationsFile(f));
    expect(() => saveFaultInvestigation(a.id, INV, undefined, AT, f)).toThrow();
    expect(readdirSync(investigationsFile(f))).toEqual([]);
    expect(backups(f)).toEqual([]);
  });

  it("is due by its verdict", () => {
    const now = at("2026-01-10T00:00:00.000Z");
    const inv = (verdict: FaultInvestigation["verdict"], when: string): FaultInvestigation => ({ at: when, verdict });
    expect(faultDue(fault(), now)).toBe(true);
    // a one-off: held for 24 hours, then asked again only after a newer alert
    const oneOff = inv("one-off", "2026-01-09T12:00:00.000Z");
    expect(faultDue(fault({ investigation: oneOff, lastSeen: "2026-01-09T13:00:00.000Z" }), now)).toBe(false);
    const old = inv("one-off", "2026-01-05T00:00:00.000Z");
    expect(faultDue(fault({ investigation: old, lastSeen: "2026-01-04T00:00:00.000Z" }), now)).toBe(false);
    expect(faultDue(fault({ investigation: old, lastSeen: "2026-01-06T00:00:00.000Z" }), now)).toBe(true);
    // final verdicts
    expect(faultDue(fault({ investigation: inv("bug", "2026-01-01T00:00:00.000Z") }), now)).toBe(false);
    expect(faultDue(fault({ investigation: inv("person", "2026-01-01T00:00:00.000Z") }), now)).toBe(false);
    // no answer: again after an hour
    expect(faultDue(fault({ investigation: { ...inv("template", new Date(now - HOUR + 1000).toISOString()), why: "unclear" } }), now)).toBe(false);
    expect(faultDue(fault({ investigation: { ...inv("template", new Date(now - HOUR).toISOString()), why: "unclear" } }), now)).toBe(true);
  });

  it("selects the due faults of the configured repositories, oldest first", () => {
    const mk = (id: string, repo: string, firstSeen: string) => fault({ id: id.repeat(64), repo, firstSeen });
    const list = [mk("c", "acme/shop", "2026-01-03T00:00:00.000Z"), mk("b", "acme/shop", "2026-01-02T00:00:00.000Z"), mk("a", "acme/shop", "2026-01-02T00:00:00.000Z"), mk("d", "acme/else", "2026-01-01T00:00:00.000Z")];
    expect(faultsToInvestigate(list, new Set(["acme/shop"]), Date.now()).map((f) => f.id[0])).toEqual(["a", "b", "c"]);
  });

  it("puts a fault that was tried last behind the ones never tried, even when it is older", () => {
    const mk = (id: string, firstSeen: string) => fault({ id: id.repeat(64), repo: REPO_LOWER, firstSeen });
    const old = mk("a", "2026-01-01T00:00:00.000Z");
    const young = mk("b", "2026-01-05T00:00:00.000Z");
    const tried = new Map([[old.id, Date.parse("2026-01-10T12:00:00.000Z")]]);
    const order = faultsToInvestigate([old, young], new Set([REPO_LOWER]), Date.now(), tried).map((f) => f.id[0]);
    expect(order).toEqual(["b", "a"]);
  });
});

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addCredential } from "../src/credentials/store.js";
import type { FaultReport } from "../src/fault-sources/contract.js";
import { FaultsFullError, mergeSourceReport, sourceFingerprint, type FaultAlert } from "../src/product-faults/model.js";
import { readFaultResolutions, readFaultResolved, readFaultSourceEntry, readFaultSources, recordSourceFault, recordSourceResolved, resolvedFile, safeLink, SourceDetailsError, sourcesFile } from "../src/product-faults/source-store.js";
import { readProductFaults, RedactionUnavailableError, recordAlert } from "../src/product-faults/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

// The store of faults a fault source reported (#1801): the fault file, the side file, mixed versions and failures. Unit tests on temporary files.

const AT = new Date("2026-12-01T10:00:00.000Z");
const LATER = new Date("2026-12-02T10:00:00.000Z");
const same = (s: string) => s;
const report = (over: Partial<FaultReport> = {}): FaultReport => ({
  key: "4501234567", title: "TypeError: x", text: "TypeError: x\nSentry issue A-1", frame: "at f (a.js)", culprit: "app/cart.js in f", link: "https://example.invalid/issues/1/", ...over,
});
const rec = (f: string, over: Partial<FaultReport> = {}, now = AT, repo = "acme/shop") => recordSourceFault({ repo, source: "sentry", report: report(over), now }, f);
/** What an older Foundry (#1799) knows about a fault. */
const OLD_FIELDS = ["id", "repo", "title", "frame", "text", "count", "firstSeen", "lastSeen", "kind", "state", "recoveredAt", "investigation"];

let dir: string;
let kc: FakeKeychain;
let n = 0;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fault-source-store-"));
  kc = fakeKeychain();
});
afterAll(() => {
  kc.remove();
  rmSync(dir, { recursive: true, force: true });
});
const fresh = () => join(dir, `faults-${n++}.json`);
const backups = (f: string, suffix = "") => readdirSync(dirname(f)).filter((x) => x.startsWith(`${basename(f).replace(/\.json$/, "")}${suffix}.broken-`));
const idOf = (key: string, repo = "acme/shop") => sourceFingerprint(repo, "sentry", key);
const anyOwner = { ownerOk: () => true };
const alertOf = (over: Partial<FaultAlert> = {}): FaultAlert => ({ repo: "acme/shop", title: "Other", frame: "at g (b.js)", text: "boom", ...over });

describe("sourceFingerprint and mergeSourceReport", () => {
  it("is the SHA-256 of [source, source name, repo, key], apart from the alert key", () => {
    const want = createHash("sha256").update(JSON.stringify(["source", "sentry", "acme/shop", "1"])).digest("hex");
    expect(sourceFingerprint("acme/shop", "sentry", "1")).toBe(want);
    expect(sourceFingerprint("acme/shop", "other", "1")).not.toBe(want);
    expect(sourceFingerprint("acme/else", "sentry", "1")).not.toBe(want);
  });
  it("makes one fault of count 1 and leaves a known one unchanged", () => {
    const first = mergeSourceReport([], "ACME/shop", "sentry", report(), AT, same);
    expect(first).toMatchObject({ created: true, changed: true, fault: { count: 1, kind: "alert", state: "open", repo: "acme/shop", frame: "at f (a.js)" } });
    const again = mergeSourceReport(first.faults, "acme/shop", "sentry", report({ title: "newer" }), LATER, same);
    expect(again).toMatchObject({ created: false, changed: false, fault: { count: 1, title: "TypeError: x", lastSeen: AT.toISOString() } });
  });
  it("refuses a new fault at the limit but not a known one", () => {
    let faults = mergeSourceReport([], "acme/shop", "sentry", report({ key: "1" }), AT, same, 1).faults;
    expect(() => mergeSourceReport(faults, "acme/shop", "sentry", report({ key: "2" }), AT, same, 1)).toThrow(FaultsFullError);
    faults = mergeSourceReport(faults, "acme/shop", "sentry", report({ key: "1" }), AT, same, 1).faults;
    expect(faults).toHaveLength(1);
  });
});

describe("recordSourceFault", () => {
  it("records a fault and its details, and the record holds only fields an older Foundry knows", () => {
    const f = fresh();
    const r = rec(f);
    expect(r).toMatchObject({ created: true, partial: false, reset: false, fault: { count: 1, kind: "alert", id: idOf("4501234567") } });
    for (const fault of readProductFaults(f).file.faults) expect(Object.keys(fault).every((k) => OLD_FIELDS.includes(k))).toBe(true);
    const raw = JSON.parse(readFileSync(f, "utf8")) as { faults: Record<string, unknown>[] };
    expect(Object.keys(raw.faults[0]!).every((k) => OLD_FIELDS.includes(k))).toBe(true);
    expect(readFaultSourceEntry(r.fault.id, f)).toEqual({ source: "sentry", key: "4501234567", link: "https://example.invalid/issues/1/", culprit: "app/cart.js in f" });
  });
  it("keeps the fault and its side entry when an older writer rewrites the fault file with recordAlert", () => {
    const f = fresh();
    const id = rec(f).fault.id;
    recordAlert(alertOf(), LATER, f);
    expect(readProductFaults(f).file.faults.map((x) => x.id)).toContain(id);
    expect(readFaultSourceEntry(id, f)?.source).toBe("sentry");
    expect(rec(f, {}, LATER)).toMatchObject({ created: false, fault: { count: 1 } });
  });
  it("answers a replay as unchanged and writes nothing", () => {
    const f = fresh();
    rec(f);
    const before = [readFileSync(f, "utf8"), readFileSync(sourcesFile(f), "utf8")];
    const r = rec(f, { title: "changed title" }, LATER);
    expect(r).toMatchObject({ created: false, fault: { count: 1, title: "TypeError: x" } });
    expect([readFileSync(f, "utf8"), readFileSync(sourcesFile(f), "utf8")]).toEqual(before);
  });
  it("repairs a missing side entry on replay without counting up", () => {
    const f = fresh();
    const id = rec(f).fault.id;
    writeFileSync(sourcesFile(f), JSON.stringify({ version: 1, sources: {} }));
    expect(readFaultSourceEntry(id, f)).toBeUndefined();
    expect(rec(f, {}, LATER)).toMatchObject({ created: false, fault: { count: 1 } });
    expect(readFaultSourceEntry(id, f)?.link).toBe("https://example.invalid/issues/1/");
  });
  it("keeps the fault when the side file cannot be written, and a replay repairs it", () => {
    const f = fresh();
    mkdirSync(sourcesFile(f)); // a directory where the side file belongs
    expect(() => rec(f)).toThrow(SourceDetailsError);
    const id = idOf("4501234567");
    expect(readProductFaults(f).file.faults.map((x) => x.id)).toEqual([id]);
    rmSync(sourcesFile(f), { recursive: true });
    expect(rec(f, {}, LATER)).toMatchObject({ created: false, fault: { count: 1 } });
    expect(readFaultSourceEntry(id, f)?.source).toBe("sentry");
  });
  it("keeps a damaged side file as a copy before it writes", () => {
    const f = fresh();
    writeFileSync(sourcesFile(f), "not json");
    rec(f);
    const [copy, ...more] = backups(sourcesFile(f));
    expect(more).toEqual([]);
    expect(readFileSync(join(dirname(f), copy!), "utf8")).toBe("not json");
    expect(readFaultSources(f)).toMatchObject({ broken: false, partial: false });
  });
  it("keeps a damaged fault file as a copy and says so", () => {
    const f = fresh();
    writeFileSync(f, JSON.stringify({ version: 2 }));
    expect(rec(f)).toMatchObject({ partial: true, reset: true });
    expect(backups(f)).toHaveLength(1);
  });
});

describe("orphan side entries", () => {
  /** Two faults A and B recorded, then the fault file rewritten as `rewrite` says; then C is recorded. Answers the ids with a side entry. */
  const afterRewrite = (rewrite: (f: string, b: unknown) => void): string[] => {
    const f = fresh();
    const a = rec(f, { key: "A" }).fault.id;
    const b = rec(f, { key: "B" }).fault.id;
    rewrite(f, (JSON.parse(readFileSync(f, "utf8")) as { faults: { id: string }[] }).faults.find((x) => x.id === b));
    rec(f, { key: "C" });
    return [a, b, idOf("C")].filter((id) => readFaultSourceEntry(id, f) !== undefined);
  };
  it("removes the entry of a fault that is gone when the fault file was read whole", () => {
    const got = afterRewrite((f, b) => writeFileSync(f, JSON.stringify({ version: 1, faults: [b] })));
    expect(got).toHaveLength(2);
    expect(got).toContain(idOf("B"));
    expect(got).toContain(idOf("C"));
    expect(got).not.toContain(idOf("A"));
  });
  it("keeps every entry when the fault file was broken", () => {
    const got = afterRewrite((f) => writeFileSync(f, "{ not json"));
    expect(got).toHaveLength(3);
  });
  it("keeps every entry when the fault file was partly damaged", () => {
    const got = afterRewrite((f, b) => writeFileSync(f, JSON.stringify({ version: 1, faults: [b, { id: "nope" }] })));
    expect(got).toHaveLength(3);
  });
});

describe("redaction", () => {
  const SECRET = "placeholder-straddling-secret-value-7001";
  beforeAll(() => {
    addCredential({ userId: randomUUID(), type: "token", name: "straddle", secret: SECRET }, anyOwner);
  });
  const joined = (f: string) => readFileSync(f, "utf8") + readFileSync(sourcesFile(f), "utf8");
  it("masks a secret that crosses the cut of the title, frame, text and culprit: no part is stored", () => {
    const f = fresh();
    rec(f, {
      title: "t".repeat(195) + SECRET + "tail",
      frame: "at " + "f".repeat(295) + SECRET,
      text: "x".repeat(7990) + SECRET + "tail",
      culprit: "c".repeat(295) + SECRET,
    });
    expect(joined(f)).not.toContain("placeholder-straddling");
    expect(joined(f)).not.toContain("secret-value-7001");
  });
  it("leaves out a link or a key that holds a stored secret, and keeps the fault", () => {
    const f = fresh();
    const r = rec(f, { key: `k-${SECRET}`, link: `https://example.invalid/i?x=${SECRET}` });
    expect(r.created).toBe(true);
    expect(joined(f)).not.toContain("secret-value-7001");
    expect(readFaultSourceEntry(r.fault.id, f)).toEqual({ source: "sentry", culprit: "app/cart.js in f" });
  });
  it("writes nothing when the stored credentials cannot be read", () => {
    const f = fresh();
    rec(f);
    const before = readFileSync(f, "utf8");
    addCredential({ userId: randomUUID(), type: "token", name: "second", secret: "placeholder-second-value-not-real-7002" }, anyOwner);
    kc.fail("find");
    try {
      expect(() => rec(f, { key: "other" }, LATER)).toThrow(RedactionUnavailableError);
    } finally {
      kc.fail();
    }
    expect(readFileSync(f, "utf8")).toBe(before);
    expect(readFaultSourceEntry(idOf("other"), f)).toBeUndefined();
  });
});

describe("the side file on read", () => {
  it("drops a link that is not https and any link with a user, but keeps the entry", () => {
    const f = fresh();
    const id = rec(f).fault.id;
    const entry = (link: unknown) => JSON.stringify({ version: 1, sources: { [id]: { source: "sentry", link, culprit: "c" } } });
    writeFileSync(sourcesFile(f), entry("http://example.invalid/i"));
    expect(readFaultSourceEntry(id, f)).toEqual({ source: "sentry", culprit: "c" });
    writeFileSync(sourcesFile(f), entry("https://user:pw@example.invalid/i"));
    expect(readFaultSourceEntry(id, f)).toEqual({ source: "sentry", culprit: "c" });
    writeFileSync(sourcesFile(f), entry("https://example.invalid/i"));
    expect(readFaultSourceEntry(id, f)?.link).toBe("https://example.invalid/i");
  });
  it("leaves out a malformed entry and says partial; a file of another version is broken; a missing file is empty", () => {
    const f = fresh();
    expect(readFaultSources(f)).toMatchObject({ broken: false, partial: false });
    const id = idOf("1");
    writeFileSync(sourcesFile(f), JSON.stringify({ version: 1, sources: { [id]: { source: "Bad Name" }, nope: { source: "sentry" } } }));
    expect(readFaultSources(f)).toMatchObject({ partial: true, broken: false });
    writeFileSync(sourcesFile(f), JSON.stringify({ version: 2, sources: {} }));
    expect(readFaultSources(f)).toMatchObject({ broken: true });
  });
  it("safeLink accepts https only, without credentials and at most 500 characters", () => {
    expect(safeLink("https://example.invalid/a")).toBe("https://example.invalid/a");
    for (const v of ["http://example.invalid", "ftp://x", "", "not a url", `https://example.invalid/${"a".repeat(500)}`, "https://u@example.invalid", 5, undefined]) expect(safeLink(v)).toBeUndefined();
  });
});

describe("resolved notes (#1802)", () => {
  const resolve = (f: string, key = "4501234567", now = AT) => recordSourceResolved({ repo: "acme/shop", source: "sentry", key, now }, f);
  const noted = (f: string) => [...readFaultResolutions(f).map.keys()].sort((x, y) => x.localeCompare(y));
  it("says unknown for a key with no fault in a whole fault file, and writes no file", () => {
    const f = fresh();
    rec(f, { key: "other" });
    expect(resolve(f)).toEqual({ id: idOf("4501234567"), state: "unknown" });
    expect(existsSync(resolvedFile(f))).toBe(false);
  });
  it("says unreadable for an absent key in a partly damaged fault file, and writes no file", () => {
    const f = fresh();
    writeFileSync(f, JSON.stringify({ version: 1, faults: [{ id: "nope" }] }));
    expect(resolve(f).state).toBe("unreadable");
    expect(existsSync(resolvedFile(f))).toBe(false);
  });
  it("says unreadable for a broken fault file and leaves it alone", () => {
    const f = fresh();
    writeFileSync(f, "{ not json");
    expect(resolve(f).state).toBe("unreadable");
    expect(readFileSync(f, "utf8")).toBe("{ not json");
    expect(existsSync(resolvedFile(f))).toBe(false);
  });
  it("notes a recorded fault without changing the fault file, and a replay writes nothing", () => {
    const f = fresh();
    const id = rec(f).fault.id;
    const faultBytes = readFileSync(f, "utf8");
    expect(resolve(f)).toEqual({ id, state: "noted", at: AT.toISOString() });
    expect(JSON.parse(readFileSync(resolvedFile(f), "utf8"))).toEqual({ version: 1, resolved: { [id]: { source: "sentry", at: AT.toISOString() } } });
    expect(readFileSync(f, "utf8")).toBe(faultBytes);
    const noteBytes = readFileSync(resolvedFile(f), "utf8");
    expect(resolve(f, "4501234567", LATER)).toEqual({ id, state: "already", at: AT.toISOString() });
    expect(readFileSync(resolvedFile(f), "utf8")).toBe(noteBytes);
    expect(readFaultResolved(id, f)).toEqual({ source: "sentry", at: AT.toISOString() });
  });
  it("loses a resolve that comes before its triggered event, and a later trigger does not restore it", () => {
    const f = fresh();
    expect(resolve(f).state).toBe("unknown");
    const id = rec(f).fault.id;
    expect(readFaultResolved(id, f)).toBeUndefined();
    expect(existsSync(resolvedFile(f))).toBe(false);
  });
  it("keeps a damaged note file as a copy before it writes", () => {
    const f = fresh();
    rec(f);
    writeFileSync(resolvedFile(f), "not json");
    expect(resolve(f).state).toBe("noted");
    const [copy, ...more] = backups(resolvedFile(f));
    expect(more).toEqual([]);
    expect(readFileSync(join(dirname(f), copy!), "utf8")).toBe("not json");
    expect(readFaultResolutions(f)).toMatchObject({ broken: false, partial: false });
  });
  it("leaves out a malformed entry (partial), keeps a copy on the next write, and treats another version as broken", () => {
    const f = fresh();
    const id = rec(f).fault.id;
    const raw = JSON.stringify({ version: 1, resolved: { [idOf("zz")]: { source: "Bad Name", at: AT.toISOString() }, nope: { source: "sentry", at: AT.toISOString() }, [idOf("yy")]: { source: "sentry", at: "not a time" } } });
    writeFileSync(resolvedFile(f), raw);
    expect(readFaultResolutions(f)).toMatchObject({ partial: true, broken: false });
    expect(resolve(f).state).toBe("noted");
    const [copy] = backups(resolvedFile(f));
    expect(readFileSync(join(dirname(f), copy!), "utf8")).toBe(raw);
    expect(noted(f)).toEqual([id]);
    writeFileSync(resolvedFile(f), JSON.stringify({ version: 2, resolved: {} }));
    expect(readFaultResolutions(f)).toMatchObject({ broken: true });
  });
  it("prunes the note of a fault that is gone when the fault file was read whole", () => {
    const f = fresh();
    rec(f, { key: "A" });
    resolve(f, "A");
    const b = rec(f, { key: "B" }).fault.id;
    const faults = (JSON.parse(readFileSync(f, "utf8")) as { faults: { id: string }[] }).faults;
    writeFileSync(f, JSON.stringify({ version: 1, faults: faults.filter((x) => x.id === b) }));
    expect(resolve(f, "B").state).toBe("noted");
    expect(noted(f)).toEqual([b]);
  });
  it("keeps the note of a fault that is not listed when the fault file was partly damaged", () => {
    const f = fresh();
    const a = rec(f, { key: "A" }).fault.id;
    resolve(f, "A");
    const b = rec(f, { key: "B" }).fault.id;
    const faults = (JSON.parse(readFileSync(f, "utf8")) as { faults: { id: string }[] }).faults;
    writeFileSync(f, JSON.stringify({ version: 1, faults: [...faults.filter((x) => x.id === b), { id: "nope" }] }));
    expect(resolve(f, "B").state).toBe("noted");
    expect(noted(f)).toEqual([a, b].sort((x, y) => x.localeCompare(y)));
  });
  it("is left intact by an older writer of the fault and side files", () => {
    const f = fresh();
    const id = rec(f).fault.id;
    resolve(f);
    const before = readFileSync(resolvedFile(f), "utf8");
    recordAlert(alertOf(), LATER, f);
    rec(f, { key: "second" }, LATER);
    expect(readFileSync(resolvedFile(f), "utf8")).toBe(before);
    expect(readFaultResolved(id, f)?.source).toBe("sentry");
  });
  it("throws on a read error that is not 'missing' and writes nothing", () => {
    const f = fresh();
    rec(f);
    const before = readFileSync(f, "utf8");
    mkdirSync(resolvedFile(f), { recursive: true });
    expect(() => resolve(f)).toThrow();
    expect(readFileSync(f, "utf8")).toBe(before);
  });
});

describe("a full record", () => {
  it("refuses a new fault and writes nothing, but a known fault is still answered", () => {
    const f = fresh();
    const faults = Array.from({ length: 500 }, (_, i) => {
      const id = createHash("sha256").update(`fill-${i}`).digest("hex");
      return { id, repo: "acme/shop", title: `T${i}`, text: "x", count: 1, firstSeen: AT.toISOString(), lastSeen: AT.toISOString(), kind: "alert", state: "open" };
    });
    writeFileSync(f, JSON.stringify({ version: 1, faults }));
    const before = readFileSync(f, "utf8");
    expect(() => rec(f)).toThrow(FaultsFullError);
    expect(readFileSync(f, "utf8")).toBe(before);
    expect(existsSync(sourcesFile(f))).toBe(false);
  });
});

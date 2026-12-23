import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditPath, scanAudit } from "../src/auth/audit.js";
import {
  SecondFactorError, SignInChallenges, base32Decode, base32Encode, confirmEnrollment, disableSecondFactor, enrollmentCodeFits, hotp, matchTotp, newRecoveryCodes, otpauthUri, resetSecondFactor,
  secondFactorCodeFits, secondFactorRequired, secondFactorStatus, secondFactorUsers, secondFactorsPath, secondStepOf, setSecondFactorRequired, startEnrollment, totp, useSecondFactorCode, type TotpAlgo,
} from "../src/auth/second-factors.js";
import { StoreError } from "../src/auth/store.js";
import { createUser, getUser, setStatus, startSession, deleteUser, type User } from "../src/auth/users.js";

// Make releasing the account lock fail on demand (one test).
const hook = vi.hoisted(() => ({ failRelease: false }));
vi.mock("../src/home-migrate.js", async (orig) => {
  const real = await orig<typeof import("../src/home-migrate.js")>();
  return {
    ...real,
    releaseLock: (lock: string) => {
      if (hook.failRelease) throw Object.assign(new Error("x"), { code: "EIO" });
      real.releaseLock(lock);
    },
  };
});

const PW = "test-password-12345";
const dirs: string[] = [];
const saved = process.env.FACTORY_HOME;
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), "factory-sf-"));
  dirs.push(d);
  process.env.FACTORY_HOME = d;
  return d;
};
afterEach(() => {
  hook.failRelease = false;
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const NOW = 1_700_000_000_000;
const STEP = 30_000;
const person = (name: string, role: "admin" | "user" = "admin") => createUser({ name, email: `${name}@example.com`, password: PW, role });
const auditActions = async () => {
  const out: string[] = [];
  for await (const r of scanAudit()) out.push(r.action);
  return out;
};
const keyOf = (secret: string) => base32Decode(secret)!;
/** Turns the factor on for a person and gives their key and recovery codes. */
async function enrolled(name = "ann") {
  const u = await person(name);
  const { secret } = startEnrollment(u.id, NOW);
  const r = confirmEnrollment(u.id, totp(keyOf(secret), NOW), u.id, u.passwordHash, NOW)!;
  return { u, secret, codes: r.recoveryCodes, hash: u.passwordHash! };
}

describe("TOTP, RFC 6238 Appendix B", () => {
  const seed = "12345678901234567890";
  const keys: Record<TotpAlgo, Buffer> = {
    sha1: Buffer.from(seed),
    sha256: Buffer.from(seed.repeat(2).slice(0, 32)),
    sha512: Buffer.from(seed.repeat(4).slice(0, 64)),
  };
  const vectors: [number, string, string, string][] = [
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1111111111, "14050471", "67062674", "99943326"],
    [1234567890, "89005924", "91819424", "93441116"],
    [2000000000, "69279037", "90698825", "38618901"],
    [20000000000, "65353130", "77737706", "47863826"],
  ];
  it.each(vectors)("T=%i gives the vectors of SHA-1, SHA-256 and SHA-512", (t, a, b, c) => {
    expect(totp(keys.sha1, t * 1000, 8, "sha1")).toBe(a);
    expect(totp(keys.sha256, t * 1000, 8, "sha256")).toBe(b);
    expect(totp(keys.sha512, t * 1000, 8, "sha512")).toBe(c);
  });
  it("hotp gives the RFC 4226 values for the first counters", () => {
    expect(["755224", "287082", "359152"]).toEqual([0, 1, 2].map((n) => hotp(keys.sha1, n)));
  });
});

describe("base32", () => {
  it("matches the RFC 4648 vectors, with no padding", () => {
    expect(base32Encode(Buffer.from("f"))).toBe("MY");
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Decode("MZXW6YTBOI")?.toString()).toBe("foobar");
  });
  it("round-trips 20 random bytes and refuses lower case and other characters", async () => {
    const { randomBytes } = await import("node:crypto");
    const b = randomBytes(20);
    expect(base32Decode(base32Encode(b))?.equals(b)).toBe(true);
    expect(base32Decode("my")).toBeUndefined();
    expect(base32Decode("M1")).toBeUndefined();
  });
});

describe("matchTotp", () => {
  const secret = base32Encode(Buffer.from("12345678901234567890"));
  const at = (n: number) => totp(keyOf(secret), NOW + n * STEP);
  it("accepts one step either side and refuses two", () => {
    const now = Math.floor(NOW / STEP);
    expect(matchTotp(secret, at(0), NOW)).toBe(now);
    expect(matchTotp(secret, at(-1), NOW)).toBe(now - 1);
    expect(matchTotp(secret, at(1), NOW)).toBe(now + 1);
    expect(matchTotp(secret, at(2), NOW)).toBeUndefined();
    expect(matchTotp(secret, at(-2), NOW)).toBeUndefined();
  });
  it("refuses a step that is not later than the last one used", () => {
    const now = Math.floor(NOW / STEP);
    expect(matchTotp(secret, at(0), NOW, now)).toBeUndefined();
    expect(matchTotp(secret, at(-1), NOW, now)).toBeUndefined();
    expect(matchTotp(secret, at(1), NOW, now)).toBe(now + 1);
  });
  it("refuses codes of 5 or 7 digits and codes with other characters", () => {
    expect(matchTotp(secret, at(0).slice(1), NOW)).toBeUndefined();
    expect(matchTotp(secret, `${at(0)}0`, NOW)).toBeUndefined();
    expect(matchTotp(secret, "abcdef", NOW)).toBeUndefined();
  });
  it("makes an otpauth link with the issuer, the key and the fixed settings", () => {
    const uri = otpauthUri(secret, "a@example.com");
    expect(uri).toContain("otpauth://totp/");
    expect(uri).toContain(`secret=${secret}`);
    expect(uri).toContain("issuer=Spaghetti%20Code%20Foundry");
    expect(uri).toContain("algorithm=SHA1&digits=6&period=30");
  });
});

describe("turning the factor on", () => {
  it("gives a different key at each start and refuses a start while on", async () => {
    fresh();
    const u = await person("ann");
    const a = startEnrollment(u.id, NOW).secret;
    expect(startEnrollment(u.id, NOW).secret).not.toBe(a);
    expect(a).toMatch(/^[A-Z2-7]{32}$/);
    const { secret } = startEnrollment(u.id, NOW);
    confirmEnrollment(u.id, totp(keyOf(secret), NOW), u.id, undefined, NOW);
    expect(() => startEnrollment(u.id, NOW)).toThrow(SecondFactorError);
  });

  it("confirm gives ten unique codes, stores only their hashes and no pending key, and writes one line", async () => {
    fresh();
    const { u, codes } = await enrolled();
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
    const text = readFileSync(secondFactorsPath(), "utf8");
    const file = JSON.parse(text) as { factors: { recovery: string[] }[]; pending: unknown[] };
    expect(file.pending).toEqual([]);
    expect(file.factors[0]!.recovery).toHaveLength(10);
    for (const h of file.factors[0]!.recovery) expect(h).toMatch(/^[0-9a-f]{64}$/);
    for (const c of codes) expect(text).not.toContain(c.replace("-", ""));
    expect(await auditActions()).toContain("second-factor-on");
    expect(secondFactorStatus(u.id)).toEqual({ on: true, recoveryLeft: 10, required: false });
    expect(statSyncMode(secondFactorsPath())).toBe(0o600);
  });

  it("refuses a wrong code and a set-up that ran out, and changes nothing", async () => {
    fresh();
    const u = await person("ann");
    const { secret } = startEnrollment(u.id, NOW);
    const good = totp(keyOf(secret), NOW);
    expect(enrollmentCodeFits(u.id, good, NOW)).toBe(true);
    expect(enrollmentCodeFits(u.id, good, NOW + 11 * 60_000)).toBe(false);
    expect(confirmEnrollment(u.id, "000000", u.id, undefined, NOW)).toBeUndefined();
    expect(confirmEnrollment(u.id, good, u.id, undefined, NOW + 11 * 60_000)).toBeUndefined();
    expect(secondFactorStatus(u.id).on).toBe(false);
    expect(await auditActions()).not.toContain("second-factor-on");
  });

  it("refuses a changed password, a blocked account and a deleted account, and changes nothing", async () => {
    fresh();
    const u = await person("ann");
    const b = await person("bob");
    const c = await person("cy");
    await person("dee"); // keeps an admin
    const keys = [u, b, c].map((x) => ({ x, secret: startEnrollment(x.id, NOW).secret }));
    await setStatus(b.id, "blocked", { by: "cli" });
    deleteUser(c.id, { by: "cli" });
    const code = (i: number) => totp(keyOf(keys[i]!.secret), NOW);
    expect(confirmEnrollment(u.id, code(0), u.id, "scrypt$other", NOW)).toBeUndefined();
    expect(confirmEnrollment(b.id, code(1), b.id, undefined, NOW)).toBeUndefined();
    expect(confirmEnrollment(c.id, code(2), c.id, undefined, NOW)).toBeUndefined();
    expect([...secondFactorUsers()]).toEqual([]);
    expect(await auditActions()).not.toContain("second-factor-on");
  });
});

describe("using a code up", () => {
  it("the read-only check changes nothing", async () => {
    fresh();
    const { u, secret } = await enrolled();
    const before = readFileSync(secondFactorsPath(), "utf8");
    expect(secondFactorCodeFits(u.id, totp(keyOf(secret), NOW + STEP), NOW + STEP)).toBe("totp");
    expect(secondFactorCodeFits(u.id, "000000", NOW)).toBeUndefined();
    expect(readFileSync(secondFactorsPath(), "utf8")).toBe(before);
  });

  it("a TOTP code works once", async () => {
    fresh();
    const { u, secret, hash } = await enrolled();
    const t = NOW + STEP;
    const code = totp(keyOf(secret), t);
    expect(useSecondFactorCode(u.id, code, hash, t)).toEqual({ kind: "totp", recoveryLeft: 10 });
    expect(secondFactorCodeFits(u.id, code, t)).toBeUndefined();
    expect(useSecondFactorCode(u.id, code, hash, t)).toBeUndefined();
  });

  it("a recovery code works once, in any case and with or without the dash", async () => {
    fresh();
    const { u, codes, hash } = await enrolled();
    expect(useSecondFactorCode(u.id, codes[0]!.toLowerCase(), hash, NOW)).toEqual({ kind: "recovery", recoveryLeft: 9 });
    expect(useSecondFactorCode(u.id, codes[0]!, hash, NOW)).toBeUndefined();
    expect(useSecondFactorCode(u.id, ` ${codes[1]!.replace("-", "")} `, hash, NOW)).toEqual({ kind: "recovery", recoveryLeft: 8 });
    expect(secondFactorStatus(u.id).recoveryLeft).toBe(8);
  });

  it("a handled stop between the check and the use leaves the code valid", async () => {
    fresh();
    const { u, codes, hash } = await enrolled();
    expect(secondFactorCodeFits(u.id, codes[0]!, NOW)).toBe("recovery");
    const started = startSession(u.id, hash, undefined, { audit: true }); // the session is saved, the code not used
    expect(started).toBeDefined();
    expect(secondFactorCodeFits(u.id, codes[0]!, NOW)).toBe("recovery");
    expect(useSecondFactorCode(u.id, codes[0]!, hash, NOW)?.kind).toBe("recovery");
  });

  it("two checks both pass, but only the first use commits", async () => {
    fresh();
    const { u, codes, hash } = await enrolled();
    expect(secondFactorCodeFits(u.id, codes[0]!, NOW)).toBe("recovery");
    expect(secondFactorCodeFits(u.id, codes[0]!, NOW)).toBe("recovery");
    expect(useSecondFactorCode(u.id, codes[0]!, hash, NOW)).toBeDefined();
    expect(useSecondFactorCode(u.id, codes[0]!, hash, NOW)).toBeUndefined();
  });

  it("a lock that cannot be released after the commit keeps the commit and says so", async () => {
    const home = fresh();
    const { u, codes, hash } = await enrolled();
    const seen: StoreError[] = [];
    hook.failRelease = true;
    const r = useSecondFactorCode(u.id, codes[0]!, hash, NOW, (e) => seen.push(e));
    hook.failRelease = false;
    rmSync(join(home, "auth.lock"), { recursive: true, force: true }); // the failed release left it
    expect(r?.kind).toBe("recovery");
    expect(seen).toHaveLength(1);
    expect(useSecondFactorCode(u.id, codes[0]!, hash, NOW)).toBeUndefined();
  });

  it("a changed password, a block or a deletion leaves the file as it was", async () => {
    fresh();
    const { u, codes, hash, secret } = await enrolled();
    await person("bob");
    const before = readFileSync(secondFactorsPath(), "utf8");
    expect(useSecondFactorCode(u.id, codes[0]!, "scrypt$other", NOW)).toBeUndefined();
    await setStatus(u.id, "blocked", { by: "cli" });
    expect(useSecondFactorCode(u.id, codes[0]!, hash, NOW)).toBeUndefined();
    expect(useSecondFactorCode(u.id, totp(keyOf(secret), NOW + STEP), hash, NOW + STEP)).toBeUndefined();
    expect(readFileSync(secondFactorsPath(), "utf8")).toBe(before);
  });
});

describe("turning off, new codes, reset and the requirement", () => {
  it("turning off needs a right code, and the flag is read at the call", async () => {
    fresh();
    const { u, secret } = await enrolled();
    const t = NOW + STEP;
    expect(disableSecondFactor(u.id, "000000", t)).toBe(false);
    expect(secondFactorStatus(u.id).on).toBe(true);
    setSecondFactorRequired(true, u.id);
    expect(() => disableSecondFactor(u.id, totp(keyOf(secret), t), t)).toThrow(expect.objectContaining({ code: "required" }));
    setSecondFactorRequired(false, u.id);
    expect(disableSecondFactor(u.id, totp(keyOf(secret), t), t)).toBe(true);
    expect(secondFactorStatus(u.id).on).toBe(false);
    expect(await auditActions()).toContain("second-factor-off");
    expect(() => disableSecondFactor(u.id, "000000", t)).toThrow(expect.objectContaining({ code: "off" }));
  });

  it("new recovery codes replace all the old ones", async () => {
    fresh();
    const { u, codes, hash } = await enrolled();
    const fresh10 = newRecoveryCodes(u.id);
    expect(fresh10).toHaveLength(10);
    expect(useSecondFactorCode(u.id, codes[0]!, hash, NOW)).toBeUndefined();
    expect(useSecondFactorCode(u.id, fresh10[0]!, hash, NOW)?.kind).toBe("recovery");
    expect(await auditActions()).toContain("second-factor-codes");
    const other = await person("bob");
    expect(() => newRecoveryCodes(other.id)).toThrow(expect.objectContaining({ code: "off" }));
  });

  it("an admin reset writes the line with both ids, and a new set-up works afterwards", async () => {
    fresh();
    const { u } = await enrolled();
    const admin = await person("boss");
    expect(resetSecondFactor(admin.id, admin.id)).toBe(false);
    expect(resetSecondFactor(u.id, admin.id)).toBe(true);
    const lines: { action: string; by: string; userId?: string }[] = [];
    for await (const r of scanAudit()) lines.push(r);
    expect(lines.find((l) => l.action === "second-factor-reset")).toMatchObject({ by: admin.id, userId: u.id });
    expect(secondFactorStatus(u.id).on).toBe(false);
    expect(startEnrollment(u.id, NOW).secret).toMatch(/^[A-Z2-7]{32}$/);
  });

  it("the requirement writes a settings line and says false when unchanged", async () => {
    fresh();
    const a = await person("ann");
    expect(setSecondFactorRequired(true, a.id)).toBe(true);
    expect(setSecondFactorRequired(true, a.id)).toBe(false);
    expect(secondFactorRequired()).toBe(true);
    const lines: { action: string; target?: string; detail?: string }[] = [];
    for await (const r of scanAudit()) lines.push(r);
    expect(lines.find((l) => l.action === "settings-change")).toMatchObject({ target: "second-factor-required", detail: "off -> on" });
  });
});

describe("failures", () => {
  it("a log that cannot be written stops every change and leaves the file as it was", async () => {
    fresh();
    const { u, secret } = await enrolled();
    const admin = await person("boss");
    const pending = await person("cy");
    const key = startEnrollment(pending.id, NOW).secret;
    const before = readFileSync(secondFactorsPath(), "utf8");
    rmSync(auditPath(), { force: true });
    mkdirSync(auditPath()); // a folder: the log cannot be opened
    const t = NOW + STEP;
    expect(() => confirmEnrollment(pending.id, totp(keyOf(key), NOW), pending.id, undefined, NOW)).toThrow(StoreError);
    expect(() => disableSecondFactor(u.id, totp(keyOf(secret), t), t)).toThrow(StoreError);
    expect(() => newRecoveryCodes(u.id)).toThrow(StoreError);
    expect(() => resetSecondFactor(u.id, admin.id)).toThrow(StoreError);
    expect(() => setSecondFactorRequired(true, admin.id)).toThrow(StoreError);
    expect(readFileSync(secondFactorsPath(), "utf8")).toBe(before);
    rmSync(auditPath(), { recursive: true, force: true }); // the data catalogue check wants a file here, not a folder
  });

  it("a file that cannot be written leaves the old one, after the line", async () => {
    fresh();
    const { u } = await enrolled();
    const admin = await person("boss");
    const before = readFileSync(secondFactorsPath(), "utf8");
    mkdirSync(`${secondFactorsPath()}.tmp`);
    expect(() => resetSecondFactor(u.id, admin.id)).toThrow(StoreError);
    expect(readFileSync(secondFactorsPath(), "utf8")).toBe(before);
    rmSync(`${secondFactorsPath()}.tmp`, { recursive: true, force: true });
    expect(await auditActions()).toContain("second-factor-reset");
  });

  it("a broken file is a StoreError", () => {
    fresh();
    writeFileSync(secondFactorsPath(), "{ nope");
    expect(() => secondFactorUsers()).toThrow(StoreError);
    expect(() => secondFactorStatus("x")).toThrow(StoreError);
  });

  it("the entries of a deleted account are dropped on the next write", async () => {
    fresh();
    const { u } = await enrolled();
    const keep = await person("bob");
    deleteUser(u.id, { by: "cli" });
    setSecondFactorRequired(true, keep.id);
    expect(JSON.parse(readFileSync(secondFactorsPath(), "utf8")).factors).toEqual([]);
  });
});

describe("secondStepOf", () => {
  it("asks for a code with a factor, for a set-up when required, and never for provider or service accounts", async () => {
    fresh();
    const a = await person("ann");
    const b = await person("bob");
    const pick = (x: User) => ({ id: x.id, source: x.source, kind: x.kind });
    expect(secondStepOf(pick(a))).toBeUndefined();
    const { secret } = startEnrollment(a.id, NOW);
    confirmEnrollment(a.id, totp(keyOf(secret), NOW), a.id, undefined, NOW);
    expect(secondStepOf(pick(getUser(a.id)!))).toBe("code");
    setSecondFactorRequired(true, a.id);
    expect(secondStepOf(pick(b))).toBe("enroll");
    expect(secondStepOf({ ...pick(b), source: "provider" })).toBeUndefined();
    expect(secondStepOf({ ...pick(b), kind: "service" })).toBeUndefined();
  });
});

describe("SignInChallenges", () => {
  const item = { userId: "u", email: "a@example.com", verifiedHash: "h", breakGlass: false, mode: "code" as const, passwordTry: { giveBack: () => undefined } };
  it("works without arguments, finds a token, and drops it", () => {
    const c = new SignInChallenges();
    const t = c.add(item);
    expect(c.find(t)?.userId).toBe("u");
    c.drop(t);
    expect(c.find(t)).toBeUndefined();
  });
  it("a malformed or unknown token gives nothing", () => {
    const c = new SignInChallenges();
    c.add(item);
    for (const t of ["", "short", 5, undefined, "a".repeat(43)]) expect(c.find(t)).toBeUndefined();
  });
  it("an entry ends after five minutes", () => {
    let now = 1000;
    const c = new SignInChallenges({ now: () => now });
    const t = c.add(item);
    now += 5 * 60_000 - 1;
    expect(c.find(t)).toBeDefined();
    now += 1;
    expect(c.find(t)).toBeUndefined();
  });
  it("at the cap the expired go first, then the oldest", () => {
    let now = 0;
    const c = new SignInChallenges({ now: () => now, cap: 2 });
    const first = c.add(item);
    now = 10;
    const second = c.add(item);
    now = 20;
    const third = c.add(item);
    expect([c.find(first), c.find(second), c.find(third)].map(Boolean)).toEqual([false, true, true]);
    now = 5 * 60_000 + 15; // the second one ended
    const fourth = c.add(item);
    expect([c.find(second), c.find(third), c.find(fourth)].map(Boolean)).toEqual([false, true, true]);
  });
});

const statSyncMode = (path: string): number => statSync(path).mode & 0o777;

// The signing settings of a repository (#1818): the key check, the settings check, the file beside repos.json, the journal.
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepoSettingsSchema, checkRepoSettings } from "../src/auth/repo-settings.js";
import { RepoError, addRepo, allowRemotePush, getRepo, listAllRepos, recoverRepoSigning, removeRepo, reposPath, setRepoSettings, transferRepo } from "../src/auth/repos.js";
import { type PendingSigning, MAX_SIGNER, MAX_SIGNERS, SIGNER_TYPES, readSigning, settlePendingSigning, signerConflicts, signingPath, signingPendingPath, stricterSigning, validSignerKey } from "../src/auth/signing-settings.js";
import { sonarHoldPath, sonarHoldPendingPath } from "../src/auth/sonar-switch.js";
import { StoreError } from "../src/auth/store.js";
import { addCredential } from "../src/credentials/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

/** The files a save wrote, in order. */
const hook = vi.hoisted(() => ({ written: [] as string[], beforeWrite: undefined as ((path: string) => void) | undefined }));
// a folder on this machine is accepted without a git repository in it (the check itself is in local-repo.test.ts)
vi.mock("../src/auth/local-repo.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/auth/local-repo.js")>()), checkLocalPath: (p: string) => p }));
vi.mock("../src/auth/store.js", async (importOriginal) => {
  const store = await importOriginal<typeof import("../src/auth/store.js")>();
  return {
    ...store,
    writeJsonFile: (...args: Parameters<typeof store.writeJsonFile>) => {
      hook.beforeWrite?.(args[0]);
      store.writeJsonFile(...args);
      hook.written.push(args[0].slice(args[0].lastIndexOf("/") + 1));
    },
  };
});

const ANN = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const OK = { ownerOk: () => true };

// ---- keys built at run time ------------------------------------------------------------------------

const b64u = (s: unknown) => Buffer.from(String(s), "base64url");
const str = (b: Buffer | string) => {
  const buf = typeof b === "string" ? Buffer.from(b) : b;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.length);
  return Buffer.concat([len, buf]);
};
const blob = (...parts: (Buffer | string)[]) => Buffer.concat(parts.map(str));
const line = (type: string, b: Buffer) => `${type} ${b.toString("base64")}`;
const point = (curve: "P-256" | "P-384" | "P-521") => {
  const jwk = generateKeyPairSync("ec", { namedCurve: curve }).publicKey.export({ format: "jwk" });
  return Buffer.concat([Buffer.from([4]), b64u(jwk.x), b64u(jwk.y)]);
};
const ed25519 = () => b64u(generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x);

const edBlob = () => blob("ssh-ed25519", ed25519());
const edKey = () => line("ssh-ed25519", edBlob());

function allKeys(): Record<string, string> {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 }).publicKey.export({ format: "jwk" });
  return {
    "ssh-ed25519": edKey(),
    "ssh-rsa": line("ssh-rsa", blob("ssh-rsa", b64u(rsa.e), b64u(rsa.n))),
    "ecdsa-sha2-nistp256": line("ecdsa-sha2-nistp256", blob("ecdsa-sha2-nistp256", "nistp256", point("P-256"))),
    "ecdsa-sha2-nistp384": line("ecdsa-sha2-nistp384", blob("ecdsa-sha2-nistp384", "nistp384", point("P-384"))),
    "ecdsa-sha2-nistp521": line("ecdsa-sha2-nistp521", blob("ecdsa-sha2-nistp521", "nistp521", point("P-521"))),
    "sk-ssh-ed25519@openssh.com": line("sk-ssh-ed25519@openssh.com", blob("sk-ssh-ed25519@openssh.com", ed25519(), "ssh:")),
    "sk-ecdsa-sha2-nistp256@openssh.com": line("sk-ecdsa-sha2-nistp256@openssh.com", blob("sk-ecdsa-sha2-nistp256@openssh.com", "nistp256", point("P-256"), "ssh:")),
  };
}

describe("validSignerKey", () => {
  it("accepts a key of each of the 7 types", () => {
    const keys = allKeys();
    expect(Object.keys(keys).sort((a, b) => a.localeCompare(b))).toEqual([...SIGNER_TYPES].sort((a, b) => a.localeCompare(b)));
    for (const [type, key] of Object.entries(keys)) expect(validSignerKey(key), type).toBe(true);
  });

  it.each([
    ["an unknown type", () => line("ssh-dss", blob("ssh-dss", "a", "b", "c", "d"))],
    ["an ed25519 blob under another type", () => line("ssh-rsa", edBlob())],
    ["a blob cut short by one byte", () => line("ssh-ed25519", edBlob().subarray(0, -1))],
    ["a blob with a byte left over", () => line("ssh-ed25519", Buffer.concat([edBlob(), Buffer.from([1])]))],
    ["a blob with a whole string left over", () => line("ssh-ed25519", Buffer.concat([edBlob(), str("x")]))],
    ["base64 that is not canonical", () => `${edKey()}=`],
    ["base64 with other characters", () => "ssh-ed25519 !!!!"],
    ["an ed25519 key of 31 bytes", () => line("ssh-ed25519", blob("ssh-ed25519", Buffer.alloc(31, 1)))],
    ["a nistp384 point under nistp256", () => line("ecdsa-sha2-nistp256", blob("ecdsa-sha2-nistp256", "nistp384", point("P-384")))],
    ["a point of 64 bytes", () => line("ecdsa-sha2-nistp256", blob("ecdsa-sha2-nistp256", "nistp256", Buffer.concat([Buffer.from([4]), Buffer.alloc(63, 1)])))],
    ["a point that does not start with 4", () => line("ecdsa-sha2-nistp256", blob("ecdsa-sha2-nistp256", "nistp256", Buffer.concat([Buffer.from([3]), Buffer.alloc(64, 1)])))],
    ["a security key without its application", () => line("sk-ssh-ed25519@openssh.com", blob("sk-ssh-ed25519@openssh.com", ed25519()))],
    ["an RSA key without its modulus", () => line("ssh-rsa", blob("ssh-rsa", Buffer.from([1, 0, 1])))],
    ["a comment (three parts)", () => `${edKey()} me@example.invalid`],
    ["no space", () => "ssh-ed25519"],
    ["more than MAX_SIGNER characters", () => `ssh-rsa ${"A".repeat(MAX_SIGNER)}`],
    ["an empty text", () => ""],
  ])("refuses %s", (_name, make) => {
    expect(validSignerKey(make())).toBe(false);
  });

  it("refuses what is not text", () => {
    for (const v of [5, null, undefined, {}, [edKey()]]) expect(validSignerKey(v)).toBe(false);
  });
});

describe("checkRepoSettings: signing", () => {
  const id = randomUUID();
  const bad = (input: unknown) => {
    try {
      checkRepoSettings(input);
    } catch (e) {
      if (e instanceof RepoError) return e.message;
      throw e;
    }
    return "";
  };

  it("trims signing_key, and an empty value or null clears it", () => {
    expect(checkRepoSettings({ signing_key: `  ${id} ` })).toEqual({ signing_key: id });
    expect(checkRepoSettings({ signing_key: "" })).toEqual({});
    expect(checkRepoSettings({ signing_key: "  " })).toEqual({});
    expect(checkRepoSettings({ signing_key: null })).toEqual({});
    expect(bad({ signing_key: "x" })).toMatch(/^signing_key/);
    expect(bad({ signing_key: 5 })).toMatch(/^signing_key/);
  });

  it("stores require_signed only when true, and needs a signing key for it", () => {
    expect(checkRepoSettings({ signing_key: id, require_signed: true })).toEqual({ signing_key: id, require_signed: true });
    expect(checkRepoSettings({ signing_key: id, require_signed: false })).toEqual({ signing_key: id });
    expect(checkRepoSettings({ require_signed: null })).toEqual({});
    expect(bad({ require_signed: "yes" })).toMatch(/^require_signed must be true or false/);
    expect(bad({ require_signed: true })).toMatch(/^require_signed needs a signing_key/);
    expect(bad({ require_signed: true, signing_key: "" })).toMatch(/^require_signed needs a signing_key/);
  });

  it("trims the signers, drops the comment and the empty lines, and keeps a repeated key once", () => {
    const key = edKey();
    const other = allKeys()["ssh-rsa"]!;
    expect(checkRepoSettings({ signers: [`  ${key}   me@example.invalid `, "", "  ", `${key} other`, other] })).toEqual({ signers: [key, other] });
    expect(checkRepoSettings({ signers: [] })).toEqual({});
    expect(checkRepoSettings({ signers: null })).toEqual({});
  });

  it("refuses a cut key, a wrong type, a non-list and more than 50 signers", () => {
    expect(bad({ signers: [edKey().slice(0, -3)] })).toMatch(/SSH public key/);
    expect(bad({ signers: [line("ssh-rsa", edBlob())] })).toMatch(/SSH public key/);
    expect(bad({ signers: edKey() })).toMatch(/must be a list/);
    expect(bad({ signers: [5] })).toMatch(/must be text/);
    const many = Array.from({ length: 51 }, edKey);
    expect(bad({ signers: many })).toMatch(/at most 50/);
    expect(checkRepoSettings({ signers: many.slice(0, 50) }).signers).toHaveLength(50);
  });

  it("puts the signing keys last, and the stored schema refuses the requirement alone", () => {
    expect(Object.keys(checkRepoSettings({ signers: [edKey()], require_signed: true, signing_key: id, kind: "skill-library", mainBranch: "main" }))).toEqual(["mainBranch", "kind", "signing_key", "require_signed", "signers"]);
    expect(RepoSettingsSchema.safeParse({ require_signed: true }).success).toBe(false);
    expect(RepoSettingsSchema.safeParse({ require_signed: true, signing_key: id }).success).toBe(true);
  });
});

// ---- the files ------------------------------------------------------------------------------------

let home: string;
let saved: string | undefined;
let kc: FakeKeychain;

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "signing-settings-")));
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
  hook.written = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  hook.beforeWrite = undefined;
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const add = (name = "acme/widgets") => addRepo(ANN, name, OK).id;
const sshKey = (userId = ANN, name = "signing") =>
  addCredential({ userId, type: "ssh-key", name, secret: generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string }, OK).id;
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const unresolved = () => readdirSync(home).filter((n) => /^repo-signing\.unresolved\.[0-9a-f-]{36}\.json$/.test(n));
const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof RepoError) return e.code;
    throw e;
  }
  return "none";
};
const OLD_KEYS = ["testCommand", "docs", "protectedBranches", "mainBranch", "developBranch", "releaseRecipe", "release_tag", "questions", "kind", "pushRemote", "services", "bot_prs", "sonar", "sonar_draft"];

describe("storage", () => {
  it("reads a missing file as off, and a broken file as an error", () => {
    const id = add();
    expect(readSigning()).toEqual({});
    expect(getRepo(id)?.settings).toBeUndefined();
    writeFileSync(signingPath(), "{");
    expect(() => readSigning()).toThrow(StoreError);
    expect(() => getRepo(id)).toThrow(StoreError);
    expect(() => setRepoSettings(id, { mainBranch: "dev" })).toThrow(StoreError);
    expect(readJson(reposPath()).repos[0].settings).toBeUndefined();
  });

  it("keeps the signing fields out of repos.json and reads them back from repo-signing.json", () => {
    const id = add();
    const key = sshKey();
    const signer = edKey();
    const out = setRepoSettings(id, { mainBranch: "dev", signing_key: key, require_signed: true, signers: [`${signer} me`] });
    expect(out.repo.settings).toEqual({ mainBranch: "dev", signing_key: key, require_signed: true, signers: [signer] });
    const stored = readJson(reposPath()).repos[0].settings as Record<string, unknown>;
    expect(stored).toEqual({ mainBranch: "dev" });
    expect(Object.keys(stored).every((k) => OLD_KEYS.includes(k))).toBe(true);
    expect(readJson(signingPath())).toEqual({ version: 1, repos: { [id]: { signing_key: key, require_signed: true, signers: [signer] } } });
    expect(getRepo(id)?.settings).toEqual(out.repo.settings);
    expect(listAllRepos()[0]?.settings).toEqual(out.repo.settings);
    expect(RepoSettingsSchema.safeParse(out.repo.settings).success).toBe(true);
    // clearing the settings removes the entry; the file with no entry is the same as none
    setRepoSettings(id, {});
    expect(getRepo(id)?.settings).toBeUndefined();
    expect(readJson(signingPath())).toEqual({ version: 1, repos: {} });
    expect(readJson(reposPath()).repos[0].settings).toBeUndefined();
  });

  it.each([["is missing", undefined], ["is empty", { version: 1, repos: {} }]])("ignores signing fields inline in repos.json when the signing file %s", (_name, file) => {
    const id = add();
    const key = sshKey();
    setRepoSettings(id, { mainBranch: "dev" });
    const stored = readJson(reposPath());
    stored.repos[0].settings = { mainBranch: "dev", signing_key: key, require_signed: true, signers: [edKey()] };
    writeFileSync(reposPath(), JSON.stringify(stored));
    if (file) writeFileSync(signingPath(), JSON.stringify(file));
    expect(getRepo(id)?.settings).toEqual({ mainBranch: "dev" });
    expect(listAllRepos()[0]?.settings).toEqual({ mainBranch: "dev" });
    // only inline signing fields: the record has no settings at all
    stored.repos[0].settings = { require_signed: true, signing_key: key };
    writeFileSync(reposPath(), JSON.stringify(stored));
    expect(getRepo(id)?.settings).toBeUndefined();
  });

  it("refuses a key that is not an SSH key of the record's owner, and writes nothing", () => {
    const id = add();
    const token = addCredential({ userId: ANN, type: "token", name: "a token", secret: "x".repeat(30) }, OK).id;
    const theirs = sshKey(BOB, "theirs");
    for (const bad of [token, theirs, randomUUID()]) {
      expect(codeOf(() => setRepoSettings(id, { signing_key: bad }))).toBe("bad-settings");
    }
    expect(existsSync(signingPath())).toBe(false);
    expect(getRepo(id)?.settings).toBeUndefined();
  });

  it("allowRemotePush refuses another account's key too", () => {
    // the folder check is replaced by a fake: no git repository is made
    const dir = "/signing-settings-test/project";
    const r = addRepo(ANN, { url: dir, method: "local" }, OK);
    const theirs = sshKey(BOB, "theirs");
    expect(codeOf(() => allowRemotePush(r.id, ANN, { signing_key: theirs }))).toBe("bad-settings");
    expect(existsSync(signingPath())).toBe(false);
    expect(getRepo(r.id)?.settings).toBeUndefined();
    const mine = sshKey(ANN, "mine");
    expect(allowRemotePush(r.id, ANN, { signing_key: mine }).repo.settings).toEqual({ signing_key: mine, pushRemote: true });
    expect(readSigning()[r.id]).toEqual({ signing_key: mine });
  });

  it("refuses a transfer while the repository has a signing key, and allows it once the key is cleared", () => {
    const id = add();
    const mine = sshKey();
    setRepoSettings(id, { signing_key: mine, require_signed: true, signers: [edKey()] });
    const findOwner = () => ({ id: BOB, status: "active" as const });
    expect(codeOf(() => transferRepo(id, "bob@example.com", { findOwner }))).toBe("bad-settings");
    expect(getRepo(id)?.owner).toBe(ANN);
    expect(readSigning()[id]?.signing_key).toBe(mine);
    setRepoSettings(id, {});
    expect(transferRepo(id, "bob@example.com", { findOwner }).repo.owner).toBe(BOB);
    expect(getRepo(id)?.settings).toBeUndefined();
    expect(readSigning()).toEqual({});
  });

  it("writes only repo-signing.json for a signing-only change: no journal, repos.json untouched", () => {
    const id = add();
    const key = sshKey();
    setRepoSettings(id, { mainBranch: "dev" });
    const text = readFileSync(reposPath(), "utf8");
    hook.written = [];
    setRepoSettings(id, { mainBranch: "dev", signing_key: key, require_signed: true });
    expect(hook.written).toEqual(["repo-signing.json"]);
    expect(readFileSync(reposPath(), "utf8")).toBe(text);
    expect(existsSync(signingPendingPath())).toBe(false);
    hook.written = [];
    setRepoSettings(id, { mainBranch: "dev" });
    expect(hook.written).toEqual(["repo-signing.json"]);
    expect(readFileSync(reposPath(), "utf8")).toBe(text);
  });

  it("covers the signing file and the hold by one journal, and removes it", () => {
    const id = add();
    const key = sshKey();
    const files: string[] = [];
    hook.beforeWrite = (path) => files.push(path.slice(path.lastIndexOf("/") + 1));
    setRepoSettings(id, { signing_key: key, sonar_draft: "on" });
    expect(files.filter((f) => f.endsWith(".pending.json"))).toEqual(["repo-signing.pending.json"]);
    expect(existsSync(signingPendingPath())).toBe(false);
    expect(existsSync(sonarHoldPendingPath())).toBe(false);
    expect(readJson(sonarHoldPath()).on).toEqual([id]);
    expect(getRepo(id)?.settings).toEqual({ sonar_draft: "on", signing_key: key });
    // signing and records change: one journal; the hold alone and the records: the hold's own
    files.length = 0;
    setRepoSettings(id, { signing_key: key, sonar_draft: "on", mainBranch: "dev" });
    expect(files).toContain("repos.json");
    expect(files).not.toContain("repo-signing.pending.json");
    files.length = 0;
    setRepoSettings(id, { mainBranch: "dev", sonar_draft: "off" });
    expect(files).toContain("repo-signing.pending.json");
    expect(getRepo(id)?.settings).toEqual({ mainBranch: "dev" });
    expect(readJson(sonarHoldPath()).on).toEqual([]);
  });

  it("drops the entry of a removed repository and keeps the other", () => {
    const a = add("acme/one");
    const b = add("acme/two");
    const key = sshKey();
    setRepoSettings(a, { signing_key: key });
    setRepoSettings(b, { signing_key: key, signers: [edKey()] });
    expect(Object.keys(readSigning()).sort((x, y) => x.localeCompare(y))).toEqual([a, b].sort((x, y) => x.localeCompare(y)));
    removeRepo(ANN, a);
    expect(Object.keys(readSigning())).toEqual([b]);
    expect(getRepo(b)?.settings?.signing_key).toBe(key);
    expect(existsSync(signingPendingPath())).toBe(false);
  });

  it("puts the signing file back when repos.json cannot be written, and leaves no record", () => {
    const id = add();
    const key = sshKey();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mkdirSync(join(`${reposPath()}.tmp`, "x"), { recursive: true });
    expect(() => setRepoSettings(id, { signing_key: key, mainBranch: "dev" })).toThrow(StoreError);
    rmSync(`${reposPath()}.tmp`, { recursive: true });
    expect(readSigning()).toEqual({});
    expect(existsSync(signingPendingPath())).toBe(false);
    expect(getRepo(id)?.settings).toBeUndefined();
  });
});

describe("a left-over record", () => {
  const sha = (c: string) => c.repeat(64);
  const kid = randomUUID();
  const rid = randomUUID();
  const signer = edKey();
  const on = { [rid]: { signing_key: kid, require_signed: true as const, signers: [signer] } };
  const record: PendingSigning = { version: 1, before: on, after: {}, reposBefore: sha("1"), reposAfter: sha("2"), reposFileBefore: "old", reposFileAfter: "new" };
  const before = { sha: sha("1"), file: "old" };
  const after = { sha: sha("2"), file: "new" };
  const other = { sha: sha("3"), file: "other" };
  const narrowed = { [rid]: { signing_key: kid, require_signed: true as const } };

  it.each([
    ["the records were written", {}, after, "completed", {}],
    ["the records were not written", {}, before, "undone", on],
    ["the signing file was not written", on, before, "undone", on],
    ["the records were changed by something else", {}, other, "left", narrowed],
    ["the old text was written again by something else", {}, { ...before, file: "other" }, "left", narrowed],
    ["the records cannot be read", {}, undefined, "waiting", {}],
    ["the signing file holds a third state", { [rid]: { signers: [signer] } }, after, "left", narrowed],
  ])("%s", (_name, current, repos, outcome, map) => {
    expect(settlePendingSigning(record, current, repos)).toMatchObject({ outcome, map });
  });

  it("names the repository whose allowed signers differ, and none when they agree as sets", () => {
    expect(settlePendingSigning(record, {}, other).conflicts).toEqual([rid]);
    const same = { ...record, before: { [rid]: { signing_key: kid, signers: [signer] } }, after: { [rid]: { signers: [signer, signer] } } };
    expect(settlePendingSigning(same, { [rid]: { signers: [signer] } }, other)).not.toHaveProperty("conflicts");
    const b = edKey();
    const order = { ...record, before: { [rid]: { signers: [signer, b] } }, after: { [rid]: { signers: [b, signer] } } };
    // the two lists agree as sets (order does not count): no conflict between them
    expect(signerConflicts(order.before, order.after)).toEqual([]);
    expect(signerConflicts(order.before, order.after, { [rid]: { signers: [signer, b, signer] } })).toEqual([]);
  });

  it("finishes a change that leaves repos.json alone once the signing file is written, and covers the hold", () => {
    const only = { ...record, reposAfter: record.reposBefore, holdBefore: ["a"], holdAfter: ["a", "b"] };
    const done = settlePendingSigning(only, {}, undefined);
    expect(done.outcome).toBe("completed");
    expect([...(done.hold ?? [])]).toEqual(["a", "b"]);
    const undone = settlePendingSigning(only, on, undefined);
    expect(undone.outcome).toBe("undone");
    expect([...(undone.hold ?? [])]).toEqual(["a"]);
    expect(settlePendingSigning({ ...only, holdBefore: null }, on, undefined).hold).toEqual(new Set());
  });

  const write = (p: unknown) => writeFileSync(signingPendingPath(), JSON.stringify(p));

  it("keeps the stricter state and sets the record aside when the files do not explain it", () => {
    const id = add();
    const rec = { ...record, before: { [id]: on[rid] }, after: {} };
    write(rec);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(getRepo(id)?.settings).toEqual({ signing_key: kid, require_signed: true });
    expect(existsSync(signingPendingPath())).toBe(false);
    expect(unresolved()).toHaveLength(1);
    expect(readSigning()).toEqual({ [id]: { signing_key: kid, require_signed: true } });
  });

  it("sets a broken record aside and logs it", () => {
    const id = add();
    writeFileSync(signingPendingPath(), "{");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(getRepo(id)?.settings).toBeUndefined();
    expect(existsSync(signingPendingPath())).toBe(false);
    expect(unresolved()).toHaveLength(1);
    expect(log.mock.calls.join("\n")).toContain("repo-signing.pending.json was broken");
  });

  it("does not trust repos.json when it is not the file the record names, so the signing stays on", () => {
    const id = add();
    const key = sshKey();
    setRepoSettings(id, { mainBranch: "dev" });
    const text = readFileSync(reposPath(), "utf8");
    // the signing file is written and the text of repos.json is the old one, but it is another file (an older writer)
    const sha1 = createHash("sha256").update(text).digest("hex");
    const entry = { signing_key: key };
    writeFileSync(signingPath(), JSON.stringify({ version: 1, repos: { [id]: entry } }));
    write({ version: 1, before: {}, after: { [id]: entry }, reposBefore: sha1, reposAfter: sha("9"), reposFileBefore: "not the file" });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // the file is not the one the record names: nothing proves either way, and the signing stays on
    expect(getRepo(id)?.settings).toEqual({ mainBranch: "dev", signing_key: key });
    expect(unresolved()).toHaveLength(1);
  });
});

describe("recovery of two signer lists that do not fit together", () => {
  const kid = randomUUID();
  const rid = randomUUID();
  const entry = (signers: string[]) => ({ [rid]: { signing_key: kid, require_signed: true as const, signers } });

  it("keeps only the signers every state allows, in the order of the first", () => {
    const [a, b, c] = [edKey(), edKey(), edKey()] as [string, string, string];
    expect(stricterSigning(entry([a, b]), entry([b, a, c]))[rid]?.signers).toEqual([a, b]);
    const ours = Array.from({ length: MAX_SIGNERS }, edKey);
    const theirs = Array.from({ length: MAX_SIGNERS }, edKey);
    const none = stricterSigning(entry(ours), entry(theirs))[rid];
    expect(none?.signers).toBeUndefined();
    expect(none).toMatchObject({ signing_key: kid, require_signed: true });
  });

  it("recovers a key rotation that removed a signer without restoring it", () => {
    const id = add();
    const [a, b, c] = [edKey(), edKey(), edKey()] as [string, string, string];
    const sha = (ch: string) => ch.repeat(64);
    const state = (signers: string[]) => ({ [id]: { signing_key: kid, signers } });
    writeFileSync(signingPath(), JSON.stringify({ version: 1, repos: state([a, c]) }));
    const journal: PendingSigning = { version: 1, before: state([a, b]), after: state([a, c]), reposBefore: sha("1"), reposAfter: sha("2"), reposFileBefore: "old", reposFileAfter: "new" };
    writeFileSync(signingPendingPath(), JSON.stringify(journal));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(recoverRepoSigning()).toBe("left");
    expect(readSigning()[id]?.signers).toEqual([a]);
    expect(existsSync(signingPendingPath())).toBe(false);
    expect(unresolved()).toHaveLength(1);
    const text = log.mock.calls.join("\n");
    expect(text).toContain(id);
    expect(text).toContain("allowed signers");
  });

  describe("that stops halfway", () => {
    let id: string;
    let a: string;
    let b: string;
    let log: { mock: { calls: unknown[][] }; mockClear: () => unknown };
    const wanted = () => ({ [id]: { signing_key: kid, require_signed: true, signers: [a] } });

    // B was removed by the save; the file is a third state: key and requirement gone, and C allowed. `repos.json` is the
    // one from before the save, so taking the narrowed list for the save's own would undo it and bring B back.
    beforeEach(() => {
      id = add();
      a = edKey();
      b = edKey();
      writeFileSync(signingPath(), JSON.stringify({ version: 1, repos: { [id]: { signers: [a, edKey()] } } }));
      const st = statSync(reposPath());
      const on = (signers: string[]) => ({ [id]: { signing_key: kid, require_signed: true as const, signers } });
      const journal: PendingSigning = {
        version: 1,
        before: on([a, b]),
        after: on([a]),
        reposBefore: createHash("sha256").update(readFileSync(reposPath())).digest("hex"),
        reposAfter: "2".repeat(64),
        reposFileBefore: `${st.ino}:${st.size}:${st.mtimeMs}`,
        holdBefore: [],
        holdAfter: [id],
      };
      expect(settlePendingSigning(journal, on([a]), { sha: journal.reposBefore, file: journal.reposFileBefore }).outcome).toBe("undone");
      writeFileSync(signingPendingPath(), JSON.stringify(journal));
      log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    });

    const failAt = (name: string) => {
      hook.beforeWrite = (path) => {
        if (path.slice(path.lastIndexOf("/") + 1).startsWith(name)) throw new StoreError("cannot-write", path, "disk full");
      };
    };

    it.each(["repo-signing.unresolved.", "repo-signing.pending.json", "repo-signing.json"])("a failed write of %s: reads are strict, and the next run finishes", (name) => {
      failAt(name);
      expect(() => recoverRepoSigning()).toThrow("disk full");
      expect(existsSync(signingPendingPath())).toBe(true);
      expect(getRepo(id)?.settings).toEqual(wanted()[id]);
      // nothing can be saved over an unfinished change
      expect(() => setRepoSettings(id, { mainBranch: "dev" })).toThrow("disk full");
      hook.beforeWrite = undefined;
      expect(recoverRepoSigning()).toBe("left");
      expect(readSigning()).toEqual(wanted());
      expect(existsSync(signingPendingPath())).toBe(false);
      expect(unresolved()).toHaveLength(1);
      expect(readJson(join(home, unresolved()[0]!)).before[id].signers).toEqual([a, b]);
      expect(recoverRepoSigning()).toBe("none");
    });

    /** Everything is written, and only the removal of the record is missing. */
    const stoppedBeforeTheEnd = () => {
      failAt("repo-signing.json");
      expect(() => recoverRepoSigning()).toThrow("disk full");
      hook.beforeWrite = undefined;
      const record = readFileSync(signingPendingPath(), "utf8");
      recoverRepoSigning();
      writeFileSync(signingPendingPath(), record);
      log.mockClear();
      return JSON.parse(record) as PendingSigning;
    };

    it("a stop before the record is removed: the same signers, one kept record, the conflict logged again, the hold unchanged", () => {
      stoppedBeforeTheEnd();
      expect(recoverRepoSigning()).toBe("left");
      expect(readSigning()).toEqual(wanted());
      expect(existsSync(signingPendingPath())).toBe(false);
      expect(unresolved()).toHaveLength(1);
      expect(existsSync(sonarHoldPath())).toBe(false);
      const text = log.mock.calls.join("\n");
      expect(text).toContain(`the allowed signers of ${id} differ`);
      expect(text).toContain(unresolved()[0]);
    });

    it("an older version, which does not know `decided`, finishes it the same way, and its later save stays", () => {
      const { decided, ...old } = stoppedBeforeTheEnd();
      expect(decided?.conflicts).toEqual([id]);
      const settled = settlePendingSigning(old, readSigning(), undefined);
      expect(settled).toEqual({ outcome: "completed", map: wanted() });
      // the older version removes the record before it saves, so nothing is left to replay over its save
      rmSync(signingPendingPath());
      const later = { [id]: { signing_key: kid } };
      writeFileSync(signingPath(), JSON.stringify({ version: 1, repos: later }));
      expect(getRepo(id)?.settings).toEqual(later[id]);
      expect(recoverRepoSigning()).toBe("none");
      expect(readSigning()).toEqual(later);
    });
  });

  it("recovers a journal of two disjoint 50-signer lists into a file that reads back", () => {
    const id = add();
    const ours = Array.from({ length: MAX_SIGNERS }, edKey);
    const theirs = Array.from({ length: MAX_SIGNERS }, edKey);
    const sha = (c: string) => c.repeat(64);
    const state = (signers: string[]) => ({ [id]: { signing_key: kid, require_signed: true, signers } });
    // the file is neither state of the journal: the recovery has to merge them, and the union does not fit
    writeFileSync(signingPath(), JSON.stringify({ version: 1, repos: state([ours[0]!]) }));
    const journal: PendingSigning = { version: 1, before: state(ours), after: state(theirs), reposBefore: sha("1"), reposAfter: sha("2"), reposFileBefore: "old", reposFileAfter: "new" };
    writeFileSync(signingPendingPath(), JSON.stringify(journal));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(recoverRepoSigning()).toBe("left");
    expect(existsSync(signingPendingPath())).toBe(false);
    expect(readSigning()[id]?.signers).toBeUndefined();
    expect(getRepo(id)?.settings).toEqual({ signing_key: kid, require_signed: true });
  });
});

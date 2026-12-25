import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { localRepoName } from "../src/auth/local-name.js";
import { CredentialError } from "../src/credentials/store.js";
import { removeSignInDir, signDir, signInDir } from "../src/engine/repo-access.js";
import {
  SIGN_NOT_READY,
  SIGNING_BAD_NAME,
  SIGNING_CONTAINER,
  SIGNING_KEY_LOCKED,
  SIGNING_KEY_MISSING,
  SIGNING_KEY_UNREADABLE,
  SIGNING_NO_KEYGEN,
  SIGNING_NO_OWNER,
  SIGNING_NO_RECORD,
  SIGNING_OFF,
  SIGNING_UNREADABLE,
  SigningError,
  type SigningSources,
  allowedSignersText,
  prepareSignStep,
  publicKeyOf,
  removeSignDir,
  signEnv,
  signRefusal,
  signingFor,
} from "../src/engine/repo-signing.js";

const u32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const fakePublic = (fill: number) =>
  `ssh-ed25519 ${Buffer.concat([u32(11), Buffer.from("ssh-ed25519"), u32(32), Buffer.alloc(32, fill)]).toString("base64")}`;
const KEY_A = fakePublic(1);
const KEY_B = fakePublic(2);
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const KEY_ID = "33333333-3333-4333-8333-333333333333";

type Rec = { id: string; url: string; owner?: string; method?: string; settings?: { signing_key?: string; signers?: string[]; require_signed?: true } };
const rec = (over: Partial<Rec> = {}): Rec => ({ id: "aaaaaaaa-1111-4111-8111-111111111111", url: "https://github.com/acme/app", owner: OWNER, method: "none", settings: { signing_key: KEY_ID }, ...over });
const sources = (records: Rec[], extra: Partial<SigningSources> = {}): SigningSources => ({
  records: () => records,
  credentials: () => [{ id: KEY_ID, type: "ssh-key" }],
  secret: () => "fake private key text\n",
  ...extra,
});
const never = (what: string) => () => {
  throw new Error(`${what} must not be called`);
};

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "scf-sign-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("signingFor", () => {
  it("is off without a name, without a record and with an own record without a key", () => {
    expect(signingFor(OWNER, undefined, sources([rec()]))).toEqual(SIGNING_OFF);
    expect(signingFor(OWNER, "", sources([rec()]))).toEqual(SIGNING_OFF);
    expect(signingFor(OWNER, "acme/app", sources([]))).toEqual(SIGNING_OFF);
    expect(signingFor(OWNER, "acme/app", sources([rec({ settings: {} })]))).toEqual(SIGNING_OFF);
  });

  it("is on with the key and the signers, for any case and a .git suffix", () => {
    const r = rec({ url: "https://github.com/Acme/App.git", settings: { signing_key: KEY_ID, signers: [KEY_B] } });
    expect(signingFor(OWNER, "acme/app", sources([r]))).toEqual({ kind: "on", key: "fake private key text\n", signers: [KEY_B] });
  });

  it("carries 'require signed commits' as required: true, only with a key", () => {
    const on = signingFor(OWNER, "acme/app", sources([rec({ settings: { signing_key: KEY_ID, require_signed: true } })]));
    expect(on).toEqual({ kind: "on", key: "fake private key text\n", signers: [], required: true });
    const plain = signingFor(OWNER, "acme/app", sources([rec()]));
    expect(plain.kind === "on" && "required" in plain).toBe(false);
  });

  it("refuses (never off) a record that requires signed commits and has no key", () => {
    expect(signingFor(OWNER, "acme/app", sources([rec({ settings: { require_signed: true } })]))).toEqual({ kind: "refused", reason: SIGNING_KEY_MISSING });
  });

  it("refuses without an owner or without an own record only when signing is on for a record", () => {
    expect(signingFor(undefined, "acme/app", sources([rec()]))).toEqual({ kind: "refused", reason: SIGNING_NO_OWNER });
    expect(signingFor(undefined, "acme/app", sources([rec({ settings: {} })]))).toEqual(SIGNING_OFF);
    expect(signingFor(OTHER, "acme/app", sources([rec()]))).toEqual({ kind: "refused", reason: SIGNING_NO_RECORD });
    expect(signingFor(OTHER, "acme/app", sources([rec({ settings: {} })]))).toEqual(SIGNING_OFF);
  });

  it("refuses an invalid name before it reads anything", () => {
    const src: SigningSources = { records: never("records"), credentials: never("credentials"), secret: never("secret") };
    for (const name of ["../x", "a b", "local:..", "acme/app/extra"]) {
      expect(signingFor(OWNER, name, src)).toEqual({ kind: "refused", reason: SIGNING_BAD_NAME });
    }
  });

  it("does not match records without a GitHub name by undefined === undefined", () => {
    const odd = rec({ url: "file:///tmp/nothing", method: "local" });
    expect(signingFor(OWNER, "acme/app", sources([odd]))).toEqual(SIGNING_OFF);
  });

  it("matches a local name only with its own local record", () => {
    const local = rec({ id: "bbbbbbbb-1111-4111-8111-111111111111", url: "/tmp/my-project", method: "local" });
    const name = localRepoName(local);
    expect(signingFor(OWNER, name, sources([local]))).toMatchObject({ kind: "on" });
    expect(signingFor(OWNER, name, sources([rec()]))).toEqual(SIGNING_OFF);
  });

  it("refuses with a reason when the key or the records cannot be read", () => {
    expect(signingFor(OWNER, "acme/app", sources([rec()], { credentials: () => [] }))).toEqual({ kind: "refused", reason: SIGNING_KEY_MISSING });
    expect(signingFor(OWNER, "acme/app", sources([rec()], { credentials: () => [{ id: KEY_ID, type: "token" }] }))).toEqual({ kind: "refused", reason: SIGNING_KEY_MISSING });
    const gone = () => {
      throw new CredentialError("not-found", "no such credential");
    };
    expect(signingFor(OWNER, "acme/app", sources([rec()], { secret: gone }))).toEqual({ kind: "refused", reason: SIGNING_KEY_MISSING });
    const broken = () => {
      throw new Error("keychain is locked");
    };
    expect(signingFor(OWNER, "acme/app", sources([rec()], { secret: broken }))).toEqual({ kind: "refused", reason: SIGNING_KEY_UNREADABLE });
    expect(signingFor(OWNER, "acme/app", sources([rec()], { records: broken }))).toEqual({ kind: "refused", reason: SIGNING_UNREADABLE });
  });
});

describe("signRefusal", () => {
  const on = { kind: "on", key: "k", signers: [] } as const;
  it("is nothing when signing is off, even in a container", () => {
    expect(signRefusal(SIGNING_OFF, { container: true, dockerImage: true })).toBeUndefined();
    expect(signRefusal(on, { container: false, dockerImage: false })).toBeUndefined();
  });
  it("refuses signing in a run container or a Docker image", () => {
    expect(signRefusal(on, { container: true, dockerImage: false })).toBe(SIGNING_CONTAINER);
    expect(signRefusal(on, { container: false, dockerImage: true })).toBe(SIGNING_CONTAINER);
  });
  it("gives the reason of a refused lookup", () => {
    expect(signRefusal({ kind: "refused", reason: "why" }, { container: true, dockerImage: false })).toBe("why");
  });
});

describe("allowedSignersText", () => {
  it("lists the key first, then the valid signers once", () => {
    expect(allowedSignersText(KEY_A, [KEY_B, KEY_A, "not a key", KEY_B])).toBe(`* namespaces="git" ${KEY_A}\n* namespaces="git" ${KEY_B}\n`);
  });
});

describe("signEnv", () => {
  const entries = (env: Record<string, string | undefined>) => {
    const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
    return Array.from({ length: n }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
  };
  it("adds eight entries from count 0 and the switches", () => {
    const out = signEnv("/r/sign", {});
    expect(out.GIT_CONFIG_COUNT).toBe("8");
    expect(out.GIT_CONFIG_PARAMETERS).toBe("");
    expect(out.FACTORY_SIGNING).toBe("on");
    expect(out.SCF_SIGNING).toBe("on");
    expect(entries(out)).toEqual([
      ["gpg.format", "ssh"],
      ["user.signingKey", "/r/sign/key"],
      ["commit.gpgSign", "true"],
      ["tag.gpgSign", "true"],
      ["gpg.ssh.allowedSignersFile", "/r/sign/allowed_signers"],
      ["gpg.ssh.program", expect.stringContaining("ssh-keygen")],
      ["core.fsmonitor", "false"],
      ["core.hooksPath", "/r/sign/hooks"],
    ]);
  });
  it.each(["core.hooksPath", "CORE.HOOKSPATH"])("keeps an earlier %s entry and adds no other", (name) => {
    const out = signEnv("/r/sign", { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: name, GIT_CONFIG_VALUE_0: "/elsewhere" });
    expect(out.GIT_CONFIG_COUNT).toBe("8");
    expect(out.GIT_CONFIG_KEY_0).toBeUndefined(); // only the new entries are returned; entry 0 stays as it was
    expect(out.GIT_CONFIG_KEY_1).toBe("gpg.format");
    expect(Object.values(out)).not.toContain("core.hooksPath");
    expect(Object.values(out)).not.toContain("/r/sign/hooks");
  });
});

describe("removeSignDir and removeSignInDir", () => {
  const make = () => {
    const run = join(tmp, "run");
    mkdirSync(join(signDir(run), "hooks"), { recursive: true });
    writeFileSync(join(signDir(run), "key"), "KEYTEXT\n");
    return run;
  };
  /** Removes everything except the given folder, which throws. */
  const stuck = (folder: string) => (path: string) => {
    if (path === folder) throw new Error("busy");
    rmSync(path, { recursive: true, force: true });
  };

  it("is true when nothing is there", () => {
    expect(removeSignDir(join(tmp, "none"))).toBe(true);
    expect(removeSignInDir(join(tmp, "none"))).toBe(true);
  });

  it("removes the key first and returns false when the folder cannot be removed", () => {
    const run = make();
    expect(removeSignDir(run, stuck(signDir(run)))).toBe(false);
    expect(existsSync(join(signDir(run), "key"))).toBe(false);
    expect(removeSignDir(run)).toBe(true);
    expect(existsSync(signDir(run))).toBe(false);
  });

  it("removeSignInDir also removes sign/key first when the folder is stuck", () => {
    const run = make();
    writeFileSync(join(signInDir(run), "key"), "KEYTEXT\n");
    expect(removeSignInDir(run, stuck(signInDir(run)))).toBe(false);
    expect(existsSync(join(signDir(run), "key"))).toBe(false);
    expect(existsSync(join(signInDir(run), "key"))).toBe(false);
  });

  it("never follows a sign link out of the run folder", () => {
    const run = join(tmp, "run");
    const outside = join(tmp, "outside");
    mkdirSync(signInDir(run), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "key"), "OUTSIDE\n");
    symlinkSync(outside, signDir(run));
    expect(removeSignDir(run)).toBe(true);
    expect(readFileSync(join(outside, "key"), "utf8")).toBe("OUTSIDE\n");
    symlinkSync(outside, signDir(run));
    expect(removeSignInDir(run)).toBe(true);
    expect(readFileSync(join(outside, "key"), "utf8")).toBe("OUTSIDE\n");
    expect(existsSync(signInDir(run))).toBe(false);
  });

  it("leaves the target of a sign-in link alone", () => {
    const run = join(tmp, "run");
    const outside = join(tmp, "outside");
    mkdirSync(join(outside, "sign"), { recursive: true });
    writeFileSync(join(outside, "sign", "key"), "OUTSIDE\n");
    mkdirSync(run);
    symlinkSync(outside, signInDir(run));
    expect(removeSignDir(run)).toBe(true);
    expect(removeSignInDir(run)).toBe(true);
    expect(readFileSync(join(outside, "sign", "key"), "utf8")).toBe("OUTSIDE\n");
  });
});

describe("prepareSignStep", () => {
  const on = { kind: "on", key: "FAKE KEY TEXT", signers: [KEY_B] } as const;
  const mode = (p: string) => lstatSync(p).mode & 0o777;

  it("makes the folders, the key and the allowed signers", () => {
    const run = join(tmp, "run");
    mkdirSync(run);
    const seen: string[] = [];
    const { env } = prepareSignStep(on, run, {}, (file) => {
      seen.push(readFileSync(file, "utf8"));
      return KEY_A;
    });
    expect(seen).toEqual(["FAKE KEY TEXT\n"]);
    expect(mode(signInDir(run))).toBe(0o700);
    expect(mode(signDir(run))).toBe(0o700);
    expect(mode(join(signDir(run), "key"))).toBe(0o600);
    expect(readdirSync(join(signDir(run), "hooks"))).toEqual([]);
    expect(existsSync(join(signInDir(run), "holder"))).toBe(true);
    expect(readFileSync(join(signDir(run), "allowed_signers"), "utf8")).toBe(allowedSignersText(KEY_A, [KEY_B]));
    expect(env.GIT_CONFIG_KEY_1).toBe("user.signingKey");
    expect(env.GIT_CONFIG_VALUE_1).toBe(join(signDir(run), "key"));
  });

  it("sets FACTORY_REQUIRE_SIGNED and SCF_REQUIRE_SIGNED only when signed commits are required", () => {
    const run = join(tmp, "run");
    mkdirSync(run);
    const plain = prepareSignStep(on, run, {}, () => KEY_A).env;
    expect(plain.FACTORY_REQUIRE_SIGNED).toBeUndefined();
    expect(plain.SCF_REQUIRE_SIGNED).toBeUndefined();
    const req = prepareSignStep({ ...on, required: true }, run, {}, () => KEY_A).env;
    expect(req.FACTORY_REQUIRE_SIGNED).toBe("yes");
    expect(req.SCF_REQUIRE_SIGNED).toBe("yes");
    expect(req.FACTORY_SIGNING).toBe("on");
  });

  it("replaces a leftover sign folder, and a leftover sign-in file", () => {
    const run = join(tmp, "run");
    mkdirSync(signDir(run), { recursive: true });
    writeFileSync(join(signDir(run), "stale"), "old");
    prepareSignStep(on, run, {}, () => KEY_A);
    expect(existsSync(join(signDir(run), "stale"))).toBe(false);
    removeSignInDir(run);
    writeFileSync(signInDir(run), "a file");
    prepareSignStep(on, run, {}, () => KEY_A);
    expect(lstatSync(signInDir(run)).isDirectory()).toBe(true);
  });

  it("never deletes the target of a sign link", () => {
    const run = join(tmp, "run");
    const outside = join(tmp, "outside");
    mkdirSync(signInDir(run), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "key"), "OUTSIDE\n");
    symlinkSync(outside, signDir(run));
    prepareSignStep(on, run, {}, () => KEY_A);
    expect(readFileSync(join(outside, "key"), "utf8")).toBe("OUTSIDE\n");
    expect(lstatSync(signDir(run)).isDirectory()).toBe(true);
  });

  it("passes on the error of the key reader, and the caller's cleanup leaves no key", () => {
    const run = join(tmp, "run");
    mkdirSync(run);
    expect(() =>
      prepareSignStep(on, run, {}, () => {
        throw new SigningError(SIGNING_KEY_LOCKED);
      }),
    ).toThrow(SIGNING_KEY_LOCKED);
    expect(existsSync(join(signDir(run), "key"))).toBe(true); // the engine removes it next
    expect(removeSignDir(run)).toBe(true);
    expect(removeSignInDir(run)).toBe(true);
    expect(existsSync(signInDir(run))).toBe(false);
  });

  it("fails when the folder cannot be made ready", () => {
    const run = join(tmp, "run");
    mkdirSync(run);
    expect(() => prepareSignStep(on, join(run, "missing", "deeper"), {}, () => KEY_A)).toThrow();
    expect(SIGN_NOT_READY).toMatch(/resume the run/);
  });
});

const KEYGEN = "/usr/bin/ssh-keygen";
describe.skipIf(!existsSync(KEYGEN))("publicKeyOf with the real ssh-keygen", () => {
  const generate = (passphrase: string) => {
    const file = join(tmp, `key-${passphrase ? "locked" : "open"}`);
    const r = spawnSync(KEYGEN, ["-q", "-t", "ed25519", "-N", passphrase, "-C", "test", "-f", file], { encoding: "utf8" });
    expect(r.status).toBe(0);
    return file;
  };
  it("returns the public key without its comment", () => {
    const file = generate("");
    const pub = readFileSync(`${file}.pub`, "utf8").trim().split(" ").slice(0, 2).join(" ");
    expect(publicKeyOf(file)).toBe(pub);
  });
  it("says the key is locked for a passphrase key", () => {
    const file = generate("not-a-real-passphrase");
    expect(() => publicKeyOf(file)).toThrow(SIGNING_KEY_LOCKED);
  });
  it("says ssh-keygen is missing for a missing program", () => {
    expect(() => publicKeyOf(join(tmp, "x"), join(tmp, "no-such-program"))).toThrow(SIGNING_NO_KEYGEN);
  });
});

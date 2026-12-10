// Where the master key of the encrypted secret file comes from (#1234): a file named by SCF_CREDENTIAL_KEY_FILE, a systemd
// credential or a Docker secret. A leaf module (no import of the other credential modules), so every one of them can use it.
// The key is read, never written. Messages are fixed text: they never hold the key, its file content or a path.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { dataHome } from "../auth/store.js";

export type KeyErrorCode = "missing" | "failed" | "unsupported" | "wrong-key" | "no-key";

/** A problem with the master key. The message never holds the key or a secret. */
export class KeyError extends Error {
  constructor(
    public code: KeyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "KeyError";
  }
}

export const KEY_NAME = "scf-credential-key";
export const OLD_KEY_NAME = `${KEY_NAME}.old`;
export const KEY_FILE_VAR = "SCF_CREDENTIAL_KEY_FILE";
export const OLD_KEY_FILE_VAR = "SCF_CREDENTIAL_OLD_KEY_FILE";
export const ACL_VAR = "SCF_CREDENTIAL_KEY_ACL_CHECKED";
/** The variables that name or help find the key. Steps never inherit them. */
export const KEY_VARS: readonly string[] = [KEY_FILE_VAR, OLD_KEY_FILE_VAR, ACL_VAR, "CREDENTIALS_DIRECTORY"];
const MAX_KEY_FILE_BYTES = 4096;

export const NO_KEY_HELP =
  `there is no credential key, so nothing can be stored. Make a key with "openssl rand -hex 32", keep it outside the data folder, ` +
  `and give it to the Foundry in one of these ways: a file that only its owner can read, named by ${KEY_FILE_VAR} (chmod 600); ` +
  `a systemd credential called ${KEY_NAME} (LoadCredential= in the service unit); or a Docker secret called ${KEY_NAME}.`;

export type KeyOrigin = "file" | "systemd" | "docker";

export interface MasterKey {
  key: Buffer;
  origin: KeyOrigin;
  path: string;
}

export interface KeySourceOptions {
  env?: NodeJS.ProcessEnv;
  /** The folder of Docker secrets (default `/run/secrets`). */
  dockerDir?: string;
  /** The data folder the key must not be in. */
  home?: string;
  platform?: NodeJS.Platform;
}

export interface MasterKeys {
  current?: MasterKey;
  old?: MasterKey;
  /** Why an old key that is set could not be used (fixed text). */
  oldProblem?: string;
}

const inTestRun = (env: NodeJS.ProcessEnv): boolean => !!env.VITEST || env.NODE_ENV === "test";

/** The Docker secrets folder. A test run may move it with SCF_DOCKER_SECRETS_DIR; nothing else can. */
function dockerFolder(o: KeySourceOptions, env: NodeJS.ProcessEnv): string {
  if (o.dockerDir !== undefined) return o.dockerDir;
  return inTestRun(env) && env.SCF_DOCKER_SECRETS_DIR ? env.SCF_DOCKER_SECRETS_DIR : "/run/secrets";
}

/** The hex values of every key read so far in this process. Add-only, so the redactor keeps hiding a key that was replaced. */
const known = new Set<string>();
export const knownKeyValues = (): Iterable<string> => known;

class Missing extends Error {}

const canon = (p: string): string => {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
};

function insideHome(real: string, home: string): boolean {
  const rel = relative(canon(home), real);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

interface FileRules {
  /** Owner and mode are checked (the file named by a variable). */
  strict: boolean;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
}

/** Reads one key file. Throws Missing when it is not there, KeyError("failed") with a fixed text for anything else. */
function readKeyFile(path: string, r: FileRules): Buffer {
  const fail = (why: string): never => {
    throw new KeyError("failed", `the credential key file ${why}`);
  };
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Missing();
    return fail("cannot be read");
  }
  if (st.isSymbolicLink()) return fail("is a symbolic link");
  if (!st.isFile()) return fail("is not a regular file");
  if (insideHome(canon(path), r.home)) return fail("is inside the data folder; keep the key outside it");
  const windows = r.platform === "win32";
  if (r.strict && windows && r.env[ACL_VAR] !== "1") {
    return fail(`cannot be checked on Windows: make sure only its owner can read it (icacls <file> /inheritance:r /grant:r "%USERNAME%:F"), then set ${ACL_VAR}=1`);
  }
  const strictProblem = (s: { mode: number; uid: number }): string | undefined => {
    if (!r.strict || windows) return undefined;
    if (s.mode & 0o077) return "can be read by group or others; run chmod 600 on it";
    if (typeof process.getuid === "function" && s.uid !== process.getuid()) return "is not owned by the user that runs the Foundry";
    return undefined;
  };
  const early = strictProblem(st);
  if (early) return fail(early);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    return fail((e as NodeJS.ErrnoException).code === "ELOOP" ? "is a symbolic link" : "cannot be read");
  }
  let buf: Buffer | undefined;
  try {
    const f = fstatSync(fd);
    if (!f.isFile()) return fail("is not a regular file");
    if (f.dev !== st.dev || f.ino !== st.ino) return fail("changed while it was read");
    const late = strictProblem(f);
    if (late) return fail(late);
    if (f.size > MAX_KEY_FILE_BYTES) return fail("is too large");
    buf = Buffer.alloc(f.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
    }
    const text = buf.subarray(0, off).toString("utf8").trim();
    // lowercase only (what `openssl rand -hex 32` writes): the redactor then hides exactly the text that is on disk
    if (!/^[0-9a-f]{64}$/.test(text)) return fail("must hold 64 lowercase hexadecimal digits (make one with: openssl rand -hex 32)");
    known.add(text);
    return Buffer.from(text, "hex");
  } catch (e) {
    if (e instanceof KeyError) throw e;
    return fail("cannot be read");
  } finally {
    closeSync(fd);
    buf?.fill(0);
  }
}

/** Finds one key by its file name: the variable, then the systemd folder, then the Docker folder. Undefined when none is set. */
function findOne(varName: string, name: string, o: KeySourceOptions): MasterKey | undefined {
  const env = o.env ?? process.env;
  const rules = { platform: o.platform ?? process.platform, env, home: o.home ?? dataHome() };
  const named = env[varName];
  if (named) {
    try {
      return { key: readKeyFile(named, { ...rules, strict: true }), origin: "file", path: named };
    } catch (e) {
      if (e instanceof Missing) throw new KeyError("failed", `the credential key file named by ${varName} does not exist`);
      throw e;
    }
  }
  const places: [KeyOrigin, string | undefined][] = [
    ["systemd", env.CREDENTIALS_DIRECTORY],
    ["docker", dockerFolder(o, env)],
  ];
  for (const [origin, dir] of places) {
    if (!dir) continue;
    const path = join(dir, name);
    try {
      return { key: readKeyFile(path, { ...rules, strict: false }), origin, path };
    } catch (e) {
      if (!(e instanceof Missing)) throw e;
    }
  }
  return undefined;
}

/** The current key and the old one (for a key change), if there are any. Throws KeyError("failed") for a current key that is not usable. */
export function findMasterKeys(o: KeySourceOptions = {}): MasterKeys {
  const current = findOne(KEY_FILE_VAR, KEY_NAME, o);
  let old: MasterKey | undefined;
  let oldProblem: string | undefined;
  try {
    old = findOne(OLD_KEY_FILE_VAR, OLD_KEY_NAME, o);
  } catch (e) {
    oldProblem = e instanceof KeyError ? e.message.replace("credential key file", "old credential key file") : "the old credential key cannot be read";
  }
  return { ...(current && { current }), ...(old && { old }), ...(oldProblem && { oldProblem }) };
}

/** The current key, or a KeyError("no-key") that says how to give one. */
export function requireMasterKey(o: KeySourceOptions = {}): MasterKey {
  const { current } = findMasterKeys(o);
  if (!current) throw new KeyError("no-key", NO_KEY_HELP);
  return current;
}

/** Where a key comes from, for a person. Never the key. */
export const originText = (k: MasterKey): string =>
  `${k.origin === "file" ? `the file named by ${KEY_FILE_VAR}` : k.origin === "systemd" ? "a systemd credential" : "a Docker secret"} (${k.path})`;

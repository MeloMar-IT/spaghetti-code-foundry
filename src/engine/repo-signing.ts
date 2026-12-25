import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isLocalRepoName, localRepoName } from "../auth/local-name.js";
import { validSignerKey } from "../auth/signing-settings.js";
import { githubNameOf, validGithubName } from "../auth/repo-url.js";
import { listAllRepos } from "../auth/repos.js";
import { CredentialError, listCredentials, readSecret } from "../credentials/store.js";
import { removeSignInDir, signDir, signInDir, writeHolderNote } from "./repo-access.js";

// ── A shell step with `sign: true` signs its commits and tags with the repository's key (#1819) ──

export const SIGNING_KEY_MISSING = "the signing key of this repository is missing; choose a stored SSH key in the repository's settings, or ask an admin";
export const SIGNING_KEY_UNREADABLE = "the signing key of this repository cannot be read; store it again, or ask an admin";
export const SIGNING_UNREADABLE = "the signing settings of this repository cannot be read; ask an admin";
export const SIGNING_BAD_NAME = "the repository name of this run is not valid, so its signing key cannot be looked up";
export const SIGNING_KEY_LOCKED = "ssh-keygen cannot read the signing key of this repository (does it have a passphrase?); store a key without a passphrase";
export const SIGNING_NO_KEYGEN = "ssh-keygen was not found on this machine; it is needed to sign";
export const SIGNING_NO_OWNER = "this run has no owner, so the signing key of the repository cannot be looked up";
export const SIGNING_NO_RECORD = "signing is on for this repository, but the owner of this run has not added it under My repositories";
export const SIGNING_CONTAINER = "a step that signs cannot run in a run container or a Docker image; the signing key stays on this machine";
export const SIGN_NOT_READY = "the signing key could not be made ready for the step; resume the run to try the step again";
export const SIGN_NOT_REMOVED = 'the signing folder of this run could not be removed; ask an admin to delete the folder "sign-in" in the run folder, then resume the run';

/** A signing problem with a plain reason as its message. */
export class SigningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SigningError";
  }
}

export type Signing = { kind: "off" } | { kind: "on"; key: string; signers: string[]; required?: true } | { kind: "refused"; reason: string };
export const SIGNING_OFF: Signing = { kind: "off" };

interface SigningRecord {
  id: string;
  url: string;
  owner?: string;
  method?: string;
  settings?: { signing_key?: string; signers?: string[]; require_signed?: true };
}

/** Where the lookup reads from; tests give fakes. */
export interface SigningSources {
  records(): readonly SigningRecord[];
  credentials(userId: string): readonly { id: string; type: string }[];
  secret(userId: string, id: string): string;
}

const DEFAULT_SIGNING_SOURCES: SigningSources = { records: listAllRepos, credentials: listCredentials, secret: readSecret };

const refused = (reason: string): Signing => ({ kind: "refused", reason });

/** The GitHub name of a run's repository name, when it is a valid one. */
function githubWanted(name: string): string | undefined {
  const want = githubNameOf(`https://github.com/${name}`);
  return want !== undefined && validGithubName(want) ? want : undefined;
}

const validRepoName = (name: string): boolean => isLocalRepoName(name) || githubWanted(name) !== undefined;

/** The records of this name: a local name matches its own local record, a GitHub name any record of that repository. */
function recordsNamed(name: string, all: readonly SigningRecord[]): SigningRecord[] | undefined {
  if (isLocalRepoName(name)) return all.filter((r) => r.method === "local" && localRepoName(r) === name);
  const want = githubWanted(name);
  if (want === undefined) return undefined;
  const lower = want.toLowerCase();
  return all.filter((r) => {
    if (typeof r?.url !== "string" || r.method === "local") return false;
    const have = githubNameOf(r.url);
    return have !== undefined && have.toLowerCase() === lower;
  });
}

/**
 * Is signing on for this run? On when the owner's record of the repository has a signing key. Never throws: what cannot be read
 * is a refusal (never "off"), so a step that must sign never runs unsigned by accident.
 */
export function signingFor(owner: string | undefined, repoName: string | undefined, src: SigningSources = DEFAULT_SIGNING_SOURCES): Signing {
  if (!repoName) return SIGNING_OFF;
  if (!validRepoName(repoName)) return refused(SIGNING_BAD_NAME);
  let matches: SigningRecord[] | undefined;
  try {
    matches = recordsNamed(repoName, src.records());
  } catch {
    return refused(SIGNING_UNREADABLE);
  }
  if (!matches) return refused(SIGNING_BAD_NAME);
  const onAny = matches.some((r) => r.settings?.signing_key !== undefined);
  if (!owner) return onAny ? refused(SIGNING_NO_OWNER) : SIGNING_OFF;
  const own = matches.find((r) => r.owner === owner);
  if (!own) return onAny ? refused(SIGNING_NO_RECORD) : SIGNING_OFF;
  const keyId = own.settings?.signing_key;
  const required = own.settings?.require_signed === true;
  // "Require signed commits" without a key must not switch the gate off.
  if (keyId === undefined) return required ? refused(SIGNING_KEY_MISSING) : SIGNING_OFF;
  try {
    if (!src.credentials(owner).some((c) => c.id === keyId && c.type === "ssh-key")) return refused(SIGNING_KEY_MISSING);
    const key = src.secret(owner, keyId);
    if (typeof key !== "string" || key.trim() === "") return refused(SIGNING_KEY_UNREADABLE);
    return { kind: "on", key, signers: [...(own.settings?.signers ?? [])], ...(required ? { required: true as const } : {}) };
  } catch (e) {
    return refused(e instanceof CredentialError && e.code === "not-found" ? SIGNING_KEY_MISSING : SIGNING_KEY_UNREADABLE);
  }
}

/** Why this step may not run: a refused lookup, or signing on in a run container or a Docker image. */
export function signRefusal(signing: Signing, where: { container: boolean; dockerImage: boolean }): string | undefined {
  if (signing.kind === "refused") return signing.reason;
  if (signing.kind === "on" && (where.container || where.dockerImage)) return SIGNING_CONTAINER;
  return undefined;
}

const keygenBin = (): string => process.env.SCF_SSH_KEYGEN_BIN || "/usr/bin/ssh-keygen";

/** The public key ("type base64") of a private key file. An empty passphrase is tried, so a locked key fails instead of asking. */
export function publicKeyOf(keyFile: string, bin: string = keygenBin()): string {
  const r = spawnSync(bin, ["-y", "-P", "", "-f", keyFile], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", LC_ALL: "C" },
  });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new SigningError(SIGNING_NO_KEYGEN);
  if (r.error || r.status !== 0) throw new SigningError(SIGNING_KEY_LOCKED);
  const [type, text] = r.stdout.trim().split(/\s+/);
  const key = `${type ?? ""} ${text ?? ""}`;
  if (!validSignerKey(key)) throw new SigningError(SIGNING_KEY_LOCKED);
  return key;
}

/** The allowed signers file: the repository's own key first, then the listed signers (valid, once each). */
export function allowedSignersText(publicKey: string, signers: readonly string[]): string {
  const seen = new Set<string>();
  let out = "";
  for (const k of [publicKey, ...signers]) {
    if (!validSignerKey(k) || seen.has(k)) continue;
    seen.add(k);
    out += `* namespaces="git" ${k}\n`;
  }
  return out;
}

/**
 * The git settings of a step that signs, as `GIT_CONFIG_*` entries after the existing ones: command-scope settings win over the
 * repository's own config (fsmonitor, the ssh program, hooks). `core.hooksPath` is ours only when nothing set it before.
 */
export function signEnv(dir: string, env: Record<string, string | undefined>): Record<string, string | undefined> {
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  let hooksSet = false;
  for (let i = 0; i < n; i++) if (env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase() === "core.hookspath") hooksSet = true;
  const entries: [string, string][] = [
    ["gpg.format", "ssh"],
    ["user.signingKey", join(dir, "key")],
    ["commit.gpgSign", "true"],
    ["tag.gpgSign", "true"],
    ["gpg.ssh.allowedSignersFile", join(dir, "allowed_signers")],
    ["gpg.ssh.program", keygenBin()],
    ["core.fsmonitor", "false"],
  ];
  if (!hooksSet) entries.push(["core.hooksPath", join(dir, "hooks")]);
  const out: Record<string, string | undefined> = { GIT_CONFIG_COUNT: String(n + entries.length), GIT_CONFIG_PARAMETERS: "", FACTORY_SIGNING: "on", SCF_SIGNING: "on" };
  entries.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${n + i}`] = k;
    out[`GIT_CONFIG_VALUE_${n + i}`] = v;
  });
  return out;
}

const rmTree = (path: string): void => rmSync(path, { recursive: true, force: true });

/**
 * Removes `sign-in/sign`, the key first. A link is unlinked and what it points to stays. When the folder cannot be removed, its mode
 * is set back once and it is tried again. Returns false (never throws) when something is left.
 */
export function removeSignDir(runDir: string, rm: (path: string) => void = rmTree): boolean {
  const sign = signDir(runDir);
  try {
    try {
      if (lstatSync(signInDir(runDir)).isSymbolicLink()) return true;
      if (lstatSync(sign).isSymbolicLink()) {
        unlinkSync(sign);
        return true;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw e;
    }
    const attempt = () => {
      try {
        rm(join(sign, "key"));
      } catch {
        // the folder is removed next; that decides
      }
      rm(sign);
    };
    try {
      attempt();
    } catch {
      chmodSync(sign, 0o700);
      attempt();
    }
    return !existsSync(sign);
  } catch {
    return false;
  }
}

/**
 * Makes `sign-in/sign` (0700) with the key (0600), the allowed signers and an empty hooks folder, and returns the step's git env.
 * Throws when something cannot be made; the caller then removes the folder.
 */
export function prepareSignStep(
  signing: Extract<Signing, { kind: "on" }>,
  runDir: string,
  env: Record<string, string | undefined>,
  publicKey: (keyFile: string) => string = publicKeyOf,
): { env: Record<string, string | undefined> } {
  const dir = signInDir(runDir);
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = lstatSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (st && !st.isDirectory() && !removeSignInDir(runDir)) throw new SigningError(SIGN_NOT_READY);
  if (!st || !st.isDirectory()) mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  writeHolderNote(dir);
  if (!removeSignDir(runDir)) throw new SigningError(SIGN_NOT_READY);
  const sign = signDir(runDir);
  mkdirSync(sign, { mode: 0o700 });
  chmodSync(sign, 0o700);
  mkdirSync(join(sign, "hooks"), { mode: 0o700 });
  const keyFile = join(sign, "key");
  writeFileSync(keyFile, signing.key.endsWith("\n") ? signing.key : `${signing.key}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(keyFile, 0o600);
  const pub = publicKey(keyFile);
  writeFileSync(join(sign, "allowed_signers"), allowedSignersText(pub, signing.signers), { mode: 0o600 });
  const required = signing.required ? { FACTORY_REQUIRE_SIGNED: "yes", SCF_REQUIRE_SIGNED: "yes" } : {};
  return { env: { ...signEnv(sign, env), ...required } };
}

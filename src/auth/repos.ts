import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { basename, join } from "node:path";
import { z } from "zod";
import { CredentialError, type CredentialType, type Removed, addCredentialLocked, checkSecret, listCredentials, moveCredentialLocked, oldKeysLeft as credentialKeysLeft, readSecret, removeCredentialsLocked } from "../credentials/store.js";
import { PUBLIC_KEY_RE, generateKeyPair } from "../credentials/ssh-keygen.js";
import { removeWatchersOfReposLocked } from "../repos/watchers.js";
import { DETAIL_MAX, changedKeys } from "./audit.js";
import { ConnectionSchema, type ConnectionResult, readRepoSecret, repoSecretName } from "./repo-connection.js";
import { ReadyListSchema, checkReadyList, readyListOf } from "../refinement/ready-list.js";
import { RepoSettingsSchema, checkRepoSettings } from "./repo-settings.js";
import {
  type HoldOutcome,
  type PendingHold,
  type ReposNow,
  clearSonarHoldPendingLocked,
  readSonarHoldPending,
  readSonarOff,
  setAsideSonarHoldPendingLocked,
  settlePendingHold,
  sonarHoldPath,
  sonarHoldPendingPath,
  sonarOffPath,
  tryReadSonarHold,
  writeSonarHoldLocked,
  writeSonarHoldPendingLocked,
  writeSonarOffLocked,
} from "./sonar-switch.js";
import {
  type PendingSigning,
  type SigningMap,
  type SigningOutcome,
  type SigningSettled,
  clearSigningPendingLocked,
  hasSigning,
  readSigning,
  readSigningPending,
  sameSigning,
  setAsideSigningPendingLocked,
  decideSigningPendingLocked,
  signingUnresolvedName,
  settlePendingSigning,
  signingOf,
  signingPath,
  signingPendingPath,
  withoutSigning,
  writeSigningLocked,
  writeSigningPendingLocked,
} from "./signing-settings.js";
import { type TokenRef, enterpriseIdsExist, enterpriseIdsPath, readEnterpriseIds, tokenKeys, tokenRefKey, tryReadEnterpriseIds, writeEnterpriseIdsLocked } from "./repo-enterprise.js";
import { type PendingAdd, clearRepoAddPendingLocked, readRepoAddPending, repoAddPendingPath, writeRepoAddPendingLocked } from "./repo-add-pending.js";
import { checkLocalPath, isLocalRepoName, localPathProblem, localRepoName } from "./local-repo.js";
import { GITHUB_HOST, type ParsedRepoUrl, RepoError, type RepoErrorCode, githubKey, githubKeyOn, githubRepoOf, hasPort, parseRepoUrl, platformRepoOf, tryParseRepoUrl, validGithubName } from "./repo-url.js";
import { platformCaUsable } from "../code-platforms/project.js";
import { DEFAULT_WORKSPACE, WORKSPACE_ID_RE, validWorkspaceId } from "../workspaces/list.js";
import { StoreError, authLockHeld, dataHome, jsonFileText, readJsonFile, withAuthLock, writeJsonFile } from "./store.js";
import { type User, UserError, checkEmail, findUserByEmail, getUser } from "./users.js";
import { viewOf } from "./views.js";
import type { ProjectRef } from "../engine/state.js";

export { RepoError };
export { readRepoSecret } from "./repo-connection.js";
export type { RepoErrorCode };

/** The record was saved, but its token could not be saved and the record could not be taken back. Change the token again to repair it. */
export class RepoHalfSaved extends Error {
  constructor() {
    super("the repository was saved without its token; it is taken back at the next read, then add it again");
    this.name = "RepoHalfSaved";
  }
}

export const reposPath = () => join(dataHome(), "repos.json");

/** At most this many repositories per account. */
export const REPO_LIMIT = 50;

export const REPO_METHODS = ["none", "github-token", "https-token", "ssh-deploy-key", "github-app", "local"] as const;
export type RepoMethod = (typeof REPO_METHODS)[number];

const USERNAME_RE = /^[A-Za-z0-9._@+-]{1,100}$/;
const INSTALLATION_RE = /^[0-9]{1,20}$/;
const GITHUB_TOKEN_PREFIX = "github_pat_";

// ---- the file --------------------------------------------------------------------------------------

/** An address as an old install stored it: https://github.com/<name>, where the name may end in ".git". */
const legacyUrl = (url: string) => url.startsWith("https://github.com/") && validGithubName(url.slice("https://github.com/".length));

const RecordSchema = z
  .object({
    id: z.uuid(),
    owner: z.uuid(),
    url: z.string(),
    method: z.enum(REPO_METHODS),
    credentialId: z.uuid().optional(),
    publicKey: z.string().optional(),
    username: z.string().optional(),
    /** The installation of the GitHub App on this repository (method "github-app" only). */
    installationId: z.string().regex(INSTALLATION_RE).optional(),
    added: z.iso.datetime(),
    settings: RepoSettingsSchema.optional(),
    /** The Definition of Ready; absent means the default list. */
    definitionOfReady: ReadyListSchema.optional(),
    /** The project's daily spending cap in USD (#792); absent: the Simple default, or none. */
    dailyBudgetUsd: z.number().positive().max(1_000_000).optional(),
    connection: ConnectionSchema.optional(),
    /** The workspace (#816). Absent means "default"; "default" is never written. */
    workspace: z.string().regex(WORKSPACE_ID_RE).optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    const issue = (path: string) => ctx.addIssue({ code: "custom", message: "invalid", path: [path] });
    if (r.method === "local") {
      if (localPathProblem(r.url) !== undefined) issue("url");
      if (r.credentialId !== undefined) issue("credentialId");
      if (r.username !== undefined) issue("username");
      if (r.publicKey !== undefined) issue("publicKey");
      if (r.installationId !== undefined) issue("installationId");
      return;
    }
    const p = tryParseRepoUrl(r.url);
    if (!p || (p.url !== r.url && !legacyUrl(r.url))) issue("url");
    if (r.method !== "ssh-deploy-key" && r.publicKey !== undefined) issue("publicKey");
    if (r.method !== "github-app" && r.installationId !== undefined) issue("installationId");
    if (r.method === "none") {
      if (r.credentialId !== undefined) issue("credentialId");
      if (r.username !== undefined) issue("username");
      return;
    }
    if (r.method === "github-app") {
      if (!r.installationId) issue("installationId");
      if (r.credentialId !== undefined) issue("credentialId");
      if (r.username !== undefined) issue("username");
      if (p && (p.scheme !== "https" || p.host !== "github.com")) issue("method");
      return;
    }
    if (!r.credentialId) issue("credentialId");
    if (r.method === "ssh-deploy-key") {
      if (!r.publicKey || !PUBLIC_KEY_RE.test(r.publicKey)) issue("publicKey");
      if (p && p.scheme !== "ssh") issue("method");
      if (r.username !== undefined) issue("username");
      return;
    }
    // a github-token record may sit on an Enterprise host (#1729); the schema cannot read the config, so any host with an "owner/name" path passes
    if (p && (p.scheme !== "https" || (r.method === "github-token" && p.host !== GITHUB_HOST && githubRepoOf(r.url, [p.host]) === undefined))) issue("method");
    if (r.method === "github-token" ? r.username !== undefined : r.username === undefined || !USERNAME_RE.test(r.username)) issue("username");
  });

const FileV2 = z
  .object({ version: z.literal(2), repos: z.array(RecordSchema) })
  .strict()
  .superRefine((f, ctx) => {
    const ids = new Set<string>();
    const per = new Map<string, number>();
    f.repos.forEach((r, i) => {
      if (ids.has(r.id)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["repos", i, "id"] });
      ids.add(r.id);
      const n = (per.get(r.owner) ?? 0) + 1;
      per.set(r.owner, n);
      if (n > REPO_LIMIT) ctx.addIssue({ code: "custom", message: "too many", path: ["repos", i, "owner"] });
    });
  });

const FileV1 = z
  .object({
    version: z.literal(1),
    repos: z.record(z.uuid(), z.array(z.string().refine(validGithubName)).max(REPO_LIMIT)),
  })
  .strict()
  .superRefine((f, ctx) => {
    for (const [id, names] of Object.entries(f.repos)) {
      const seen = new Set(names.map((n) => n.toLowerCase()));
      if (seen.size !== names.length) ctx.addIssue({ code: "custom", message: "duplicate", path: ["repos", id] });
    }
  });

export type RepoRecord = z.infer<typeof RecordSchema>;
type RepoFile = z.infer<typeof FileV2>;
/** What a user may see: the record without the admin's settings. */
export type PublicRepo = Omit<RepoRecord, "settings" | "definitionOfReady" | "dailyBudgetUsd">;
const strip = ({ settings: _s, definitionOfReady: _d, dailyBudgetUsd: _b, ...rest }: RepoRecord): PublicRepo => ({ ...rest });

/** The same id for the same old entry on every read, so a link to it keeps working until the file is rewritten. */
function legacyId(owner: string, name: string): string {
  const h = createHash("sha256").update(`${owner}\n${name}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Identity, size and time of a file ("-" when there is none). A rename onto the name makes it another one. */
function stampOf(path: string): string {
  try {
    const s = statSync(path);
    return `${s.ino}:${s.size}:${s.mtimeMs}`;
  } catch {
    return "-";
  }
}

/** How the files the read uses look now. */
const stampOfFiles = (): string => [reposPath(), sonarHoldPath(), sonarHoldPendingPath(), sonarOffPath(), signingPath(), signingPendingPath(), enterpriseIdsPath(), repoAddPendingPath()].map(stampOf).join("|");

const READ_TRIES = 3;

/**
 * A read without the lock, accepted only when none of the files changed while it was made (a save that ran meanwhile
 * may have left a mix of old and new). Undefined when every try was disturbed.
 */
function stableRead(): RepoFile | undefined {
  for (let i = 0; i < READ_TRIES; i++) {
    const before = stampOfFiles();
    const file = readFiles();
    if (stampOfFiles() === before) return file;
  }
  return undefined;
}

/**
 * The records with their switches. An unfinished change of the release hold (#1620) is first settled under the auth lock.
 * Without the lock (it is busy) the read is taken only when the files were stable, and otherwise the lock error is thrown,
 * so no page shows a mix of a save's old and new files.
 */
function read(): RepoFile {
  if (authLockHeld()) {
    tryRecoverHoldLocked();
    tryRecoverSigningLocked();
    tryRecoverAddLocked();
    return readFiles();
  }
  if (!existsSync(sonarHoldPendingPath()) && !existsSync(signingPendingPath()) && !existsSync(repoAddPendingPath())) {
    const stable = stableRead();
    if (stable) return stable;
  }
  try {
    return withAuthLock(() => {
      tryRecoverHoldLocked();
      tryRecoverSigningLocked();
      tryRecoverAddLocked();
      return readFiles();
    });
  } catch (e) {
    if (e instanceof StoreError && (e.kind === "locked" || e.kind === "cannot-write")) {
      const stable = stableRead();
      if (stable) return stable;
    }
    throw e;
  }
}

/** The records, with the SonarQube switches of `sonar-off.json` (#1350) and `sonar-hold.json` (#1536) added to their settings. */
function readFiles(): RepoFile {
  const file = readStored();
  const off = readSonarOff();
  const signing = signingNow();
  const hold = holdIds(signing.hold);
  // signing fields in `repos.json` are never read: only `repo-signing.json` decides (a hand edit cannot change it)
  const inline = file.repos.some((r) => hasSigning(r.settings));
  const entries = Object.keys(signing.map).length > 0;
  if (!off.size && !hold.size && !entries && !inline) return file;
  return {
    ...file,
    repos: file.repos.map((r) => {
      const entry = signing.map[r.id];
      if (!inline && !off.has(r.id) && !hold.has(r.id) && !entry) return r;
      const settings = {
        ...withoutSigning(r.settings),
        ...(off.has(r.id) ? { sonar: "off" as const } : {}),
        ...(hold.has(r.id) ? { sonar_draft: "on" as const } : {}),
        ...(entry?.signing_key !== undefined ? { signing_key: entry.signing_key } : {}),
        ...(entry?.require_signed === true ? { require_signed: true as const } : {}),
        ...(entry?.signers?.length ? { signers: [...entry.signers] } : {}),
      };
      if (Object.keys(settings).length) return { ...r, settings };
      const { settings: _gone, ...rest } = r;
      return rest;
    }),
  };
}

/**
 * The signing settings: the file, and what an unfinished change of it means (without writing). A broken file is an error;
 * a broken record is ignored here (the recovery sets it aside).
 */
function signingNow(): { map: SigningMap; hold?: Set<string> } {
  const now = readSigning();
  let pending: PendingSigning | undefined;
  try {
    pending = readSigningPending();
  } catch {
    console.error("signing: repo-signing.pending.json unreadable — ignored");
  }
  if (!pending) return { map: now };
  const { map, hold } = settlePendingSigning(pending, now, reposNow());
  return { map, ...(hold ? { hold } : {}) };
}

/** The hold switches. An unreadable file counts as "all off": the hold is advisory and must not break the repository pages. */
function holdIds(fromSigning?: Set<string>): Set<string> {
  if (fromSigning) return fromSigning;
  const now = tryReadSonarHold();
  if (!now) console.error("sonar: sonar-hold.json unreadable — every hold switch counts as off");
  let pending: PendingHold | undefined;
  try {
    pending = readSonarHoldPending();
  } catch {
    console.error("sonar: sonar-hold.pending.json unreadable — ignored");
  }
  const ids = pending ? settlePendingHold(pending, now, reposNow()).ids : now;
  return ids ?? new Set();
}

/** The text of `repos.json` ("" when there is none); undefined when it cannot be read. */
function reposText(): string | undefined {
  try {
    return readFileSync(reposPath(), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined;
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function reposNow(): ReposNow | undefined {
  const text = reposText();
  return text === undefined ? undefined : { sha: sha256(text), file: stampOf(reposPath()) };
}

export type HoldRecovery = "none" | HoldOutcome;

/** Finishes or undoes what a stopped save left (#1620). Safe to repeat: the record goes only after the hold is written. */
function recoverHoldLocked(): HoldRecovery {
  if (!existsSync(sonarHoldPendingPath())) return "none";
  let pending: PendingHold | undefined;
  try {
    pending = readSonarHoldPending();
  } catch (e) {
    if (!(e instanceof StoreError) || e.kind === "unreadable") throw e;
    const kept = setAsideSonarHoldPendingLocked();
    console.error(`sonar: sonar-hold.pending.json was broken and is kept as ${kept}`);
    return "left";
  }
  if (!pending) return "none";
  const { outcome, ids } = settlePendingHold(pending, tryReadSonarHold(), reposNow());
  if (outcome === "waiting") return outcome;
  if (outcome === "left") {
    const kept = setAsideSonarHoldPendingLocked();
    console.error(`sonar: an unfinished change of the release hold does not match the files; nothing was changed, see ${kept}`);
    return outcome;
  }
  writeSonarHoldLocked(ids ?? []);
  clearSonarHoldPendingLocked();
  return outcome;
}

/** For a read: a recovery that cannot be written now is tried again later, and the read applies its outcome itself. */
function tryRecoverHoldLocked(): void {
  try {
    recoverHoldLocked();
  } catch (e) {
    console.error(`sonar: the unfinished change of the release hold could not be put right yet (${causeOf(e)})`);
  }
}

/** Settles a left-over change of the release hold. Takes the auth lock only when there is one. Throws a StoreError. */
export function recoverSonarHold(): HoldRecovery {
  if (!existsSync(sonarHoldPendingPath())) return "none";
  return withAuthLock(recoverHoldLocked);
}

export type SigningRecovery = "none" | SigningOutcome;

/**
 * Finishes or undoes what a stopped save left of the signing settings (#1818). Safe to repeat: the record goes only after
 * the files are written. For a record that the files do not explain, a copy is kept, the stricter state is recorded as the
 * decision, and only then written: a half applied "off" is never kept, a removed signer never comes back, and a stop or a
 * failed write in between ends the same way at the next try (#1826). Allowed signers that did not agree are logged.
 */
function recoverSigningLocked(): SigningRecovery {
  if (!existsSync(signingPendingPath())) return "none";
  let pending: PendingSigning | undefined;
  try {
    pending = readSigningPending();
  } catch (e) {
    if (!(e instanceof StoreError) || e.kind === "unreadable") throw e;
    const kept = setAsideSigningPendingLocked();
    console.error(`signing: repo-signing.pending.json was broken and is kept as ${kept}`);
    return "left";
  }
  if (!pending) return "none";
  const settled: SigningSettled = settlePendingSigning(pending, readSigning(), reposNow());
  if (settled.outcome === "waiting") return settled.outcome;
  const decided = settled.outcome === "left" ? (pending.decided ?? decideSigningPendingLocked(pending, settled)) : undefined;
  writeSigningLocked(settled.map);
  if (decided) {
    const kept = signingUnresolvedName(decided.kept);
    console.error(`signing: an unfinished change of the signing settings does not match the files; the stricter state is kept, see ${kept}`);
    if (settled.conflicts?.length) {
      console.error(
        `signing: the allowed signers of ${settled.conflicts.join(", ")} differ between the states of an unfinished change; only the signers all of them allow are kept, add the others again by hand; see ${kept}`,
      );
    }
  }
  if (settled.hold) writeSonarHoldLocked(settled.hold);
  clearSigningPendingLocked();
  return settled.outcome;
}

/** For a read: a recovery that cannot be written now is tried again later, and the read applies its outcome itself. */
function tryRecoverSigningLocked(): void {
  try {
    recoverSigningLocked();
  } catch (e) {
    console.error(`signing: the unfinished change of the signing settings could not be put right yet (${causeOf(e)})`);
  }
}

/** Settles a left-over change of the signing settings. Takes the auth lock only when there is one. Throws a StoreError. */
export function recoverRepoSigning(): SigningRecovery {
  if (!existsSync(signingPendingPath())) return "none";
  return withAuthLock(recoverSigningLocked);
}

export type AddRecovery = "none" | "kept" | "undone";

/** The id of the add this process is making now: its pending record is not left-over, so no read in between takes it back. */
let addingId: string | undefined;

/**
 * Settles the record of an add that was cut off (#1860). The token is there: the record stays. The record names the
 * credential, but the credential is missing: the record is taken back. Anything else: the pending record is just removed.
 * Safe to repeat. Throws a StoreError when the record cannot be taken back (the pending record then stays).
 */
function recoverAddLocked(): AddRecovery {
  if (!existsSync(repoAddPendingPath())) return "none";
  let pending: PendingAdd | undefined;
  try {
    pending = readRepoAddPending();
  } catch (e) {
    if (!(e instanceof StoreError) || e.kind === "unreadable") throw e;
    console.error("repos: repo-add.pending.json was broken and is removed");
    clearRepoAddPendingLocked();
    return "none";
  }
  if (!pending) return "none";
  const p: PendingAdd = pending;
  if (p.repoId === addingId) return "none";
  const file = readFiles();
  const rec = file.repos.find((r) => r.id === p.repoId && r.owner === p.owner);
  if (rec?.credentialId !== p.credentialId) {
    clearRepoAddPendingLocked();
    return "none";
  }
  if (listCredentials(rec.owner).some((c) => c.id === p.credentialId)) {
    clearRepoAddPendingLocked();
    return "kept";
  }
  save(file.repos.filter((r) => r !== rec));
  clearRepoAddPendingLocked();
  console.error("repos: a repository whose add was cut off before its token was saved was taken back");
  return "undone";
}

/** For a read: a recovery that cannot be written now is tried again later. */
function tryRecoverAddLocked(): void {
  try {
    recoverAddLocked();
  } catch (e) {
    console.error(`repos: the unfinished add of a repository could not be put right yet (${causeOf(e)})`);
  }
}

/** The hosts of a start-up mark that failed (#1860): the run gate retries it, and stays closed until it succeeds. */
let pendingMarkHosts: readonly string[] | undefined;

/**
 * At start-up (#1860), and again whenever a run gate finds the last one failed: marks every stored record on a listed
 * Enterprise host as Enterprise, whatever its method, since an older version may have written it without the file. A stored
 * "github-token" (which only this version or an older reader's plain form writes) is marked as github-token. An
 * "https-token" with the marker user name is ambiguous, so it stays as it is written (#1860). Drops the marks of removed
 * records. Idempotent. Returns the number of ids added. Throws a StoreError when the file cannot be written.
 */
export function markEnterpriseRepos(hosts: readonly string[]): number {
  try {
    const added = withAuthLock(() => reconcileEnterpriseLocked(hosts));
    pendingMarkHosts = undefined;
    return added;
  } catch (e) {
    pendingMarkHosts = [...hosts];
    throw e;
  }
}

function reconcileEnterpriseLocked(hosts: readonly string[]): number {
  const f = readJsonFile(reposPath(), z.union([FileV2, FileV1]), { version: 2, repos: [] } as z.infer<typeof FileV2> | z.infer<typeof FileV1>);
  // a version 1 file has no Enterprise records: they are all github.com
  const stored = f.version === 2 ? f.repos : [];
  const present = new Set(stored.map((r) => r.id));
  const now = readEnterpriseIds();
  const ids = new Set([...now.ids].filter((id) => present.has(id)));
  const tokens: TokenRef[] = now.githubTokens.filter((t) => present.has(t.id));
  let added = 0;
  for (const r of stored) {
    const g = r.method === "local" ? undefined : githubRepoOf(r.url, hosts);
    if (!g || g.host === GITHUB_HOST) continue;
    if (!ids.has(r.id)) added++;
    ids.add(r.id);
    if (r.method === "github-token" && r.credentialId !== undefined) tokens.push({ id: r.id, credentialId: r.credentialId });
  }
  writeEnterpriseIdsLocked({ ids, githubTokens: tokens });
  return added;
}

/**
 * True while the marks cannot be trusted yet: the last start-up mark failed (it is retried here, unless this process holds
 * the auth lock), or there is no marks file at all. Then a namesake on another host counts as Enterprise (fail closed, #1860).
 */
function marksUnsettled(): boolean {
  if (pendingMarkHosts === undefined) return !enterpriseIdsExist();
  if (authLockHeld()) return true;
  try {
    markEnterpriseRepos(pendingMarkHosts);
    return false;
  } catch {
    return true;
  }
}

/** Before an export or a backup of the data folder `home`, so the copy holds no half change. A failure does not stop it. */
export function settleSonarHoldForCopy(home: string): void {
  try {
    if ((existsSync(sonarHoldPendingPath()) || existsSync(signingPendingPath()) || existsSync(repoAddPendingPath())) && realpathSync(home) === realpathSync(dataHome())) {
      withAuthLock(() => {
        recoverHoldLocked();
        recoverSigningLocked();
        tryRecoverAddLocked();
      });
    }
  } catch (e) {
    // the record is copied too
    console.error(`sonar: the unfinished change of the release hold or the signing settings could not be put right before the copy (${causeOf(e)})`);
  }
}

/**
 * The user name under which `repos.json` holds a GitHub Enterprise Server "github-token" record (#1729). An older version
 * rejects that method on any host but github.com, and with it the whole file. So the file holds the record as an
 * "https-token" with this user name, which every version reads (git access with the same token); this version reads it back
 * only for a record whose id and credential are marked in `repo-enterprise.json` (#1860): an explicit "https-token" record
 * keeps its method, and a record that a 0.11.0 file holds only in this form is read as it is written (ambiguous, #1860).
 */
export const ENTERPRISE_TOKEN_USER = "scf-ghe-token";

/** An Enterprise "github-token" record: the method in memory, on a host other than github.com. */
function enterpriseToken(r: RepoRecord): boolean {
  if (r.method !== "github-token") return false;
  const host = tryParseRepoUrl(r.url)?.host;
  return host !== undefined && host !== GITHUB_HOST;
}

/** The record as `repos.json` holds it for an older version: an Enterprise "github-token" is an "https-token" with the marker user name. */
function onDisk(r: RepoRecord): RepoRecord {
  return enterpriseToken(r) ? { ...r, method: "https-token", username: ENTERPRISE_TOKEN_USER } : r;
}

/** The record as this version uses it: the marker form of `onDisk` is an Enterprise "github-token" again, for the ids `tokenIds` marks. */
function inMemory(r: RepoRecord, marks: ReadonlySet<string>): RepoRecord {
  if (r.method !== "https-token" || r.username !== ENTERPRISE_TOKEN_USER || r.credentialId === undefined) return r;
  if (!marks.has(tokenRefKey(r.id, r.credentialId))) return r;
  const host = tryParseRepoUrl(r.url)?.host;
  if (host === undefined || host === GITHUB_HOST || githubRepoOf(r.url, [host]) === undefined) return r;
  const { username: _marker, ...rest } = r;
  return { ...rest, method: "github-token" };
}

/** The record as `repos.json` holds it: without the hold switch and the signing settings, which an older version does not know. */
function storedRecord(given: RepoRecord): RepoRecord {
  const r = onDisk(given);
  if (r.settings === undefined || (r.settings.sonar_draft === undefined && !hasSigning(r.settings))) return r;
  const { sonar_draft: _hold, ...kept } = r.settings;
  const rest = withoutSigning(kept);
  const { settings: _settings, ...record } = r;
  // the stored settings are never empty
  return rest ? { ...record, settings: rest } : record;
}

/** Reads `repos.json`. Version 1 (a list of names per account) becomes records with the method "none". */
function readStored(): RepoFile {
  const f = readJsonFile(reposPath(), z.union([FileV2, FileV1]), { version: 2, repos: [] } as z.infer<typeof FileV2> | z.infer<typeof FileV1>);
  if (f.version === 2) {
    const marked = f.repos.some((r) => r.method === "https-token" && r.username === ENTERPRISE_TOKEN_USER) ? tokenKeys(tryReadEnterpriseIds().githubTokens) : new Set<string>();
    return { ...f, repos: f.repos.map((r) => inMemory(r, marked)) };
  }
  let added = new Date(0).toISOString();
  try {
    added = statSync(reposPath()).mtime.toISOString();
  } catch {
    // keep the fallback
  }
  return upgradeReposV1(f, added);
}

/** Version 1 of repos.json as version 2 (also the import's migrator, #1042). */
export function upgradeReposV1(f: z.infer<typeof FileV1>, added: string): RepoFile {
  const repos: RepoRecord[] = [];
  for (const [owner, names] of Object.entries(f.repos)) {
    for (const name of names) repos.push({ id: legacyId(owner, name), owner, url: `https://github.com/${name}`, method: "none", added });
  }
  return { version: 2, repos };
}

/** The shape of version 1 of repos.json. */
export const ReposFileV1Schema = FileV1;

/**
 * Writes the records and the two SonarQube switches (three files). Only inside withAuthLock. During the #1409 transition the
 * switch is in both files: the inline `settings.sonar: "off"` is for the #1223 build, which reads only `repos.json`, and goes
 * after one release (then map the records through a function that drops `settings.sonar`). First the switch file gets the new
 * ids and keeps its old ones, then the records are written, then the old ids are dropped. So a stop or a failed write between
 * the files never turns SonarQube on. The release hold (#1608) is written in the same order; when the records cannot be
 * written, the hold file is put back to its old ids. A record of the change (#1620) is kept while the hold and the records
 * are written, so after a stop the hold is finished or undone. When only the hold changes, `repos.json` is not written: the
 * one atomic write of the hold file is the whole change.
 */
function save(repos: RepoRecord[], enterprise: readonly string[] = []): void {
  // a broken file of the Enterprise marks stops the save before any write
  const marks = readEnterpriseIds();
  recoverHoldLocked();
  recoverSigningLocked();
  // a broken signing file stops the save before any write
  const signingBefore = readSigning();
  const signingAfter = signingOf(repos);
  const signingChanged = !sameSigning(signingBefore, signingAfter);
  // the marks grow before the records are written and shrink after, so a stop never leaves a record without its mark
  const tokenRefs: TokenRef[] = repos.filter(enterpriseToken).flatMap((r) => (r.credentialId ? [{ id: r.id, credentialId: r.credentialId }] : []));
  const enterpriseIds = [...marks.ids, ...enterprise, ...tokenRefs.map((t) => t.id)];
  writeEnterpriseIdsLocked({ ids: enterpriseIds, githubTokens: [...marks.githubTokens, ...tokenRefs] });
  const off = repos.filter((r) => r.settings?.sonar === "off").map((r) => r.id);
  const before = readSonarOff();
  writeSonarOffLocked([...before, ...off]);
  const hold = new Set(repos.filter((r) => r.settings?.sonar_draft === "on").map((r) => r.id));
  const holdBefore = tryReadSonarHold();
  const holdChanged = holdBefore ? holdBefore.size !== hold.size || [...hold].some((id) => !holdBefore.has(id)) : hold.size > 0;
  const union = new Set([...(holdBefore ?? []), ...hold]);
  const data = { version: 2, repos: repos.map(storedRecord) };
  const was = reposText();
  const next = jsonFileText(data);
  const reposChanged = was !== next;
  // two or more of the three files change: the signing record covers the hold too, so the hold's own is not written
  const multi = signingChanged && (reposChanged || holdChanged);
  const holdOnly = holdChanged && !reposChanged && !signingChanged;
  const journal = holdChanged && reposChanged && !multi;
  const dropJournal = () => {
    try {
      if (journal) clearSonarHoldPendingLocked();
      if (multi) clearSigningPendingLocked();
    } catch {
      console.error("sonar: the record of an unfinished change was not removed");
    }
  };
  if (!holdOnly) {
    const ids = (set: Set<string>) => [...set].sort((a, b) => (a < b ? -1 : 1));
    const record: PendingHold | undefined = journal
      ? { version: 1, before: holdBefore ? ids(holdBefore) : null, union: ids(union), after: ids(hold), reposBefore: sha256(was ?? ""), reposAfter: sha256(next), reposFileBefore: stampOf(reposPath()) }
      : undefined;
    const signingRecord: PendingSigning | undefined = multi
      ? {
          version: 1,
          before: signingBefore,
          after: signingAfter,
          reposBefore: sha256(was ?? ""),
          reposAfter: sha256(next),
          reposFileBefore: stampOf(reposPath()),
          ...(holdChanged ? { holdBefore: holdBefore ? ids(holdBefore) : null, holdAfter: ids(hold) } : {}),
        }
      : undefined;
    if (record) writeSonarHoldPendingLocked(record);
    if (signingRecord) writeSigningPendingLocked(signingRecord);
    try {
      writeSonarHoldLocked(union);
    } catch (e) {
      dropJournal();
      throw e;
    }
    if (signingChanged) {
      try {
        writeSigningLocked(signingAfter);
      } catch (e) {
        if (undoHold(holdBefore)) dropJournal();
        throw e;
      }
    }
    if (reposChanged) {
      try {
        // the record names the new file before that file gets its name
        const named = record
          ? (tmp: string) => writeSonarHoldPendingLocked({ ...record, reposFileAfter: stampOf(tmp) })
          : signingRecord
            ? (tmp: string) => writeSigningPendingLocked({ ...signingRecord, reposFileAfter: stampOf(tmp) })
            : undefined;
        writeJsonFile(reposPath(), data, named);
      } catch (e) {
        // without the rollback the record stays, and says the change did not happen
        const signingBack = !signingChanged || undoSigning(signingBefore);
        if (undoHold(holdBefore) && signingBack) dropJournal();
        throw e;
      }
    }
  }
  try {
    writeSonarOffLocked(off);
  } catch (e) {
    // a switch turned back on is still off: the change failed. Ids of removed repositories are harmless.
    if (repos.some((r) => before.has(r.id) && !off.includes(r.id))) {
      dropJournal();
      throw e;
    }
    console.error("sonar: sonar-off.json not cleaned up");
  }
  try {
    writeSonarHoldLocked(hold);
  } catch (e) {
    // the only write of a hold-only change, or a hold turned off is still on: the change failed. Ids of removed
    // repositories are harmless (a hold turned on is in the file since the first write).
    if (holdOnly || repos.some((r) => holdBefore?.has(r.id) && !hold.has(r.id))) {
      dropJournal();
      throw e;
    }
    console.error("sonar: sonar-hold.json not cleaned up");
  }
  try {
    const present = new Set(repos.map((r) => r.id));
    writeEnterpriseIdsLocked({ ids: enterpriseIds.filter((id) => present.has(id)), githubTokens: tokenRefs });
  } catch {
    // a mark left behind matches only its own credential, so it changes nothing until the next save removes it
    console.error("repos: repo-enterprise.json not cleaned up");
  }
  dropJournal();
}

/** Puts the signing entries back after the records could not be written. Never throws: the caller throws the first error. */
function undoSigning(before: SigningMap): boolean {
  try {
    writeSigningLocked(before);
    return true;
  } catch {
    console.error("signing: repo-signing.json not rolled back");
    return false;
  }
}

/** Puts the hold ids back after the records could not be written. Never throws: the caller throws the first error. */
function undoHold(before: Set<string> | undefined): boolean {
  try {
    writeSonarHoldLocked(before ?? []);
    return true;
  } catch {
    console.error("sonar: sonar-hold.json not rolled back");
    return false;
  }
}

/**
 * Adds the inline `settings.sonar: "off"` to the records that only `sonar-off.json` lists (an #1350 install, or a write that
 * was cut off between the two files), so a rollback to the #1223 build keeps them off. Run at start-up. Idempotent: it
 * writes nothing when every listed record already has the field. Returns true when it wrote. Throws a StoreError when
 * the write fails; the records are then unchanged and the next start tries again.
 */
export function backfillSonarSwitch(): boolean {
  return withAuthLock(() => {
    // before repos.json is rewritten: a left-over record is judged by the text of that file
    recoverHoldLocked();
    recoverSigningLocked();
    tryRecoverAddLocked();
    const stored = readStored();
    const off = readSonarOff();
    const needs = (r: RepoRecord) => off.has(r.id) && r.settings?.sonar !== "off";
    if (!stored.repos.some(needs)) return false;
    const repos = stored.repos.map((r) => (needs(r) ? { ...r, settings: { ...r.settings, sonar: "off" as const } } : r));
    writeJsonFile(reposPath(), { version: 2, repos: repos.map(onDisk) });
    return true;
  });
}

const keyOfRecord = (r: RepoRecord) => tryParseRepoUrl(r.url)?.key ?? r.url;
const pathOfRecord = (r: RepoRecord) => r.url.replace(/^https:\/\/github\.com\//, "");

// ---- reading ---------------------------------------------------------------------------------------

/** One record by its id, with its admin settings. The caller decides who may see it. */
export const getRepo = (id: string): RepoRecord | undefined => {
  const r = read().repos.find((x) => x.id === id);
  return r ? { ...r } : undefined;
};

/** The repositories of an account, in the order they were added. A record never holds a secret. */
export const listRepos = (userId: string): PublicRepo[] => read().repos.filter((r) => r.owner === userId).map(strip);

/** Every repository of every account, with the admin settings. Only for an admin's call. */
export const listAllRepos = (): RepoRecord[] => read().repos.map((r) => ({ ...r }));

/** True when the account has this GitHub repository (any case, with or without ".git", https or ssh). */
export function ownsRepo(userId: string, name: string, host: string = GITHUB_HOST): boolean {
  return findOwnedRepo(userId, name, host) !== undefined;
}

/**
 * Is this record the "owner/name" repository `key` on `host`? On github.com the address must be a GitHub one; on another host
 * (#1729) it must be an "owner/name" address on exactly that host. A lookup without a host never matches an Enterprise record.
 */
const recordMatches = (r: RepoRecord, host: string, key: string): boolean => {
  if (keyOfRecord(r) !== key) return false;
  return host === GITHUB_HOST ? tryParseRepoUrl(r.url)?.github !== undefined : githubRepoOf(r.url, [host]) !== undefined;
};

/** The account's record of a GitHub repository (any case, with or without ".git", https or ssh), with its admin fields. `host` is github.com unless it is a GitHub Enterprise Server host. */
export function findOwnedRepo(userId: string, name: string, host: string = GITHUB_HOST): RepoRecord | undefined {
  const key = githubKeyOn(host, name);
  const r = read().repos.find((x) => x.owner === userId && recordMatches(x, host.toLowerCase(), key));
  return r ? { ...r } : undefined;
}

/**
 * True when the account has a record of "owner/name" that the Foundry marked as Enterprise (#1860, `repo-enterprise.json`);
 * a record on another git host never counts. It reads the marks, not the configured hosts, so removing a host from
 * config.yaml does not hide the record. Throws like read(), and a StoreError when the marks cannot be read.
 */
export function ownerEnterpriseRecord(userId: string, name: string): boolean {
  if (!validGithubName(name)) return false;
  const suffix = `/${githubKeyOn(GITHUB_HOST, name).slice(GITHUB_HOST.length + 1)}`;
  const repos = read().repos;
  const unsettled = marksUnsettled();
  const ids = unsettled ? new Set<string>() : readEnterpriseIds().ids;
  return repos.some((r) => {
    if (r.owner !== userId || r.method === "local") return false;
    const p = tryParseRepoUrl(r.url);
    if (!p || p.github !== undefined || !p.key.endsWith(suffix)) return false;
    return unsettled || ids.has(r.id);
  });
}

/**
 * Every record of a GitHub repository (on github.com or a GitHub Enterprise Server) or a local project by its name, whoever owns
 * it. Only for the places the access decider is asked about (#1710): a grant or an ownership check must never use it. Throws like
 * read().
 */
export function findReposNamed(name: string): RepoRecord[] {
  if (isLocalRepoName(name)) {
    const rec = findLocalRepo(name);
    return rec ? [rec] : [];
  }
  if (!validGithubName(name)) return [];
  const path = githubKeyOn(GITHUB_HOST, name).slice(GITHUB_HOST.length);
  return read().repos.filter((r) => {
    if (r.method === "local") return false;
    const p = tryParseRepoUrl(r.url);
    return p !== undefined && p.key.endsWith(path) && (p.github !== undefined || githubRepoOf(r.url, [p.host]) !== undefined);
  }).map((r) => ({ ...r }));
}

/** The account's record of a GitHub repository (as findOwnedRepo) or of a connected local project (`local:<slug>-<id8>`). Throws like read(). */
export function findOwnedProject(userId: string, name: string): RepoRecord | undefined {
  if (isLocalRepoName(name)) {
    const rec = findLocalRepo(name);
    return rec && rec.owner === userId ? rec : undefined;
  }
  return findOwnedRepo(userId, name);
}

/** True when the account has this GitHub repository or local project. */
export const ownsProject = (userId: string, name: string): boolean => findOwnedProject(userId, name) !== undefined;

/** The ids of every record of a GitHub repository, across all accounts (any case, with or without ".git", https or ssh). Throws like read(). */
export function repoIdsOf(name: string, host: string = GITHUB_HOST): string[] {
  if (!validGithubName(name)) return [];
  const key = githubKeyOn(host, name);
  return read().repos.filter((r) => recordMatches(r, host.toLowerCase(), key)).map((r) => r.id);
}

/** True when the account has this GitHub repository with a method other than "none". Reads no secret, sets no "last used". Throws like read(). */
export function hasStoredSignIn(userId: string, githubName: string, host: string = GITHUB_HOST): boolean {
  if (!validGithubName(githubName)) return false;
  const key = githubKeyOn(host, githubName);
  const rec = read().repos.find((r) => r.owner === userId && recordMatches(r, host.toLowerCase(), key));
  return rec !== undefined && rec.method !== "none";
}

// ---- reading with the stored token -----------------------------------------------------------------

export const NEEDS_TOKEN = "set a token for this repository under My repositories";
export const TOKEN_MISSING = "the token of this repository is missing; set it again under My repositories";
export const TOKEN_UNREADABLE = "the stored token of this repository cannot be read; set it again under My repositories, or ask an admin";
export const NO_RUN_OWNER = "this run has no owner, so the token of the repository cannot be looked up";
export const KEY_MISSING = "the deploy key of this repository is missing; reconnect the repository under My repositories";
export const KEY_UNREADABLE = "the stored deploy key of this repository cannot be read; reconnect the repository under My repositories, or ask an admin";

/**
 * How a run may use a repository: with the stored token, the stored deploy key, the GitHub App (the step asks for a token),
 * with the server's own access, or not at all.
 */
export type RepoAccess =
  | { kind: "token"; token: string; url: string; username: string; gitOnly?: true; caFile?: string }
  | { kind: "key"; key: string; url: string }
  | { kind: "app"; installationId: string; url: string; github: string }
  | { kind: "server" }
  | { kind: "refused"; reason: string; detail?: string };

const refused = (reason: string, detail?: string): RepoAccess => ({ kind: "refused", reason, ...(detail ? { detail } : {}) });

/** The cause of a failure for the run log: a file name and kind, never a path or a secret. */
function causeOf(e: unknown): string {
  if (e instanceof StoreError) return `${basename(e.file)} ${e.kind}`;
  if (e instanceof Error) return `${e.name}: ${e.message.split("\n")[0]!.slice(0, 120)}`;
  return "error";
}

export const PLATFORM_ENTERPRISE_RECORD = "the record of this repository on the code platform host is marked as a GitHub Enterprise Server record; connect it again under My repositories with the platform and https-token or ssh-deploy-key";
export const PLATFORM_METHOD_REFUSED = "a GitHub sign-in (github-token or github-app) cannot be used on a code platform host; connect the repository again with https-token or ssh-deploy-key";
export const PLATFORM_CA_UNUSABLE = "the CA file of the code platform host cannot be read or is not a PEM certificate; ask an admin to check ca_file under code_platform_hosts";

/**
 * The access of a repository on a code platform host (#2007): only the owner's record on exactly that host, never a github.com
 * namesake and never the server's own access. A token gives git access only. May throw; repoAccess catches it.
 */
function platformHostAccess(userId: string, name: string, host: { host: string; ca_file?: string }, unlisted: "refuse" | "admin-server" | undefined): RepoAccess {
  const notYours: RepoAccess = unlisted === "refuse" ? refused(`"${name}" is not one of your repositories`) : refused(NEEDS_TOKEN);
  if (platformRepoOf(name) === undefined) return notYours;
  const key = githubKeyOn(host.host, name);
  const rec = read().repos.find((r) => {
    if (r.owner !== userId || r.method === "local") return false;
    const p = tryParseRepoUrl(r.url);
    return p !== undefined && p.host === host.host && p.key === key && !hasPort(p.url);
  });
  if (!rec) return notYours;
  if (marksUnsettled()) return refused(TOKEN_UNREADABLE);
  if (readEnterpriseIds().ids.has(rec.id)) return refused(PLATFORM_ENTERPRISE_RECORD);
  if (rec.method === "github-token" || rec.method === "github-app") return refused(PLATFORM_METHOD_REFUSED);
  if (rec.method === "ssh-deploy-key") {
    try {
      return { kind: "key", key: readRepoSecret(rec), url: rec.url };
    } catch (e) {
      return e instanceof RepoError && e.code === "no-credential" ? refused(KEY_MISSING) : refused(KEY_UNREADABLE, causeOf(e));
    }
  }
  if (rec.method !== "https-token") return refused(NEEDS_TOKEN);
  if (!rec.credentialId) return refused(TOKEN_MISSING);
  if (host.ca_file !== undefined && !platformCaUsable(host.ca_file)) return refused(PLATFORM_CA_UNUSABLE);
  let token: string;
  try {
    token = readSecret(userId, rec.credentialId);
  } catch (e) {
    if (e instanceof CredentialError && e.code === "not-found") return refused(TOKEN_MISSING);
    throw e;
  }
  return { kind: "token", token, url: rec.url, username: rec.username ?? "", gitOnly: true, ...(host.ca_file !== undefined ? { caFile: host.ca_file } : {}) };
}

/**
 * What the account may use to read a GitHub repository: its stored token ("github-token" or "https-token"), the server's
 * access (method "none", admin only), or nothing, with a plain sentence. Sets `lastUsed` of a token. Never throws.
 */
export function repoAccess(userId: string | undefined, githubName: string, opts: { unlisted?: "refuse" | "admin-server"; host?: { host: string; ca_file?: string } } = {}): RepoAccess {
  if (!userId) return refused(NO_RUN_OWNER);
  try {
    if (opts.host) return platformHostAccess(userId, githubName, opts.host, opts.unlisted);
    const isAdmin = () => getUser(userId)?.role === "admin";
    // a repository that is not in the list: a run (not a refinement) of an admin keeps the server's own access
    // (a user's run on a repository that is not listed is told to set a sign-in)
    const notYours: RepoAccess =
      opts.unlisted === "admin-server" ? (isAdmin() ? { kind: "server" } : refused(NEEDS_TOKEN)) : refused(`"${githubName}" is not one of your repositories`);
    if (!validGithubName(githubName)) return notYours;
    const key = githubKey(githubName);
    const rec = read().repos.find((r) => r.owner === userId && keyOfRecord(r) === key);
    if (!rec) return notYours;
    if (rec.method === "none") return isAdmin() ? { kind: "server" } : refused(NEEDS_TOKEN);
    if (rec.method === "github-app") {
      return rec.installationId ? { kind: "app", installationId: rec.installationId, url: rec.url, github: tryParseRepoUrl(rec.url)?.github ?? githubName } : refused(NEEDS_TOKEN);
    }
    if (rec.method === "ssh-deploy-key") {
      try {
        return { kind: "key", key: readRepoSecret(rec), url: rec.url };
      } catch (e) {
        return e instanceof RepoError && e.code === "no-credential" ? refused(KEY_MISSING) : refused(KEY_UNREADABLE, causeOf(e));
      }
    }
    if (!rec.credentialId) return refused(TOKEN_MISSING);
    try {
      return { kind: "token", token: readSecret(userId, rec.credentialId), url: rec.url, username: rec.method === "https-token" ? (rec.username ?? "") : "x-access-token" };
    } catch (e) {
      if (e instanceof CredentialError && e.code === "not-found") return refused(TOKEN_MISSING);
      throw e;
    }
  } catch (e) {
    return refused(TOKEN_UNREADABLE, causeOf(e));
  }
}

// ---- checks ----------------------------------------------------------------------------------------

const badAuth = (message: string) => new RepoError("bad-auth", message);

function checkToken(input: unknown): string {
  if (typeof input !== "string") throw badAuth("a token is needed");
  try {
    return checkSecret("token", input);
  } catch (e) {
    if (e instanceof CredentialError) throw badAuth(e.message);
    throw e;
  }
}

interface AuthInput {
  method: unknown;
  username?: unknown;
  token?: unknown;
}
interface Checked {
  method: RepoMethod;
  username?: string;
  token?: string;
}

/** Checks a method with its user name and token for a URL. A token is only read when `needToken` is set or one is given. */
function checkAuth(url: ParsedRepoUrl, a: AuthInput, needToken: boolean, hosts: readonly string[] = []): Checked {
  const method = a.method;
  if (!REPO_METHODS.includes(method as RepoMethod)) throw badAuth(`the method must be one of: ${REPO_METHODS.join(", ")}`);
  if (method === "none") {
    if (a.username !== undefined || a.token !== undefined) throw badAuth('a token and a user name need a method ("github-token" or "https-token")');
    return { method };
  }
  if (method === "github-app") {
    if (url.scheme !== "https" || url.host !== "github.com") throw badAuth('"github-app" works only for an https address on github.com');
    if (a.username !== undefined || a.token !== undefined) throw badAuth('"github-app" has no user name and no token; the installed app signs in');
    return { method };
  }
  if (method === "ssh-deploy-key") {
    if (url.scheme !== "ssh") throw badAuth('"ssh-deploy-key" works only with an SSH address (git@host:path or ssh://host/path)');
    if (a.username !== undefined || a.token !== undefined) throw badAuth('"ssh-deploy-key" has no user name and no token; the Foundry makes the key');
    return { method };
  }
  if (url.scheme !== "https") throw badAuth(`"${method as string}" works only with an https address`);
  const out: Checked = { method: method as RepoMethod };
  if (method === "github-token") {
    if (url.host !== GITHUB_HOST && githubRepoOf(url.url, hosts) === undefined) {
      throw badAuth('"github-token" works only for a repository on github.com or on a GitHub Enterprise Server host the admin listed (github_enterprise in config.yaml), with an "owner/name" address');
    }
    if (a.username !== undefined) throw badAuth('"github-token" has no user name');
  } else {
    if (typeof a.username !== "string" || !USERNAME_RE.test(a.username)) throw badAuth('"https-token" needs a user name (letters, digits and "._@+-", no spaces or ":")');
    out.username = a.username;
  }
  if (needToken || a.token !== undefined) {
    out.token = checkToken(a.token);
    if (method === "github-token" && url.host === GITHUB_HOST && !out.token.startsWith(GITHUB_TOKEN_PREFIX)) throw badAuth(`a GitHub fine-grained token starts with "${GITHUB_TOKEN_PREFIX}"`);
    if (method === "github-token" && url.host !== GITHUB_HOST && !out.token.startsWith(GITHUB_TOKEN_PREFIX) && !out.token.startsWith("ghp_")) {
      throw badAuth(`a GitHub Enterprise Server token starts with "ghp_" or "${GITHUB_TOKEN_PREFIX}"`);
    }
  }
  return out;
}

const ownerExists = (opts: { ownerOk?: (userId: string) => boolean }, userId: string) => {
  if (!(opts.ownerOk ?? ((id: string) => getUser(id) !== undefined))(userId)) throw new RepoError("no-owner", "no such account");
};

const secretName = repoSecretName;

/** The record without its connection status. */
const bare = ({ connection: _c, ...rest }: RepoRecord) => rest;

/** What is stored for a record: a token, or a key the Foundry made (with its public half). */
interface Secret {
  type: CredentialType;
  value: string;
  publicKey?: string;
}

const newKeySecret = (): Secret => {
  const pair = generateKeyPair();
  return { type: "ssh-key", value: pair.privateKey, publicKey: pair.publicKey };
};

/** Removes the token a record names, only when it is the record's own (right id, owner and name). Returns the old keys left. */
function wipeToken(r: RepoRecord): number {
  const c = r.credentialId ? listCredentials(r.owner).find((x) => x.id === r.credentialId && x.name === secretName(r)) : undefined;
  return cleanKeys(r.owner, c?.id);
}

/** Removes a token (when `id` is given) and always retries old Keychain keys that could not be removed before. */
const cleanKeys = (owner: string, id?: string) => removeCredentialsLocked(owner, id ?? "").oldKeysLeft;

// ---- changing --------------------------------------------------------------------------------------

export interface NewRepo {
  url: unknown;
  method?: unknown;
  username?: unknown;
  token?: unknown;
}

/** The address and the method of a new repository, checked without any file (a local path is checked on disk). */
function addPlan(input: NewRepo, hosts: readonly string[] = []): { url: string; key: string; auth: Checked } {
  if (input.method === "local") {
    if (input.username !== undefined || input.token !== undefined) throw badAuth('"local" has no user name and no token; it is a folder on this machine');
    const path = checkLocalPath(input.url);
    return { url: path, key: path, auth: { method: "local" } };
  }
  const url = parseRepoUrl(input.url);
  const auth = checkAuth(url, { method: input.method ?? "none", username: input.username, token: input.token }, input.method !== undefined && input.method !== "none" && input.method !== "github-app", hosts);
  return { url: url.url, key: url.key, auth };
}

/** The checks that need the file (inside the lock): the account, a duplicate, another account's repository and the limit. Returns the file. */
function addChecks(userId: string, key: string, opts: { ownerOk?: (userId: string) => boolean }): RepoFile {
  ownerExists(opts, userId);
  // an add that was cut off is settled before a new one starts; the new add never runs over an unsettled one
  try {
    recoverAddLocked();
  } catch (e) {
    if (!(e instanceof StoreError)) throw e;
    throw new RepoError("unfinished", "an earlier add was cut off and could not be taken back yet; try again once the disk is writable");
  }
  const file = read();
  if (file.repos.some((r) => r.owner === userId && keyOfRecord(r) === key)) throw new RepoError("duplicate", "you have that repository already");
  if (file.repos.some((r) => keyOfRecord(r) === key)) throw new RepoError("taken", "that repository belongs to another account");
  if (file.repos.filter((r) => r.owner === userId).length >= REPO_LIMIT) throw new RepoError("limit", `at most ${REPO_LIMIT} repositories`);
  return file;
}

function checkInstallationId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !INSTALLATION_RE.test(id)) throw badAuth("the installation of the GitHub App on this repository is needed");
}

/**
 * Every check `addRepo` makes before it writes, without writing (and without the installation id, which the caller looks up
 * afterwards). Throws the same RepoError as the write would.
 */
export function checkNewRepo(userId: string, given: NewRepo | string, opts: { ownerOk?: (userId: string) => boolean; enterpriseHosts?: readonly string[] } = {}): void {
  const input: NewRepo = typeof given === "string" ? { url: given } : given;
  const { key } = addPlan(input, opts.enterpriseHosts);
  withAuthLock(() => void addChecks(userId, key, opts));
}

/**
 * Adds a repository. The record is written first and the token second, and a failed second write takes the record back,
 * so no token exists without a record. `beforeSave` gets the new id under the lock, before anything is written (the API layer
 * stores the starting autonomy level there; auth/ does not import the governance store). `ownerOk` says whether the account exists (default: it is in users.json).
 */
export function addRepo(userId: string, given: NewRepo | string, opts: { ownerOk?: (userId: string) => boolean; installationId?: string; authorize?: () => void; beforeSave?: (id: string) => void; enterpriseHosts?: readonly string[] } = {}): PublicRepo {
  const input: NewRepo = typeof given === "string" ? { url: given } : given;
  const { url, key, auth } = addPlan(input, opts.enterpriseHosts);
  return withAuthLock(() => {
    opts.authorize?.(); // asked again under the lock: what was allowed before the lookup may be taken back since
    const file = addChecks(userId, key, opts);
    if (auth.method === "github-app") checkInstallationId(opts.installationId);
    // a failed key leaves both files as they were
    const secret: Secret | undefined = auth.method === "ssh-deploy-key" ? newKeySecret() : auth.token ? { type: "token", value: auth.token } : undefined;
    let id = randomUUID();
    if (auth.method === "local") while (file.repos.some((r) => r.method === "local" && localRepoName(r) === localRepoName({ id, url }))) id = randomUUID();
    const credentialId = secret ? randomUUID() : undefined;
    const record: RepoRecord = {
      id,
      owner: userId,
      url,
      method: auth.method,
      ...(credentialId ? { credentialId } : {}),
      ...(secret?.publicKey ? { publicKey: secret.publicKey } : {}),
      ...(auth.username ? { username: auth.username } : {}),
      ...(auth.method === "github-app" ? { installationId: opts.installationId } : {}),
      added: new Date().toISOString(),
    };
    opts.beforeSave?.(id); // under the lock, before anything is saved: a throw saves nothing
    // the Enterprise mark grows with the record (#1860): a record on a listed host that is not github.com
    const ghe = auth.method === "local" ? undefined : githubRepoOf(url, opts.enterpriseHosts ?? []);
    const mark = ghe !== undefined && ghe.host !== GITHUB_HOST ? [id] : [];
    readEnterpriseIds(); // a broken file stops the add before anything is written
    // the record of the add goes first, so a stop between the two writes is settled at the next read
    if (credentialId && secret) writeRepoAddPendingLocked({ version: 1, repoId: id, owner: userId, credentialId });
    addingId = id;
    try {
      save([...file.repos, record], mark);
      if (credentialId && secret) {
        try {
          addCredentialLocked({ id: credentialId, userId, type: secret.type, name: secretName(record), secret: secret.value });
        } catch (e) {
          try {
            save(file.repos);
          } catch {
            // the pending record stays: the next read takes the record back
            throw new RepoHalfSaved();
          }
          dropAddPending();
          throw e;
        }
        dropAddPending();
      }
    } finally {
      addingId = undefined;
    }
    return strip(record);
  });
}

/** Removes the record of a finished add. A failure is only logged: the next read finds the token and drops it. */
function dropAddPending(): void {
  try {
    clearRepoAddPendingLocked();
  } catch {
    console.error("repos: repo-add.pending.json not removed");
  }
}

export interface AuthChange {
  method?: unknown;
  username?: unknown;
  token?: unknown;
  /** Another form of the same repository. */
  url?: unknown;
  /** `true`: make a new deploy key (the old one stops working). */
  newKey?: unknown;
}

type AuthOpts = { ownerOk?: (userId: string) => boolean; installationId?: string; authorize?: () => void; enterpriseHosts?: readonly string[] };

/** All checks of a change, and the record it would give. Inside the lock; writes nothing. */
function authPlan(file: RepoFile, userId: string, id: string, input: AuthChange, opts: AuthOpts, requireId: boolean) {
  ownerExists(opts, userId);
  const rec = file.repos.find((r) => r.id === id && r.owner === userId);
  if (!rec) throw new RepoError("not-found", "no such repository");
  if (rec.method === "local" || input.method === "local") throw badAuth("a local repository keeps its method and folder; remove it and add it again");
  let url = parseRepoUrl(rec.url);
  if (input.url !== undefined) {
    const given = parseRepoUrl(input.url);
    if (given.key !== keyOfRecord(rec)) throw new RepoError("bad-url", "that is another repository; the address can only change to another form of the same one");
    url = given;
  }
  const method = input.method ?? rec.method;
  const changed = method !== rec.method;
  if (input.newKey !== undefined && (input.newKey !== true || rec.method !== "ssh-deploy-key" || changed)) {
    throw badAuth('"newKey" must be true, and works only for a repository with the method "ssh-deploy-key"');
  }
  const username = input.username ?? (changed ? undefined : rec.username);
  if (changed && method !== "none" && method !== "ssh-deploy-key" && method !== "github-app" && input.token === undefined) throw badAuth("a new method needs a token");
  const auth = checkAuth(url, { method, username, token: input.token }, false, opts.enterpriseHosts);
  const deploy = auth.method === "ssh-deploy-key";
  const app = auth.method === "github-app";
  const installationId = app ? (opts.installationId ?? (rec.method === "github-app" ? rec.installationId : undefined)) : undefined;
  if (app && requireId) checkInstallationId(installationId);
  // a deploy key is made for a new method, on request, and when the stored one is missing, of another type or not the record's own
  const keyOk = listCredentials(userId).some((c) => c.id === rec.credentialId && c.name === secretName(rec) && c.type === "ssh-key");
  const secret: Secret | undefined = deploy ? (changed || input.newKey === true || !keyOk ? newKeySecret() : undefined) : auth.token !== undefined ? { type: "token", value: auth.token } : undefined;
  if (secret && listCredentials(userId).some((c) => c.name === secretName(rec) && c.id !== rec.credentialId)) {
    throw badAuth("a credential with the reserved name of this repository exists already");
  }
  const credentialId = auth.method === "none" || app ? undefined : secret ? randomUUID() : rec.credentialId;
  const publicKey = deploy ? (secret?.publicKey ?? rec.publicKey) : undefined;
  const next: RepoRecord = {
    id: rec.id,
    owner: rec.owner,
    url: input.url !== undefined ? url.url : rec.url,
    method: auth.method,
    ...(credentialId ? { credentialId } : {}),
    ...(publicKey ? { publicKey } : {}),
    ...(auth.username ? { username: auth.username } : {}),
    ...(installationId ? { installationId } : {}),
    added: rec.added,
    ...(rec.settings ? { settings: rec.settings } : {}),
    ...(rec.definitionOfReady ? { definitionOfReady: rec.definitionOfReady } : {}),
    ...(rec.dailyBudgetUsd !== undefined ? { dailyBudgetUsd: rec.dailyBudgetUsd } : {}),
    ...(rec.workspace ? { workspace: rec.workspace } : {}),
  };
  // the status stays only for a call that changes nothing about how the repository is reached
  if (rec.connection && !secret && JSON.stringify(bare(next)) === JSON.stringify(bare(rec))) next.connection = rec.connection;
  return { rec, next, auth, deploy, app, secret, credentialId };
}

/**
 * Every check `setRepoAuth` makes before it writes, without writing. The installation id is looked up by the caller
 * afterwards, so a missing one is not an error here. Throws the same RepoError as the write would.
 */
export function checkRepoAuth(userId: string, id: string, input: AuthChange, opts: { ownerOk?: (userId: string) => boolean; enterpriseHosts?: readonly string[] } = {}): void {
  if ([input.method, input.username, input.token, input.url, input.newKey].every((v) => v === undefined)) throw badAuth("give a method, a user name, a token, an address or a new key");
  withAuthLock(() => void authPlan(read(), userId, id, input, opts, false));
}

/**
 * Changes the method, user name, token or address of a record, or makes a new deploy key; what is not given keeps its value.
 * The old token or key is wiped first, then the record is written, then the new one is saved. A failure in between leaves a
 * record that names a missing token or key (never a secret without a record); giving the token again, or choosing the
 * method "ssh-deploy-key" or "github-app" again, repairs it. The method "github-app" needs `opts.installationId` (or keeps
 * the one of a record that has it).
 */
export function setRepoAuth(userId: string, id: string, input: AuthChange, opts: AuthOpts = {}): { repo: PublicRepo; oldKeysLeft: number; changed: boolean } {
  if ([input.method, input.username, input.token, input.url, input.newKey].every((v) => v === undefined)) throw badAuth("give a method, a user name, a token, an address or a new key");
  return withAuthLock(() => {
    opts.authorize?.(); // asked again under the lock: what was allowed before the lookup may be taken back since
    const file = read();
    const { rec, next, auth, deploy, app, secret, credentialId } = authPlan(file, userId, id, input, opts, true);
    readEnterpriseIds(); // a broken file stops the change before any token is wiped (#1860)
    // the record is on an Enterprise host when its host is a listed one now
    const ghe = auth.method === "local" ? undefined : githubRepoOf(next.url, opts.enterpriseHosts ?? []);
    const mark = ghe !== undefined && ghe.host !== GITHUB_HOST ? [rec.id] : [];
    let oldKeysLeft = 0;
    // a change to none or to the app also on a record that is so already: a retry cleans an old key left by the first try
    if (secret || auth.method === "none" || app) oldKeysLeft = wipeToken(rec);
    // a repeat for a deploy key that is fine already still cleans old Keychain keys left by an earlier try
    else if (deploy) oldKeysLeft = cleanKeys(userId);
    const differs = JSON.stringify(next) !== JSON.stringify(rec) || Boolean(secret);
    if (differs) save(file.repos.map((r) => (r === rec ? next : r)), mark);
    if (secret) {
      addCredentialLocked({ id: credentialId!, userId, type: secret.type, name: secretName(rec), secret: secret.value });
      // saving retries old keys too, so the count from the wipe may be out of date
      oldKeysLeft = credentialKeysLeft();
    }
    return { repo: strip(next), oldKeysLeft, changed: differs };
  });
}

/** Called with the record to remove, inside the lock and before anything is removed; it throws to stop the removal. */
export type BeforeRemove = (rec: RepoRecord) => void;

/** Removes the record picked by `pick` from the account's own records, wiping its token first. */
function removeWhere(userId: string, pick: (mine: RepoRecord[]) => RepoRecord | undefined, before?: BeforeRemove): { oldKeysLeft: number; removed?: PublicRepo; watchers?: string[] } {
  return withAuthLock(() => {
    const file = read();
    const rec = pick(file.repos.filter((r) => r.owner === userId));
    if (!rec) {
      // a retry of a removal that left an old key: finish the cleanup, and report it while it is not done
      const left = cleanKeys(userId);
      if (left) return { oldKeysLeft: left };
      throw new RepoError("not-found", "no such repository");
    }
    readEnterpriseIds(); // a broken file stops the removal before any token is wiped (#1860)
    before?.(rec);
    // the watchers go first; a failed later write puts them back
    const watchers = removeWatchersOfReposLocked([rec.id]);
    let oldKeysLeft: number;
    try {
      oldKeysLeft = wipeToken(rec);
      save(file.repos.filter((r) => r !== rec));
    } catch (e) {
      watchers.undo();
      throw e;
    }
    return { oldKeysLeft, removed: strip(rec), watchers: watchers.gone.map((w) => w.id) };
  });
}

/** Removes one of the account's repositories by its id, and its token. */
export const removeRepo = (userId: string, id: string, before?: BeforeRemove) => removeWhere(userId, (mine) => mine.find((r) => r.id === id), before);

/**
 * Removes a GitHub repository by its name (the old form of the call). The record written exactly like the name goes first;
 * otherwise the first one that is the same repository.
 */
export const removeGithubRepo = (userId: string, name: string, before?: BeforeRemove) =>
  removeWhere(
    userId,
    (mine) => {
      const key = githubKey(name);
      const same = mine.filter((r) => tryParseRepoUrl(r.url)?.github !== undefined && keyOfRecord(r) === key);
      return same.find((r) => pathOfRecord(r).toLowerCase() === name.toLowerCase()) ?? same[0];
    },
    before,
  );

/** The audit detail for removed watchers, cut to the audit limit. */
export const watchersRemovedDetail = (ids: string[]): string => {
  const text = `watchers removed: ${ids.join(", ")}`;
  return (text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 1)}…` : text).trimEnd();
};

/**
 * Removes the records of an account (their tokens go with the account's credentials) and the watchers of those records.
 * Only inside withAuthLock; writes nothing when there are none. A failed write of the records puts the watchers back.
 * `onWatchers` is called after the removal, once per repository that had watchers.
 */
export function removeReposLocked(userId: string, onWatchers?: (repoId: string, watcherIds: string[]) => void): number {
  if (!authLockHeld()) throw new Error("removeReposLocked must run inside withAuthLock");
  const file = read();
  const mine = file.repos.filter((r) => r.owner === userId);
  if (!mine.length) return 0;
  const watchers = removeWatchersOfReposLocked(mine.map((r) => r.id));
  try {
    save(file.repos.filter((r) => r.owner !== userId));
  } catch (e) {
    watchers.undo();
    throw e;
  }
  for (const r of mine) {
    const ids = watchers.gone.filter((w) => w.repoId === r.id).map((w) => w.id);
    if (ids.length) onWatchers?.(r.id, ids);
  }
  return mine.length;
}

// ---- connection status -----------------------------------------------------------------------------

/**
 * Saves the result of a connection test on the record `rec` was read from. "gone" when the record is removed, "changed" when
 * how it is reached changed meanwhile (owner, address, method, user name, token or key); nothing is written then.
 * A result that does not fit the schema throws and writes nothing.
 */
export function setRepoConnection(rec: RepoRecord, result: ConnectionResult, installationId?: string): "saved" | "gone" | "changed" {
  const connection = ConnectionSchema.parse(result);
  if (installationId !== undefined && !INSTALLATION_RE.test(installationId)) throw badAuth("the installation id is not valid");
  return withAuthLock(() => {
    const file = read();
    const now = file.repos.find((r) => r.id === rec.id);
    if (!now) return "gone";
    // a sign-in deleted during the test: a result for it must not be saved (the app has no stored sign-in)
    if (now.method !== "none" && now.method !== "github-app" && now.method !== "local") {
      const type = now.method === "ssh-deploy-key" ? "ssh-key" : "token";
      if (!listCredentials(now.owner).some((c) => c.id === now.credentialId && c.name === secretName(now) && c.type === type)) return "changed";
    }
    const { settings: _a, definitionOfReady: _c, dailyBudgetUsd: _e, ...was } = bare(rec);
    const { settings: _b, definitionOfReady: _d, dailyBudgetUsd: _f, ...is } = bare(now);
    if (JSON.stringify(was) !== JSON.stringify(is)) return "changed";
    // a new installation (the app was installed again) is kept with the status; it is never taken from a request
    const id = now.method === "github-app" && installationId ? { installationId } : {};
    save(file.repos.map((r) => (r === now ? { ...now, ...id, connection } : r)));
    return "saved";
  });
}

/** The connected local repository with this `local:…` name, or undefined. Throws like `read()`. */
export function findLocalRepo(name: string): RepoRecord | undefined {
  if (!isLocalRepoName(name)) return undefined;
  const rec = read().repos.find((r) => r.method === "local" && localRepoName(r) === name);
  return rec ? { ...rec } : undefined;
}

/**
 * Removes one of the user's credentials. When it is the sign-in of one of the user's repositories, that repository's
 * connection status goes first (it describes a sign-in that is gone).
 */
export const removeUserCredential = (userId: string, credentialId: string): Removed =>
  withAuthLock(() => {
    const file = read();
    if (file.repos.some((r) => r.owner === userId && r.credentialId === credentialId && r.connection)) {
      save(file.repos.map((r) => (r.owner === userId && r.credentialId === credentialId ? bare(r) : r)));
    }
    return removeCredentialsLocked(userId, credentialId);
  });

// ---- admin: settings and transfer ------------------------------------------------------------------

/** The signing key must be an SSH key the owner of the record has stored. Only inside withAuthLock. */
function checkSigningKey(rec: RepoRecord, settings: { signing_key?: string }): void {
  const key = settings.signing_key;
  if (key === undefined) return;
  if (!listCredentials(rec.owner).some((c) => c.id === key && c.type === "ssh-key")) {
    throw new RepoError("bad-settings", "signing_key must be one of the SSH keys the owner of the repository has stored");
  }
}

/** Sets (or, with {}, clears) the admin settings of any repository. Returns the record with its settings. */
export function setRepoSettings(id: string, input: unknown): { repo: RepoRecord; changed: string[] } {
  const settings = checkRepoSettings(input);
  return withAuthLock(() => {
    const file = read();
    const rec = file.repos.find((r) => r.id === id);
    if (!rec) throw new RepoError("not-found", "no such repository");
    if (settings.pushRemote && rec.method !== "local") throw new RepoError("bad-settings", "pushRemote is only for a local repository");
    // turning the push on is a publication: only allowRemotePush (the owner's Yes, publish) may do it; keeping it on is fine
    if (settings.pushRemote && rec.settings?.pushRemote !== true) throw new RepoError("needs-publish", "Nothing was published: the push to the remote is turned on by the owner of the project with Yes, publish, not here");
    checkSigningKey(rec, settings);
    const { settings: _old, ...rest } = rec;
    const next: RepoRecord = Object.keys(settings).length ? { ...rest, settings } : rest;
    if (JSON.stringify(next) !== JSON.stringify(rec)) save(file.repos.map((r) => (r === rec ? next : r)));
    return { repo: { ...next }, changed: changedKeys(rec.settings ?? {}, settings) };
  });
}

/**
 * Turns the plain push to the folder's remote on, with the proposed settings (when given, they replace the settings; they are
 * checked first). The only way to turn it on. Under the lock it checks that the record still exists, is local and belongs to
 * `owner`; if anything fails nothing changes.
 */
export function allowRemotePush(id: string, owner: string, input?: unknown): { repo: RepoRecord; changed: string[] } {
  const proposed = input === undefined ? undefined : checkRepoSettings(input);
  return withAuthLock(() => {
    const file = read();
    const rec = file.repos.find((r) => r.id === id);
    if (!rec || rec.owner !== owner || rec.method !== "local") throw new RepoError("not-found", "no such local project");
    const settings = { ...(proposed ?? rec.settings ?? {}), pushRemote: true as const };
    checkSigningKey(rec, settings);
    const { settings: _old, ...rest } = rec;
    const next: RepoRecord = { ...rest, settings };
    if (JSON.stringify(next) !== JSON.stringify(rec)) save(file.repos.map((r) => (r === rec ? next : r)));
    return { repo: { ...next }, changed: changedKeys(rec.settings ?? {}, settings) };
  });
}

/** Replaces (or, for the default list or { items: null }, clears) the Definition of Ready of any repository. */
export function setRepoReady(id: string, input: unknown): { repo: RepoRecord; changed: boolean } {
  return withAuthLock(() => {
    const file = read();
    const rec = file.repos.find((r) => r.id === id);
    if (!rec) throw new RepoError("not-found", "no such repository");
    const list = checkReadyList(input, readyListOf(rec.definitionOfReady));
    const changed = !isDeepStrictEqual(rec.definitionOfReady, list);
    const { definitionOfReady: _old, ...rest } = rec;
    const next: RepoRecord = list ? { ...rest, definitionOfReady: list } : rest;
    if (changed) save(file.repos.map((r) => (r === rec ? next : r)));
    return { repo: { ...next }, changed };
  });
}

/** Methods whose secret is a personal token: it is wiped when the repository changes owner. */
export const PERSONAL_METHODS: readonly RepoMethod[] = ["github-token", "https-token"];
/** Methods whose secret belongs to the repository (a deploy key, a GitHub App installation): it moves with the repository. */
export const REPO_BOUND_METHODS: readonly RepoMethod[] = ["ssh-deploy-key", "github-app"];

export interface TransferOptions {
  /** Finds the new owner by e-mail (default: users.json). */
  findOwner?: (email: string) => Pick<User, "id" | "status"> | undefined;
}

const EMAIL_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Moves a repository to the account with the given e-mail. A personal token is wiped and the record reads "none"; a
 * repository-bound secret is re-encrypted for the new owner. The secret goes first and the record second, so a failure in
 * between leaves the record with the old owner, and repeating the transfer finishes it. The workspace stays.
 */
export function transferRepo(id: string, emailInput: unknown, opts: TransferOptions = {}): { repo: RepoRecord; oldKeysLeft: number; moved: boolean } {
  if (typeof emailInput !== "string" || !emailInput.trim()) throw new RepoError("bad-owner", "give the e-mail of the new owner");
  let email = "";
  try {
    email = checkEmail(emailInput);
  } catch (e) {
    if (!(e instanceof UserError)) throw e;
  }
  if (!email || EMAIL_CONTROL.test(email)) throw new RepoError("bad-owner", "that is not a valid e-mail address");
  return withAuthLock(() => {
    const owner = (opts.findOwner ?? findUserByEmail)(email);
    if (!owner) throw new RepoError("no-owner", "no account has that e-mail");
    if (owner.status === "blocked") throw new RepoError("blocked", "that account is blocked");
    const file = read();
    const rec = file.repos.find((r) => r.id === id);
    if (!rec) throw new RepoError("not-found", "no such repository");
    // a repeat after a failed first try: the record is moved already, so only old keys are cleaned
    if (rec.owner === owner.id) return { repo: { ...rec }, oldKeysLeft: cleanKeys(owner.id), moved: false };
    if (file.repos.some((r) => r.owner === owner.id && keyOfRecord(r) === keyOfRecord(rec))) throw new RepoError("duplicate", "that account has that repository already");
    if (file.repos.filter((r) => r.owner === owner.id).length >= REPO_LIMIT) throw new RepoError("limit", `that account has ${REPO_LIMIT} repositories already`);
    // the signing key belongs to the old owner's SSH keys: it is not moved, and it is not dropped silently (that would turn
    // a required signature off). The admin clears it first, then picks a key of the new owner.
    if (rec.settings?.signing_key !== undefined) {
      throw new RepoError("bad-settings", "clear the signing key of this repository before the transfer; the new owner then chooses a key of their own");
    }
    let next: RepoRecord = { ...bare(rec), owner: owner.id };
    // the new owner must say Yes, publish for the push to the remote
    if (next.settings?.pushRemote) {
      const { pushRemote: _p, ...others } = next.settings;
      const { settings: _s, ...noSettings } = next;
      next = Object.keys(others).length ? { ...noSettings, settings: others } : noSettings;
    }
    let oldKeysLeft = 0;
    if (rec.method === "github-app" || rec.method === "local") {
      // a folder on this machine has no secret; the installation belongs to the repository and there is no stored secret: only the owner changes
    } else if (REPO_BOUND_METHODS.includes(rec.method)) {
      if (!rec.credentialId || moveCredentialLocked(rec.owner, owner.id, rec.credentialId, secretName(rec)) === "missing") {
        throw new RepoError("no-credential", "the sign-in of this repository is missing; set it again before the transfer");
      }
    } else if (rec.method !== "none") {
      oldKeysLeft = wipeToken(rec);
      const { credentialId: _c, username: _u, ...bare } = next;
      next = { ...bare, method: "none" };
    }
    save(file.repos.map((r) => (r === rec ? next : r)));
    return { repo: { ...next }, oldKeysLeft, moved: true };
  });
}

// ---- the daily spending cap of a project (#792) ----------------------------------------------------

const BUDGET_MAX = 1_000_000;

/** Checks the body of the budget route: only `dailyBudgetUsd`, a number above 0 (up to a million), or null. */
export function checkRepoBudget(body: unknown): number | null {
  const bad = () => new RepoError("bad-settings", "dailyBudgetUsd must be a number above 0, or null");
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw bad();
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "dailyBudgetUsd") throw bad();
  const v = (body as { dailyBudgetUsd: unknown }).dailyBudgetUsd;
  if (v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > BUDGET_MAX) throw bad();
  return v;
}

/** Sets (a number above 0) or clears (null) the daily cap of any repository. Saves only on a change. */
export function setRepoBudget(id: string, usd: number | null): { repo: RepoRecord; changed: boolean } {
  return withAuthLock(() => {
    const file = read();
    const rec = file.repos.find((r) => r.id === id);
    if (!rec) throw new RepoError("not-found", "no such repository");
    const { dailyBudgetUsd: _old, ...rest } = rec;
    const next: RepoRecord = usd === null ? rest : { ...rest, dailyBudgetUsd: usd };
    const changed = rec.dailyBudgetUsd !== (usd ?? undefined);
    if (changed) save(file.repos.map((r) => (r === rec ? next : r)));
    return { repo: { ...next }, changed };
  });
}

// ---- admin: workspace (#816) -----------------------------------------------------------------------

/**
 * Puts a repository in a workspace (`{ workspace: "<id>" }`) or back in the default one (`null` or "default": the field is
 * removed). `known` says whether an id is in the current list. Transfers and authentication changes keep the value.
 */
export function setRepoWorkspace(id: string, input: unknown, known: (ws: string) => boolean): { repo: RepoRecord; changed: boolean } {
  const give = () => new RepoError("bad-settings", "give the workspace: an id, or null for the default workspace");
  if (!input || typeof input !== "object" || Array.isArray(input) || !("workspace" in input)) throw give();
  const given = (input as { workspace: unknown }).workspace;
  if (given !== null && typeof given !== "string") throw give();
  let ws: string | undefined;
  if (given !== null && given !== DEFAULT_WORKSPACE) {
    if (!validWorkspaceId(given)) throw new RepoError("bad-settings", "that is not a workspace id");
    if (!known(given)) throw new RepoError("bad-settings", `there is no workspace "${given}"`);
    ws = given;
  }
  return withAuthLock(() => {
    const file = read();
    const rec = file.repos.find((r) => r.id === id);
    if (!rec) throw new RepoError("not-found", "no such repository");
    const { workspace: _old, ...rest } = rec;
    const next: RepoRecord = ws ? { ...rest, workspace: ws } : rest;
    const changed = rec.workspace !== ws;
    if (changed) save(file.repos.map((r) => (r === rec ? next : r)));
    return { repo: { ...next }, changed };
  });
}

/** The record of a project: a local one by its id, a GitHub one by the run owner's record of the repository. */
export function projectRecord(p: ProjectRef, owner?: string): RepoRecord | undefined {
  if (p.githubRepo) return owner ? findOwnedRepo(owner, p.githubRepo) : undefined;
  return p.repoId ? getRepo(p.repoId) : undefined;
}

/**
 * The daily cap in USD of a project: its own, else the Simple default when the record owner uses the Simple view.
 * Never throws: any error (a broken file, a bad name) means no cap, as for the account limits.
 */
export function projectDailyBudget(p: ProjectRef, owner: string | undefined, simpleDefault: number | undefined): number | undefined {
  try {
    const rec = projectRecord(p, owner);
    if (!rec) return undefined;
    if (rec.dailyBudgetUsd !== undefined) return rec.dailyBudgetUsd;
    if (simpleDefault === undefined || !(simpleDefault > 0)) return undefined;
    const u = getUser(rec.owner);
    return u && viewOf(u) === "simple" ? simpleDefault : undefined;
  } catch {
    return undefined;
  }
}

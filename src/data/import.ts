/**
 * Brings a bundle into this install (#1042). The bundle is untrusted input: it is checked against its manifest, every
 * path against the catalogue, and nothing is written outside the new folder. The files are written into a folder next to
 * the data folder; only when all of them checked out does that folder take its place. `dryRun` does the same work and
 * writes nothing. Watchers, schedules and the queue of the new install wait for the owner (import-pause.ts).
 */
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, createReadStream, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmdirSync, rmSync, utimesSync, writeSync, existsSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseConfigTextStrict, syncFolder } from "../config.js";
import { secretBackend } from "../credentials/keychain.js";
import { allRunsDirs } from "../engine/state.js";
import { acquireLock, lockPath, releaseLock, isVerbatimFile, removeTree, runningRuns } from "../home-migrate.js";
import { CATALOGUE, matchItem, type CatalogueItem } from "./catalogue.js";
import { CryptError, decryptStream, MAGIC } from "./crypt.js";
import { serverOfHome } from "./export-hold-client.js";
import { rewriteJsonPaths } from "./home-move.js";
import { writeImportPause } from "./import-pause.js";
import { ensureInstall, isInstallId } from "./install.js";
import { mapPath, plainPath, type PathContext } from "./import-paths.js";
import { HOLD_FILES, SIGNING_FILES, settleCopiedHold, settleCopiedSigning } from "./import-sonar-hold.js";
import { clearSwitchJournal, importSwitchPending, readSwitchJournal, settleImportSwitch, writeSwitchJournal, switchJournalPath } from "./import-switch.js";
import { PathReport, rewriteConfigText, rewriteQueue, rewriteRepos, rewriteRepoWatchers, rewriteRun, rewriteWatchersDowngrade, runJsonFolder, type PathChange, type Unmapped } from "./import-rewrite.js";
import { checkBundle, DATA_PREFIX, MANIFEST_NAME, parseManifest, printable, type Manifest } from "./manifest.js";
import { MigrateError, NewerDataError, upgradeFile } from "./migrators.js";
import { listFromData } from "./redo-gather.js";
import { parseRedo, writeRedoList, type RedoEntry } from "./redo-list.js";
import { groupOf, REDO } from "./selection.js";
import { KEEP_BYTES, readTar, TarError } from "./tar.js";

export class ImportError extends Error {
  constructor(message: string, readonly problems: string[] = []) {
    super(message);
  }
}

export interface ImportOptions {
  bundle: string;
  /** The data folder the bundle goes to. */
  home: string;
  userHome?: string;
  maps?: [string, string][];
  passphrase?: string;
  dryRun?: boolean;
  /** The data folder holds data: keep it under another name and put the import in its place. */
  replace?: boolean;
  /** The version of the installed Foundry. */
  version?: string;
  now?: number;
  signal?: AbortSignal;
  /** For tests: runs when every file is written, before the new folder takes its place. */
  beforeSwitch?: (staging: string) => void | Promise<void>;
}

export interface ImportPlan {
  written: boolean;
  bundle: { host: string; version: string; createdAt: string; encrypted: boolean; dataFolder: string };
  /** `keptAs`: where the data that was there goes (or went). */
  target: { folder: string; state: "missing" | "empty" | "data"; keptAs?: string };
  added: { files: number; bytes: number; items: { what: string; files: number; bytes: number }[] };
  upgraded: { item: string; from: number; to: number; files: number }[];
  paths: PathChange[];
  unmapped: Unmapped[];
  leftOut: { path: string; why: string }[];
  todo: string[];
  /** The redo list of the bundle (#1043); absent for a bundle made before it. */
  redo?: RedoEntry[];
}

/** The most bytes of one file that is read into memory to be upgraded or rewritten. */
const REWRITE_BYTES = 64 * 1024 * 1024;
const MAX_PROBLEMS = 20;
const NOT_OF_THIS_FOUNDRY = "this bundle was made by a newer Foundry than the one installed; update this Foundry first";

const shown = (s: string) => printable(s).slice(0, 300);

function parseVersion(v: string): { nums: number[]; pre: string } | undefined {
  const m = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]{1,100}))?(?:\+[0-9A-Za-z.-]{1,100})?$/.exec(v);
  return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? "" } : undefined;
}

/** Below 0 when `a` is older than `b`; undefined when one of them is not a version. */
export function compareVersions(a: string, b: string): number | undefined {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return undefined;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i]! - y.nums[i]!;
  if (x.pre === y.pre) return 0;
  if (!x.pre || !y.pre) return x.pre ? -1 : 1;
  return x.pre.localeCompare(y.pre, "en", { numeric: true });
}

export function isEncrypted(file: string): boolean {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(MAGIC.length);
    return readSync(fd, head, 0, head.length, 0) === head.length && head.toString("latin1") === MAGIC;
  } finally {
    closeSync(fd);
  }
}

/** The members of the bundle, decrypted up to the authenticated end when there is a passphrase. */
async function* membersOf(file: string, passphrase: string | undefined, o: Parameters<typeof readTar>[1]) {
  const stream = createReadStream(file);
  const plain = passphrase === undefined ? undefined : decryptStream(stream, passphrase);
  try {
    yield* readTar(plain ?? stream, o);
    if (plain) for await (const _ of plain);
  } finally {
    await plain?.return(undefined).catch(() => {});
    stream.destroy();
  }
}

const readProblem = (e: unknown) =>
  e instanceof ImportError ? e : new ImportError(e instanceof CryptError || e instanceof TarError ? e.message : `the bundle cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"})`);

/**
 * The version check, before anything else of the manifest is believed: a newer Foundry may write a manifest this one
 * cannot even parse.
 */
async function checkVersion(file: string, passphrase: string | undefined, installed: string): Promise<void> {
  let raw: unknown;
  const members = membersOf(file, passphrase, { keep: (x) => x.path === MANIFEST_NAME, keepBytes: KEEP_BYTES });
  try {
    // only the first member is read; return() closes the bundle again
    try {
      const first = await members.next();
      if (!first.done) {
        if (first.value.path !== MANIFEST_NAME) throw new ImportError("this is not a bundle: manifest.json is not first");
        raw = JSON.parse(first.value.content!.toString("utf8"));
      }
    } finally {
      await members.return(undefined);
    }
  } catch (e) {
    if (e instanceof SyntaxError) throw new ImportError("manifest.json is not valid JSON");
    throw readProblem(e);
  }
  const m = raw as { format?: unknown; foundry?: { version?: unknown } } | null | undefined;
  if (!m || typeof m !== "object") throw new ImportError("this is not a bundle: there is no manifest");
  if (typeof m.format === "number" && m.format > 1) throw new ImportError(NOT_OF_THIS_FOUNDRY);
  const version = m.foundry?.version;
  const order = typeof version === "string" ? compareVersions(version, installed) : undefined;
  if (order === undefined) throw new ImportError("the bundle does not say which Foundry made it, so it cannot be checked");
  if (order > 0) throw new ImportError(`${NOT_OF_THIS_FOUNDRY} (bundle ${shown(version as string)}, installed ${installed})`);
}

/** Every path of the manifest stays inside the new folder, also on a file system that ignores case. */
export function checkPaths(paths: readonly string[]): void {
  const spelled = new Map<string, string>();
  const folders = new Set<string>();
  const fold = (s: string) => s.normalize("NFC").toLowerCase();
  const bad = (why: string, path: string) => new ImportError(`the bundle has ${why}: ${shown(path)}`);
  for (const path of paths) {
    const segments = path.split("/");
    if (/[\u0000-\u001f\u007f]/.test(path) || segments.some((s) => s === "" || s === "." || s === "..")) throw bad("an unsafe path", path);
    for (let n = 1; n <= segments.length; n++) {
      const part = segments.slice(0, n).join("/");
      const known = spelled.get(fold(part));
      if (known !== undefined && (known !== part || n === segments.length || !folders.has(known))) throw bad("two paths for one file", path);
      spelled.set(fold(part), part);
      if (n < segments.length) folders.add(part);
    }
  }
}

function targetState(home: string): ImportPlan["target"]["state"] {
  let st;
  try {
    st = lstatSync(home);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw new ImportError(`the data folder cannot be read (${(e as NodeJS.ErrnoException).code})`);
  }
  if (st.isSymbolicLink()) throw new ImportError("the data folder is a link: set SCF_HOME to the real folder");
  if (!st.isDirectory()) throw new ImportError("the data folder is not a folder");
  return readdirSync(home).every((n) => n === ".DS_Store") ? "empty" : "data";
}

function checkIdle(home: string): void {
  if (serverOfHome(home)) throw new ImportError("a Foundry server runs on this data folder: stop it first");
  if (allRunsDirs(join(home, "runs")).some((d) => runningRuns(d).length)) throw new ImportError("runs of this data folder are still running");
}

/** The bundle's folders of the old computer; those that are not usable paths are not used. */
function sourceFolders(source: Manifest["source"]): PathContext["source"] {
  const dataFolder = plainPath(source.dataFolder) ? source.dataFolder : "";
  // a bundle from before #1042 does not name the home folder; the default data folders say it
  const home = source.home ?? (/\/\.(spaghetti-code-foundry|claude-factory)$/.test(dataFolder) ? dirname(dataFolder) : undefined);
  return { dataFolder, ...(plainPath(home) ? { home } : {}), ...(plainPath(source.runsDir) ? { runsDir: source.runsDir } : {}) };
}

const REBUILT = /^(hooks|tested-v2)\//;
/** Why a file of the bundle is not taken; undefined when it is. */
function refusal(path: string, item: CatalogueItem | undefined, encrypted: boolean): string | undefined {
  if (!item) return "this Foundry does not know the file";
  if (groupOf(item) === "never") return "it belongs to the old computer";
  if (item.sensitivity === "secret" && !encrypted) return "a secret in a bundle that is not encrypted";
  if (REBUILT.test(path)) return "the Foundry writes it again when it needs it";
  return undefined;
}

/** True when the file is read as a whole, to be upgraded or rewritten. */
function rewritten(path: string, item: CatalogueItem): boolean {
  if (path === "config.yaml" || runJsonFolder(path)) return true;
  // other files below a folder (evidence, policies, releases) are checked by their digests: they stay as they are
  if (!path.includes("/") && path.endsWith(".json")) return true;
  return !!item.schema.field && item.schema.version > 1;
}

interface Pending {
  path: string;
  bytes: Buffer;
  mode: number;
  mtime: number;
}

function writeFile(root: string, path: string, bytes: Buffer | undefined, mode: number): number {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
  const fd = openSync(full, "wx", mode & 0o100 ? 0o700 : 0o600);
  if (bytes) writeSync(fd, bytes);
  return fd;
}

const stampOf = (now: number) => new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export async function importBundle(o: ImportOptions): Promise<ImportPlan> {
  const home = resolve(o.home);
  const now = o.now ?? Date.now();
  const installed = o.version ?? (await import("../server/health.js")).packageVersion() ?? "";

  let encrypted: boolean;
  try {
    encrypted = isEncrypted(o.bundle);
  } catch (e) {
    throw new ImportError(`the bundle cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
  if (encrypted && o.passphrase === undefined) throw new ImportError("the bundle is encrypted: its passphrase is needed");
  const passphrase = encrypted ? o.passphrase : undefined;

  // an import that stopped while it switched folders is put right first (#1674); a dry run only refuses
  if (o.dryRun) {
    const pending = importSwitchPending([home]);
    if (pending) throw new ImportError(pending);
  } else {
    const s = settleImportSwitch(home);
    if (s.outcome === "stuck" || s.outcome === "busy") throw new ImportError(s.message ?? "an earlier import stopped halfway");
  }
  const state = targetState(home);
  if (!o.dryRun) {
    if (state === "data" && !o.replace) throw new ImportError("the data folder is not empty: use --replace to keep it under another name and put the import in its place");
    checkIdle(home);
  }

  await checkVersion(o.bundle, passphrase, installed);
  const check = await checkBundle(o.bundle, { passphrase, signal: o.signal });
  if (!check.ok) throw new ImportError("the bundle does not match its manifest", check.problems);

  const staging = `${home}.importing-${process.pid}`;
  let made = false;
  try {
    let manifest: Manifest | undefined;
    const report = new PathReport();
    const leftOut: ImportPlan["leftOut"] = [];
    const upgraded = new Map<string, ImportPlan["upgraded"][number]>();
    const added = new Map<string, ImportPlan["added"]["items"][number]>();
    const taken = new Set<string>();
    const runIds = new Set<string>();
    const droppedRepos = new Set<string>();
    const deferred: Pending[] = [];
    const holdFiles = new Map<string, Pending>();
    const signingFiles = new Map<string, Pending>();
    let files = 0;
    let bytes = 0;
    let records = new Map<string, Manifest["files"][number]>();
    let schemas = new Map<string, number>();
    let ctx: PathContext | undefined;
    let open: { fd: number; path: string } | undefined;

    if (!o.dryRun) {
      mkdirSync(dirname(staging), { recursive: true });
      removeTree(staging);
      mkdirSync(staging, { mode: 0o700 });
      made = true;
    }

    const emit = (f: Pending) => {
      if (o.dryRun) return;
      closeSync(writeFile(staging, f.path, f.bytes, f.mode));
      utimesSync(join(staging, f.path), f.mtime, f.mtime);
    };

    const decide = (member: string) => {
      const path = member.slice(DATA_PREFIX.length);
      const item = matchItem(path, "file");
      const why = refusal(path, item, encrypted);
      return { path, item, why };
    };

    const members = membersOf(o.bundle, passphrase, {
      keepBytes: KEEP_BYTES,
      keep: (m) => {
        if (m.path === MANIFEST_NAME) return true;
        const d = decide(m.path);
        return !d.why && rewritten(d.path, d.item!) && m.size <= REWRITE_BYTES;
      },
      sink: (m) => {
        if (o.dryRun || m.path === MANIFEST_NAME) return undefined;
        const d = decide(m.path);
        if (d.why || !records.has(d.path) || (rewritten(d.path, d.item!) && m.size <= REWRITE_BYTES)) return undefined;
        open = { fd: writeFile(staging, d.path, undefined, 0o600), path: d.path };
        const { fd } = open;
        return (chunk) => void writeSync(fd, chunk);
      },
    });

    for await (const m of members) {
      if (o.signal?.aborted) throw new ImportError("cancelled");
      if (m.path === MANIFEST_NAME) {
        // checkBundle read it before: the bundle must not have changed since
        if (m.sha256 !== check.manifestSha256) throw new ImportError("the bundle changed while it was imported");
        manifest = parseManifest(JSON.parse(m.content!.toString("utf8")));
        checkPaths(manifest.files.map((f) => f.path));
        records = new Map(manifest.files.map((f) => [f.path, f]));
        const known = new Set(CATALOGUE.map((i) => i.id));
        for (const row of manifest.items as unknown[]) {
          const i = row as { id?: unknown; schema?: unknown };
          if (typeof i?.id !== "string" || !Number.isSafeInteger(i.schema)) throw new ImportError("manifest.json is not valid: an item record is not valid");
          const item = CATALOGUE.find((c) => c.id === i.id);
          if ((item && (i.schema as number) > item.schema.version) || (!known.has(i.id) && compareVersions(manifest.foundry.version!, installed) === 0)) {
            throw new ImportError(`${NOT_OF_THIS_FOUNDRY} (${shown(i.id)})`);
          }
          schemas.set(i.id, i.schema as number);
        }
        ctx = { source: sourceFolders(manifest.source), target: { dataFolder: home, home: o.userHome ?? homedir(), runsDir: join(home, "runs") }, maps: o.maps ?? [], exists: existsSync };
        continue;
      }
      const record = records.get(m.path.slice(DATA_PREFIX.length));
      if (!manifest || !ctx || !record || record.size !== m.size || record.sha256 !== m.sha256) throw new ImportError("the bundle changed while it was imported");
      const { path, item, why } = decide(m.path);
      if (why) {
        leftOut.push({ path: shown(path), why });
        continue;
      }
      const it = item!;
      files++;
      bytes += m.size;
      taken.add(path);
      const row = added.get(it.what) ?? { what: it.what, files: 0, bytes: 0 };
      row.files++;
      row.bytes += m.size;
      added.set(it.what, row);
      const run = /^(?:workspaces\/[^/]+\/)?runs\/([^/]+)\/run\.json$/.exec(path)?.[1];
      if (run) runIds.add(run);

      if (!m.content) {
        if (rewritten(path, it) && (m.size > REWRITE_BYTES)) throw new ImportError(`${shown(path)} is too large to be imported`);
        if (open) {
          closeSync(open.fd);
          if (m.mode & 0o100) chmodSync(join(staging, open.path), 0o700);
          utimesSync(join(staging, open.path), m.mtime, m.mtime);
          open = undefined;
        }
        continue;
      }

      let content = m.content;
      try {
        const up = upgradeFile(it, path, content, schemas.get(it.id) ?? 1, { mtime: new Date(m.mtime * 1000).toISOString() });
        if (up.from !== undefined) {
          const key = `${it.id} ${up.from}`;
          const u = upgraded.get(key) ?? { item: it.id, from: up.from, to: it.schema.version, files: 0 };
          u.files++;
          upgraded.set(key, u);
        }
        content = up.bytes;
      } catch (e) {
        if (!(e instanceof MigrateError)) throw e;
        // a broken record of the release hold is kept aside below (#1663)
        if ((path !== "sonar-hold.pending.json" && path !== "repo-signing.pending.json") || e instanceof NewerDataError) throw new ImportError(`${shown(path)}: ${e.message}`);
      }

      const folder = runJsonFolder(path);
      if (path === "config.yaml") content = Buffer.from(rewriteConfigText(ctx, report, content.toString("utf8")));
      else if (path === "repos.json") {
        const r = rewriteRepos(ctx, report, content);
        content = r.bytes;
        for (const id of r.dropped) droppedRepos.add(id);
      } else if (folder) {
        const r = rewriteRun(ctx, report, content, join(home, folder));
        content = r.bytes;
        if (r.lostRepo && run) runIds.delete(run);
      }
      const out = { path, bytes: content, mode: m.mode, mtime: m.mtime };
      // these depend on what the other files turn out to hold
      if (path === "queue.json" || path === "repo-watchers.json" || path === "repo-watchers-downgrade.json") deferred.push(out);
      else if (HOLD_FILES.has(path)) holdFiles.set(path, out);
      else if (SIGNING_FILES.has(path)) signingFiles.set(path, out);
      else {
        const data = ctx.source.dataFolder;
        if (!folder && path.endsWith(".json") && !path.includes("/") && !isVerbatimFile(path) && data && data !== home) {
          const text = out.bytes.toString("utf8");
          const next = rewriteJsonPaths(text, data, home);
          if (next !== text) out.bytes = Buffer.from(next);
        }
        if (path === "config.yaml") checkConfig(out.bytes);
        emit(out);
      }
    }
    if (!manifest || !ctx) throw new ImportError("this is not a bundle: there is no manifest");

    for (const f of deferred) {
      if (f.path === "repo-watchers.json") f.bytes = rewriteRepoWatchers(f.bytes, droppedRepos);
      else if (f.path === "repo-watchers-downgrade.json") f.bytes = rewriteWatchersDowngrade(f.bytes, droppedRepos);
      else {
        f.bytes = rewriteQueue(ctx, report, f.bytes, (id) => runIds.has(id));
        if (ctx.source.dataFolder && ctx.source.dataFolder !== home) f.bytes = Buffer.from(rewriteJsonPaths(f.bytes.toString("utf8"), ctx.source.dataFolder, home));
      }
      emit(f);
    }
    // the manifest's digest is that of `repos.json` before its paths were rewritten
    // the signing record may cover the hold file too: it settles first and hands the hold file on
    const signed = settleCopiedSigning(signingFiles, holdFiles.get("sonar-hold.json"), records.get("repos.json")?.sha256, { id: randomUUID(), now });
    if (signed.hold === "none") holdFiles.delete("sonar-hold.json");
    else if (signed.hold) holdFiles.set("sonar-hold.json", signed.hold);
    if (signed.check) report.check.push(signed.check);
    signed.files.forEach((f) => emit(f));
    const held = settleCopiedHold(holdFiles, records.get("repos.json")?.sha256, { id: randomUUID(), now });
    if (held.check) report.check.push(held.check);
    held.files.forEach((f) => emit(f));
    if (ctx.source.dataFolder && ctx.source.dataFolder !== home) report.change("the data folder", ctx.source.dataFolder, home);
    if (ctx.source.runsDir && mapPath(ctx, ctx.source.runsDir) !== ctx.source.runsDir) report.change("the runs folder", ctx.source.runsDir, join(home, "runs"));

    const keptAs = state === "data" ? `${home}.before-import-${stampOf(now)}` : undefined;
    const todo = todoOf(manifest, taken, report, keptAs);
    const redo = parseRedo(manifest.redo);
    const plan: ImportPlan = {
      written: !o.dryRun,
      bundle: { host: shown(String(manifest.source.host)), version: shown(manifest.foundry.version!), createdAt: shown(String(manifest.createdAt)), encrypted, dataFolder: shown(String(manifest.source.dataFolder)) },
      target: { folder: home, state, ...(keptAs ? { keptAs } : {}) },
      added: { files, bytes, items: [...added.values()].sort((a, b) => (a.what < b.what ? -1 : 1)) },
      upgraded: [...upgraded.values()],
      paths: report.changed.map((p) => ({ ...p, from: shown(p.from), to: shown(p.to) })),
      unmapped: report.unmapped.map((u) => ({ ...u, path: shown(u.path) })),
      leftOut,
      todo,
      ...(redo ? { redo } : {}),
    };
    if (o.dryRun) return plan;

    writeRedoList(staging, redo ?? listFromData(staging));
    // a new id of its own, and the one it takes over from (#1044)
    if (isInstallId(manifest.source.install)) ensureInstall(staging, { id: manifest.source.install, name: plan.bundle.host });

    writeImportPause(staging, { at: new Date(now).toISOString(), host: plan.bundle.host, version: plan.bundle.version, todo });
    await o.beforeSwitch?.(staging);
    switchTo(staging, home, state, keptAs);
    return plan;
  } catch (e) {
    // a journal that is left means the rollback failed: the staging folder is kept for the recovery
    if (made && readSwitchJournal(home) === undefined) removeTree(staging);
    if (e instanceof ImportError) throw e;
    if (e instanceof CryptError || e instanceof TarError) throw new ImportError(e.message);
    // an error text of a parser can quote the file: only its code is passed on
    throw new ImportError(`the import failed (${(e as NodeJS.ErrnoException).code ?? (e as Error).name})`);
  }
}

/** The settings must be ones this Foundry can start with. Only key names are named. */
function checkConfig(bytes: Buffer): void {
  try {
    parseConfigTextStrict(bytes.toString("utf8"), "config.yaml");
  } catch (e) {
    const keys = [...String((e as Error).message).matchAll(/^ {2}- ([\w.-]{1,100}):/gm)].map((m) => m[1]!);
    throw new ImportError("config.yaml of the bundle is not valid for this Foundry", keys.slice(0, MAX_PROBLEMS));
  }
}

/** The file calls of switchTo, replaced in tests to stop it between two steps. */
export interface SwitchHooks {
  rename?: (from: string, to: string) => void;
  sync?: (dir: string) => void;
}

/** Puts the new folder in the place of the data folder. On a failure the data folder is as it was. */
export function switchTo(staging: string, home: string, was: ImportPlan["target"]["state"], keptAs: string | undefined, o?: SwitchHooks): void {
  const rename = o?.rename ?? renameSync;
  const sync = o?.sync ?? syncFolder;
  const parent = dirname(home);
  const lock = lockPath(home);
  if (!acquireLock(lock, 5000)) throw new ImportError("another scf process is at work: try again");
  try {
    if (targetState(home) !== was) throw new ImportError("the data folder changed during the import: nothing was switched");
    checkIdle(home);
    // the journal is on disk before the data folder is touched; if it cannot be written nothing has changed (#1674)
    const st = lstatSync(staging);
    try {
      writeSwitchJournal(home, { version: 1, staging, stagingDev: st.dev, stagingIno: st.ino, was, ...(keptAs ? { keptAs } : {}), pid: process.pid, at: new Date().toISOString() }, { sync });
    } catch (e) {
      rmSync(switchJournalPath(home), { force: true });
      throw e;
    }
    try {
      if (was === "empty") {
        rmSync(join(home, ".DS_Store"), { force: true });
        rmdirSync(home);
      }
      if (keptAs) {
        rename(home, keptAs);
        sync(parent);
      }
      rename(staging, home);
    } catch (e) {
      // the rollback is for a home that is missing; when it fails the journal stays and the recovery does it
      try {
        if (!existsSync(home)) {
          if (keptAs && existsSync(keptAs)) rename(keptAs, home);
          else if (was === "empty") mkdirSync(home, { mode: 0o700 });
        }
        sync(parent);
        clearSwitchJournal(home, { sync });
      } catch {
        // the journal stays; the original error is the one reported
      }
      throw e;
    }
    try {
      sync(parent);
      clearSwitchJournal(home, { sync });
    } catch {
      // the swap is done; a journal that is left is settled as finished at the next start
    }
  } finally {
    releaseLock(lock);
  }
}

function todoOf(m: Manifest, taken: ReadonlySet<string>, report: PathReport, keptAs: string | undefined): string[] {
  const todo = [
    "Stop the Foundry on the old computer, so that two installs never work on the same repositories. After you confirm here, retire it: `scf admin retire` on the old computer.",
    "Start the server and confirm the import (Your turn, or `scf admin import-confirm`). Until then watchers, schedules and queued runs wait.",
    ...REDO.map((r) => `${r}.`),
    "Check what this computer still needs: `scf doctor --new-machine`. The watchers do not start while a required item is missing.",
  ];
  for (const l of m.leftOut as unknown as { id?: unknown; path?: unknown; reason?: unknown }[]) {
    if (l?.reason !== "secret-not-encrypted") continue;
    const what = CATALOGUE.find((i) => i.id === l.id)?.what;
    todo.push(`Set up again, it was not in the bundle: ${what ?? "a secret"} (${shown(String(l.path))}).`);
  }
  if (!taken.has("users.json")) todo.push("Create an administrator account: scf user create --admin.");
  if (taken.has("credentials.json")) {
    todo.push(
      secretBackend() === "file"
        ? "Give this computer the same credential key as the old one (SCF_CREDENTIAL_KEY_FILE, a systemd credential or a Docker secret), or add the stored credentials again."
        : "Add the stored credentials again: their key stayed in the Keychain of the old computer.",
    );
  }
  if ([...taken].some((p) => /(^|\/)runs(-archive)?\/[^/]+\/workspace\//.test(p))) todo.push("Run workspaces came along: link them to their repository with `git worktree repair` before you resume such a run.");
  if (report.unmapped.length) todo.push("Some paths could not be mapped: add those again, or import again with --map old=new.");
  for (const line of report.check) todo.push(`Check by hand: ${line}.`);
  const running = m.snapshot?.running ?? [];
  if (running.length) {
    const more = running.length > 10 ? ` and ${running.length - 10} more` : "";
    todo.push(`These runs were still going on when the backup was made; they are marked as interrupted: ${running.slice(0, 10).map(shown).join(", ")}${more}.`);
  }
  if (keptAs) todo.push(`The data that was here is kept as ${keptAs}: delete it when everything works.`);
  return todo;
}

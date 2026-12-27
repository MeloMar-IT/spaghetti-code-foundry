/**
 * New paths inside the files of a bundle (#1042): the settings, the connected local repositories and their watchers, the
 * queue and the run records. What cannot be mapped is taken out and listed. Messages and lists hold paths and key names,
 * never other content of a file.
 */
import { dirname, isAbsolute, join, sep } from "node:path";
import { isMap, isSeq, parseDocument } from "yaml";
import { mapPath, type PathContext } from "./import-paths.js";

export interface PathChange {
  where: string;
  from: string;
  to: string;
  count: number;
}

export interface Unmapped {
  where: string;
  path: string;
  /** What happens, in plain words. */
  effect: string;
}

export class PathReport {
  private readonly changes = new Map<string, PathChange>();
  readonly unmapped: Unmapped[] = [];
  /** Things the owner looks at by hand. */
  readonly check: string[] = [];

  change(where: string, from: string, to: string): void {
    if (from === to) return;
    const key = JSON.stringify([where, from, to]);
    const row = this.changes.get(key) ?? { where, from, to, count: 0 };
    row.count++;
    this.changes.set(key, row);
  }

  lost(where: string, path: string, effect: string): void {
    this.unmapped.push({ where, path, effect });
  }

  get changed(): PathChange[] {
    return [...this.changes.values()];
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const json = (v: unknown) => Buffer.from(`${JSON.stringify(v, null, 2)}\n`);
const parsed = (bytes: Buffer): unknown => {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
};

/** Maps one value and notes it; undefined when it cannot be mapped (noted too). */
function take(c: PathContext, report: PathReport, where: string, value: string, effect: string): string | undefined {
  const to = mapPath(c, value);
  if (to === undefined) report.lost(where, value, effect);
  else report.change(where, value, to);
  return to;
}

type Key = (string | number)[];

/** config.yaml with its paths mapped. A file that is not a settings mapping stays as it is. */
export function rewriteConfigText(c: PathContext, report: PathReport, text: string): string {
  const doc = parseDocument(text);
  if (doc.errors.length || !isMap(doc.contents)) return text;
  let changed = false;

  /** `drop`: what is removed when the value cannot be mapped. */
  const one = (key: Key, drop: Key, effect: string) => {
    const value = doc.getIn(key);
    if (typeof value !== "string") return;
    const to = take(c, report, `config.yaml ${key.join(".")}`, value, effect);
    if (to === undefined) doc.deleteIn(drop);
    else if (to !== value) doc.setIn(key, to);
    if (to !== value) changed = true;
  };
  /** Every element of a list, last first, so that removing one keeps the others in place. */
  const each = (list: Key, fn: (at: number) => void) => {
    const node = doc.getIn(list);
    if (isSeq(node)) for (let at = node.items.length - 1; at >= 0; at--) fn(at);
  };

  one(["github_app", "private_key_path"], ["github_app"], "the GitHub App is left out of the settings");
  one(["delivery", "signing_key_path"], ["delivery", "signing_key_path"], "left out of the settings");
  one(["simple", "projects_folder"], ["simple", "projects_folder"], "left out of the settings (the default folder is used)");
  one(["skills", "update_check", "folder"], ["skills", "update_check", "folder"], "left out of the settings (no skill update checks)");
  one(["skills", "releases", "auto_key", "file"], ["skills", "releases", "auto_key"], "the automatic approval key is left out of the settings");
  each(["skills", "roots"], (at) => one(["skills", "roots", at], ["skills", "roots", at], "left out of the settings"));
  each(["skills", "releases", "approved"], (at) => one(["skills", "releases", "approved", at, "artifact"], ["skills", "releases", "approved", at, "artifact"], "left out of the settings"));
  each(["sandbox", "user_read"], (at) => one(["sandbox", "user_read", at], ["sandbox", "user_read", at], "left out of the settings"));
  each(["services"], (at) => one(["services", at, "command"], ["services", at], "the service is left out of the settings"));
  each(["plugins"], (at) => {
    const module = doc.getIn(["plugins", at, "module"]);
    // a package name is not a path
    if (typeof module === "string" && isAbsolute(module)) one(["plugins", at, "module"], ["plugins", at], "the plugin is left out of the settings");
  });

  // commands and their arguments are not rewritten: a path in free text would be a guess
  const old = [c.source.home, c.source.dataFolder].filter((p): p is string => !!p && p !== c.target.home && p !== c.target.dataFolder);
  const names = (v: unknown) => old.some((p) => JSON.stringify(v ?? "").includes(JSON.stringify(p).slice(1, -1)));
  const plain = doc.toJS() as { notify?: { command?: unknown }; services?: { args?: unknown; env?: unknown }[] };
  if (names(plain.notify?.command)) report.check.push("config.yaml notify.command names a folder of the old computer");
  if (plain.services?.some((s) => names(s?.args) || names(s?.env))) report.check.push("config.yaml services: args or env name a folder of the old computer");

  return changed ? doc.toString() : text;
}

/** repos.json: the folders of local projects. Returns the ids of the records that are left out. */
export function rewriteRepos(c: PathContext, report: PathReport, bytes: Buffer): { bytes: Buffer; dropped: Set<string> } {
  const dropped = new Set<string>();
  const doc = parsed(bytes);
  if (!isObject(doc) || !Array.isArray(doc.repos)) return { bytes, dropped };
  let changed = false;
  const repos = doc.repos.flatMap((r: unknown) => {
    if (!isObject(r) || r.method !== "local" || typeof r.url !== "string") return [r];
    const to = take(c, report, "local repository", r.url, "the repository and its watchers are left out");
    if (to !== r.url) changed = true;
    if (to !== undefined) return [{ ...r, url: to }];
    if (typeof r.id === "string") dropped.add(r.id);
    return [];
  });
  return { bytes: changed ? json({ ...doc, repos }) : bytes, dropped };
}

export function rewriteRepoWatchers(bytes: Buffer, dropped: ReadonlySet<string>): Buffer {
  const doc = parsed(bytes);
  if (!dropped.size || !isObject(doc) || !Array.isArray(doc.watchers)) return bytes;
  return json({ ...doc, watchers: doc.watchers.filter((w: unknown) => !(isObject(w) && dropped.has(String(w.repoId)))) });
}

/** repo-watchers-downgrade.json: the entries of dropped repositories leave both lists. Unchanged bytes when nothing is dropped. */
export function rewriteWatchersDowngrade(bytes: Buffer, dropped: ReadonlySet<string>): Buffer {
  const doc = parsed(bytes);
  if (!dropped.size || !isObject(doc)) return bytes;
  const keep = (list: unknown): unknown => (Array.isArray(list) ? list.filter((e: unknown) => !(isObject(e) && dropped.has(String(e.repoId)))) : list);
  return json({ ...doc, watchers: keep(doc.watchers), options: keep(doc.options) });
}

/**
 * A run.json. `folder` is where the run folder will be: its own paths follow it. A repository folder that cannot be
 * mapped is emptied, and the run cannot be resumed (`lostRepo`).
 */
export function rewriteRun(c: PathContext, report: PathReport, bytes: Buffer, folder: string): { bytes: Buffer; lostRepo: boolean } {
  const doc = parsed(bytes);
  if (!isObject(doc)) return { bytes, lostRepo: false };
  const out = { ...doc };
  const old = typeof doc.runDir === "string" ? doc.runDir : undefined;
  if (old !== undefined) out.runDir = folder;
  const own = (p: string) => (old !== undefined && (p === old || p.startsWith(old + sep)) ? join(folder, p.slice(old.length)) : undefined);
  let lostRepo = false;
  for (const key of ["workdir", "repo"] as const) {
    const value = doc[key];
    if (typeof value !== "string" || !isAbsolute(value)) continue;
    const to = own(value) ?? take(c, report, `run records: ${key}`, value, key === "repo" ? "the run keeps no repository folder and cannot be resumed" : "the run keeps no workspace");
    if (to !== undefined) out[key] = to;
    else if (key === "repo") {
      out.repo = "";
      lostRepo = true;
    } else delete out.workdir;
  }
  return { bytes: JSON.stringify(out) === JSON.stringify(doc) ? bytes : json(out), lostRepo };
}

/** queue.json: a job whose folder cannot be mapped, or whose run is not there to resume, is taken out. */
export function rewriteQueue(c: PathContext, report: PathReport, bytes: Buffer, resumable: (runId: string) => boolean): Buffer {
  const doc = parsed(bytes);
  if (!Array.isArray(doc)) return bytes;
  const jobs = doc.flatMap((q: unknown) => {
    if (!isObject(q) || !isObject(q.job)) return [q];
    const job = { ...q.job };
    if (job.kind === "resume") {
      if (typeof job.runId === "string" && resumable(job.runId)) return [q];
      report.lost("queued resume", String(job.runId ?? ""), "the job is left out: its run or repository folder is not there");
      return [];
    }
    if (typeof job.repo === "string" && isAbsolute(job.repo)) {
      const to = take(c, report, "queued run", job.repo, "the job is left out");
      if (to === undefined) return [];
      job.repo = to;
    }
    if (Array.isArray(job.files)) {
      const files = job.files.map((f: unknown) => {
        if (!isObject(f) || typeof f.from !== "string") return f;
        const to = take(c, report, "queued run file", f.from, "the job is left out");
        return to === undefined ? undefined : { ...f, from: to };
      });
      if (files.includes(undefined)) return [];
      job.files = files;
    }
    const lock = typeof q.repoLock === "string" && q.repoLock.startsWith("code:/") ? mapPath(c, q.repoLock.slice(5)) : undefined;
    return [{ ...q, job, ...(lock ? { repoLock: `code:${lock}` } : {}) }];
  });
  return json(jobs);
}

/** The run folder of a `run.json` member, relative to the data folder; undefined for any other file. */
export function runJsonFolder(path: string): string | undefined {
  return /^(?:(?:workspaces\/[^/]+\/)?runs|runs-archive)\/[^/]+\/run\.json$/.test(path) ? dirname(path) : undefined;
}

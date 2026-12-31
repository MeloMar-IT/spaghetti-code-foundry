import { join } from "node:path";
import { z } from "zod";
import { localRepoName } from "./auth/local-name.js";
import type { RepoSettings } from "./auth/repo-settings.js";
import { tryParseRepoUrl } from "./auth/repo-url.js";
import { getRepo, listAllRepos, type RepoRecord } from "./auth/repos.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "./auth/store.js";
import { sonarUrl, type Config } from "./config.js";
import { appBase } from "./public-url.js";
import type { SonarCheckOptions, SonarFetch } from "./sonar-check.js";
import type { SonarCreateResult, SonarProjectFound, SonarProjectSpec, SonarUncheckedWhy } from "./sonar-create.js";
import { createSonarProjectWithToken, findSonarProjectWithToken } from "./sonar.js";

/**
 * One private SonarQube project for each repository (#1223). The key comes from the Foundry's own record id, so two
 * repositories never share one. The status of each repository is in `sonar-projects.json`, not on the strict repository
 * record. A failure is stored with a fixed message and never stops anything else. Removing a repository deletes nothing on
 * the server. The scan story calls `ensureSonarProject` before it scans.
 */
export const SONAR_PROJECT_PREFIX = "scf-repo-";
const MAX_NAME = 500;
const MAX_MESSAGE = 300;

type Log = (message: string) => void;
type SonarConfig = Pick<Config, "sonar">;

export const sonarProjectKey = (repoId: string): string => `${SONAR_PROJECT_PREFIX}${repoId}`;

/** `owner/name` for GitHub, the local name (never the folder path) for a local folder, else the parsed address key. */
export function sonarProjectName(rec: Pick<RepoRecord, "id" | "url" | "method">): string {
  const parsed = rec.method === "local" ? undefined : tryParseRepoUrl(rec.url);
  const name = rec.method === "local" ? localRepoName(rec) : (parsed?.github ?? parsed?.key ?? sonarProjectKey(rec.id));
  return name.slice(0, MAX_NAME);
}

export const sonarProjectsPath = (): string => join(dataHome(), "sonar-projects.json");

const EntrySchema = z
  .object({
    key: z.string().min(1).max(200),
    server: z.string().min(1).max(2100),
    state: z.enum(["created", "failed"]),
    at: z.string().max(40),
    message: z.string().max(MAX_MESSAGE).optional(),
  })
  .strict();
export type SonarProjectEntry = z.infer<typeof EntrySchema>;
const FileSchema = z.object({ version: z.literal(1), projects: z.record(z.string(), EntrySchema) }).strict();

/** The stored entries by repository id. A missing or broken file gives `{}` and one fixed log line. Never throws. */
export function readSonarProjects(log?: Log): Record<string, SonarProjectEntry> {
  try {
    return readJsonFile(sonarProjectsPath(), FileSchema, { version: 1 as const, projects: {} }).projects;
  } catch {
    log?.("sonar: sonar-projects.json unreadable");
    return {};
  }
}

/** The server of the settings, in the form the entries store. */
const serverOf = (config: SonarConfig): string | undefined => appBase(sonarUrl(config));

/** Whether the repository takes part: a server is set and the switch is not off. */
export function sonarOn(config: SonarConfig, settings?: RepoSettings): boolean {
  return serverOf(config) !== undefined && settings?.sonar !== "off";
}

export type SonarProjectView =
  | { state: "no-server" | "off" | "not-made" }
  | { state: "created"; key: string; at: string }
  | { state: "failed"; key: string; at: string; message: string };

/** What the admin page shows. An entry made on another server counts as not made. */
export function sonarProjectView(rec: Pick<RepoRecord, "id" | "settings">, config: SonarConfig, entries: Record<string, SonarProjectEntry>): SonarProjectView {
  const server = serverOf(config);
  if (server === undefined) return { state: "no-server" };
  if (rec.settings?.sonar === "off") return { state: "off" };
  const e = entries[rec.id];
  if (!e || e.server !== server) return { state: "not-made" };
  return entryView(e);
}

function entryView(e: SonarProjectEntry): SonarProjectView {
  if (e.state === "created") return { state: "created", key: e.key, at: e.at };
  return { state: "failed", key: e.key, at: e.at, message: e.message ?? "the project could not be made" };
}

export interface EnsureOptions {
  log?: Log;
  fetch?: SonarFetch;
  timeoutMs?: number;
  /** The settings as they are now, asked again when the call ends. Default: the settings given. */
  current?: () => SonarConfig;
  /** Makes the project; default: the call with the stored token. For tests. */
  create?: (url: string, spec: SonarProjectSpec, log?: Log, opts?: SonarCheckOptions) => Promise<SonarCreateResult>;
  /** Asks whether a recorded project is still there; default: the call with the stored token. For tests. */
  find?: (url: string, key: string, log?: Log, opts?: SonarCheckOptions) => Promise<SonarProjectFound>;
}

/**
 * `notSaved`: this call's result could not be written to `sonar-projects.json`; the next call tries again.
 * `unverified`: a project recorded as made could not be checked on the server (timeout, refused token, server down). The
 * record is kept and the next call checks again.
 */
export type SonarEnsureResult = SonarProjectView & { notSaved?: true; unverified?: true; uncheckedWhy?: SonarUncheckedWhy };

const inFlight = new Map<string, Promise<SonarEnsureResult>>();
const background = new Set<Promise<unknown>>();

/**
 * Saves one entry, only when the repository still exists, is still on and the server is still the one the call used
 * ("skipped" otherwise). A failed write leaves the file as it was.
 */
function record(rec: RepoRecord, server: string, entry: SonarProjectEntry, current: SonarConfig, log?: Log): "saved" | "skipped" | "not-saved" {
  try {
    return withAuthLock(() => {
      const live = listAllRepos();
      const now = live.find((r) => r.id === rec.id);
      const projects: Record<string, SonarProjectEntry> = {};
      for (const [id, e] of Object.entries(readSonarProjects(log))) if (live.some((r) => r.id === id)) projects[id] = e;
      const wanted = now !== undefined && sonarOn(current, now.settings) && serverOf(current) === server;
      if (wanted) projects[rec.id] = entry;
      writeJsonFile(sonarProjectsPath(), { version: 1, projects });
      return wanted ? "saved" : "skipped";
    });
  } catch {
    log?.("sonar: sonar-projects.json not saved");
    return "not-saved";
  }
}

/**
 * Makes sure the project of the repository exists on the configured server. A project recorded as made on that server is
 * asked for first and made again only when the server says it is gone (HTTP 404). No call is made when the repository is
 * off or there is no server. The answer is the result of this call, also when it could not be saved. Never throws.
 */
export async function ensureSonarProject(rec: RepoRecord, config: SonarConfig, opts: EnsureOptions = {}): Promise<SonarEnsureResult> {
  const { log } = opts;
  const url = sonarUrl(config);
  const server = serverOf(config);
  const view = (): SonarProjectView => sonarProjectView(rec, config, readSonarProjects(log));
  if (!url || server === undefined || !sonarOn(config, rec.settings)) return view();
  const flight = `${rec.id}\n${server}`;
  const running = inFlight.get(flight);
  if (running) return running;
  const spec: SonarProjectSpec = { key: sonarProjectKey(rec.id), name: sonarProjectName(rec) };
  const create = opts.create ?? createSonarProjectWithToken;
  const find = opts.find ?? findSonarProjectWithToken;
  const callOpts: SonarCheckOptions = { ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) };
  const run = (async (): Promise<SonarEnsureResult> => {
    const stored = readSonarProjects(log)[rec.id];
    if (stored?.state === "created" && stored.server === server) {
      let found: SonarProjectFound;
      try {
        found = await find(url, stored.key, log, callOpts);
      } catch {
        found = "unknown";
      }
      if (found === "no-answer" || found === "timeout" || found === "token-refused" || found === "no-token") {
        log?.(`sonar: project ${rec.id} not checked (${found})`);
        return { ...entryView(stored), unverified: true, uncheckedWhy: found };
      }
      if (found === "unknown") {
        log?.(`sonar: project ${rec.id} not checked`);
        return { ...entryView(stored), unverified: true };
      }
      if (found !== "missing") return entryView(stored);
      log?.(`sonar: project ${rec.id} missing on the server, making it again`);
    }
    let result: SonarCreateResult;
    try {
      result = await create(url, spec, log, callOpts);
    } catch {
      result = { ok: false, message: "the project could not be made" };
    }
    const at = new Date().toISOString();
    const entry: SonarProjectEntry = result.ok
      ? { key: spec.key, server, state: "created", at }
      : { key: spec.key, server, state: "failed", at, message: result.message.slice(0, MAX_MESSAGE) };
    log?.(`sonar: project ${rec.id} ${result.ok ? (result.existed ? "exists" : "created") : "failed"}`);
    const saved = record(rec, server, entry, (opts.current ?? (() => config))(), log);
    return saved === "not-saved" ? { ...entryView(entry), notSaved: true } : view();
  })().finally(() => inFlight.delete(flight));
  inFlight.set(flight, run);
  return run;
}

/**
 * Starts the creation for a repository after the answer is sent: the work is deferred with `setImmediate`, and the
 * Keychain read is asynchronous with a time limit. Fire and forget; a failure is stored, never thrown. `config` is asked again when the work runs.
 */
export function startSonarProject(config: () => SonarConfig, repoId: string, log?: Log, opts: EnsureOptions = {}): void {
  const task = new Promise<void>((done) => {
    setImmediate(() => {
      void (async () => {
        const rec = getRepo(repoId);
        const now = config();
        if (rec && sonarOn(now, rec.settings)) await ensureSonarProject(rec, now, { ...opts, log, current: config });
      })()
        .catch(() => log?.("sonar: project start failed"))
        .finally(done);
    });
  });
  background.add(task);
  void task.finally(() => background.delete(task));
}

/** Resolves when every started creation has ended. For tests. */
export async function sonarProjectsSettled(): Promise<void> {
  while (background.size > 0) await Promise.all([...background]);
}

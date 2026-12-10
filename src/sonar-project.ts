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
import type { SonarCreateResult, SonarProjectSpec } from "./sonar-create.js";
import { createSonarProjectWithToken } from "./sonar.js";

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
}

const inFlight = new Map<string, Promise<SonarProjectView>>();
const background = new Set<Promise<unknown>>();

/** Saves one entry, only when the repository still exists, is still on and the server is still the one the call used. */
function record(rec: RepoRecord, server: string, entry: SonarProjectEntry, current: SonarConfig, log?: Log): void {
  try {
    withAuthLock(() => {
      const live = listAllRepos();
      const now = live.find((r) => r.id === rec.id);
      const projects: Record<string, SonarProjectEntry> = {};
      for (const [id, e] of Object.entries(readSonarProjects(log))) if (live.some((r) => r.id === id)) projects[id] = e;
      if (now && sonarOn(current, now.settings) && serverOf(current) === server) projects[rec.id] = entry;
      writeJsonFile(sonarProjectsPath(), { version: 1, projects });
    });
  } catch {
    log?.("sonar: sonar-projects.json not saved");
  }
}

/**
 * Makes sure the project of the repository exists on the configured server. It makes no call when the project is recorded
 * as made on that server, or when the repository is off or there is no server. Never throws.
 */
export async function ensureSonarProject(rec: RepoRecord, config: SonarConfig, opts: EnsureOptions = {}): Promise<SonarProjectView> {
  const { log } = opts;
  const url = sonarUrl(config);
  const server = serverOf(config);
  const view = (): SonarProjectView => sonarProjectView(rec, config, readSonarProjects(log));
  if (!url || server === undefined || !sonarOn(config, rec.settings)) return view();
  const before = view();
  if (before.state === "created") return before;
  const flight = `${rec.id}\n${server}`;
  const running = inFlight.get(flight);
  if (running) return running;
  const spec: SonarProjectSpec = { key: sonarProjectKey(rec.id), name: sonarProjectName(rec) };
  const create = opts.create ?? createSonarProjectWithToken;
  const run = (async (): Promise<SonarProjectView> => {
    let result: SonarCreateResult;
    try {
      result = await create(url, spec, log, { ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
    } catch {
      result = { ok: false, message: "the project could not be made" };
    }
    const at = new Date().toISOString();
    const entry: SonarProjectEntry = result.ok
      ? { key: spec.key, server, state: "created", at }
      : { key: spec.key, server, state: "failed", at, message: result.message.slice(0, MAX_MESSAGE) };
    log?.(`sonar: project ${rec.id} ${result.ok ? (result.existed ? "exists" : "created") : "failed"}`);
    record(rec, server, entry, (opts.current ?? (() => config))(), log);
    return view();
  })().finally(() => inFlight.delete(flight));
  inFlight.set(flight, run);
  return run;
}

/**
 * Starts the creation for a repository after the answer is sent: the work, the Keychain read included, is deferred
 * with `setImmediate`. Fire and forget; a failure is stored, never thrown. `config` is asked again when the work runs.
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

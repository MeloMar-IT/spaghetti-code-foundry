// The built-in monitor (#1030): every Foundry runs one without setting it up, and it is an alarm when it does not.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { githubKey, githubNameOf, tryParseRepoUrl } from "../auth/repo-url.js";
import { type Config, type WatcherConfig, WatcherSchema } from "../config.js";
import { factoryHome } from "../flow/load.js";
import { foundryDir } from "../self-update-state.js";
import { withGhEnv } from "../github.js";
import type { RepoGhIdentity } from "../queue/gh-identity.js";
import { errorLine } from "../errors.js";
import type { Reporter } from "./report.js";

export const BUILTIN_MONITOR_ID = "monitor";
/** No finished check for this long is an alarm, whatever the monitor's interval is. */
export const MONITOR_SILENT_MS = 2 * 3_600_000;

/** The Foundry's own repository as a connected record: bug stories go there with that record's sign-in. */
export interface OwnRepo { repo: string; repoId: string }

/** The GitHub name of the Foundry's own package (its package.json `repository`): a packaged install has no Git checkout to ask. */
export function packageRepo(dir = foundryDir()): string | undefined {
  try {
    const repository = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { repository?: unknown }).repository;
    const text = typeof repository === "string" ? repository : (repository as { url?: unknown } | undefined)?.url;
    const m = typeof text === "string" ? /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(text) : null;
    return m ? `${m[1]}/${m[2]}`.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** The first record of the repository `name` (owner/repo); undefined for no name or no match. */
export function ownRepoTarget(name: string | undefined, records: readonly { id: string; url: string }[]): OwnRepo | undefined {
  if (!name) return undefined;
  const key = githubKey(name);
  const rec = records.find((r) => tryParseRepoUrl(r.url)?.key === key);
  const repo = rec && githubNameOf(rec.url);
  return rec && repo ? { repo, repoId: rec.id } : undefined;
}

export interface WithMonitorOptions {
  /** May the built-in monitor be added? */
  builtin: boolean;
  /** Every id in use, also of blocked stored watchers. */
  takenIds?: readonly string[];
  ownRepo?: OwnRepo;
}

function freeId(taken: ReadonlySet<string>): string {
  if (!taken.has(BUILTIN_MONITOR_ID)) return BUILTIN_MONITOR_ID;
  let id = "foundry-monitor";
  for (let n = 2; taken.has(id); n++) id = `foundry-monitor-${n}`;
  return id;
}

/**
 * The effective config: config.yaml, the runnable stored watchers and, when config.yaml names no monitor, the built-in one.
 * Nothing of this is written to config.yaml.
 */
export function withMonitor(config: Config, stored: WatcherConfig[], o: WithMonitorOptions): Config {
  let watchers: WatcherConfig[] = [...config.watchers, ...stored];
  const off = config.monitor.enabled === false;
  const inFile = config.watchers.some((w) => w.source === "monitor");
  let added = false;
  if (off) watchers = watchers.map((w) => (w.source === "monitor" ? { ...w, enabled: false } : w));
  else if (o.builtin && !inFile) {
    const id = freeId(new Set([...watchers.map((w) => w.id), ...(o.takenIds ?? [])]));
    watchers = [...watchers, { ...WatcherSchema.parse({ id, source: "monitor" }), builtin: true }];
    added = true;
  }
  // The own repository is the default only for the built-in monitor, also after it was edited into config.yaml (report_to_own).
  let monitor = config.monitor;
  const mon = watchers.find((w) => w.source === "monitor" && w.enabled) ?? watchers.find((w) => w.source === "monitor");
  if (mon && o.ownRepo && !config.monitor.report_to && (added || config.monitor.report_to_own)) {
    monitor = { ...config.monitor, report_to: o.ownRepo.repo };
    const { repoId } = o.ownRepo;
    watchers = watchers.map((w) => (w === mon ? { ...w, reportRepoId: repoId } : w));
  }
  if (!off && !added && !stored.length && monitor === config.monitor) return config;
  return { ...config, watchers, monitor };
}

/** Why the monitor is off by choice, from an effective config; undefined when it is not. */
export function monitorOff(config: Config): "setting" | "watcher" | undefined {
  if (config.monitor.enabled === false) return "setting";
  const monitors = config.watchers.filter((w) => w.source === "monitor");
  return monitors.length && !monitors.some((w) => w.enabled) ? "watcher" : undefined;
}

export interface MonitorAlarm {
  /** When this outage was first seen; it stays the same until the monitor works again, so it is told about once. */
  since: string;
  /** The last finished check, else the server start. */
  lastCheck?: string;
  off?: "setting" | "watcher";
  /** No check has finished for 2 hours. */
  long: boolean;
}

interface Episode { kind: "off" | "silent"; since: string }
/** What the alarm keeps across restarts: the outage it is in, and the last check that finished. */
interface AlarmState { episode?: Episode; lastCheck?: string }

const stateFile = () => join(process.env.FACTORY_HOME ?? factoryHome(), "monitor-alarm.json");
/** Only a state that could not be written (a data folder that cannot be written); the file counts otherwise. */
const unsaved = new Map<string, AlarmState>();

function readState(): AlarmState {
  const file = stateFile();
  const held = unsaved.get(file);
  if (held) return held;
  try {
    const d = JSON.parse(readFileSync(file, "utf8")) as { episode?: Partial<Episode>; lastCheck?: unknown } | null;
    const e = d?.episode;
    const episode = e && (e.kind === "off" || e.kind === "silent") && typeof e.since === "string" ? { kind: e.kind, since: e.since } : undefined;
    const lastCheck = typeof d?.lastCheck === "string" && !Number.isNaN(Date.parse(d.lastCheck)) ? d.lastCheck : undefined;
    return { episode, lastCheck };
  } catch {
    return {}; // no file, or a broken one
  }
}

function writeState(s: AlarmState): void {
  const file = stateFile();
  try {
    if (!s.episode && !s.lastCheck) rmSync(file, { force: true });
    else {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(s));
      renameSync(tmp, file);
    }
    unsaved.delete(file);
  } catch {
    unsaved.set(file, s); // kept in memory only
  }
}

export interface MonitorAlarmInput {
  config: Config;
  /** False on a server without watchers: then nothing is judged. */
  watchersOn: boolean;
  lastCheck: () => string | undefined;
  startedAt?: Date;
  now: Date;
}

/** Is the monitor off, or silent for 2 hours? Health and Your turn both ask this. */
export function monitorAlarm(o: MonitorAlarmInput): MonitorAlarm | undefined {
  const off = monitorOff(o.config);
  if (!o.watchersOn || (!off && !o.config.watchers.some((w) => w.source === "monitor"))) return undefined;
  const stored = readState();
  const observed = o.lastCheck();
  // A restart without a new check keeps counting from the last check that finished (kept on disk), not from the start.
  const lastCheck = observed ?? stored.lastCheck ?? o.startedAt?.toISOString();
  const kept = observed && (!stored.lastCheck || Date.parse(observed) > Date.parse(stored.lastCheck)) ? observed : stored.lastCheck;
  const long = !!lastCheck && o.now.getTime() - Date.parse(lastCheck) >= MONITOR_SILENT_MS;
  // A monitor that is on and not silent any more has recovered: the outage ends.
  let episode = !off && !long ? undefined : stored.episode;
  const kind = off ? "off" : "silent";
  if (off || long) {
    if (episode?.kind !== kind) episode = { kind, since: o.now.toISOString() };
  }
  const next: AlarmState = { ...(episode ? { episode } : {}), ...(kept ? { lastCheck: kept } : {}) };
  if (JSON.stringify(next) !== JSON.stringify(stored)) writeState(next);
  if (!off && !long) return undefined;
  return { since: episode!.since, long, ...(lastCheck ? { lastCheck } : {}), ...(off ? { off } : {}) };
}

/** Runs GitHub calls with a repository record's sign-in. Rejects when the sign-in cannot be prepared. */
export function signInWith(identity: Pick<RepoGhIdentity, "prepare">): <T>(fn: () => Promise<T>) => Promise<T> {
  return async (fn) => withGhEnv(await identity.prepare(), fn);
}

/** Runs the reporter's GitHub calls with the sign-in of the repository record the bug stories go to. */
export function withRepoSignIn(reporter: Pick<Reporter, "report" | "storyNow">, identity: Pick<RepoGhIdentity, "prepare">, log: (msg: string) => void): Pick<Reporter, "report" | "storyNow"> {
  const session = async () => {
    try {
      return { session: await identity.prepare() };
    } catch (e) {
      const why = errorLine((e as Error).message);
      log(`bug stories: ${why}`);
      return { why };
    }
  };
  return {
    async report(input, now, save, used) {
      const s = await session();
      if (!s.session) return { findings: input, actions: [], notes: [`No bug story can be written: ${s.why}`], made: 0 };
      return withGhEnv(s.session, () => reporter.report(input, now, save, used));
    },
    async storyNow(input, fingerprint, now, by, save) {
      const s = await session();
      if (!s.session) return { ok: false, code: "github" };
      return withGhEnv(s.session, () => reporter.storyNow(input, fingerprint, now, by, save));
    },
  };
}

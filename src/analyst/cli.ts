import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { listAllRunIds, listRunIds, loadRun, runsArchiveIn, type RunSummary } from "../engine/state.js";
import { factoryHome } from "../flow/load.js";
import { jobState, installJob as installTimer, uninstallJob as uninstallTimer } from "../platform/linux-services.js";
import { hasPart, requirePart, setupName, setupOf } from "../platform/setup.js";
import { loadAgent, macHost, sleepSync, unloadAgent, type ServiceHost } from "../service.js";
import { advise, type Advice } from "./advise.js";
import { collect } from "./collect.js";
import { compareModels, comparisonLines, parseSince } from "./compare.js";
import { askClaude, isStale, loadReference, modelOf, refresh, saveReference, type Ask } from "./reference.js";
import { loadOverrides, overridesPath, saveOverrides } from "./overrides.js";
import { report } from "./report.js";
import { loadTuning, reconcile, resetTuning, saveTuning, tune, tuningSection } from "./tune.js";

export const ANALYST_LABEL = "com.spaghetti-code-foundry.analyst";
export const EVERY_HOURS = 6;
/** On Linux the analyst is a systemd timer (`scf-analyst.timer`), made like the other helpers. */
const JOB = { name: "analyst", everySec: EVERY_HOURS * 3600 };

export const ANALYST_USAGE = `usage: scf analyst run [--no-web]   Write a new report now (--no-web: do not look up published figures)
       scf analyst report            Print the last report
       scf analyst compare [--since YYYY-MM-DD] [--json]   Compare how steps did per model (numbers only)
       scf analyst install           Run it every ${EVERY_HOURS} hours as its own macOS login agent or systemd timer
       scf analyst uninstall         Remove it
       scf analyst status            Say whether it is installed and when the last report was written
       scf analyst auto on|off       Let the analyst change models and efforts by itself, or only advise
       scf analyst reset             Put back everything the analyst changed`;

const dataDir = () => process.env.FACTORY_HOME ?? factoryHome();
export const analystDir = () => join(dataDir(), "analyst");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function analystPlist(o: { cliPath: string; logFile: string; home?: string }): string {
  const home = o.home ? `\n    <key>SCF_HOME</key><string>${esc(o.home)}</string>\n    <key>FACTORY_HOME</key><string>${esc(o.home)}</string>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${ANALYST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${[process.execPath, o.cliPath, "analyst", "run"].map((a) => `    <string>${esc(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin")}</string>
    <key>HOME</key><string>${esc(homedir())}</string>${home}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>${EVERY_HOURS * 3600}</integer>
  <key>StandardOutPath</key><string>${esc(o.logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(o.logFile)}</string>
</dict>
</plist>
`;
}

const plistPath = (host: ServiceHost) => join(host.agentsDir, `${ANALYST_LABEL}.plist`);

function requireMac(host: ServiceHost) {
  requirePart(host.platform, "schedules", "scf analyst install supports macOS (launchd) and Linux (systemd) only; elsewhere run `scf analyst run` from cron every 6 hours");
}

export function installAnalyst(cliPath: string, host: ServiceHost = macHost(), pause: (ms: number) => void = sleepSync): string {
  if (setupOf(host.platform) === "linux") return `${installTimer(JOB, cliPath, host.systemd)}\n  report: ${join(analystDir(), "report.md")}`;
  requireMac(host);
  mkdirSync(host.agentsDir, { recursive: true });
  mkdirSync(analystDir(), { recursive: true });
  const path = plistPath(host);
  unloadAgent(host, ANALYST_LABEL, pause);
  host.writeFile(path, analystPlist({ cliPath, logFile: join(analystDir(), "analyst.log"), home: process.env.SCF_HOME ?? process.env.FACTORY_HOME }));
  loadAgent(host, ANALYST_LABEL, path, pause);
  return `installed ${path}\n  runs every ${EVERY_HOURS} hours, the first time now\n  report: ${join(analystDir(), "report.md")}`;
}

export function uninstallAnalyst(host: ServiceHost = macHost(), pause: (ms: number) => void = sleepSync): string {
  if (setupOf(host.platform) === "linux") return uninstallTimer(JOB.name, host.systemd);
  requireMac(host);
  unloadAgent(host, ANALYST_LABEL, pause);
  const path = plistPath(host);
  if (!existsSync(path)) return "the analyst was not installed";
  host.removeFile(path);
  return "analyst removed";
}

export interface RunResult { advice: Advice[]; text: string; note: string; events: string[] }

/** One check: read the runs, refresh the published figures when they are a week old, write the report. */
export async function runAnalyst(o: { runs: RunSummary[]; now: Date; dir: string; ask?: Ask }): Promise<RunResult> {
  const collected = collect(o.runs, o.now);
  const refPath = join(o.dir, "reference.json");
  let ref = loadReference(refPath);
  let note = "";
  if (o.ask && isStale(ref, o.now)) {
    const models = [...new Set(collected.steps.map((s) => modelOf(s.agent)))];
    if (models.length) {
      const r = await refresh(ref, models, o.ask, o.now);
      note = r.note;
      if (r.ref !== ref) saveReference(refPath, (ref = r.ref));
    }
  }
  const advice = advise(collected, ref);
  // self-tuning: judge the running trials and, when it is switched on, start new ones
  const tuningFile = join(o.dir, "tuning.json");
  const overridesFile = join(o.dir, "overrides.json");
  const stored = loadOverrides(overridesFile);
  const tuning = loadTuning(tuningFile);
  // the tuning record owns the overrides: one that no trial owns is dropped, one a running trial misses is set again
  const tuned = tune({ tuning, overrides: reconcile(stored, tuning), advice, runs: o.runs, now: o.now, ref });
  // the record first: an override that no trial owns would never be judged or put back. Should the
  // check stop between the two, the next one sets the missing override again from the record.
  if (tuned.events.length) saveTuning(tuningFile, tuned.tuning);
  if (JSON.stringify(tuned.overrides) !== JSON.stringify(stored)) saveOverrides(tuned.overrides, overridesFile);
  const text = report(collected, advice, ref, note, tuningSection(tuned.tuning, tuned.overrides, tuned.events, tuned.notes));
  mkdirSync(o.dir, { recursive: true });
  writeFileSync(join(o.dir, "report.md"), text);
  writeFileSync(join(o.dir, "latest.json"), JSON.stringify({ at: o.now.toISOString(), from: collected.from, runs: collected.runs, advice }, null, 2));
  return { advice, text, note, events: tuned.events };
}

function loadRuns(): RunSummary[] {
  const runsDir = join(dataDir(), "runs");
  return listRunIds(runsDir).flatMap((id) => {
    try {
      const r = loadRun(runsDir, id);
      return r ? [r] : [];
    } catch {
      return []; // a run file being written
    }
  });
}

/** Every run there is, for reading only: the main and workspace runs folders, then runs-archive. */
function loadAllRuns(runsDir: string): { runs: RunSummary[]; unreadable: number } {
  const archive = runsArchiveIn(runsDir);
  const ids = new Set([...listAllRunIds(runsDir).map((e) => e.id), ...(archive ? listRunIds(archive) : [])]);
  const runs: RunSummary[] = [];
  let unreadable = 0;
  for (const id of ids) {
    try {
      const r: unknown = loadRun(runsDir, id);
      if (typeof r === "object" && r !== null) runs.push(r as RunSummary);
      else if (r !== undefined) unreadable++;
    } catch {
      unreadable++; // broken, or being written
    }
  }
  return { runs, unreadable };
}

function compare(o: { since?: string; json?: boolean }, out: (line: string) => void): number {
  const now = new Date();
  let since: string;
  try {
    since = parseSince(o.since, now);
  } catch (e) {
    throw new Error(`${(e as Error).message}\n${ANALYST_USAGE}`, { cause: e });
  }
  const { runs, unreadable } = loadAllRuns(join(dataDir(), "runs"));
  const comparison = compareModels(runs, { since, now, unreadable });
  if (o.json) out(JSON.stringify(comparison, null, 2));
  else for (const line of comparisonLines(comparison)) out(line);
  return 0;
}

/**
 * `scf analyst …`. Reads run files and writes only in <data folder>/analyst; it changes no flow file and
 * no setting. With self-tuning on, what it writes there (`overrides.json`) changes the model or effort
 * agent steps run on: the engine reads that file at the start of every agent step.
 */
export async function analystCommand(positionals: string[], o: { cliPath: string; noWeb?: boolean; since?: string; json?: boolean }, out: (line: string) => void): Promise<number> {
  const [sub = "status", ...rest] = positionals;
  const tuningFile = join(analystDir(), "tuning.json");
  if (sub !== "compare" && (o.since !== undefined || o.json)) throw new Error(ANALYST_USAGE);
  if (sub === "auto" && rest.length === 1 && (rest[0] === "on" || rest[0] === "off")) {
    saveTuning(tuningFile, { ...loadTuning(tuningFile), auto: rest[0] === "on" });
    out(rest[0] === "on" ? "self-tuning is on: the analyst changes models and efforts by itself, one trial per flow at a time" : "self-tuning is off: the analyst only advises; what it set stays until `scf analyst reset`");
    return 0;
  }
  if (rest.length) throw new Error(ANALYST_USAGE);
  const reportFile = join(analystDir(), "report.md");
  switch (sub) {
    case "run": {
      const r = await runAnalyst({ runs: loadRuns(), now: new Date(), dir: analystDir(), ask: o.noWeb ? undefined : askClaude() });
      const count = (v: string) => r.advice.filter((a) => a.verdict === v).length;
      out(`${new Date().toISOString()} report written: ${reportFile}`);
      out(`  try lower: ${count("lower")} · try higher: ${count("raise")} · time limit: ${count("time")} · look at: ${count("watch")} · keep: ${count("keep")}${r.note ? `\n  ${r.note}` : ""}`);
      for (const e of r.events) out(`  ${e}`);
      return 0;
    }
    case "report":
      if (!existsSync(reportFile)) throw new Error("no report yet; run `scf analyst run`");
      out(readFileSync(reportFile, "utf8"));
      return 0;
    case "compare":
      return compare(o, out);
    case "install":
      out(installAnalyst(o.cliPath));
      return 0;
    case "uninstall": {
      const platform = macHost().platform;
      if (!hasPart(platform, "schedules")) out(`schedules are not available on ${setupName(setupOf(platform))}: run \`scf analyst run\` from cron every 6 hours`);
      else out(uninstallAnalyst());
      return 0;
    }
    case "reset":
      saveOverrides({}, overridesPath(dataDir()));
      saveTuning(tuningFile, resetTuning(loadTuning(tuningFile), new Date()));
      out("everything the analyst changed is put back");
      return 0;
    case "status": {
      const host = macHost();
      if (!hasPart(host.platform, "schedules")) out(`schedules are not available on ${setupName(setupOf(host.platform))}: run \`scf analyst run\` from cron every 6 hours`);
      else if (setupOf(host.platform) === "linux") {
        const state = jobState(JOB.name, host.systemd);
        out(state === "loaded" ? `the analyst is installed: every ${EVERY_HOURS} hours` : state === "not installed" ? "the analyst is not installed (scf analyst install)" : "the analyst is installed but its timer is not active (scf analyst install)");
      } else out(existsSync(plistPath(host)) ? `the analyst is installed: every ${EVERY_HOURS} hours` : "the analyst is not installed (scf analyst install)");
      const latest = join(analystDir(), "latest.json");
      const t = loadTuning(tuningFile);
      out(`self-tuning: ${t.auto ? "on" : "off"} · running trials: ${t.trials.filter((x) => x.status === "running").length} · steps set: ${Object.values(loadOverrides(overridesPath(dataDir()))).reduce((n, s) => n + Object.keys(s).length, 0)}`);
      out(existsSync(latest) ? `last report: ${(JSON.parse(readFileSync(latest, "utf8")) as { at: string }).at}` : "no report yet");
      return 0;
    }
    default:
      throw new Error(ANALYST_USAGE);
  }
}

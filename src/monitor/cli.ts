import { breakerWhy, currentState, loadGuard, switchStories } from "./guard.js";
import { activeMutes, muteLine } from "./mutes.js";
import { changeOutcomeLine, settingChangeOutcomes, type OutcomeSources } from "./change-outcome.js";
import { inspectStepStats, stepSummaryLine, summarizeStepStats } from "./step-stats.js";

export const MONITOR_USAGE = `usage: scf monitor off      Stop the monitor from making bug stories
       scf monitor on       Let it make bug stories again
       scf monitor status   Print the state and the mutes
       scf monitor steps [days]   Print the measures of each step (default 7 days, at most 90)
       scf monitor changes [days]   Print whether each recent setting change made the steps better or worse (default 30 days, at most 90)`;

/** `scf monitor changes [days]`: the outcome of each recent setting change. Reads only local files. Returns the exit code. */
export function monitorChangesCommand(args: string[], out: (line: string) => void, now = new Date(), sources?: OutcomeSources): number {
  if (args.length > 1 || (args[0] !== undefined && !/^\d{1,3}$/.test(args[0]))) throw new Error(MONITOR_USAGE);
  const days = args[0] === undefined ? 30 : Number.parseInt(args[0], 10);
  if (days < 1 || days > 90) throw new Error(MONITOR_USAGE);
  let list: ReturnType<typeof settingChangeOutcomes>;
  try {
    list = settingChangeOutcomes({ now, days, ...(sources ? { sources } : {}) });
  } catch {
    out("the setting changes cannot be read (setting history)");
    return 1;
  }
  if (!list.length) {
    out(`no setting changes in the last ${days} days`);
    return 0;
  }
  out(`outcome of the setting changes of the last ${days} days`);
  for (const o of list) out(`  ${changeOutcomeLine(o)}`);
  return 0;
}

/** `scf monitor steps [days]`: the measures of each flow and step over the last days. Reads only step-stats*.jsonl. Returns the exit code. */
export function monitorStepsCommand(args: string[], out: (line: string) => void, now = new Date()): number {
  if (args.length > 1 || (args[0] !== undefined && !/^\d{1,3}$/.test(args[0]))) throw new Error(MONITOR_USAGE);
  const days = args[0] === undefined ? 7 : Number.parseInt(args[0], 10);
  if (days < 1 || days > 90) throw new Error(MONITOR_USAGE);
  const r = inspectStepStats({ since: now.getTime() - days * 86_400_000 });
  const groups = summarizeStepStats(r.stats);
  const files = `${r.unreadable} ${r.unreadable === 1 ? "file" : "files"} of step-stats*.jsonl could not be read`;
  const lost = r.lostAt.length + r.lostUnknown;
  const lostLine = lost ? `${lost} ${lost === 1 ? "line" : "lines"} of the step measures could not be used (a crash or a cut line); the numbers may be off` : undefined;
  if (!groups.length) {
    // damaged lines are reported even when no usable line is left
    if (lostLine) out(lostLine);
    if (r.unreadable > 0) {
      out(`no step measures could be read: ${files}`);
      return 1;
    }
    out(`no step measures in the last ${days} days`);
    return 0;
  }
  out(`step measures of the last ${days} days`);
  for (const g of groups) out(`  ${stepSummaryLine(g)}`);
  if (lostLine) out(lostLine);
  if (r.unreadable > 0) out(`the step measures are incomplete: ${files}`);
  return r.unreadable > 0 ? 1 : 0;
}

const UNREADABLE ="monitor-guard.json cannot be read";

/** `scf monitor off|on|status`. Only reads and writes the state file: no config, no GitHub. Prints through `out`; returns the exit code. */
export function monitorCommand(positionals: string[], out: (line: string) => void): number {
  const [sub, ...rest] = positionals;
  if ((sub !== "off" && sub !== "on" && sub !== "status") || rest.length) throw new Error(MONITOR_USAGE);
  if (sub === "status") {
    const s = currentState();
    if (s.state === "unreadable") {
      out(`bug stories are stopped: ${UNREADABLE} (scf monitor on starts a fresh file)`);
      return 1;
    }
    if (s.state === "breaker") out(`bug stories: stopped by the circuit breaker since ${s.since} (${breakerWhy(s)}); scf monitor on switches them on again`);
    else out(s.state === "off" ? `bug stories: off since ${s.since} (by ${s.by})` : "bug stories: on");
    const mutes = activeMutes(loadGuard(), new Date());
    if (mutes.length) {
      out(`mutes: ${mutes.length}`);
      for (const m of mutes) out(`  ${muteLine(m)}`);
    }
    return 0;
  }
  const r = switchStories(sub, "cli");
  if (r.state === "unreadable") {
    out(`bug stories are stopped: ${UNREADABLE} (scf monitor on starts a fresh file)`);
    return 0;
  }
  if (!r.changed) {
    out(r.state === "off" ? `bug stories are already off since ${r.since}` : "bug stories are already on");
    return 0;
  }
  out(`bug stories are ${r.state}`);
  if ("closed" in r && r.closed) out("the circuit breaker is closed; the counts start anew");
  if ("reset" in r && r.reset) out(`the state file could not be read: it was kept as monitor-guard.json.broken and a fresh one was started`);
  return 0;
}

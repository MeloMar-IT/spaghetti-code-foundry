import type { RunSummary } from "../engine/state.js";
import { cleanLine } from "../errors.js";
import { HOUR, latest, ownerRepo, rootFailure, uniq, when, type Detector } from "./detectors.js";
import type { FindingInput } from "./findings.js";

// A story that failed only because another run held the merge turn of develop past the wait of `wait_develop`.
// Plain data in, findings out. No evidence holds a run id.

const TIMEOUT_LINE = /^TIMEOUT: waiting for run ([\w.-]+) \(([^()]*)\)$/;

/**
 * The run id of the holder when the failed step is the shell step `wait_develop` and its output has the
 * `tools/area-lock` line `TIMEOUT: waiting for run <id> (…@develop…)`; otherwise undefined.
 */
export function developTurnTimeout(record: { step?: string; type?: string; output?: string }): string | undefined {
  if (record.type !== "shell" || record.step !== "wait_develop" || !record.output) return undefined;
  for (const raw of record.output.split("\n")) {
    const m = TIMEOUT_LINE.exec(raw.trim());
    if (m && (m[2] ?? "").split(",").some((a) => a.trim() === "@develop")) return m[1];
  }
  return undefined;
}

/** What the monitor knows of the run that held the turn when the wait ended, as a line without a run id. */
function holderLine(holder: RunSummary | undefined, live: boolean): string {
  if (!holder) return "The run that held the merge turn when the wait ended is not known to the monitor.";
  const issue = /^\d{1,9}$/.test(holder.vars?.issue ?? "") ? `#${holder.vars?.issue}` : "an issue";
  const flow = cleanLine(String(holder.flow ?? "")).slice(0, 60);
  const step = cleanLine(String(holder.state?.next ?? "")).slice(0, 60);
  const where = `flow ${flow || "unknown"}${step ? `, at step ${step}` : ""}`;
  const text = live ? `still running (it may have released the turn since)` : `its run ended (${cleanLine(String(holder.status)).slice(0, 30)})`;
  return `${issue} held the merge turn when the wait ended: ${where}, ${text}.`.slice(0, 200);
}

export const developTurnHeld: Detector = {
  name: "develop-turn-held",
  repair: "ask",
  ask: "Look at the run that held the merge turn of develop: find why it does not finish, and let it finish or stop it so the stories behind it can merge.",
  description: "A story failed because it waited hours for the merge turn of develop while another run held it. The story is not at fault; the holder may be stuck.",
  run({ now, config, runs, active, holders }) {
    const { within_hours } = config.same_step_failing;
    const from = now.getTime() - within_hours * HOUR;
    // The holder may be a monitor repair run, which the failure lists leave out: look in the unfiltered lists.
    const live = new Map<string, RunSummary>();
    for (const a of holders?.active ?? active ?? []) live.set(a.run.runId, a.run);
    const ended = new Map<string, RunSummary>();
    for (const r of holders?.runs ?? runs) ended.set(r.runId, r);
    const groups = new Map<string, { repo: string; issues: Set<string>; runs: number; times: number[]; steps: string[]; flows: string[]; lines: { at: number; text: string }[] }>();
    for (const run of runs) {
      if (run.status !== "failed" || when(run) < from || when(run) > now.getTime() || !run.vars?.issue) continue;
      const { step, type, output } = rootFailure(run);
      const holderId = developTurnTimeout({ step, type, output });
      if (!holderId) continue;
      const liveHolder = live.get(holderId);
      const holder = liveHolder ?? ended.get(holderId);
      const repo = ownerRepo(run) ?? "";
      const g = groups.get(repo) ?? { repo, issues: new Set(), runs: 0, times: [], steps: [], flows: [], lines: [] };
      g.issues.add(run.vars.issue);
      g.runs++;
      g.times.push(when(run));
      g.steps.push(step);
      g.flows.push(run.flow);
      g.lines.push({ at: when(run), text: holderLine(holder, !!liveHolder && holder?.status === "running") });
      groups.set(repo, g);
    }
    return [...groups.values()].map((g): FindingInput => ({
      detector: "develop-turn-held",
      fingerprint: `develop-turn-held|${g.repo}`,
      severity: "major",
      summary: `${g.issues.size === 1 ? "1 story" : `${g.issues.size} stories`} of ${g.repo || "a repository"} failed waiting for the merge turn of develop, which another run held.`,
      evidence: {
        counts: { issues: g.issues.size, runs: g.runs, within_hours },
        times: latest(g.times),
        steps: uniq(g.steps),
        flows: uniq(g.flows),
        lines: uniq(g.lines.sort((a, b) => b.at - a.at).map((l) => l.text)).slice(0, 5),
        ...(g.repo ? { repos: [g.repo] } : {}),
      },
      about: "foundry",
      ...(g.repo ? { repo: g.repo } : {}),
    }));
  },
};

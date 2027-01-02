import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { evalsDir } from "../evals.js";
import { aiSignIn } from "../auth/ai-sign-in.js";
import { DELETED_OWNER, ownerNames } from "../auth/run-owner.js";
import { AWAITING_APPROVAL, CAP_REACHED, type Campaign } from "../campaigns/model.js";
import { campaignNext } from "../campaigns/sweep.js";
import { listCampaigns, readCampaign } from "../campaigns/store.js";
import type { User } from "../auth/users.js";
import { needsAccessAnswer, seesCampaign } from "./access-check.js";
import { seesWork } from "./workspace-scope.js";
import { importPause } from "../data/import-pause.js";
import { otherInstall, retiredState, retiredText } from "../data/install.js";
import { dirname, join } from "node:path";
import type { RunSummary } from "../engine/state.js";
import { factoryHome } from "../home.js";
import { monitorAlarm } from "../monitor/builtin.js";
import { evidenceLines, readFindings } from "../monitor/findings.js";
import { asksPerson, waitsForPerson } from "../monitor/fix.js";
import { attemptLine } from "../monitor/attempts.js";
import { heldGaps } from "../monitor/gap-stories.js";
import { faultHotfixTurns } from "../product-faults/hotfix.js";
import { faultPersonTurns } from "../product-faults/turns.js";
import { rollbackTurns } from "../environments/watch-monitor.js";
import { ROLLBACK_DETECTOR } from "../environments/watch-store.js";
import { gapHash, gapTitle } from "../monitor/gaps.js";
import { incidentsFile, readIncidents } from "../monitor/incidents.js";
import { breakerNow, breakerWhy, loadGuard } from "../monitor/guard.js";
import { activeMutes, muteFor } from "../monitor/mutes.js";
import { markerHash } from "../monitor/story.js";
import { askText, isAskDetector } from "../monitor/work-detectors.js";
import { activeRefusals } from "../governance/refusals.js";
import { isWatcherReleaseBuild } from "../release/auto-build.js";
import { hiddenRuns } from "../release/superseded.js";
import { asksOwner, nextStep, releaseWatchersFor, trackingWatcher, type NextData, type NextStep } from "../next-step.js";
import { knownIssueState } from "../issue-states.js";
import { unscannedNotices, unscannedTitle } from "../sonar-unscanned.js";
import { homeChangeLine, homeChangeSummary, homeChangeTitle, homeNotices } from "../test-home.js";
import { buildTurn, listedIssues, runOrigin, soonest, type ReleaseTime, type TurnSource, type YourTurn } from "../your-turn.js";
import { HttpError, readJson, send, str } from "./http.js";
import { collectNext, indexReady, knownRuns, ownerInfo, runSince, type Entry, type IssueEntry } from "./next.js";
import type { ApiContext, Route } from "./server.js";
import { compareCodeUnits } from "../code-unit-order.js";

const DAY = 86_400_000;
/** Failed and stopped runs started by hand show for this long. Waiting runs show at any age. */
const RECENT_MS = 7 * DAY;
/** A dismissal of something that is gone is kept this long (e.g. across a restart). */
const KEEP_MS = 30 * DAY;

/** `aside`: put aside with "Not now" on a stuck card; such an entry is kept for a year, as the run can stay on the Simple page long after it left Your turn. */
type Store = Record<string, { since: string; at: string; aside?: true }>;
const ASIDE_KEEP_MS = 365 * DAY;

const storeFile = () => join(process.env.FACTORY_HOME ?? factoryHome(), "your-turn.json");

/** What was dismissed. A missing, broken or oddly shaped file reads as empty. */
function readStore(): Store {
  try {
    const d = (JSON.parse(readFileSync(storeFile(), "utf8")) as { dismissed?: unknown }).dismissed;
    if (!d || typeof d !== "object" || Array.isArray(d)) return {};
    for (const e of Object.values(d)) {
      const x = e as { since?: unknown; at?: unknown } | null;
      if (!x || typeof x.since !== "string" || typeof x.at !== "string") return {};
    }
    return d as Store;
  } catch {
    return {};
  }
}

function writeStore(dismissed: Store) {
  const file = storeFile();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ dismissed }, null, 2));
  renameSync(tmp, file);
}

/** Run ids in the eval reports. Runs of older versions have no `source`, so this is how their origin is known. */
export function evalRunIds(): Set<string> {
  const ids = new Set<string>();
  const dir = evalsDir();
  try {
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
      try {
        const r = JSON.parse(readFileSync(join(dir, f), "utf8")) as { results?: { runId?: unknown }[] };
        for (const x of r.results ?? []) if (typeof x.runId === "string") ids.add(x.runId);
      } catch {
        // a broken report: skip it
      }
    }
  } catch {
    // no reports yet
  }
  return ids;
}

/** An item the user acted on shows as "done — continuing" for this long (the watcher normally picks it up within seconds). */
const ACTED_MS = 10 * 60_000;
const actedStore = new WeakMap<ApiContext, Map<string, { since: string; at: number }>>();

/** Remembers that the user acted on an item (at this stamp); it moves to "Done — continuing". In memory only. */
export function markActed(ctx: ApiContext, key: string, stamp: string, now = new Date()) {
  const m = actedStore.get(ctx) ?? actedStore.set(ctx, new Map()).get(ctx)!;
  m.set(key, { since: stamp, at: now.getTime() });
}

/** Was this item (at this stamp) acted on already, and not yet expired? */
export function wasActed(ctx: ApiContext, key: string, stamp: string, now = new Date()): boolean {
  return actedNow(ctx, now)[key]?.since === stamp;
}

function actedNow(ctx: ApiContext, now: Date): Record<string, { since: string }> {
  const m = actedStore.get(ctx);
  const out: Record<string, { since: string }> = {};
  for (const [k, e] of m ?? []) {
    if (now.getTime() - e.at >= ACTED_MS) m!.delete(k);
    else out[k] = { since: e.since };
  }
  return out;
}

/** The identity of an item that has no key of its own: repository, issue, kind and run. */
export const turnKey = (n: NextStep) => `${n.repo}#${n.issue ?? ""}|${n.kind}|${n.runId ?? ""}`;
const keyOf = turnKey;

/**
 * The reason a dependency hold waits for the owner, as a short fingerprint ("" for any other record). It is part of the stamp,
 * so a hold that changes its reason (not planned, then no sign-in; another issue) is told about again and is not hidden by an
 * earlier dismissal.
 */
export function holdReason(n: NextStep): string {
  if (n.kind !== "dependency") return "";
  const parts = (n.blockers ?? [])
    .filter((b) => b.notPlanned || b.noSignIn)
    .map((b) => `${b.repo ?? ""}#${b.issue}:${b.noSignIn ? "nosignin" : "notplanned"}`)
    .sort(compareCodeUnits);
  return parts.length ? `hold:${parts.join(",")}` : "";
}
const stampOf = (since: string | undefined, n: NextStep) => [since ?? "", holdReason(n)].filter(Boolean).join("|");

/**
 * One item for the AI sign-in, for the admin: it takes the place of every record that waits for it. It is there while the
 * sign-in is missing or anything waits for it.
 */
function foldSignIn(sources: TurnSource[]): TurnSource[] {
  const state = aiSignIn();
  const folded = sources.filter((s) => s.next.signIn);
  if (!state.missing && !folded.length) return sources;
  const since = [state.since, ...folded.map((s) => s.since)].filter((t): t is string => !!t && !Number.isNaN(Date.parse(t))).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const members = folded.map(({ next: n }) => ({ repo: n.repo, ...(n.runId ? { runId: n.runId } : {}), ...(n.issue !== undefined ? { issue: n.issue } : {}) }));
  const next = nextStep("sign_in", { title: "AI sign-in" }, { waitingRuns: new Set(folded.map((s) => s.next.runId ?? s.key)).size });
  return [...sources.filter((s) => !s.next.signIn), { key: "sign-in|ai", next, since, stamp: since ?? "", dismissable: false, ...(members.length ? { members } : {}) }];
}

/**
 * One item per finding of the monitor that waits for the admin: two bug stories did not fix it ("Try again"), or its
 * detector asks first ("Approve"). It stays until the action, a mute or the end of the finding, with and without `report_to`.
 */
function monitorFindings(target: string | undefined, watcher: string, now: Date): TurnSource[] {
  const found = readFindings();
  if (found.broken) return [];
  const mutes = activeMutes(loadGuard(), now);
  const out: TurnSource[] = [];
  for (const f of found.findings) {
    // a rollback proposal has its own item (rollbackTurns): it is decided on the repository page, never by a bug story (#1793)
    if (f.detector === ROLLBACK_DETECTOR) continue;
    const needs = waitsForPerson(f, target);
    if (!needs && !(isAskDetector(f.detector) && asksPerson(f, target))) continue;
    if (muteFor(mutes, f)) continue;
    const hash = markerHash(f.fingerprint);
    const change = askText(f.detector);
    const data: NextData = { reason: f.summary, evidence: evidenceLines(f.evidence), ...(change ? { change } : {}) };
    let since: string;
    if (needs) {
      const link = (s: { repo: string; issue: number; url?: string; attempt?: { title?: string }; changed?: string[]; seenAfter?: string }) => ({
        issue: s.issue,
        url: s.url ?? `https://github.com/${s.repo}/issues/${s.issue}`,
        // One line on what the story tried (#1360).
        tried: attemptLine({ issue: s.issue, ...(s.attempt?.title ? { title: s.attempt.title } : {}), ...(s.changed ? { changed: s.changed } : {}), ...(s.seenAfter ? { cameBack: s.seenAfter } : {}) }),
      });
      // The two newest distinct stories, oldest first (the current story and the earlier ones may overlap).
      const seen = new Set<string>();
      data.stories = [...(f.earlier ?? []), ...(f.report ? [f.report] : [])]
        .reverse()
        .filter((s) => !seen.has(`${s.repo.toLowerCase()}#${s.issue}`) && !!seen.add(`${s.repo.toLowerCase()}#${s.issue}`))
        .slice(0, 2)
        .reverse()
        .map(link);
      const todo = f.investigation?.verdict === "person" ? f.investigation.todo : undefined;
      if (todo) data.todo = todo;
      data.monitor = todo ? { finding: hash, act: "person", ...(target ? {} : { noTarget: true as const }) } : { finding: hash, act: "try_again" };
      since = f.needsYou!;
    } else {
      data.monitor = { finding: hash, act: "approve", ...(target ? {} : { noTarget: true as const }) };
      // Asked again after a fix that did not work: a new time, so it is told about again.
      since = (target && f.report?.repo.toLowerCase() === target.toLowerCase() ? f.report.seenAfter : undefined) ?? f.firstSeen;
    }
    out.push({ key: `monitor|${needs ? "needs" : "ask"}|${hash}`, next: nextStep("monitor_needs_you", { title: "Monitor" }, data), since, stamp: since, dismissable: false, watcher });
  }
  return out;
}

/**
 * One item per story for a gap of a postmortem that was filed without the build label (the autonomy level did not allow it).
 * It stays until Dismiss: the Foundry does not read the story again.
 */
export function heldGapStories(watcher: string): TurnSource[] {
  const read = readIncidents(incidentsFile());
  if (read.broken) return [];
  return heldGaps(read.file.incidents).map(({ incident, gap }) => {
    const ref = incident.postmortem!;
    const url = gap.url ?? `https://github.com/${gap.repo}/issues/${gap.issue}`;
    const data: NextData = {
      reason: gapTitle(incident.kind, gap.kind), stories: [{ issue: gap.issue!, url }],
      monitor: { finding: gapHash(incident.kind, gap.kind, incident.id), act: "gap" },
    };
    return { key: `monitor|gap|${incident.id}|${gap.kind}`, next: nextStep("monitor_needs_you", { title: "Monitor" }, data), since: ref.at, stamp: ref.at, dismissable: true, watcher };
  });
}

/** Running and queued work: the run ids, and the issues ("repo#issue", lower case) they are for. */
interface LiveWork { runs: Set<string>; issues: Set<string> }

function liveWork(q: ReturnType<ApiContext["scheduler"]["queue"]>, briefs: ReturnType<ApiContext["scheduler"]["briefs"]>): LiveWork {
  const runs = new Set([...q.active.map((a) => a.runId), ...q.pending.map((p) => p.runId)]);
  const issues = new Set<string>();
  const add = (repo: string | undefined, issue: string | undefined) => {
    if (repo && issue) issues.add(`${repo}#${issue}`.toLowerCase());
  };
  for (const p of q.pending) add(p.githubRepo, p.issue);
  for (const b of briefs) if (runs.has(b.runId)) add(b.githubRepo, b.issue);
  return { runs, issues };
}

/**
 * A question or approval of an issue the Foundry will not build (#1677): the issue is closed, or it is listed only because
 * of a waiting label (`extra`: no build label) and no run of it is running or queued. It is not an item under Your turn.
 */
function unbuiltQuestion(e: IssueEntry, live: LiveWork): boolean {
  if (e.next.issue === undefined || !asksOwner(e.next.kind)) return false;
  if (knownIssueState(e.next.repo, e.next.issue) === "closed") return true;
  return !!e.extra && !(e.runId && live.runs.has(e.runId)) && !live.issues.has(e.key.toLowerCase());
}

/**
 * One item for each campaign that waits for its owner (#1763): its dry run ended, or it reached its spending cap. It cannot be
 * dismissed: approving the campaign ends it. The text holds no amount.
 */
export function campaignTurns(list: readonly Campaign[], nameOf: (id: string) => string): TurnSource[] {
  const out: TurnSource[] = [];
  for (const c of list) {
    const next = campaignNext(c);
    if (!next) continue;
    const since = c.stateSince;
    out.push({ key: `campaign|${c.id}|${c.state}`, next, ...(since !== undefined ? { since } : {}), stamp: since ?? "", dismissable: false, owner: c.owner, ownerName: nameOf(c.owner) });
  }
  return out;
}

/** The campaigns, or none when they cannot be read: a broken campaigns folder must not break Your turn. */
function waitingCampaigns(): TurnSource[] {
  try {
    const list = listCampaigns().filter((c) => c.state === AWAITING_APPROVAL || c.state === CAP_REACHED);
    if (list.length === 0) return [];
    const names = ownerNames();
    return campaignTurns(list, (id) => names.get(id) ?? DELETED_OWNER);
  } catch {
    return [];
  }
}

/**
 * Every current item (dismissed ones too) and the page. `unbuilt` are the questions left off it, see unbuiltQuestion. With `viewer`
 * only what the access decider (#1710) lets that account see.
 */
export function turnFor(ctx: ApiContext, now = new Date(), viewer?: Pick<User, "id" | "role">) {
  const sees = (s: TurnSource): boolean => {
    if (!viewer || !needsAccessAnswer()) return true;
    if (s.next.kind !== "campaign") return seesWork(ctx, viewer, s.next);
    const campaign = readCampaign(s.key.split("|")[1] ?? "");
    return campaign !== undefined && seesCampaign(viewer, campaign);
  };
  const cfg = ctx.config();
  const list = knownRuns(ctx);
  const tracked = ctx.watchers.tracked();
  const c = collectNext(ctx, list);
  const q = ctx.scheduler.queue();
  const briefs = ctx.scheduler.briefs();
  const work = liveWork(q, briefs);

  const fromEntry = (e: Entry): TurnSource => {
    const error = e.next.kind === "watcher_error";
    return {
      key: error ? `error|${e.watcher ?? e.next.repo}` : keyOf(e.next), next: e.next, since: e.since ?? e.seen,
      stamp: stampOf(e.since, e.next), dismissable: !error, watcher: e.watcher, prTitle: e.prTitle,
    };
  };
  // A refusal that would happen again is one item (#922): it speaks for its refused runs and for every story that waits for it.
  const refusals = activeRefusals(ctx.scheduler.refusedRuns?.() ?? [], { config: () => cfg });
  const refusedRuns = new Set(refusals.flatMap((r) => r.runIds));
  const hiddenIssues = c.issues.filter((e) => unbuiltQuestion(e, work));
  const entries = [...c.watchers, ...c.issues.filter((e) => !hiddenIssues.includes(e))];
  const sources: TurnSource[] = entries
    .filter((e) => e.next.kind !== "decision" && !(e.next.kind === "failed" && e.next.runId && refusedRuns.has(e.next.runId)))
    .map(fromEntry);
  for (const r of refusals) {
    const held = entries.filter((e) => e.next.refusal === r.hash && e.next.issue !== undefined);
    const members = [...held.map(({ next: n }) => ({ repo: n.repo, issue: n.issue, ...(n.runId ? { runId: n.runId } : {}) })), ...r.runIds.map((runId) => ({ repo: r.repo, runId }))];
    const next = nextStep("decision", { repo: r.repo, title: `${r.flow} waits for your decision` }, { refusal: r.facts });
    sources.push({ key: `refusal|${r.hash}`, next, since: r.since, stamp: r.since, dismissable: false, members });
  }

  // The circuit breaker is open: one item for the admin that goes away when it is closed. The monitor is not a tracked watcher.
  const mon = ctx.watchers.statuses().find((w) => w.source === "monitor" && w.enabled);
  const open = mon ? breakerNow() : undefined;
  if (mon && open) {
    sources.push({ key: "monitor|breaker", next: nextStep("monitor_stopped", { title: "Monitor" }, { reason: breakerWhy(open) }), since: open.since, stamp: open.since, dismissable: false, watcher: mon.id });
  }

  // An imported install waits for the owner (#1042): its monitor is paused too, which is no outage.
  const imported = importPause(process.env.FACTORY_HOME ?? factoryHome());
  if (imported) {
    const next = nextStep("import_paused", { title: "Import" }, { importedFrom: imported.host || undefined });
    sources.push({ key: "import|paused", next, since: imported.at || undefined, stamp: imported.at, dismissable: false });
  }

  // A retired install, or another install on the same repositories (#1044): the monitor is stopped on purpose.
  const retired = retiredState(process.env.FACTORY_HOME ?? factoryHome());
  const other = retired ? undefined : otherInstall(process.env.FACTORY_HOME ?? factoryHome());
  if (retired) {
    const next = nextStep("install_retired", { title: "This install" }, { retiredAs: retiredText(retired), keptUntil: retired.keepUntil.slice(0, 10) || undefined });
    sources.push({ key: "install|retired", next, since: retired.at || undefined, stamp: retired.at, dismissable: false });
  }
  if (other) {
    const next = nextStep("other_install", { repo: other.repo || undefined, title: "Another Foundry" });
    sources.push({ key: "install|other", next, since: other.at || undefined, stamp: other.at, dismissable: false });
  }

  // The monitor is off or silent: one item, told about once per outage. It can be dismissed only when it is off by choice.
  const alarm = monitorAlarm({ config: cfg, watchersOn: !imported && !retired && !other && ctx.opts?.watchers !== false, lastCheck: () => ctx.watchers.monitorLastCheck?.(), startedAt: ctx.watchers.startedAt, now });
  if (alarm) {
    const next = nextStep("monitor_silent", { title: "Monitor" }, { lastCheck: alarm.lastCheck, now, ...(alarm.off ? { monitorOff: alarm.off } : {}) });
    sources.push({ key: "monitor|silent", next, since: alarm.since, stamp: `${alarm.off ? "off" : "silent"}|${alarm.since}`, dismissable: !!alarm.off, ...(mon ? { watcher: mon.id } : {}) });
  }

  if (mon) sources.push(...monitorFindings(cfg.monitor.report_to, mon.id, now), ...heldGapStories(mon.id), ...faultHotfixTurns(cfg, ctx.opts?.repo ?? "", mon.id));
  // Faults judged "for a person" stay listed also when the monitor is off: the stored verdict still waits for a person.
  sources.push(...faultPersonTurns(cfg, mon?.id));
  // Rollback proposals after a deploy wait for the owner or an admin (#1793): one item each, on the repository page.
  sources.push(...rollbackTurns(mon?.id));
  // Jobs do not start although a slot is free, and no reason is known (the queue's watchdog, #913).
  const stuck = ctx.queueWatch?.notice();
  if (stuck) {
    const next = nextStep("held_unknown", { title: `Queue: ${stuck.jobs === 1 ? "1 job does" : `${stuck.jobs} jobs do`} not start although a slot is free` });
    sources.push({ key: "queue|stuck", next, since: stuck.since, stamp: stuck.since, dismissable: true });
  }
  // Tests of a repository changed this computer in three runs in a row: one item for the admin, until a clean run ends it.
  for (const n of homeNotices()) {
    const next = nextStep("home_changed", { repo: n.repo, title: homeChangeTitle(n) }, { homeSummary: homeChangeSummary(n), evidence: n.changes.slice(0, 5).map(homeChangeLine), lastRun: n.lastRunId });
    sources.push({ key: n.key, next, since: n.since, stamp: n.since, dismissable: true });
  }

  // A release SonarQube could not scan: one item for the admin until a scanned release ends it (#2123).
  for (const n of unscannedNotices()) {
    const next = nextStep("sonar_unscanned", { repo: n.repo, title: unscannedTitle(n.repo) }, { sonarCause: n.cause });
    sources.push({ key: n.key, next, since: n.since, stamp: n.since, dismissable: true });
  }

  // A campaign waits for its owner: the dry run ended, or the spending cap was reached (#1763).
  sources.push(...waitingCampaigns());

  // An issue closed on GitHub while its run is busy is no longer tracked: the watcher's hold is all there is.
  for (const t of tracked) {
    for (const h of t.status.holds ?? []) {
      const id = h.next.runId;
      if (h.next.kind !== "closed_elsewhere" || h.issue === undefined || !id || t.issues.some((i) => i.issue === h.issue)) continue;
      const run = list.find((r) => r.runId === id) ?? ctx.scheduler.slimOf(id);
      if (!work.runs.has(id) && run?.status !== "waiting") continue; // the run is over: nothing is left to cancel
      const since = h.since ?? (run ? runSince(run) : h.seen);
      // A queued run has no run page yet: the Runs page lists the queue, where it can be cancelled.
      const next = run ? h.next : { ...h.next, where: { label: "Runs page", url: "#/runs" } };
      sources.push({ key: keyOf(h.next), next, since, stamp: since ?? "", dismissable: true, watcher: t.watcher.id });
    }
  }

  // Runs that no tracked issue speaks for: by hand, or by a watcher that is not an issues watcher.
  const covered = new Set<string | undefined>([
    ...refusedRuns,
    ...c.issues.map((i) => i.next.runId),
    ...tracked.flatMap((t) => [...t.issues.map((i) => i.runId), ...(t.status.holds ?? []).map((h) => h.next.runId)]),
  ]);
  // Stories a watcher lists from a waiting label (every watcher, before one record per issue is kept): that listing speaks for their runs.
  const labelStories = new Set(tracked.flatMap((t) => t.issues
    .filter((i) => i.extra || (t.status.holds ?? []).some((h) => h.issue === i.issue && h.byLabel))
    .map((i) => `${t.watcher.github_repo}#${i.issue}`.toLowerCase())));
  const cutoff = now.getTime() - RECENT_MS;
  let evalIds: Set<string> | undefined;
  for (const b of briefs) {
    const recent = Date.parse(b.finishedAt ?? b.startedAt) >= cutoff;
    if (!(b.status === "waiting" || ((b.status === "failed" || b.status === "stopped") && recent))) continue;
    if (covered.has(b.runId)) continue;
    if (b.githubRepo && b.issue && labelStories.has(`${b.githubRepo}#${b.issue}`.toLowerCase())) continue;
    const origin = runOrigin(b.source);
    if (origin === "eval" || origin === "refinement") continue;
    if (origin === "unknown" && (evalIds ??= evalRunIds()).has(b.runId)) continue; // an eval run of an older version
    const run: RunSummary | undefined = list.find((r) => r.runId === b.runId) ?? ctx.scheduler.slimOf(b.runId);
    if (!run) continue;
    const plain = c.next(run);
    // A failed automatic release build says so; the key stays the usual one, so earlier dismissals still match.
    const next: NextStep = isWatcherReleaseBuild(run) && plain.kind === "failed"
      ? { ...plain, title: "Build failed — open the run", where: { label: "Open the run", url: `#/runs/${run.runId}` } }
      : plain;
    // Its watcher shows it, unless the watcher cannot: the state of the issue is unknown.
    if (origin !== "hand" && trackingWatcher(cfg.watchers, run) && !next.issueUnchecked) continue;
    const since = runSince(run);
    sources.push({ key: keyOf(plain), next, since, stamp: since, dismissable: true });
  }

  const stories = new Set<string>();
  const times: ReleaseTime[] = [];
  for (const i of c.issues) if (i.next.kind === "running") stories.add(i.key);
  for (const r of list) {
    if (r.status !== "running" || !r.vars?.github_repo || !r.vars.issue) continue;
    stories.add(`${r.vars.github_repo}#${r.vars.issue}`);
    for (const w of releaseWatchersFor(cfg.watchers, r)) if (w.at) times.push({ at: w.at, timezone: w.timezone });
  }

  const release = soonest(times, now);
  // An archived run, or a release run that a later success replaced, is not an item, whatever its source.
  const hidden = hiddenRuns(briefs);
  // The sign-in records are folded after this, so an archived run cannot keep the sign-in item there.
  const shown = foldSignIn(sources.filter((s) => (!s.next.runId || !hidden.has(s.next.runId)) && sees(s)));
  const who = ownerInfo(ctx, list);
  for (const s of shown) Object.assign(s, who(s.next.runId));
  return { ...buildTurn(shown, { dismissed: readStore(), acted: actedNow(ctx, now), building: stories.size, releaseAt: release?.at }), building: stories.size, release, unbuilt: hiddenIssues.map(fromEntry) };
}

/**
 * Every issue Your turn speaks for, the questions left off it included: the monitor reads this, so such an issue is not
 * reported as "waiting label, not listed".
 */
export function turnIssues(ctx: ApiContext, now = new Date()): { repo: string; issue: number }[] {
  const t = turnFor(ctx, now);
  const unbuilt = t.unbuilt.flatMap((s) => (s.next.issue === undefined ? [] : [{ repo: s.next.repo, issue: s.next.issue }]));
  return [...listedIssues(t.all), ...unbuilt];
}

export function yourTurn(ctx: ApiContext, viewer?: Pick<User, "id" | "role">): YourTurn {
  return turnFor(ctx, new Date(), viewer).data;
}

/**
 * Remembers a dismissal. Only a key of a current item is accepted. What is gone is kept for
 * 30 days (the holds live in memory, so right after a restart they are not there yet).
 */
export function dismissTurn(ctx: ApiContext, key: string, now = new Date()) {
  const { all, unbuilt } = turnFor(ctx, now);
  const item = all.find((i) => i.key === key);
  if (!item || !item.dismissable) throw new HttpError(404, "no such item");
  // A question left off the page can come back: its dismissal is kept like that of a current item.
  const current = new Set([...all, ...unbuilt].map((i) => i.key));
  const store: Store = {};
  for (const [k, e] of Object.entries(readStore())) {
    if (current.has(k) || now.getTime() - Date.parse(e.at) <= (e.aside ? ASIDE_KEEP_MS : KEEP_MS)) store[k] = e;
  }
  store[key] = { since: item.stamp, at: now.toISOString() };
  writeStore(store);
}

/** "Not now" on a stuck card: remembers that the failure of this record at this time is put aside. Same store and key as a dismissal. */
export function putAside(rec: NextStep, since: string, now = new Date()): void {
  const store = readStore();
  store[turnKey(rec)] = { since, at: now.toISOString(), aside: true };
  writeStore(store);
}

/** Reads the store once; the function says whether a record (at this stamp) is put aside or dismissed. */
export function asideCheck(): (rec: NextStep, since: string) => boolean {
  const store = readStore();
  return (rec, since) => store[turnKey(rec)]?.since === since;
}

/** A failed record marked `notNow` when it was put aside; any other record unchanged. */
export function withNotNow(rec: NextStep, since: string, check: (r: NextStep, s: string) => boolean): NextStep {
  return rec.kind === "failed" && check(rec, since) ? { ...rec, notNow: true } : rec;
}

/** Brings dismissed items back: the one with `key`, or all of them without a key. An unknown key is not an error. */
export function restoreTurn(key?: string): void {
  if (key === undefined) return writeStore({});
  const store = readStore();
  delete store[key];
  writeStore(store);
}

export const yourTurnRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "your-turn") return false;
  if (!seg[1] && method === "GET") {
    if (!(await indexReady(ctx, res))) return true;
    return send(res, 200, yourTurn(ctx, user)), true;
  }
  if (seg[1] === "dismiss" && !seg[2] && method === "POST") {
    const key = str(await readJson(req), "key");
    if (!(await indexReady(ctx, res))) return true;
    // an item the access decider (#1710) hides from the account answers like an unknown one
    if (needsAccessAnswer() && !turnFor(ctx, new Date(), user).all.some((i) => i.key === key)) throw new HttpError(404, "no such item");
    dismissTurn(ctx, key);
    return send(res, 200, yourTurn(ctx, user)), true;
  }
  if (seg[1] === "restore" && !seg[2] && method === "POST") {
    const body = await readJson(req);
    // Only a missing "key" restores everything; null, an empty or a non-string key is refused.
    const key = "key" in body ? str(body, "key") : undefined;
    if (!(await indexReady(ctx, res))) return true;
    restoreTurn(key);
    return send(res, 200, yourTurn(ctx, user)), true;
  }
  return false;
};

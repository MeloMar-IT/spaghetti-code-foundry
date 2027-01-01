import type { NextKind } from "./next-step.js";

/** What the glossary fills in from a record. */
export interface WordFacts {
  /** `monitor_needs_you`: a rollback proposal waits for a person (#1793). */
  rollback?: boolean;
  /** `monitor_needs_you`: the finding asks first and waits for an approval. */
  ask?: boolean;
  /** `monitor_needs_you`: a story for a gap of a postmortem was filed without the build label. */
  gap?: boolean;
  /** `monitor_needs_you`: an urgent product fault waits for "Approve hotfix" (#1805). */
  hotfix?: boolean;
  /** `monitor_needs_you`: a product fault was judged "for a person" (#1808). */
  faultPerson?: boolean;
  /** `monitor_needs_you`: the investigation says only a person can fix it. */
  person?: boolean;
  /** Label of the schedule watcher's release, e.g. "17:00" (a release without a pull request). */
  releaseAt?: string;
  /** `cancelled` / `restart`: a waiting restart paused the run before its next step. */
  paused?: boolean;
  /** Issue numbers a dependency waits for; "owner/name#12" for an issue of another repository. */
  blockers?: (number | string)[];
  /** `dependency`: issues it waits for that were closed as not planned ("owner/name#12"). */
  dropped?: string[];
  /** `dependency`: issues of other repositories it waits for whose repository has no sign-in of its own. */
  unread?: string[];
  /** `red_base`: the record is the repository card (a person must act), not a held story. */
  redProblem?: boolean;
  /** The Foundry itself failed, not the code. */
  factory?: boolean;
  /** `failed`: self-healing looks into the failure, or repaired it. */
  healing?: boolean;
  /** The words are for a user: no money, no setup. */
  user?: boolean;
  /** `failed`: a limit of the administrator stopped the run. */
  limit?: boolean;
  /** `usage_limit`: the agent is signed out. */
  signedOut?: boolean;
  /** `usage_limit`: the Foundry has no AI sign-in. */
  signIn?: boolean;
  /** `usage_limit`: the AI service could not be reached. */
  unreachable?: boolean;
  /** `user_limit`: the limit of runs per day (else the limit of runs at the same time). */
  perDay?: boolean;
  /** `user_limit`: the daily budget. */
  budget?: boolean;
  /** `user_limit`: a limit of the workspace (with `budget`: its monthly budget; else its limit of runs at the same time). */
  workspace?: boolean;
  /** `user_limit`: the monthly budget of the whole install (#786). */
  month?: boolean;
  /** `user_limit`: the disk of the data folder is nearly full. */
  disk?: boolean;
  /** `user_limit`: the run container service does not answer. */
  containers?: boolean;
  /** `user_limit`: Docker does not answer the run container service. */
  docker?: boolean;
  /** `cancelled`: cancelled while stopped, so nothing continues the run. */
  ended?: boolean;
  /** `cancelled`: the Foundry stopped the run for an update or a restart. */
  restart?: boolean;
  /** `area_lock`: the run waits for the develop branch (its merge turn), not for a code area. */
  develop?: boolean;
  /** `queued`: the run stepped aside because no test slot came free for its chain tests (#2133). */
  testSlot?: boolean;
}

interface Words {
  status: string | ((f: WordFacts) => string);
  help: string | ((f: WordFacts) => string);
}

const list = (f: WordFacts) => (f.blockers?.length ? f.blockers.map((n) => (typeof n === "number" ? `#${n}` : n)).join(", ") : "another story");
const scheduled = (f: WordFacts) => !!f.releaseAt;

// a run that a waiting restart paused has these words, as a cancelled run and as its queued resume (#1588)
const PAUSED_STATUS = "paused for an update";
const PAUSED_HELP = "The Foundry paused the run before its next step to install an update or to restart. Nothing to do — it goes on with that step by itself after the restart.";

/**
 * The words the Foundry uses. Every help text is exactly two sentences: what it means, then what
 * happens next or what to do. No ".", "!" or "?" inside a sentence (no "e.g.", no decimals).
 */
const GLOSSARY: Record<NextKind, Words> = {
  questions: { status: "waiting for you — questions", help: "The Foundry has questions about this issue before it starts. Answer them on the issue, or reply /defaults to go with the recommendations." },
  owner_action: { status: "waiting for you — something to do", help: "A question asks for something only you can do, such as adding a file, creating an account or giving access. Do it and answer on the issue — when the question names a file, the work goes on by itself once the file is there." },
  planner_questions: { status: "waiting for you — questions", help: "The planner has questions that the issue, the code and the Foundry itself cannot settle. Answer them and the work goes on." },
  approve_plan: { status: "waiting for you — risky plan", help: "The plan is risky, or you asked to check it, so coding waits for your decision. Approve it to start coding, or reject it and say what to change." },
  approve_split: { status: "waiting for you — split", help: "The issue is too big for one change, so the Foundry proposes smaller issues. Approve and it creates them and closes this one, or reject it and say what to change." },
  approval: { status: "waiting for you — approval", help: "A step of the run asks for your approval before it goes on. Approve or reject it, and the run goes on with your decision." },
  stopped: { status: "waiting for you — stopped", help: "The run stopped at a step that needs a person. Look at the run, fix what it asks for and resume it." },
  release: {
    status: (f) => (scheduled(f) ? `in develop (ships with the ${f.releaseAt} release)` : "waiting for you — release pull request"),
    help: (f) => (scheduled(f)
      ? `The work is finished and waits for the ${f.releaseAt} release. Nothing to do now — the release pull request then brings it to main.`
      : "A release pull request brings finished work to main, and this one is not merged yet. Merge it and the Foundry goes on."),
  },
  dependency: {
    status: (f) => (f.unread?.length ? `waiting for you — ${f.unread.join(", ")} could not be read` : f.dropped?.length ? `waiting for you — ${f.dropped.join(", ")} closed as not planned` : `waiting for ${list(f)}`),
    help: (f) => (f.unread?.length
      ? `It needs ${f.unread.join(", ")}, and the Foundry may not read it because that repository has no sign-in of its own. Give the repository a sign-in under My repositories, or take it out of Depends on once it is done, and the story goes on.`
      : f.dropped?.length
      ? `It needs ${f.dropped.join(", ")}, and that was closed as not planned, so it never counts as done. Reopen it, close it as completed, or change the dependency, and the story goes on.`
      : `It needs ${list(f)} to be done first. Nothing to do — it starts by itself after that.`),
  },
  red_base: {
    status: "waiting — the base branch has failing tests",
    help: (f) => (f.redProblem
      ? "The tests on the base branch fail and no fix story could be made. Fix the failing tests, or write a story that lists them."
      : "The tests on the base branch fail, so this story waits. Nothing to do — it starts by itself when a new commit lands."),
  },
  one_at_a_time: { status: "waiting for another run", help: "Only one run at a time works here, and another run is active. Nothing to do — it starts when that run is finished." },
  area_lock: {
    status: (f) => (f.develop ? "waiting for develop" : "waiting for another run in the same code"),
    help: (f) => (f.develop
      ? "Another run is merging into develop and testing it, and only one run does that at a time. Nothing to do — it goes on when that run has pushed develop or given up its turn."
      : "Another run is changing the same part of the code. Nothing to do — it goes on when that run is finished."),
  },
  usage_limit: {
    status: (f) => (f.signIn ? (f.user ? "waiting for the sign-in" : "paused — no AI sign-in") : f.signedOut ? "paused — signed out" : f.unreachable ? "paused — AI service not reachable" : "paused — usage limit"),
    help: (f) => (f.signIn
      ? (f.user
        ? "The Foundry has no AI sign-in, and only an admin can set it. Nothing to do — it goes on by itself once it is set."
        : "The Foundry has no AI sign-in, so AI steps cannot run. Run claude setup-token, then scf auth set-token — the run then goes on by itself.")
      : f.signedOut
      ? "The Foundry is signed out of its AI account. Sign in again — the run then goes on by itself."
      : f.unreachable
        ? "The AI service could not be reached. Nothing to do — the Foundry tries again later."
        : "The usage limit of the AI account is reached. Nothing to do — the Foundry tries again after the limit resets."),
  },
  sign_in: {
    status: "waiting for you — AI sign-in",
    help: "The Foundry has no AI sign-in, so AI jobs wait in the queue and runs that need it are paused. Run claude setup-token, then scf auth set-token — the work then goes on by itself.",
  },
  daily_budget: {
    status: (f) => (f.user ? "paused — the administrator's limit was reached" : "paused — daily budget"),
    help: (f) => (f.user ? "The administrator's limit for today is reached. Nothing to do — it goes on tomorrow." : "Today's budget is used up. Nothing to do — it goes on tomorrow."),
  },
  project_limit: {
    status: "paused — the project's limit for today is reached",
    help: "This project did as much work today as its daily limit allows. Nothing to do — it goes on by itself tomorrow.",
  },
  user_limit: {
    status: (f) => (f.disk
      ? "waiting — the disk is nearly full"
      : f.containers
      ? "waiting — the run container service is not running"
      : f.docker
      ? "waiting — Docker is not running"
      : f.month
      ? (f.user ? "waiting — the limit for this month is reached" : "waiting — this month's budget")
      : f.workspace
      ? (f.user
        ? (f.budget ? "waiting — your workspace's limit for this month is reached" : "waiting — your workspace's limit of runs at the same time is reached")
        : (f.budget ? "waiting — the workspace's monthly budget" : "waiting — the workspace's limit of runs at the same time"))
      : f.user
      ? (f.budget || f.perDay ? "waiting — your limit for today is reached" : "waiting — your limit of runs at the same time is reached")
      : (f.budget ? "waiting — the owner's daily budget" : f.perDay ? "waiting — the owner's limit of runs per day" : "waiting — the owner's limit of runs at the same time")),
    help: (f) => (f.disk
      ? "The disk of the data folder has less free space than the limit allows, so no new run starts. Free some disk space — the run then starts by itself."
      : (f.containers || f.docker) && f.user
      ? "The Foundry cannot start run containers right now, so no new run starts. Nothing to do — it starts by itself when the service is back."
      : f.containers
      ? "The run container service does not answer, so no new run starts. Start it with scf containers install, or scf containers — the run then starts by itself."
      : f.docker
      ? "Docker does not answer the run container service, so no new run starts. Start Docker — the run then starts by itself."
      : f.month
      ? (f.user
        ? "The administrator's limit for this month is reached. Nothing to do — it goes on by itself next month."
        : "This month's budget is used up. Nothing to do — it goes on next month, or sooner when the limit is raised.")
      : f.workspace
      ? (f.budget
        ? (f.user
          ? "Your workspace used as much this month as the administrator allows. Nothing to do — it goes on by itself next month."
          : "The workspace's budget for this month is used up. Nothing to do — it goes on next month, or sooner when the limit is raised.")
        : (f.user
          ? "As many runs of your workspace are working at the same time as the administrator allows. Nothing to do — it starts by itself when one of them ends."
          : "As many runs of the workspace are working at the same time as its limit allows. Nothing to do — it starts when one of them ends, or sooner when the limit is raised."))
      : f.budget
      ? (f.user
        ? "The administrator's limit for today is reached. Nothing to do — it goes on by itself tomorrow."
        : "The owner's daily budget is used up. Nothing to do — it goes on tomorrow, or sooner when you raise the budget on the Users page.")
      : f.user
      ? (f.perDay
        ? "You started as many new runs today as the administrator allows. Nothing to do — it starts by itself tomorrow."
        : "As many of your runs are working at the same time as the administrator allows. Nothing to do — it starts by itself when one of your runs ends.")
      : (f.perDay
        ? "The owner started as many new runs today as their limit allows. Nothing to do — it starts tomorrow, or sooner when you raise the limit on the Users page."
        : "As many runs of the owner are working at the same time as their limit allows. Nothing to do — it starts when one of them ends, or sooner when you raise the limit on the Users page.")),
  },
  checking: { status: "checking for questions", help: "The Foundry reads the new issues and looks for questions only you can answer. Nothing to do — an issue without questions starts after the check." },
  starting: { status: "starting soon", help: "Nothing is in the way, it only waits for the watcher's next check. Nothing to do — it starts by itself." },
  budget_first: { status: "waiting — reliability work goes first", help: "A reliability target has used its error budget, so bug stories and stories of a reliability epic are built before feature stories. Nothing to do — it starts by itself when the target is back within budget, or when an admin sets an override." },
  bug_first: { status: "waiting — a bug story goes first", help: "A story with a bug label is repaired before other work. Nothing to do — it goes on by itself after that." },
  capped: { status: "waiting — fewer runs at once for now", help: "A helper lowered the number of runs at the same time for a while, because the machine is busy or a usage limit is near, or this computer has room for fewer run containers. Nothing to do — it starts by itself when there is room." },
  decision: { status: "waits for your decision", help: "Autonomy or a policy refused an action, and the next run would be refused the same way. Make the change shown on Your turn, or archive the refused runs, and the work goes on by itself." },
  held_unknown: { status: "held, reason unknown", help: "The Foundry keeps it back, but no known reason applies: no bug story, lock, limit, cap or restart. The monitor reports it — look at the queue on the Runs page." },
  queued: {
    status: (f) => (f.testSlot ? "waiting for a test slot" : "queued"),
    help: (f) => (f.testSlot
      ? "No test slot was free for the chain tests of this story, so the run stepped aside. Nothing to do — it goes on with the chain tests by itself."
      : "It waits in the queue until a run finishes. Nothing to do — it starts by itself."),
  },
  running: { status: "working", help: "The Foundry is working on it right now. Nothing to do — you can follow it on the run page." },
  interrupted: { status: "interrupted", help: "The run was cut off, for example by a restart of the server. A watched issue, and a chore, CI, pull request, release-build or pre-check run that a watcher started, resumes by itself at the next check; any other run you resume on its page." },
  cancelled: {
    status: (f) => (f.ended ? "cancelled — nothing to do" : f.paused ? PAUSED_STATUS : f.restart ? "stopped for an update or a restart" : "cancelled"),
    help: (f) => (f.paused
      ? PAUSED_HELP
      : f.restart
      ? "The Foundry stopped the run to install an update or to restart. A watched issue goes on by itself after the restart, any other run you resume on its page if it did not go on."
      : f.ended
      ? "Someone cancelled the run while it was stopped, so nothing continues it. Nothing to do — resume it on its page if you still want the work."
      : "Someone cancelled the run. Nothing resumes it by itself, also on a watched issue (it gets the failed label): resume it on its page, or remove the failed label to start over."),
  },
  parked: { status: "parked — not tracked by a watcher", help: "The issue no longer has the trigger label, so no watcher follows it and nothing continues the run. Nothing to do — add the trigger label again and the story starts over with a new run." },
  epic: { status: "epic — its stories are built one by one", help: "The issue has the epic label or a list of stories, so the Foundry builds its stories and starts no run for the epic itself. Nothing to do — if it is not an epic, remove the epic label or the list of stories." },
  failed: {
    status: (f) => (f.healing ? "failed — the Foundry looks into it" : f.user && f.limit ? "stopped — the administrator's limit was reached" : "failed"),
    help: (f) => {
      if (f.healing) return "A step failed. The Foundry looks into the failure by itself and asks you only if it needs you.";
      if (f.user && f.limit) return "The administrator's limit for one run was reached, so the run stopped. Ask the administrator, then start a new run.";
      if (f.user && f.factory) return "The Foundry itself failed, not the code. Ask the administrator, then start over or resume the run.";
      return f.factory
        ? "The Foundry itself failed, not the code: a blocked command, a marker it could not read or a broken setting. Follow the suggested fix, then start over or resume the run."
        : "A step failed and the run could not go on. Fix the cause if needed, then start over or resume the run at the failed step.";
    },
  },
  watcher_error: { status: "watcher error", help: "The watcher could not do its check, so its issues do not move. Look at the error on the Watchers page and fix the cause, it then tries again at the next check." },
  monitor_stopped: { status: "bug stories stopped", help: "The monitor stopped making bug stories, because many new problems appeared at once or its fixes kept failing. Look at what went wrong, then switch bug stories on again on the Watchers page." },
  monitor_silent: { status: "monitor not running", help: "The monitor is off or has not finished a check for 2 hours. Self-repair, SLO checks and CI watching do not run until it works again." },
  monitor_needs_you: {
    status: (f) => (f.rollback ? "waiting for you — approve a rollback" : f.faultPerson ? "waiting for you — only a person can fix it" : f.hotfix ? "waiting for you — approve a hotfix" : f.person ? "waiting for you — only a person can fix it" : f.gap ? "waiting for you — a story for a gap" : f.ask ? "waiting for you — approve a change" : "waiting for you — two fixes did not work"),
    help: (f) => f.rollback
      ? "The checks of an environment failed twice in a row after a deploy. The Foundry proposes to roll it back to the last good deploy, and does nothing until you decide. Open the repository page and press Roll back…, or Dismiss."
      : f.faultPerson
      ? "The Foundry looked at a fault your product reported and found that no change of the code fixes it. Open the fault to read what a person should do, then dismiss the item. It shows again when the fault is looked at again."
      : f.hotfix
      ? "A product fault is urgent. Its bug story waits for you: approve a hotfix to put the fix straight on main, or build it as a normal bug. Open the fault to decide."
      : f.person
      ? "The monitor looked at the problem and found that no change of the code fixes it. Do what the item says, then press Make a bug story if it still occurs, or mute the finding on the Watchers page."
      : f.gap
      ?"A postmortem showed a gap and the Foundry filed a story for it, but the autonomy level of the repository does not let it be built. Add the build label to the story to have it built, or raise the level."
      : f.ask
      ? "The monitor found a problem it does not fix alone. Read the change it would make, then press Approve to make the bug story, or mute the finding on the Watchers page."
      : "The monitor made two bug stories for this problem and it is still there, so it makes no third. Press Try again to let it try once more, or mute the finding, on the Watchers page.",
  },
  import_paused: { status: "waiting for you — confirm the import", help: "A bundle of another computer was imported. Watchers, schedules and queued runs wait until an administrator confirms, so that two Foundries never work on the same repositories." },
  install_retired: { status: "retired — the work moved to another computer", help: "This install was retired: watchers, schedules, queued runs and helpers do not run and the data is read-only. An administrator can make it active again." },
  campaign: { status: "waiting for you — a campaign", help: "A campaign waits for you: its dry run is finished, or it reached its spending cap. Approve it or raise its cap, and it files the next stories by itself." },
  other_install: { status: "waiting for you — another Foundry is at work", help: "A recent status comment on a watched repository was written by another install. The watchers wait until an administrator has stopped one of the two, so that two Foundries never work on the same repositories." },
  sonar_unscanned: { status: "waiting for you — SonarQube did not scan", help: "The daily release could not scan develop with SonarQube, so it went on without a scan. Do what the item says in Settings; the next release that is scanned removes the item." },
  home_changed: { status: "waiting for you — tests changed this computer", help: "Tests of this repository changed the home folder or the Keychain in three runs in a row. Make the tests use a temporary home folder and a fake Keychain; a run that changes nothing removes the item." },
  watcher_stale: { status: "watcher silent", help: "The watcher has not finished a check for a long time, so its issues do not move. Press Check now on the Watchers page." },
  closed_elsewhere: { status: "closed on GitHub, run still busy", help: "The issue was closed on GitHub, but its run is still working and nothing was changed. Cancel the run on its page if the work is no longer wanted." },
  issue_closed: { status: "issue closed", help: "The issue is closed on GitHub, so nothing is left to do for this run. Reopen the issue if you still want the work." },
  chore_late: { status: "schedule run late", help: "A daily schedule run such as the release has not started an hour after its time. The line says why, and it goes away when the run starts; a run that only waits for another schedule run that is working is listed after 6 hours." },
  restart: {
    status: (f) => (f.paused ? PAUSED_STATUS : "restarting soon"),
    help: (f) => (f.paused ? PAUSED_HELP : "The server waits to restart and starts nothing new until then. Nothing to do — it restarts when the active runs are done."),
  },
  superseded: { status: "replaced by a newer run", help: "A newer run took over the same work. Nothing to do with this run." },
  done: { status: "done", help: "The work is finished. Nothing to do." },
};

export const KINDS = Object.keys(GLOSSARY) as NextKind[];

const pick = (v: string | ((f: WordFacts) => string), f: WordFacts) => (typeof v === "function" ? v(f) : v);

/** The short plain status name of a kind. */
export function statusName(kind: NextKind, facts: WordFacts = {}): string {
  return pick(GLOSSARY[kind].status, facts);
}

/** Two sentences: what it means, and what happens next or what to do. */
export function statusHelp(kind: NextKind, facts: WordFacts = {}): string {
  return pick(GLOSSARY[kind].help, facts);
}

export type WatcherStateName = "active" | "error" | "disabled" | "paused";

/** A watcher's own state, in the same words as a record: `name`, plain `status` and two-sentence `help`. */
export interface WatcherState { name: WatcherStateName; status: string; help: string }

const WATCHER_STATES = {
  active: { status: "active", help: "The watcher checks GitHub on its schedule and starts runs. Nothing to do — it works by itself." },
  disabled: { status: "disabled", help: "The watcher is switched off, so it checks nothing and starts nothing. Enable it on the Watchers page when you want it to work again." },
  paused: { status: "paused: the owner is blocked", help: "The owner of this repository is blocked, so the watcher checks nothing and starts nothing. It starts again when the account is unblocked; until then another problem of the watcher is not shown." },
} as const;

/** The words for a watcher's state (active, error or disabled). An error uses the "watcher error" words. */
export function watcherState(name: WatcherStateName): WatcherState {
  if (name === "error") return { name, status: statusName("watcher_error"), help: statusHelp("watcher_error") };
  return { name, ...WATCHER_STATES[name] };
}

/** The default names of the status labels. */
export const STATUS_LABEL_NAMES = {
  working: "factory:working",
  done: "factory:done",
  needsInfo: "factory:needs-info",
  waiting: "factory:waiting-approval",
  failed: "factory:failed",
  queued: "factory:waiting",
} as const;

/** Descriptions of the labels on GitHub (at most 100 characters each). */
export const LABEL_WORDS = {
  queued: "Waiting for its turn — nothing to do. The Foundry starts or continues it by itself.",
  working: "The Foundry is working on this issue. Nothing to do — it continues by itself.",
  done: "Done — the Foundry finished this issue. Nothing to do.",
  needsInfo: "Waiting for you — questions. Answer the Foundry on the issue, or reply /defaults.",
  waiting: "Waiting for you — approval. Reply /approve or /reject to the Foundry on the issue.",
  failed: "Failed — the Foundry could not finish this. Remove the label to start over, or resume the run.",
  trigger: "Add this label to let the Foundry work on the issue. Remove it and nothing new starts.",
  review: "Add this label to check the plan yourself. The Foundry then waits for your /approve.",
  triggerReview: "Add this label to let the Foundry work on the issue. It waits for your /approve of the plan.",
} as const;

/** What the Foundry fixes alone (`auto`) and what it asks the owner about first (`ask`). Imports nothing, so anything can use it. */
export type RepairClass = "auto" | "ask";
export const REPAIR_CLASSES: readonly RepairClass[] = ["auto", "ask"];
export const isRepairClass = (x: unknown): x is RepairClass => x === "auto" || x === "ask";

/** The rule in two sentences, for the app and the user guide. */
export const REPAIR_RULE =
  "The Foundry fixes a problem alone when the fix can be undone and touches only its own work. It asks you first for governance, security, secrets, force pushes, deleting data, merging or releasing to main, spending limits and turning a check off, except where you already agreed by turning on Hotfixes, the daily release or automatic demotion. One exception to secrets and to rewriting commits: values shaped like secrets, only in test files of commits that are not pushed yet, are replaced by fake ones, once per run.";

/** The names of the automatic repairs; each one writes a line to the repair log (repair-log.ts). */
export const REPAIR_NAMES = ["retry-after-time-limit", "bug-story", "lower-autonomy", "start-service", "restart-wedged-server", "safe-restart", "correct-labels", "completed-dependency", "memory-restart", "hotfix-merge", "rerun-detectors", "retry-load-sensitive-test", "unread-dependency", "ci-bug-story", "test-values-faked", "develop-kept-moving", "conflict-tree-clean", "conflict-tree-left", "close-bot-pr", "release-held", "ask-foundry-action", "self-heal-action"] as const;
export type RepairName = (typeof REPAIR_NAMES)[number];

export interface Repair { name: RepairName; repair: RepairClass; description: string; where: string }

/** The automatic repairs the Foundry does today. */
export const REPAIRS: readonly Repair[] = [
  { name: "retry-after-time-limit", repair: "auto", where: "src/engine/auto-retry.ts", description: "A story run that ran out of time stops instead of failing, and the watcher starts it again." },
  { name: "bug-story", repair: "auto", where: "src/monitor/report.ts", description: "A problem that lasts gets one bug story on GitHub, which the watcher builds first." },
  { name: "lower-autonomy", repair: "auto", where: "src/governance/auto-demote.ts", description: "When automatic demotion is on, a new qualifying serious finding lowers the named component by one autonomy level." },
  { name: "start-service", repair: "auto", where: "src/services/supervisor.ts", description: "A managed service that is not running is started again." },
  { name: "restart-wedged-server", repair: "auto", where: "src/ops/watchdog.ts", description: "When the queue or the watchers stand still while work is ready, the watchdog restarts the server, at most once in 24 hours." },
  { name: "safe-restart", repair: "auto", where: "src/server/api-restart.ts", description: "After a new version, a moved data folder or a changed setting, the server restarts once no run is active." },
  { name: "correct-labels", repair: "auto", where: "src/queue/watcher.ts", description: "An issue's status label that does not match its newest run is corrected, and a needs-info label next to the queued label keeps only needs-info." },
  { name: "completed-dependency", repair: "auto", where: "src/queue/deps.ts", description: "A dependency on an issue closed as completed counts as done." },
  { name: "memory-restart", repair: "auto", where: "src/memory-watch.ts", description: "When the server's memory stays above its limit, it restarts at the next safe moment." },
  { name: "hotfix-merge", repair: "auto", where: "scripts/build-flows.mjs", description: "With Hotfixes on, a bug story is merged into main and then into develop." },
  { name: "rerun-detectors", repair: "auto", where: "src/monitor/blind.ts", description: "When a measure stands still and no detector reports it, the monitor logs the state of every detector and runs them again." },
  { name: "retry-load-sensitive-test", repair: "auto", where: "src/self-update-rerun.ts", description: "In a self-update, failed test files run again on their own, and load-sensitive ones do not fail the update." },
  { name: "unread-dependency", repair: "auto", where: "src/queue/cross-deps.ts", description: "A dependency on an issue of another repository that cannot be read, but is known to be closed, counts as done." },
  { name: "ci-bug-story", repair: "auto", where: "src/ci-watch.ts", description: "A GitHub CI workflow that fails twice in a row on develop or main gets one bug story, closed again when it is green." },
  { name: "test-values-faked", repair: "auto", where: "tools/secret-scan", description: "When the push scan blocks a run only for values in test files of commits not pushed yet, they are replaced by fake ones and pushed again, once per run." },
  { name: "develop-kept-moving", repair: "ask", where: "scripts/build-flows.mjs", description: "When develop moved three times before a run could push, the run waits for a quiet moment, tries once more, then stops and asks you." },
  { name: "conflict-tree-clean", repair: "auto", where: "scripts/build-flows.mjs", description: "When the agent that resolves merge conflicts ends without a result, the Foundry checks the work tree; a clean merge is committed and goes on to the tests." },
  { name: "conflict-tree-left", repair: "ask", where: "scripts/build-flows.mjs", description: "When the agent that resolves merge conflicts ends without a result and conflicts or conflict markers are left, the run stops and asks you." },
  { name: "close-bot-pr", repair: "auto", where: "src/bot-prs.ts", description: "A pull request of a dependency-update bot is closed and its branch deleted, in a repository set to close them." },
  { name: "release-held", repair: "auto", where: "scripts/build-flows.mjs", description: "When develop's tests or GitHub CI are red, the release to main is held and one fix story is filed for the red commit." },
  { name: "ask-foundry-action", repair: "auto", where: "src/server/help-alone.ts", description: "With acting alone on, Ask Foundry resumes a failed run or restarts a failed story that a person asked it to, without a press." },
  { name: "self-heal-action", repair: "auto", where: "src/server/help-self-heal-act.ts", description: "With acting alone on, the Foundry resumes (from the failed step or an earlier one) or retries a failed run it looked into, corrects its story's label or files a story." },
];

export const isRepairName = (x: unknown): x is RepairName => REPAIRS.some((r) => r.name === x);

export const repairClassOf = (name: string | undefined): RepairClass | undefined => REPAIRS.find((r) => r.name === name)?.repair;

/** The names of entries without a valid class (empty when all are fine). */
export function invalidRepairClasses(list: readonly { name: string; repair?: unknown }[]): string[] {
  return list.filter((e) => !isRepairClass(e.repair)).map((e) => e.name);
}

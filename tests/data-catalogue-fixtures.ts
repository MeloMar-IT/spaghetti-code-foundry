// What test files put in a data folder themselves and the Foundry never writes there. The check of
// tests/setup-data-catalogue.ts leaves out exactly these paths, only for the named file (tests/<name>.test.ts).
// Never add a path that the code under test writes: that one needs an item in src/data/catalogue.ts.

/** A folder or a link in the place of a file (or the reverse), to make a read or a write fail. */
const wrongKind: Record<string, string[]> = {
  "account-work": ["users.json"],
  "ai-accounts": ["audit.jsonl"],
  "ai-token": ["ai-token.json"],
  "notice-log-start": ["notices.json"],
  "environments-smoke-service": ["audit.jsonl"],
  "product-fault-stories-chain": ["product-faults.stories.json", "product-faults.stories.json.aside"],
  "sonar-token": ["sonar-token.json"],
  // a folder in the place of the deliveries file, so the save of dropped tickets fails (#2045)
  "webhooks-resume": ["webhook-deliveries.json"],
  "api-restart": ["monitor-repairs.jsonl"],
  "auto-retry": ["monitor-repairs.jsonl"],
  "break-glass": ["audit.jsonl"],
  "controller-rollback": ["audit.jsonl"],
  "copilot-token-pending": ["audit.jsonl", "copilot-token-pending.json.tmp"],
  // a folder in the place of the audit log, so the line of an async change cannot be written (#1779)
  // and a folder in the place of the tool file, so a leftover cannot be removed (#2039)
  "copilot-token-async": ["audit.jsonl", "copilot-token-tool.json"],
  "deploy-token": ["audit.jsonl", "deploy-token-pending.json.tmp"],
  "deploy-token-recovery": ["audit.jsonl", "deploy-token-pending.json.tmp"],
  "environments-config": ["audit.jsonl"],
  // a folder in the place of deploys.json, so the stored deploys cannot be read (#1895)
  "environments-deploy-find": ["deploys.json"],
  "deploy-api": ["deploys.json"],
  "feed-api": ["feed.json"],
  "issue-list": ["issue-lists"],
  // A file where the campaigns folder belongs, to make the store fail.
  "campaigns-store": ["campaigns"],
  "campaigns-api": ["campaigns"],
  // a folder in the place of the audit log, so the accept line of a stop or take-back cannot be written (#1766)
  "campaigns-control": ["audit.jsonl"],
  "keychain-doctor": ["credentials.json"],
  // a folder in the place of the monitor log, so the line of a made story cannot be appended (#2044)
  "monitor-story-place": ["monitor-log.jsonl"],
  "mail-intents": ["audit.jsonl"],
  // a folder in the place of the audit log, and of the temporary file of second-factors.json, to make a write fail (#1704)
  "second-factors": ["audit.jsonl", "second-factors.json.tmp"],
  "second-factor-sign-in": ["second-factors.json.tmp"],
  // The real files moved aside while a folder takes their place.
  "mail-audit-trail": ["audit.jsonl", "mail-intents.json", "audit.jsonl.aside", "mail-intents.json.aside"],
  "metrics-sharing-api": ["audit.jsonl"],
  // a folder in the place of the audit log, to make its write fail (#1805)
  "product-fault-hotfix": ["audit.jsonl"],
  monitor:["monitor-repair-state.json"],
  "monitor-cli": ["step-stats.1.jsonl"],
  "notices-api": ["notices.json"],
  "run-gate": ["issue-states"],
  "service-accounts-api": ["audit.jsonl"],
  // A file where the folder of the saved copies belongs, to make the copy fail.
  service: ["service-backup"],
  "skill-auto-approve": ["audit.jsonl"],
  "user-delete": ["audit.jsonl"],
  // A folder in the place of a record file (it cannot be read), and the real pending file moved aside meanwhile.
  "reliability-alerts": ["reliability-alerts.json", "reliability-alerts-pending.json", "reliability-alerts-pending.json.kept"],
  // The same, for the plugin and failed files, and files an older build or a stop would leave.
  "reliability-alerts-record": ["reliability-alerts.json", "reliability-alerts-plugin.json", "reliability-alerts-pending.json", "reliability-alerts-failed.json"],
  "user-view": ["queue.json"],
  "watch-issue-list": ["issue-lists"],
  "watch-labels": ["monitor-repairs.jsonl"],
  // Links where a workspace's folders belong, to check that they cannot lead outside the data folder.
  "workspace-isolation": ["workspaces/team-a/cache", "workspaces/team-a/agent-java"],
  "audit-actions": ["audit.jsonl"],
  "audit-api": ["audit.jsonl"],
  "audit-purge": ["audit.jsonl"],
  auth: ["users.json", "sessions.json", "audit.jsonl"],
  "autonomy-change": ["audit.jsonl"],
  "identity-server": ["audit.jsonl"],
  "metrics-sharing": ["audit.jsonl"],
  "onboarding-agents-store": ["onboarding", "config.yaml"],
  "password-change": ["audit.jsonl"],
  "password-link": ["audit.jsonl"],
  "promotion-home": ["promotions"],
  "repair-log-sites": ["monitor-repairs.jsonl"],
  "server-turn-actions": ["audit.jsonl"],
  "service-late-line": ["audit.jsonl"],
  "service-line-write": ["audit.jsonl"],
  sessions: ["sessions.json"],
  "user-rules": ["audit.jsonl"],
  "users-api": ["audit.jsonl", "queue.json"],
  // A folder in the place of repos.json, and the real file moved aside, to make the file unreadable.
  permissions: ["repos.json", "repos.json.aside"],
};

/** The test keeps its own repositories, link targets and scratch files in the data folder. */
const scratch: Record<string, string[]> = {
  "analyst-tune": ["repo"],
  "audit-api": ["real"],
  "auto-demote": ["run-r1"],
  "evidence-api": ["repo"],
  "evidence-privacy": ["repo"],
  "local-repo": ["work"],
  pictures: ["src.png", "wd", "link.png", "first", "last", "live", "understand", "ended"],
  "policy-restore": ["outside.json"],
  "promotion-records": ["target.json"],
  redact: ["p.log", "go"],
  "run-owner": ["run", "target"],
  "services-update": ["a.out", "b.out", "c.out", "n.out", "svc.mjs", "svc.mjs.sig"],
  "skill-lifecycle": ["elsewhere"],
  "start-hold": ["repo"],
  "starter-create": ["inside"],
  "watcher-move": ["cfg"],
  "workspace-sandbox-run": ["repo", "users-copy.json"],
  "security-learn-sandbox-run": ["repo"],
  workspaces: ["repo", "queue-frozen.json", "queue-frozen.json.story-start", "repo-frozen", "repo-ro", "repo-ro2", "queue-of.json", "queue-of.json.story-start", "repo-of"],
  // FACTORY_HOME is also the fake home folder of a test here.
  "home-process": [".claude-factory"],
  // The route test puts an unknown file in its data folder on purpose, to see it listed.
  "data-inventory": ["stray.txt"],
};

/** Both of the above. */
const both: Record<string, string[]> = {
  "audit-purge": ["x.dat", "real.jsonl"],
  audit: ["target", "x.jsonl", "audit.jsonl"],
  autonomy: ["auth.lock", "real.json", "other.json"],
  "monitor-guard": ["monitor-guard.json.broken", "monitor-guard.json", "plain", "monitor-log.1.jsonl"],
  "policy-break-glass": ["policy-break-glass.json", "outside.txt", "audit.jsonl"],
  "promotion-governance": ["real.yaml", "promotions", "tool-profiles"],
  "runs-archive": ["outside", "runs-archive"],
  "services-supervisor": ["out.jsonl", "out.jsonl.child", "bad", "services"],
  services: ["bin", "d", "link", "services-accounts.json"],
  "skill-lock": ["skills.lock.json.real", "skills.lock.json", ".claude-factory", ".spaghetti-code-foundry"],
  telemetry: ["target", "telemetry/events-2026-01-29.jsonl", "telemetry/notes.txt", "telemetry"],
  "usage-hub": ["usage", "target.txt"],
  users: ["a", "users.json"],
  "workspace-folders": ["elsewhere", "workspaces", "other", "workspaces/team-x", "workspaces/team-y", "workspaces/team-a", "workspaces/team-a/locks", "workspaces/team-a/runs", "repo", "new-home", "old-home"],
  "workspace-skills-run": ["repo", "workspaces/team-a/skills"],
  "workspace-skills": ["shared", "workspaces/team-a/skills"],
};

const groups = [wrongKind, scratch, both];
export const MADE_BY_TEST: Readonly<Record<string, string[]>> = Object.fromEntries(
  [...new Set(groups.flatMap((g) => Object.keys(g)))].map((file) => [file, groups.flatMap((g) => g[file] ?? [])]),
);

// test-budget: the whole chain in one case (a server, two monitor checks and a full issue-gitflow run with real git), about 30 s on a quiet machine; the decisions are unit tests in product-fault-hotfix.test.ts.
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addCredential } from "../src/credentials/store.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import type { Monitor } from "../src/monitor/monitor.js";
import { withAuthLock } from "../src/auth/store.js";
import { saveFaultInvestigation } from "../src/product-faults/store.js";
import { readFaultStories } from "../src/product-faults/story-files.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs } from "./helpers/session.js";

// The whole chain of #1805 with the fakes: a signed critical alert for a test application gives one story with the cause and the
// evidence and no labels; a person's approval puts the hotfix label and the build label on it at the next monitor check; the
// unchanged issue-gitflow then takes the hotfix path: the fix commit lands on main of the fake remote and the story is closed.
// (The hotfix path pushes main directly: there is no pull request.)

const REPO = "acme/app";
const TOKEN = "placeholder-alert-token-not-real-0001";
const FAKES = ["FAKE_CODEX_VERDICT", "FAKE_CODEX_PLAN_VERDICT", "FAKE_CODEX_CODE_VERDICT", "FAKE_SIZE", "FAKE_AREAS", "FAKE_RISK", "FAKE_GH_COMMENTS", "FAKE_ISSUE_PLAN", "FAKE_GH_FAIL", "FAKE_GH_FAIL_LABELS", "FAKE_FORCED_SPLIT"];
const ENV = ["FACTORY_HOME", "FACTORY_NO_MONITOR_MODEL", "FACTORY_CODEX_BIN", "FACTORY_LOCK_DIR", "FAKE_GH_STORIES", "FAKE_GH_REPO_VISIBILITY", "FAKE_GH_ISSUE_LABELS", "AREA_LOCK_POLL_MS", ...FAKES];

describe("an urgent product fault goes the hotfix path after a person approves", { timeout: 240_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  let kc: FakeKeychain;
  let home: string;
  let saved: Record<string, string | undefined>;
  let config: Config;
  let close: (() => void) | undefined;

  beforeEach(() => {
    kc = fakeKeychain();
    gh = fakeGithub();
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    for (const k of FAKES) delete process.env[k];
    delete process.env.FACTORY_NO_MONITOR_MODEL;
    home = mkdtempSync(join(gh.tmp, "data-"));
    mkdirSync(home, { recursive: true });
    Object.assign(process.env, {
      FACTORY_HOME: home, FACTORY_CODEX_BIN: join(process.cwd(), "tests/fixtures/fake-codex.mjs"), FACTORY_LOCK_DIR: join(gh.tmp, "locks"),
      FAKE_GH_STORIES: "1", FAKE_GH_REPO_VISIBILITY: "private", AREA_LOCK_POLL_MS: "100",
    });
    delete process.env.FAKE_GH_ISSUE_LABELS;
    const settings = {
      hotfix_to_main: true, protected_branches: ["main"], concurrency: 3,
      watchers: [{ id: "mon", source: "monitor", every: "5m" }, { id: "app", source: "issues", github_repo: REPO, every: "1h", flow: "issue-gitflow", label: "Factory_go" }],
      product_signals: { repositories: { [REPO]: { webhook: { secret: "app-alerts" } } } },
      monitor: { cooldown_minutes: 0 },
    };
    writeFileSync(join(home, "config.yaml"), JSON.stringify(settings)); // JSON is YAML
    config = ConfigSchema.parse(settings);
  });
  afterEach(() => {
    close?.();
    close = undefined;
    gh.restore();
    kc.remove();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  /** One normal check of the monitor of a manager that has the issues watcher of the repository. */
  async function check(): Promise<void> {
    const manager = new WatcherManager({ scheduler: new Scheduler({ runsDir: join(home, "runs"), config: () => config }), config: () => config, runsDir: join(home, "runs"), repo: gh.tmp, log: () => {}, claudeBin });
    manager.sync();
    const monitor = (manager as unknown as { monitor: { monitor: Monitor } }).monitor.monitor;
    try {
      await monitor.busy();
      await monitor.tick(true);
    } finally {
      manager.stopAll();
      await monitor.busy();
    }
  }
  const issues = (): { number: number; title: string; body: string; state: string; labels: ({ name: string } | string)[] }[] =>
    JSON.parse(readFileSync(`${join(gh.tmp, "gh.log")}.issues.json`, "utf8")) as ReturnType<typeof issues>;
  const labelsOf = (n: number): string[] => (issues().find((i) => i.number === n)?.labels ?? []).map((l) => (typeof l === "string" ? l : l.name));

  it("one story with the cause and the evidence, no labels until a person approves, then the fix is on main and the story is closed", async () => {
    const server = await startTestServer({ repo: gh.tmp, runsDir: join(home, "runs"), claudeBin, watchers: false });
    close = server.close;
    const admin = await signInAs(server.base);
    addCredential({ userId: admin.user.id, type: "token", name: "app-alerts", secret: TOKEN });

    // 1. A signed critical alert: one fault, marked urgent.
    const body = JSON.stringify({ title: "TypeError: x", stack: "TypeError: x\n  at f (app.js:1:2)", severity: "critical" });
    const sent = await fetch(`${server.base}/api/product-signals/acme/app`, {
      method: "POST", headers: { "content-type": "application/json", "x-signature": "sha256=" + createHmac("sha256", TOKEN).update(body).digest("hex") }, body,
    });
    expect(sent.status).toBe(200);
    const alert = (await sent.json()) as { id: string; urgent?: boolean };
    expect(alert.urgent).toBe(true);
    const faults = join(home, "product-faults.json");

    // 2. The investigation (its own tests are in #1803): a bug, with a cause and evidence.
    const SHA = "a".repeat(40);
    const investigation = { at: new Date().toISOString(), base: SHA, verdict: "bug" as const, commit: SHA, cause: "The parser drops the last line.", evidence: [{ kind: "observed" as const, text: "The fault names the parser." }], files: ["src/app.js"] };
    expect(withAuthLock(() => saveFaultInvestigation(alert.id, investigation, undefined, new Date(), faults))).toBe(true);

    // 3. The first monitor check makes the story, without labels, and Your turn asks for a decision.
    await check();
    const made = issues().filter((i) => i.title.startsWith("Product fault"));
    expect(made).toHaveLength(1);
    const story = made[0]!;
    expect(story.body).toContain("- Cause: The parser drops the last line.");
    expect(story.body).toContain("- Evidence (observed): The fault names the parser.");
    expect(labelsOf(story.number)).toEqual([]);
    expect(readFaultStories(faults).map.get(alert.id)).toMatchObject({ issue: story.number, held: true, urgent: { by: "alert" } });
    const turn = (await (await fetch(`${server.base}/api/your-turn`, { headers: admin.headers("GET") })).json()) as { groups: { items: { key: string }[] }[] };
    expect(turn.groups.flatMap((g) => g.items).filter((i) => i.key === `fault|hotfix|${alert.id}`)).toHaveLength(1);
    await check(); // a second check does nothing more
    expect(issues().filter((i) => i.title.startsWith("Product fault"))).toHaveLength(1);
    expect(labelsOf(story.number)).toEqual([]);

    // 4. A person approves. The labels follow at the next check: the hotfix label, then the build label.
    const approved = await fetch(`${server.base}/api/product-faults/${alert.id}/hotfix`, { method: "POST", headers: { "content-type": "application/json", ...admin.headers("POST") }, body: JSON.stringify({ action: "approve" }) });
    expect(approved.status, await approved.clone().text()).toBe(200);
    expect(labelsOf(story.number)).toEqual([]); // the route adds nothing itself
    await check();
    expect(labelsOf(story.number)).toEqual(["bug", "Factory_go"]);
    expect(readFaultStories(faults).map.get(alert.id)?.labelled).toBeDefined();
    const lines = readFileSync(join(home, "audit.jsonl"), "utf8").split("\n").filter((l) => l.includes(alert.id));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ action: "hotfix-approve", target: alert.id, detail: REPO, by: admin.user.id });

    // 5. The unchanged issue-gitflow takes the hotfix path: the fix is on main and the story is closed.
    // (The fake answers the run's own reads of the issue from its default data, not from the stories of the monitor.)
    delete process.env.FAKE_GH_STORIES;
    // The run works in a checkout in gh.tmp, and the data folder of the monitor is inside it: the run gets the data folder of the test run.
    if (saved.FACTORY_HOME === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = saved.FACTORY_HOME;
    process.env.FAKE_GH_ISSUE_LABELS = "Factory_go bug";
    const r = await runFlow(loadFlow("issue-gitflow", gh.tmp).flow, {
      task: "", repo: gh.tmp, runsDir: join(gh.tmp, "runs"), claudeBin, config,
      vars: { github_repo: REPO, issue: String(story.number), test_cmd: "! grep -q BUG feature.txt 2>/dev/null", docs_required: "docs/CHANGELOG.md", union_merge_files: "docs/CHANGELOG.md" },
    });
    expect(r.status, `${r.reason} ${r.history.map((h) => `${h.id}: ${(h.output ?? "").slice(0, 300)}`).join("\n")}`).toBe("succeeded");
    expect(r.history.filter((h) => h.id === "feature_branch").at(-1)?.output).toContain("HOTFIX: yes");
    expect(gh.remoteGit("show", "main:feature.txt")).toBe(`implemented #${story.number}\n`);
    // The issue is closed by push_main (the fix is on main).
    expect(r.history.filter((h) => h.id === "push_main").at(-1)?.output ?? "").toMatch(new RegExp(`PUSHED: main [0-9a-f]+\\nclosed #${story.number}`));
  });
});

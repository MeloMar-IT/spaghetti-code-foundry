// The chain of a story whose failed run is replaced by a new run (#2190, review of #2174): a story run fails at a gate step through the
// real scheduler and engine → a new run of the same issue is started through the scheduler (by a watcher's rule: `envRestarts`, or by a
// person) and pushes its branch → a restarted scheduler reads both runs back from disk → the Reliability numbers → the budget service.
// A replacement the Foundry makes itself leaves "Stories done without help" alone; one by a person uses it up. The same holds when the
// failed run's record cannot be read while the replacement starts: the budget says "unknown" then, and after the record is back
// the verdict is the same as in the readable case.
// Real modules in one process, with the fake gh and claude and a bare git repository as the remote.
// Not covered: the watcher's order and the monitor's finding and incident (see error-budget-resume-chain.test.ts and
// error-budget-stories-chain.test.ts), a real server restart.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import type { RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { SETTLE_MS } from "../src/monitor/slo-input.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { budgetFile } from "../src/reliability/budget-record.js";
import { reliabilityFor } from "../src/server/api-reliability.js";
import { budgetService } from "../src/server/budget-service.js";
import type { ApiContext } from "../src/server/server.js";
import { writePack } from "./fixtures/policy-pack.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

const REPO = "acme/app";
const PACK = "chain-observe";
const FLOW = parseFlow([
  "name: chain-story-replaced",
  "workspace: empty",
  "steps:",
  "  - id: gate",
  "    type: shell",
  "    run: 'test -f \"$FACTORY_VAR_READY_FILE\" || { echo \"the service was away\"; exit 1; }'",
  "  - id: deliver",
  "    type: shell",
  "    run: 'git clone -q \"$FAKE_GH_REMOTE\" w && cd w && git checkout -q -b \"story-$FACTORY_VAR_ISSUE\" && git commit --allow-empty -qm story && git push -q origin \"story-$FACTORY_VAR_ISSUE\"'",
  "",
].join("\n"));

/** What the budget chain uses of the server's context: the scheduler, the config, the notices and the diagnostic log. */
type ChainContext = Pick<ApiContext, "scheduler" | "config" | "diagLog"> & { notices: { record: (rows: { kind: string; text: string }[]) => void } };

/** The only assertion on the context: the budget service and the reliability reader use no other member of ApiContext. */
const asApiContext = (c: ChainContext): ApiContext => c as unknown as ApiContext;

/** A value that must be there; the message names what was missing. */
function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing: ${what}`);
  return value;
}

/** Waits until the scheduler has no job left, for at most `ms`. A job that does not stop in time fails the case. */
async function settle(s: Scheduler, ms = 20_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the runs did not stop in time")), ms);
  });
  try {
    await Promise.race([s.idle(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

describe("the error budget chain, from a replaced story run to the budget", { timeout: 60_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  let home: string;
  let saved: Record<"FACTORY_HOME" | "FACTORY_NO_NOTIFY", string | undefined>;
  let dir: string;
  let queue: Scheduler;
  let clock: Date;
  let issueInCase: number;
  const runners: Scheduler[] = [];
  const queues: Scheduler[] = []; // concurrency 0: they never start a job, so they are closed, not waited for
  const ids: { s: Scheduler; id: string }[] = [];
  const restores: (() => void)[] = [];
  const runsDir = () => join(dir, "runs");
  // concurrency 0: the queue only reads the runs (the schema allows 1 and more, so it is set after the parse)
  const cfg = (): Config => ({
    ...ConfigSchema.parse({ protected_branches: [], policy: { packs: [PACK] }, watchers: [{ id: "w", github_repo: REPO }] }),
    concurrency: 0,
  });
  const ctxOf = () => asApiContext({ scheduler: queue, config: cfg, notices: { record: () => {} }, diagLog: () => {} });
  /** A new service each time: it caches what it read for 5 minutes. */
  const budgetNow = () => budgetService(ctxOf(), () => clock)(REPO);
  const storiesWeek = async () => {
    const card = await reliabilityFor(ctxOf(), clock);
    return card.targets.find((t) => t.id === "stories_unaided")?.windows.find((w) => w.days === 7);
  };
  // Synchronous git calls on the fake remote: bounded, so a stuck git cannot hang the test worker.
  const GIT_LIMIT = { timeout: 10_000, killSignal: "SIGKILL" as const };
  const remoteBranch = (issue: number) => execFileSync("git", ["-C", gh.remote, "branch", "--list", `story-${issue}`], { encoding: "utf8", ...GIT_LIMIT }).trim();
  const dropBranch = (issue: number) => {
    if (remoteBranch(issue)) execFileSync("git", ["-C", gh.remote, "branch", "-D", `story-${issue}`], GIT_LIMIT);
  };
  const newQueue = () => {
    queue = new Scheduler({ runsDir: runsDir(), config: cfg, claudeBin });
    queues.push(queue);
    return queue;
  };

  /**
   * A story run fails at `gate` through the real scheduler and engine, then a new run of the same issue (by a rule when
   * `by` is "rule", else by a person) delivers. A fresh scheduler reads the replacement back, like a restart. With `damage`,
   * the failed run's record is cut before the replacement starts; `restore` writes it back (registered before the cut).
   */
  const storyReplaced = async (by: "rule" | "owner", issue: number, damage: boolean) => {
    issueInCase = issue;
    const runner = new Scheduler({ runsDir: runsDir(), config: () => ({ ...cfg(), concurrency: 1 }) });
    runners.push(runner);
    const readyFile = join(dir, "ready");
    const job = { kind: "run" as const, flow: FLOW, task: "t", repo: dir, vars: { github_repo: REPO, issue: String(issue), ready_file: readyFile } };
    const id = runner.submit(job, { source: "ui" });
    ids.push({ s: runner, id });
    await settle(runner);
    const first = need(runner.get(id), "the first attempt");
    expect(first.status, "step 1: the first attempt failed").toBe("failed");
    expect(first.history.find((h) => h.id === "gate")?.output, "step 1: it failed at the gate step").toContain("the service was away");
    const firstCase = need(first.healing?.cases[0], "the open case of the failed run");
    const file = join(first.runDir, "run.json");
    const kept = readFileSync(file, "utf8");
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      writeFileSync(file, kept);
    };
    if (damage) {
      restores.push(restore); // registered before the cut: a failure below still puts the record back
      truncateSync(file, 10);
    }
    writeFileSync(readyFile, "ready\n");
    const replacementId = by === "rule"
      ? runner.submit({ ...job, envRestarts: 1 }, { source: `watcher w issue #${issue}` })
      : runner.submit(job, { source: "ui" });
    ids.push({ s: runner, id: replacementId });
    await settle(runner);
    runner.close();
    newQueue();
    const replacement: RunSummary = need(await queue.getAsync(replacementId), "the replacement run, read back");
    clock = new Date(Date.parse(need(replacement.finishedAt, "the end of the replacement")) + SETTLE_MS + 1000);
    return { first, firstCase, replacement, restore };
  };

  beforeAll(() => {
    saved = { FACTORY_HOME: process.env.FACTORY_HOME, FACTORY_NO_NOTIFY: process.env.FACTORY_NO_NOTIFY };
    home = mkdtempSync(join(tmpdir(), "budget-replacement-chain-"));
    process.env.FACTORY_HOME = home;
    process.env.FACTORY_NO_NOTIFY = "1";
    // an observe-mode pack without rules: it allows and records the decision at the push
    writePack(home, PACK, { version: 1, policy: { id: PACK, version: "1" }, mode: "observe", defaultOutcome: "allow", rules: [] });
    gh = fakeGithub();
  });
  beforeEach(() => {
    dir = mkdtempSync(join(gh.tmp, "replaced-"));
    mkdirSync(runsDir(), { recursive: true });
    rmSync(budgetFile(home), { force: true });
    clock = new Date();
  });
  afterEach(async () => {
    // The damaged record is put back first, then every run still going is cancelled and nothing starts any more.
    for (const r of restores.splice(0)) r();
    for (const { s, id } of ids.splice(0)) s.cancel(id);
    for (const q of queues.splice(0)) q.close();
    const all = runners.splice(0);
    for (const s of all) s.close();
    for (const s of all) await settle(s);
    // a retry of the case (vitest retries) must not meet the branch this attempt pushed
    dropBranch(issueInCase);
  });
  afterAll(() => {
    gh.restore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  const cases = [
    { by: "rule" as const, issue: 21, good: 1, bad: 0, active: false },
    { by: "owner" as const, issue: 22, good: 0, bad: 1, active: true },
  ];
  const spentStories = (b: Awaited<ReturnType<typeof budgetNow>>) => (b?.targets ?? []).some((t) => t.label.includes("Stories done without help"));

  it.each(cases)("a story whose failed run was replaced by $by: good $good, bad $bad", async ({ by, issue, good, bad, active }) => {
    dropBranch(issue);
    const run = await storyReplaced(by, issue, false);
    expect(run.replacement.status, "step 2: the replacement succeeded").toBe("succeeded");
    expect(remoteBranch(issue), "step 2: the branch is on the fake remote").toContain(`story-${issue}`);
    expect(run.replacement.healing?.cases[0], "step 3: the replacement holds a copy of the failed run's case").toMatchObject({ id: run.firstCase.id, failures: 0, endedAt: expect.any(String) });
    if (by === "rule") {
      expect(run.replacement.healing?.cases[0]?.rules, "step 3: one rule start").toBe(1);
      expect(run.replacement.healing?.cases[0]?.owner, "step 3: no person").toBeUndefined();
    } else {
      expect(run.replacement.healing?.cases[0]?.owner, "step 3: a person started it").toBeDefined();
    }
    expect(await storiesWeek(), "step 4: the stories window").toMatchObject({ good, bad, counted: 1 });
    const budget = await budgetNow();
    expect(budget?.active, "step 5: the budget").toBe(active);
    expect(spentStories(budget), "step 5: the stories target is spent").toBe(active);
    expect(budget?.unknown ?? [], "step 5: nothing unknown").not.toContain("stories_unaided");
  });

  const damagedCases = [
    { by: "rule" as const, issue: 23, good: 1, bad: 0, active: false },
    { by: "owner" as const, issue: 24, good: 0, bad: 1, active: true },
  ];

  it.each(damagedCases)(
    "a replacement by $by while the failed run's record cannot be read: unknown first, then the same verdict as when it reads",
    async ({ by, issue, good, bad, active }) => {
      dropBranch(issue);
      const run = await storyReplaced(by, issue, true);
      try {
        expect(run.replacement.status, "step 2: the replacement succeeded").toBe("succeeded");
        expect(remoteBranch(issue), "step 2: the branch is on the fake remote").toContain(`story-${issue}`);
        expect(run.replacement.healing, "step 3: saved unlinked, with the start of its maker").toMatchObject({ cases: [], unlinked: { starts: [{ by }], endedAt: expect.any(String) } });
        expect((await budgetNow())?.unknown, "step 4: a record that cannot be read never looks healthy").toContain("stories_unaided");
      } finally {
        run.restore();
      }
      // a second restart: the record is back, and the late link makes the verdict of the readable case
      newQueue();
      await queue.getAsync(run.replacement.runId);
      expect(await storiesWeek(), "step 5: the stories window after the record is back").toMatchObject({ good, bad, counted: 1 });
      const budget = await budgetNow();
      expect(budget?.active, "step 6: the budget").toBe(active);
      expect(spentStories(budget), "step 6: the stories target is spent").toBe(active);
      expect(budget?.unknown ?? [], "step 6: nothing unknown any more").not.toContain("stories_unaided");
    },
  );
});

// Quarantined tests. The test steps count load failures and quarantine (tools/quarantine.mjs, same file and lock); the
// Foundry files the repair story of each quarantine, ends it, and lists them in the daily digest. A quarantine without a
// repair story excuses nothing.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { redactText } from "./credentials/redact.js";
import type { RunSummary } from "./engine/state.js";
import { safeSentence } from "./failure.js";
import type { RestIssue } from "./github.js";
import { inOrder } from "./queue/release-trigger.js";
import type { StoryStore } from "./stories/store.js";

export interface QuarantineEntry {
  target: string;
  test: string;
  targets: string[];
  runs: { run: string; at: string }[];
  since?: string;
  until?: string;
  issue?: number;
  url?: string;
}
interface State { version: 1; repos: Record<string, { tests: Record<string, QuarantineEntry> }> }

export const quarantineFile = (runsDir: string): string => join(dirname(runsDir), "quarantine.json");

function read(file: string): State | undefined {
  try {
    const s = JSON.parse(readFileSync(file, "utf8")) as State;
    return s?.version === 1 && s.repos && typeof s.repos === "object" ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Changes one entry, only while it is still the same quarantine. */
function change(file: string, repo: string, key: string, since: string, to: Partial<QuarantineEntry> | "remove"): void {
  const lock = `${file}.lock`;
  for (let i = 0; ; i++) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || i >= 200) throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) rmdirSync(lock);
      } catch {
        // gone by now
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    const state = read(file);
    const tests = state?.repos[repo]?.tests;
    if (!state || tests?.[key]?.since !== since) return;
    if (to === "remove") delete tests[key];
    else Object.assign(tests[key]!, to);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    rmdirSync(lock);
  }
}

/** Test names come from the repository: one line of plain text, safe inside a code span, that mentions nobody. */
const plain = (s: string): string => redactText(String(s).replace(/[`<>@\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()).slice(0, 200);

export function quarantineStory(repo: string, e: QuarantineEntry): { title: string; body: string; marker: string } {
  const marker = `<!-- claude-factory quarantine=${createHash("sha256").update(`${repo}|${e.target}|${e.test}`).digest("hex").slice(0, 24)} -->`;
  const body = [
    "## What happened",
    "",
    `This test failed by a timeout and then passed alone in ${e.runs.length} runs in a row, so the Foundry quarantined it.`,
    "",
    `- Test file: \`${plain(e.target)}\``,
    `- Test: \`${plain(e.test)}\``,
    ...e.runs.map((r) => `- Failed on load in run \`${plain(r.run)}\` (${plain(r.at).slice(0, 16)} UTC)`),
    "",
    "## What the quarantine means",
    "",
    `The test still runs. While it passes alone, its timeout does not block a story's own test steps. The tests on the merge with develop still count it. The quarantine ends when this repair lands, or on ${plain(e.until ?? "").slice(0, 10)}.`,
    "",
    "## What to do",
    "",
    "Make the test pass on a busy machine: find what makes it slow or what it waits for, and fix that. Do not delete or skip the test, and do not only raise its time limit.",
    "",
    marker,
  ].join("\n");
  return { title: `Repair a test that fails on a busy machine: ${plain(e.test).slice(0, 80)}`, body, marker };
}

/** Whether a run of the repair story pushed it to develop after the quarantine began. */
function landed(runs: RunSummary[], issue: number, since: string): boolean {
  return runs.some((r) => r.status === "succeeded" && r.vars?.issue === String(issue) && Date.parse(r.finishedAt ?? "") > Date.parse(since) && !!r.history?.some((h) => h.id === "push_develop"));
}

export interface QuarantineUpkeep {
  repo: string;
  /** The runs of the repository. Their folders say which quarantine files there are. */
  runs: (Pick<RunSummary, "runDir"> | RunSummary)[];
  /** The runs of one issue in full. Without it, `runs` must hold full runs. */
  runsOf?: (issue: number) => RunSummary[];
  /** The runs folder of the caller: its quarantine file is read too, next to those of the runs' own folders. */
  runsDir: string;
  store: Pick<StoryStore, "listOpen" | "create" | "isClosed">;
  /** The watcher's build label: the repair story gets it, so it is built at once. */
  label?: string;
  log: (m: string) => void;
  now?: number;
}

/** Ends the quarantines that are over and files the missing repair stories. */
export function upkeepQuarantines(o: QuarantineUpkeep): Promise<void> {
  const repo = o.repo.toLowerCase();
  return inOrder(`quarantine:${repo}`, async () => {
    const files = new Set([quarantineFile(o.runsDir), ...o.runs.flatMap((r) => (r.runDir ? [quarantineFile(dirname(r.runDir))] : []))]);
    for (const file of files) {
      for (const [key, e] of Object.entries(read(file)?.repos[repo]?.tests ?? {})) {
        if (!e.since) continue;
        const name = `${plain(e.target)} > ${plain(e.test)}`;
        const end = (why: string) => {
          change(file, repo, key, e.since!, "remove");
          o.log(`the quarantine of ${name} ended: ${why}`);
        };
        if (!(Date.parse(e.until ?? "") > (o.now ?? Date.now()))) {
          end("14 days are over");
        } else if (e.issue) {
          if (landed(o.runsOf?.(e.issue) ?? (o.runs as RunSummary[]), e.issue, e.since) || (await o.store.isClosed(e.issue, 20_000))) end(`the repair story #${e.issue} is done`);
        } else {
          const story = quarantineStory(repo, e);
          const { issues, cut } = await o.store.listOpen({ pages: 10, timeoutMs: 20_000 });
          let issue: RestIssue | undefined = issues.find((i) => !i.pull_request && (i.body ?? "").includes(story.marker));
          // a cut list cannot show that the story is missing
          if (!issue && cut) continue;
          if (!issue) {
            // Only the build label, never `bug`: that starts a hotfix in a repository with the default hotfix_labels.
            issue = await o.store.create({ title: story.title, body: story.body, labels: o.label ? [o.label] : [] }, 30_000);
            o.log(`created the repair story #${issue.number} for the quarantined test ${name}`);
          }
          change(file, repo, key, e.since, { issue: issue.number, ...(issue.html_url ? { url: issue.html_url } : {}) });
        }
      }
    }
  });
}

export const quarantineProblem = (e: unknown): string => `the quarantined tests could not be checked: ${safeSentence(redactText(String((e as Error).message).split("\n")[0] ?? ""), 200)}`;

/** The lines of the daily digest: every quarantined test of this data folder and of its workspaces. */
export function quarantineLines(home: string, now: Date): string[] {
  let workspaces: string[] = [];
  try {
    workspaces = readdirSync(join(home, "workspaces"));
  } catch {
    // no workspaces
  }
  return [home, ...workspaces.map((w) => join(home, "workspaces", w))].flatMap((dir) =>
    Object.entries(read(join(dir, "quarantine.json"))?.repos ?? {}).flatMap(([repo, r]) =>
      Object.values(r.tests ?? {})
        .filter((e) => e.since && Date.parse(e.until ?? "") > now.getTime())
        .map((e) => `${plain(repo)}: ${plain(e.target)} > ${plain(e.test)} — until ${plain(e.until!).slice(0, 10)}, ${e.issue ? `repair story #${e.issue}` : "no repair story yet, so it still blocks"}`),
    ),
  );
}

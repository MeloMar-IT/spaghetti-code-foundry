// The release gate of release-daily: no release to main while develop's tests or GitHub CI are red.
// Pure decisions first (parse, redChecks, the CI story), then the one place that files a story (fileOnce) and the command
// tools/release-gate runs. The tests check comes from the server's red-base record (FACTORY_RED_BASE, set by the engine);
// the CI check comes from `story ci-last`. See docs/USER_GUIDE.md ("The release gate").
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { githubKey } from "../auth/repo-url.js";
import { redactText } from "../credentials/redact.js";
import { safeSentence } from "../failure.js";
import type { RestIssue } from "../github.js";
import { fixStory } from "../red-base.js";
import { CI_RED, type CiLast, type CiRunFact } from "../stories/ci-last.js";
import type { StoryStore } from "../stories/store.js";
import { validCommit } from "./build-claims.js";

export interface RedBaseFacts { branch: string; commit: string; fix?: number; failing: string[]; problem?: string }
export interface GateRed {
  kind: "tests" | "ci";
  commit: string;
  /** One line for the run output. */
  line: string;
  link: string;
  /** The CI runs that failed. */
  failed?: CiRunFact[];
  /** Tests: the red-base record already names a fix story. */
  fix?: number;
  /** Why no story is filed for this check. */
  problem?: string;
  /** CI could not be read: the release waits, and no story is filed. */
  unread?: true;
}
export type Filed = { issue: number; url?: string; made: boolean } | { problem: string };
export type Filing = Pick<StoryStore, "listAll" | "create">;

const REPO = /^[\w.-]+\/[\w.-]+$/;
const text = (t: string, max = 200): string => safeSentence(redactText(t), max);

/** The record the engine gives the step; undefined when it is missing, not JSON, or its commit is not valid. */
export function parseRedBase(raw: string | undefined): RedBaseFacts | undefined {
  if (!raw) return undefined;
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    if (!j || typeof j.branch !== "string" || !validCommit(j.commit) || !Array.isArray(j.failing)) return undefined;
    return {
      branch: j.branch, commit: j.commit, failing: j.failing.filter((t): t is string => typeof t === "string"),
      ...(Number.isSafeInteger(j.fix) && (j.fix as number) > 0 ? { fix: j.fix as number } : {}),
      ...(typeof j.problem === "string" && j.problem ? { problem: j.problem } : {}),
    };
  } catch {
    return undefined;
  }
}

/** What `story ci-last` printed; undefined means it could not be read. */
export function parseCiLast(raw: string | undefined): CiLast | undefined {
  if (!raw) return undefined;
  try {
    const j = JSON.parse(raw) as CiLast;
    if (!j || !["green", "red", "none"].includes(j.state) || !Array.isArray(j.runs)) return undefined;
    const runs = j.runs.filter((r) => r && typeof r.workflow === "string" && typeof r.conclusion === "string" && validCommit(r.sha));
    return { state: j.state, runs, ...(j.partial ? { partial: true as const } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * Which checks are red for the develop commit that is being released. `ci` undefined: CI could not be read, which holds the
 * release (a lookup that failed proves nothing). A red-base record for another commit does not count: the release's own tests decide.
 */
export function redChecks(o: { repo: string; branch: string; head: string; local: boolean; redBase?: RedBaseFacts; ci?: CiLast }): { red: GateRed[]; notes: string[] } {
  const red: GateRed[] = [];
  const notes: string[] = [];
  const b = text(o.branch, 100);
  const rb = o.redBase;
  if (rb && rb.branch === o.branch) {
    if (rb.commit.toLowerCase() === o.head.toLowerCase()) {
      const names = rb.failing.slice(0, 5).map((t) => text(t, 100)).join(", ");
      red.push({
        kind: "tests", commit: rb.commit,
        line: `Tests on ${b} are red at ${rb.commit.slice(0, 7)}${names ? `: ${names}` : ""}`,
        link: rb.fix ? `https://github.com/${o.repo}/issues/${rb.fix}` : `https://github.com/${o.repo}/commit/${rb.commit}`,
        ...(rb.fix ? { fix: rb.fix } : {}), ...(rb.problem ? { problem: text(rb.problem, 300) } : {}),
      });
    } else {
      notes.push(`Tests on ${b} were red at ${rb.commit.slice(0, 7)}, but ${o.head.slice(0, 7)} is released: its own tests decide.`);
    }
  }
  if (o.local) {
    notes.push("CI is not checked: a local project has none.");
  } else if (!o.ci) {
    red.push({ kind: "ci", commit: o.head, line: `CI on ${b} could not be read`, link: `https://github.com/${o.repo}/actions`, unread: true });
  } else if (o.ci.state === "none") {
    notes.push(`CI on ${b}: no completed run, so there is nothing to check.`);
  } else if (o.ci.state === "red") {
    const failed = o.ci.runs.filter((r) => CI_RED.includes(r.conclusion)).sort((x, y) => (x.at < y.at ? 1 : -1));
    const first = failed[0]!;
    red.push({
      kind: "ci", commit: first.sha, failed: failed.slice(0, 10),
      line: `CI on ${b} is red at ${first.sha.slice(0, 7)}: ${failed.slice(0, 5).map((r) => `${text(r.workflow, 80)} (${text(r.conclusion, 30)})`).join(", ")}`,
      link: first.url ?? `https://github.com/${o.repo}/actions`,
    });
  } else {
    notes.push(`CI on ${b} is green.`);
  }
  if (o.ci?.partial) notes.push(`CI on ${b}: GitHub has more runs than were read, so a workflow may be missing.`);
  return { red, notes };
}

/** The marker of a CI fix story: one per repository, branch and commit. */
export const gateMarker = (repo: string, branch: string, commit: string): string =>
  `<!-- claude-factory release-gate=${createHash("sha256").update(`${githubKey(repo)}|${branch}|ci|${commit}`).digest("hex").slice(0, 24)} -->`;

export function ciStory(o: { repo: string; branch: string; red: GateRed }): { title: string; body: string; marker: string } {
  const marker = gateMarker(o.repo, o.branch, o.red.commit);
  const b = text(o.branch, 100);
  const runs = (o.red.failed ?? []).map((r) => `- ${text(r.workflow, 100)}: ${text(r.conclusion, 30)}${r.url ? ` — ${r.url}` : ""}`);
  const body = [
    `The GitHub CI on \`${b}\` fails, and the daily release to main is held until it passes. Make the CI pass without deleting or weakening checks.`,
    "", "## Failing CI runs", "", ...runs,
    "", "## Commit", "", `\`${o.red.commit}\``,
    "", marker,
  ].join("\n");
  return { title: `Fix the CI on ${b} (${o.red.commit.slice(0, 7)})`, body, marker };
}

/** The fix story of a red tests record, built like the watcher builds it, so its marker is the same and the watcher adopts it. */
export function testsStory(o: { repo: string; facts: RedBaseFacts; now: string }): ReturnType<typeof fixStory> {
  return fixStory({ repo: o.repo, state: { branch: o.facts.branch, commit: o.facts.commit, failing: o.facts.failing, assertions: [], since: o.now, held: true } });
}

/** Files the story unless an issue (open or closed) already holds its marker. The list is newest first, so a cut list still holds a story made lately. */
export async function fileOnce(store: Filing, built: { title: string; body: string; marker: string }, label: string): Promise<Filed> {
  let issues: RestIssue[];
  try {
    ({ issues } = await store.listAll({ pages: 10, timeoutMs: 20_000 }));
  } catch {
    return { problem: "The Foundry could not check whether a fix story already exists, so it made none." };
  }
  const found = issues.find((i) => !i.pull_request && (i.body ?? "").includes(built.marker));
  if (found) return { issue: found.number, url: found.html_url, made: false };
  try {
    const made = await store.create({ title: built.title, body: built.body, labels: [label] }, 30_000);
    return { issue: made.number, url: made.html_url, made: true };
  } catch {
    return { problem: "The fix story could not be created." };
  }
}

/** The "Release held" block, for the run output and the pull request comment. */
export function gateText(red: { gr: GateRed; story?: Filed }[], notes: string[]): string {
  const lines = ["### Release held", "", "develop is red, so nothing goes to main. The next daily check looks again.", ""];
  for (const { gr, story } of red) {
    lines.push(`- ${gr.line} — ${gr.link}`);
    if (story && "issue" in story) lines.push(`  - Fix story: #${story.issue}${story.url ? ` — ${story.url}` : ""}`);
    else if (story) lines.push(`  - No fix story: ${story.problem}`);
    else if (gr.problem) lines.push(`  - No fix story: ${gr.problem}`);
  }
  for (const n of notes) lines.push("", n);
  return `${lines.join("\n")}\n`;
}

const readOr = (file: string | undefined): string | undefined => {
  try {
    return file ? readFileSync(file, "utf8") : undefined;
  } catch {
    return undefined;
  }
};

/**
 * `release-gate <run-dir> --head <sha> [--ci <file>]`. Env: FACTORY_VAR_GITHUB_REPO, FACTORY_VAR_DEVELOP_BRANCH,
 * FACTORY_VAR_TRIGGER_LABEL, FACTORY_RED_BASE. Prints the checks, `FIX_STORY:` lines and `GATE: green|held` last;
 * writes <run-dir>/gate.md when held. Exit 1 on bad input.
 */
export async function gateCommand(
  argv: string[], io: { out(s: string): void; err(s: string): void },
  o: { store?: Filing; env?: NodeJS.ProcessEnv; now?: () => string } = {},
): Promise<number> {
  const env = o.env ?? process.env;
  const [runDir, ...rest] = argv;
  let head = "";
  let ciFile: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--head") head = (rest[++i] ?? "").toLowerCase();
    else if (rest[i] === "--ci") ciFile = rest[++i];
    else { io.err(`release-gate: unknown argument ${rest[i]}\n`); return 1; }
  }
  const repo = env.FACTORY_VAR_GITHUB_REPO ?? "";
  const branch = (env.FACTORY_VAR_DEVELOP_BRANCH ?? "") || "develop";
  const label = (env.FACTORY_VAR_TRIGGER_LABEL ?? "").trim();
  const local = repo.startsWith("local:");
  if (!runDir || !validCommit(head) || (!local && !REPO.test(repo)) || /\s/.test(branch)) {
    io.err("release-gate: needs a run folder, --head <commit>, and var github_repo\n");
    return 1;
  }
  const rb = parseRedBase(env.FACTORY_RED_BASE);
  const { red, notes } = redChecks({ repo, branch, head, local, redBase: rb, ci: local ? undefined : parseCiLast(readOr(ciFile)) });
  const now = (o.now ?? (() => new Date().toISOString()))();
  const filed: { gr: GateRed; story?: Filed }[] = [];
  for (const gr of red) {
    let story: Filed | undefined;
    if (gr.unread) story = undefined;
    else if (gr.fix) story = { issue: gr.fix, url: `https://github.com/${repo}/issues/${gr.fix}`, made: false };
    else if (gr.problem) story = { problem: gr.problem };
    else if (!label || !o.store) story = { problem: "No trigger label is set (var trigger_label), so no fix story is made." };
    else {
      const built = gr.kind === "ci"
        ? ciStory({ repo, branch, red: gr })
        : testsStory({ repo, facts: rb!, now });
      story = "unusable" in built ? { problem: built.unusable } : await fileOnce(o.store, built, label);
    }
    filed.push({ gr, ...(story ? { story } : {}) });
  }
  for (const n of notes) io.out(`${n}\n`);
  for (const { gr, story } of filed) {
    io.out(`${gr.line} — ${gr.link}\n`);
    if (gr.unread) continue;
    io.out(`FIX_STORY: ${gr.kind} ${gr.commit} ${story && "issue" in story ? `#${story.issue}` : "-"} ${story && "issue" in story ? (story.made ? "made" : "found") : "none"}\n`);
    if (story && "problem" in story) io.out(`No fix story: ${story.problem}\n`);
  }
  if (filed.length) {
    try {
      writeFileSync(join(runDir, "gate.md"), gateText(filed, notes));
    } catch (e) {
      io.err(`release-gate: could not write gate.md: ${(e as Error).message}\n`);
    }
  }
  io.out(filed.length ? "GATE: held\n" : "GATE: green\n");
  return 0;
}

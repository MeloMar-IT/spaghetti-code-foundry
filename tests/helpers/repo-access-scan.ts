import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

/** `gh` as a command: not part of a word, a path or a variable, and followed by a subcommand. */
export const GH_RE = /(?<![\w$./-])gh(?:[ \t]|\\\r?\n)+[a-z]/;
/** git with a subcommand that talks to the remote. */
export const GIT_REMOTE_RE = /\bgit\b[^\n;|&]*?[ \t](?:clone|fetch|pull|push|ls-remote)\b/;
const VARIABLE_RE = /(?:FACTORY|SCF)_VAR_(?:TEST|BUILD|LINT|STATIC_CHECK|QUICK_TEST|SLOW_TEST)_CMD\b|\{\{\s*vars\.(?:test|build|lint|static_check|quick_test|slow_test)_cmd\s*\}\}|(?:FACTORY|SCF)_TOOLS\}?\/detect-commands\b/;
// The commands tools/detect-commands prints for each kind of project.
const COMMAND_RE = new RegExp(
  [
    String.raw`\b(?:npm|pnpm|yarn|bun)[ \t]+(?:ci|install|test|run[ \t]+(?:build|lint|test|typecheck))\b`,
    String.raw`\bgo[ \t]+(?:test|build|vet)\b`,
    String.raw`\bcargo[ \t]+(?:test|build|clippy)\b`,
    String.raw`\bpytest\b|\bpython3?[ \t]+-m[ \t]+pytest\b|\bruff[ \t]+check\b`,
    String.raw`\./?gradlew[ \t]+(?:test|check|build)\b|\bgradle[ \t]+(?:test|check|build)\b`,
    String.raw`\bmvn\b[^\n;|&]*?\b(?:test|verify|package)\b`,
    String.raw`\bbundle[ \t]+exec[ \t]+rspec\b`,
    String.raw`\bmake[ \t]+(?:test|build|lint)\b`,
  ].join("|"),
);

/** Tools that talk to the remote only in some subcommands (their header says so: "repo-access: remote for <subcommand>"). */
const PARTLY_REMOTE: Record<string, string[]> = { "repo-review": ["file"], "pr-review": ["info", "post", "status"], "pr-fix": ["info", "reply"], "contracts-nightly": ["file", "release-file"], "deps-weekly": ["actions", "file"], "secret-scan": ["--fix-tests"], "sonar-fix": ["deliver-end"] };

/**
 * A subcommand of a node tool that reaches gh through the story tool (the text of the tool itself does not name gh), and the wait
 * for develop to move, which runs git ls-remote itself. The tool-name pattern below stops at the dot of ".mjs", so these two are named here.
 */
const STORY_CALLERS = /(?:FACTORY|SCF)_TOOLS\}?"?\/(?:risky-findings\.mjs"?[ \t]+(?:pass-over|follow-up)\b|already-fixed\.mjs"?[ \t]+(?:gate|text)\b|decide-questions\.mjs"?[ \t]+post-(?:plan|investigation)\b|develop-move-wait\.mjs\b)/;

/** Names of the files in tools/ that call gh or the remote, sorted. */
export function remoteTools(root = "."): string[] {
  const names: string[] = [];
  for (const d of readdirSync(join(root, "tools"), { withFileTypes: true }).filter((e) => e.isFile())) {
    const source = readFileSync(join(root, "tools", d.name), "utf8");
    let hit: boolean;
    if (/^#!.*\bnode\b/.test(source)) {
      hit = /["']gh["']/.test(source) || /["'](?:clone|fetch|pull|push|ls-remote)["']/.test(source);
    } else {
      const code = source.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
      hit = GH_RE.test(code) || GIT_REMOTE_RE.test(code);
    }
    if (hit) names.push(d.name);
  }
  return names.sort();
}

/** Does the command call gh, the remote with git, or one of `tools`? */
export function usesRepo(run: string, tools: readonly string[]): boolean {
  if (GH_RE.test(run) || GIT_REMOTE_RE.test(run) || STORY_CALLERS.test(run)) return true;
  for (const m of run.matchAll(/(?:FACTORY|SCF)_TOOLS\}?"?\/([\w-]+)"?(?:[ \t]+([\w-]+))?/g)) {
    if (!tools.includes(m[1]!)) continue;
    // A tool with a "repo-access: remote for <subcommand>" header is remote only for that subcommand.
    const only = PARTLY_REMOTE[m[1]!];
    if (!only || (m[2] !== undefined && only.includes(m[2]))) return true;
  }
  return false;
}

/** Does the command run the project's test, lint or build command? */
export function runsTestsOrBuild(run: string): boolean {
  return VARIABLE_RE.test(run) || COMMAND_RE.test(run);
}

export interface AccessHit { where: string; problem: string }

/** Problems of the shell steps of one flow. */
export function scanSteps(
  flow: string,
  steps: { id: string; type?: string; run?: unknown; repo_access?: unknown }[],
  tools: readonly string[],
): AccessHit[] {
  const hits: AccessHit[] = [];
  for (const s of steps) {
    if (s.type !== "shell" || typeof s.run !== "string") continue;
    const where = `${flow}/${s.id}`;
    const uses = usesRepo(s.run, tools);
    if (uses && s.repo_access !== true) hits.push({ where, problem: "calls gh or the remote without repo_access" });
    if (s.repo_access === true && runsTestsOrBuild(s.run)) hits.push({ where, problem: "has repo_access and runs the test or build command" });
    if (s.repo_access === true && !uses) hits.push({ where, problem: "has repo_access but does not call gh or the remote" });
  }
  return hits;
}

/** scanSteps for every blocks/*.yaml, flows/*.yaml and tests/fixtures/flows/*.yaml under root. A block's step is named blocks/<block>/<step>. */
export function scanRepoAccess(root = "."): AccessHit[] {
  const tools = remoteTools(root);
  const hits: AccessHit[] = [];
  for (const dir of ["blocks", "flows", "tests/fixtures/flows"]) {
    for (const f of readdirSync(join(root, dir)).filter((n) => n.endsWith(".yaml")).sort()) {
      const def = parseYaml(readFileSync(join(root, dir, f), "utf8")) as { steps?: { id: string; type?: string; run?: unknown; repo_access?: unknown }[] };
      const name = f.replace(/\.yaml$/, "");
      hits.push(...scanSteps(dir === "blocks" ? `blocks/${name}` : name, def.steps ?? [], tools));
    }
  }
  return hits;
}

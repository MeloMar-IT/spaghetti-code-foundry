// Did runs that failed in a row fail for one cause? Read from the error of each run, not from the step it failed at. Pure.
import type { RunSummary } from "../engine/state.js";
import { cleanLine, explainError, looksLikeError, NOT_EXPLAINED, outputErrorLines } from "../errors.js";
import { classifyFailure } from "../failure.js";
import { rootFailure } from "./detectors.js";

/** Texts that only say that a command or an agent ended. With more text behind them, that text counts. */
const ENDED = /^(?:exit code\b|(?:claude|codex) exited with code\b)/;
const ONLY_ENDED = /^(?:exit (?:code|status) \S+|(?:claude|codex) exited with code \S+|(?:process completed|command failed|exited|failed) with (?:exit )?code \d+)\.?$/i;
/** Summary lines that test runners print after any failure, and lines that report no error at all. */
const SUMMARY = /^(?:Test Files\b|Tests\b|Test Suites:|\W*Failed Tests\b|(?:found )?(?:0|no) (?:errors?|failures?|failed)\b)/i;
const NPM = /^npm (?:ERR!|error)\s*/i;
/** What npm prints after any failed script; its other lines (`code ERESOLVE`) name a cause. */
const NPM_SUMMARY = /^(?:$|code (?:\d+|ELIFECYCLE)$|errno \d+$|(?:path|workspace|location|command|cwd)\b|Lifecycle script\b|Test failed\b|A complete log of this run\b)/i;
const MAX_LINES = 20;
const LINE_CHARS = 500;

/** One line as a sign to compare, the same wherever the line was found. Undefined: it names no cause. */
function signOf(line: string): string | undefined {
  let text = cleanLine(line.slice(0, LINE_CHARS)).slice(0, 160);
  if (NPM.test(text)) {
    text = text.replace(NPM, "");
    if (NPM_SUMMARY.test(text)) return undefined;
  }
  const bare = text.replace(/^(?:error|fatal): */i, "");
  if (!bare || ONLY_ENDED.test(bare) || SUMMARY.test(bare)) return undefined;
  if (!ENDED.test(text)) {
    const known = explainError(text);
    if (known.timedOut) return "timed out";
    if (known.why !== NOT_EXPLAINED) return known.why;
  }
  // Without counts and durations, but with an HTTP status: 401 and 500 are different causes.
  return bare.replace(/(?<!HTTP )\b\d+(?:\.\d+)?/g, "<n>");
}

const signsOf = (lines: readonly string[]): string[] => lines.flatMap((l) => signOf(l) ?? []);
/** Only lines that look like an error: `outputErrorLines` gives the last lines of an output without one, and those name no cause. */
const errorLines = (text: string | undefined): string[] => outputErrorLines(text, MAX_LINES).filter(looksLikeError);

/**
 * What tells the cause of a failed run, to compare with other runs; it is never shown. The step is left out on purpose: one outage
 * can hit several steps, and one step can fail for many reasons. Empty: the run does not say why it failed.
 */
export function causeSigns(run: RunSummary): string[] {
  if (run.status !== "failed") return [];
  // A model's note is a guess, so it is not used.
  const ruled = classifyFailure({ status: run.status, reason: run.reason, history: run.history, failureNote: undefined });
  const { error, type, output } = rootFailure(run);
  const first = error.split("\n").find((l) => l.trim())?.trim() ?? "";
  const said = signsOf([first, ...errorLines(error)]);
  // Only a shell step's output counts: an agent's output is model text.
  const signs = said.length || type !== "shell" ? said : signsOf(errorLines(output));
  // The lines stay beside the rule: another run can have the same line where no rule looks.
  return [...new Set([...(ruled.cause === "code" ? [] : [ruled.what ?? ruled.cause]), ...signs])];
}

/**
 * True only when it is certain: two or more runs say why they failed, and no sign is in all of them. A run that does not say why is
 * unknown, not different, so it never makes the causes mixed.
 */
export function noCommonCause(signs: readonly (readonly string[])[]): boolean {
  const [first, ...rest] = signs.filter((s) => s.length > 0);
  if (!first || !rest.length) return false;
  return !first.some((s) => rest.every((r) => r.includes(s)));
}

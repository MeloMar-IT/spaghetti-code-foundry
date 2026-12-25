/**
 * The security gate before the merge (#1720): the decisions. The git and process work is in tools/merge-scan-gate.mjs, the SARIF
 * reader in sarif.ts, the scanner runner in fast-scan.ts. A scanner runs on the base and on the head commit of a story; a finding
 * the head adds at or above the level blocks the merge, and so does a scanner without a usable result (fail closed).
 */
import { createHash } from "node:crypto";
import { cleanFinding, orderScanFindings, SCAN_COMMANDS_MAX, scanDataBlock } from "./fast-scan.js";
import type { SarifFinding } from "./sarif.js";

export type GateLevel = "error" | "warning" | "note";
export const GATE_LEVELS: readonly GateLevel[] = ["error", "warning", "note"];

/** The level of the setting: empty is `error`; case and spaces around it do not matter. Anything else: undefined. */
export function gateLevel(value: string | undefined): GateLevel | undefined {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "") return "error";
  return GATE_LEVELS.find((l) => l === v);
}

/** True when `level` is as serious as `min` or more. */
export function atOrAbove(level: GateLevel, min: GateLevel): boolean {
  return GATE_LEVELS.indexOf(level) <= GATE_LEVELS.indexOf(min);
}

/**
 * The scanner lines of the setting: one per line, without blank lines and `#` lines; `off`, `no` or `none` alone: none.
 * More than SCAN_COMMANDS_MAX lines are all kept and `tooMany` is set: the gate never runs only the first ones.
 */
export function gateCommands(value: string | undefined): { commands: string[]; tooMany: boolean } {
  const lines = (value ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
  if (lines.length === 1 && /^(?:off|no|none)$/i.test(lines[0] ?? "")) return { commands: [], tooMany: false };
  return { commands: lines, tooMany: lines.length > SCAN_COMMANDS_MAX };
}

/** All white space becomes one space, the ends are trimmed. Never cut: two lines must not look equal because of a cut. */
export function normaliseSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A finding with its normalised snippet (empty when there is none). `file` is the repository path, or "". */
export interface GateFinding extends SarifFinding {
  snippet: string;
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/**
 * The identity of a finding: tool, rule, file and the digest of what it stands on. That is the scanner's partial fingerprints when
 * it gives some, else the normalised snippet, else (a choice of the gate) the message. The line is left out: lines move.
 */
export function gateFingerprint(f: GateFinding): string {
  const [kind, identity] = f.partial ? ["pf", f.partial] : f.snippet !== "" ? ["snippet", f.snippet] : ["message", f.message];
  return sha([f.tool, f.rule, f.file, kind, sha(identity)].join("\0"));
}

/** The findings of the head whose fingerprint is not among the base's, in the head's order. Two copies of a new one are both new. */
export function newFindings(base: readonly GateFinding[], head: readonly GateFinding[]): GateFinding[] {
  const known = new Set(base.map(gateFingerprint));
  return head.filter((f) => !known.has(gateFingerprint(f)));
}

/** What one commit gave: the problems (a scanner without a usable result) and the findings that could be read. */
export interface GateSide {
  problems: string[];
  findings: GateFinding[];
}

export interface GateInput {
  level: GateLevel;
  base: GateSide;
  head: GateSide;
  baseCommit: string;
  headCommit: string;
}

export interface GateDecision {
  block: boolean;
  lines: string[];
  blocking: SarifFinding[];
}

const short = (sha1: string): string => sha1.slice(0, 7);

export function gateDecision(o: GateInput): GateDecision {
  const problems = [...o.head.problems, ...o.base.problems];
  if (problems.length > 0) {
    return {
      block: true,
      lines: [
        ...problems,
        "security gate: blocked — a scanner gave no usable result, so the change cannot be judged. Fix the scanner or merge_gate_cmds, then start a new run.",
      ],
      blocking: [],
    };
  }
  const added = newFindings(o.base.findings, o.head.findings);
  const atLevel = added.filter((f) => atOrAbove(f.level, o.level));
  // the identity was taken from the uncut texts above; only what is shown is redacted and cut
  const blocking = orderScanFindings(atLevel).map((f) => cleanFinding(f, f.file));
  if (blocking.length > 0) {
    return {
      block: true,
      lines: [
        `security gate: blocked — the change adds ${blocking.length} finding(s) at level ${o.level} or above (base ${short(o.baseCommit)}, head ${short(o.headCommit)}):`,
        scanDataBlock(blocking),
        "Fix them on the feature branch in the run's workspace (commit the fix), or change the setting, then start a new run: a resumed run keeps its settings.",
      ],
      blocking,
    };
  }
  const below = added.length;
  const old = o.head.findings.length - added.length;
  return {
    block: false,
    lines: [`security gate: passed — the change adds no finding at level ${o.level} or above (${below} new below it, ${old} already on the base)`],
    blocking: [],
  };
}

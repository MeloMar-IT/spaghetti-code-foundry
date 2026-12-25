/**
 * A reader for SARIF 2.1.0 (#1717). It turns the text a scanner wrote into plain findings, with limits, and never throws:
 * input it cannot read gives `{ ok: false }`.
 */

export interface SarifFinding {
  tool: string;
  rule: string;
  level: "error" | "warning" | "note";
  /** The raw URI of the file, or "" when the result has none. */
  file: string;
  /** 0 when unknown. */
  line: number;
  message: string;
  /** The raw `region.snippet.text` (cut to the text limit), only when the result has one. For the merge gate (#1720). */
  snippet?: string;
  /** The string `partialFingerprints` as sorted `key=value` lines (cut to the text limit), only when present. */
  partial?: string;
  /** True when the rule, message, file, snippet or partial text was longer than the limit before it was cut. */
  identityCut?: boolean;
}

export interface SarifLimits {
  maxBytes: number;
  maxRuns: number;
  maxResults: number;
  maxText: number;
}

export const SARIF_LIMITS: SarifLimits = { maxBytes: 20 * 1024 * 1024, maxRuns: 20, maxResults: 5000, maxText: 1000 };

/**
 * `truncated`: results were left out at a limit. `incomplete`: the scan may have missed findings (truncated, a run or results
 * that are malformed or absent, no run at all, a result that is not an object, or a run whose invocation says it failed). Findings that could
 * be read are kept either way.
 */
export type SarifRead =
  | {
      ok: true;
      findings: SarifFinding[];
      truncated: boolean;
      incomplete: boolean;
      /**
       * Set only when true (#1720): a run without a tool name, a result without a rule or without a message, or a result whose kind,
       * level or baseline state is not one the SARIF schema allows. Every result is checked, also one the reader leaves out. The reader
       * fills such gaps with defaults ("(unknown tool)", "(no rule)", level warning); the merge gate does not trust a result that needed them.
       */
      malformed?: true;
    }
  | { ok: false; error: string };

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const asObj = (v: unknown): Obj | undefined => (isObj(v) ? v : undefined);

const GATE_LEVEL_NAMES: readonly string[] = ["error", "warning", "note", "none"];

function level(v: unknown): "error" | "warning" | "note" | "none" | undefined {
  return v === "error" || v === "warning" || v === "note" || v === "none" ? v : undefined;
}

const KINDS: readonly string[] = ["notApplicable", "pass", "fail", "review", "open", "informational"];
const BASELINE_STATES: readonly string[] = ["new", "unchanged", "updated", "absent"];
/** True when a value that is there is not one of the strings the SARIF schema allows (a value that is absent is fine). */
const notIn = (allowed: readonly string[], v: unknown): boolean => v !== undefined && (typeof v !== "string" || !allowed.includes(v));

function finding(result: Obj, tool: string, rules: readonly unknown[], artifacts: readonly unknown[], textMax: number, onGap: () => void): SarifFinding | undefined {
  const index = typeof result.ruleIndex === "number" && Number.isInteger(result.ruleIndex) && result.ruleIndex >= 0 ? result.ruleIndex : -1;
  const ruleObj = asObj(rules[index]) ?? asObj(result.rule) ?? {};
  const ruleId = str(result.ruleId) ?? str(asObj(result.rule)?.id) ?? str(ruleObj.id);
  const msg = asObj(result.message);
  const message = str(msg?.text) ?? str(msg?.markdown) ?? str(asObj(ruleObj.shortDescription)?.text) ?? "";
  const defaultLevel = asObj(ruleObj.defaultConfiguration)?.level;
  // The record is checked before it is filtered or given defaults (#1720): a result that has no rule or no message, or a kind, level or
  // baseline state that is not in the schema, is not read as a clean result by the merge gate.
  if (ruleId === undefined || message === "" || notIn(KINDS, result.kind) || notIn(BASELINE_STATES, result.baselineState) || notIn(GATE_LEVEL_NAMES, result.level) || notIn(GATE_LEVEL_NAMES, defaultLevel)) onGap();
  if (result.kind !== undefined && result.kind !== "fail") return undefined;
  if (Array.isArray(result.suppressions) && result.suppressions.length > 0) return undefined;
  if (result.baselineState === "absent") return undefined;
  const rule = ruleId ?? "(no rule)";
  const lvl = level(result.level) ?? level(defaultLevel) ?? "warning";
  if (lvl === "none") return undefined;
  const loc = asObj(asObj(Array.isArray(result.locations) ? result.locations[0] : undefined)?.physicalLocation);
  const art = asObj(loc?.artifactLocation);
  let file = str(art?.uri) ?? "";
  if (file === "" && typeof art?.index === "number" && Number.isInteger(art.index) && art.index >= 0) {
    file = str(asObj(asObj(artifacts[art.index])?.location)?.uri) ?? "";
  }
  const start = asObj(loc?.region)?.startLine;
  const line = typeof start === "number" && Number.isInteger(start) && start > 0 ? start : 0;
  const limit = textMax * 4;
  let identityCut = false;
  const cut = (s: string): string => {
    if (s.length <= limit) return s;
    identityCut = true;
    return s.slice(0, limit);
  };
  const snippetText = str(asObj(asObj(loc?.region)?.snippet)?.text);
  const pf = asObj(result.partialFingerprints);
  const partialText = pf
    ? Object.entries(pf)
        .filter((e): e is [string, string] => typeof e[1] === "string")
        .map(([k, v]) => `${k}=${v}`)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .join("\n")
    : "";
  const out: SarifFinding = { tool: cut(tool), rule: cut(rule), level: lvl, file: cut(file), line, message: cut(message) };
  if (snippetText !== undefined) out.snippet = cut(snippetText);
  if (partialText !== "") out.partial = cut(partialText);
  if (identityCut) out.identityCut = true;
  return out;
}

/** Reads SARIF 2.1.0 text. The byte limit is checked before the text is parsed. Never throws. */
export function readSarif(text: string, limits: SarifLimits = SARIF_LIMITS): SarifRead {
  try {
    if (typeof text !== "string") return { ok: false, error: "not readable" };
    if (Buffer.byteLength(text, "utf8") > limits.maxBytes) return { ok: false, error: "too large" };
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      return { ok: false, error: "not JSON" };
    }
    if (!isObj(doc) || doc.version !== "2.1.0") return { ok: false, error: "not SARIF 2.1.0" };
    if (!Array.isArray(doc.runs)) return { ok: false, error: "no runs" };
    const findings: SarifFinding[] = [];
    let truncated = doc.runs.length > limits.maxRuns;
    // a document with no run at all says nothing about what the scan found
    let incomplete = truncated || doc.runs.length === 0;
    let malformed = false;
    for (const run of doc.runs.slice(0, limits.maxRuns)) {
      if (!isObj(run)) {
        incomplete = true;
        continue;
      }
      if (Array.isArray(run.invocations) && run.invocations.some((inv) => isObj(inv) && inv.executionSuccessful === false)) incomplete = true;
      const driver = asObj(asObj(run.tool)?.driver);
      if (str(driver?.name) === undefined) malformed = true;
      const tool = str(driver?.name) ?? "(unknown tool)";
      const rules = Array.isArray(driver?.rules) ? (driver.rules as unknown[]) : [];
      const artifacts = Array.isArray(run.artifacts) ? run.artifacts : [];
      // results absent or not a list: the run says nothing about what it found
      if (!Array.isArray(run.results)) incomplete = true;
      const results = Array.isArray(run.results) ? run.results : [];
      if (results.length > limits.maxResults) {
        truncated = true;
        incomplete = true;
      }
      for (const r of results.slice(0, limits.maxResults)) {
        if (!isObj(r)) {
          incomplete = true;
          continue;
        }
        const f = finding(r, tool, rules, artifacts, limits.maxText, () => {
          malformed = true;
        });
        if (f) findings.push(f);
      }
    }
    return { ok: true, findings, truncated, incomplete, ...(malformed ? { malformed: true as const } : {}) };
  } catch {
    return { ok: false, error: "not readable" };
  }
}

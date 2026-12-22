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
 * that are malformed or absent, a result that is not an object, or a run whose invocation says it failed). Findings that could
 * be read are kept either way.
 */
export type SarifRead = { ok: true; findings: SarifFinding[]; truncated: boolean; incomplete: boolean } | { ok: false; error: string };

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const asObj = (v: unknown): Obj | undefined => (isObj(v) ? v : undefined);

function level(v: unknown): "error" | "warning" | "note" | "none" | undefined {
  return v === "error" || v === "warning" || v === "note" || v === "none" ? v : undefined;
}

function finding(result: Obj, tool: string, rules: readonly unknown[], artifacts: readonly unknown[], textMax: number): SarifFinding | undefined {
  if (result.kind !== undefined && result.kind !== "fail") return undefined;
  if (Array.isArray(result.suppressions) && result.suppressions.length > 0) return undefined;
  if (result.baselineState === "absent") return undefined;
  const index = typeof result.ruleIndex === "number" && Number.isInteger(result.ruleIndex) && result.ruleIndex >= 0 ? result.ruleIndex : -1;
  const ruleObj = asObj(rules[index]) ?? asObj(result.rule) ?? {};
  const rule = str(result.ruleId) ?? str(asObj(result.rule)?.id) ?? str(ruleObj.id) ?? "(no rule)";
  const lvl = level(result.level) ?? level(asObj(ruleObj.defaultConfiguration)?.level) ?? "warning";
  if (lvl === "none") return undefined;
  const msg = asObj(result.message);
  const message = str(msg?.text) ?? str(msg?.markdown) ?? str(asObj(ruleObj.shortDescription)?.text) ?? "";
  const loc = asObj(asObj(Array.isArray(result.locations) ? result.locations[0] : undefined)?.physicalLocation);
  const art = asObj(loc?.artifactLocation);
  let file = str(art?.uri) ?? "";
  if (file === "" && typeof art?.index === "number" && Number.isInteger(art.index) && art.index >= 0) {
    file = str(asObj(asObj(artifacts[art.index])?.location)?.uri) ?? "";
  }
  const start = asObj(loc?.region)?.startLine;
  const line = typeof start === "number" && Number.isInteger(start) && start > 0 ? start : 0;
  const cut = (s: string): string => (s.length > textMax * 4 ? s.slice(0, textMax * 4) : s);
  return { tool: cut(tool), rule: cut(rule), level: lvl, file: cut(file), line, message: cut(message) };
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
    let incomplete = truncated;
    for (const run of doc.runs.slice(0, limits.maxRuns)) {
      if (!isObj(run)) {
        incomplete = true;
        continue;
      }
      if (Array.isArray(run.invocations) && run.invocations.some((inv) => isObj(inv) && inv.executionSuccessful === false)) incomplete = true;
      const driver = asObj(asObj(run.tool)?.driver);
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
        const f = finding(r, tool, rules, artifacts, limits.maxText);
        if (f) findings.push(f);
      }
    }
    return { ok: true, findings, truncated, incomplete };
  } catch {
    return { ok: false, error: "not readable" };
  }
}

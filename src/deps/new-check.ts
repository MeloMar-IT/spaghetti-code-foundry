// The verdict of the dependency check of issue-gitflow: the dependencies a story adds, matched against the report of
// osv-scanner, judged for vulnerabilities and (when the repository sets rules) licences. Pure logic: tools/deps-new.mjs runs
// git and the scanner. The check fails closed: anything it could not establish is a problem, and a problem cannot be kept.
import type { AddedDep } from "./added.js";
import { oneLine } from "./ecosystems.js";
import { satisfies } from "./ranges.js";
import { OSV_TOOLS, osvKey, type OsvPackage, type OsvPackagesResult } from "./osv.js";

export const DEPS_FINDINGS_EXIT = 3;
export const FINDINGS_SHOWN_MAX = 50;
export const OSV_MISSING_LINE = "dependency check: osv-scanner is not installed, so the new dependencies were not checked";
/** The answers a `DEPENDENCY_KEPT:` line is read from: the coder's own steps of the test loop. */
export const KEPT_OUTPUTS = [
  "FACTORY_OUT_IMPLEMENT", "FACTORY_OUT_FIX_TESTS", "FACTORY_OUT_FIX_TESTS_1", "FACTORY_OUT_FIX_TESTS_2", "FACTORY_OUT_FIX_TESTS_3",
  "FACTORY_OUT_FIX_FIXED_TESTS",
];
const KEPT_TOOLS = new Set(["npm", "maven", "gradle", "pip", "go"]);

// ── licence rules ──
export interface LicenceRules { allowed: string[]; refused: string[]; bad: string[] }
const SPDX_ID = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/;
const UNKNOWN_IDS = new Set(["unknown", "noassertion", "non-standard", "none", ""]);
const LICENCE_EXPR_MAX = 500;
const LICENCE_DEPTH_MAX = 10;

/** The two lists of SPDX ids (comma or space separated, case ignored). `bad` holds the entries that are not ids. */
export function parseLicenceRules(allowed: string | undefined, refused: string | undefined): LicenceRules {
  const out: LicenceRules = { allowed: [], refused: [], bad: [] };
  const read = (text: string | undefined, into: string[]): void => {
    for (const w of String(text ?? "").split(/[,\s]+/)) {
      if (w === "") continue;
      if (SPDX_ID.test(w)) into.push(w.toLowerCase());
      else out.bad.push(oneLine(w, 40));
    }
  };
  read(allowed, out.allowed);
  read(refused, out.refused);
  return out;
}

/** True when the rules ask for a licence run. */
export const licenceMode = (r: LicenceRules): boolean => r.allowed.length + r.refused.length > 0;

type Verdict = { ok: true } | { ok: false; why: string; rank: number };
const UNKNOWN = { ok: false as const, why: "licence unknown", rank: 1 };

function judgeId(raw: string, rules: LicenceRules): Verdict {
  const id = raw.toLowerCase();
  const plain = id.endsWith("+") ? id.slice(0, -1) : id;
  if (UNKNOWN_IDS.has(id)) return UNKNOWN;
  if (rules.refused.includes(id) || rules.refused.includes(plain)) return { ok: false, why: `licence ${raw} is refused`, rank: 3 };
  if (rules.allowed.length > 0 && !rules.allowed.includes(id) && !rules.allowed.includes(plain)) {
    return { ok: false, why: `licence ${raw} is not on the allowed list`, rank: 2 };
  }
  return { ok: true };
}

const worst = (a: Verdict, b: Verdict): Verdict => (a.ok ? b : b.ok ? a : a.rank >= b.rank ? a : b);

/** A bounded SPDX expression parser: OR binds weaker than AND; `WITH x` is judged as its base licence (a policy choice). */
function judgeExpression(expr: string, rules: LicenceRules): Verdict {
  if (expr.length > LICENCE_EXPR_MAX) return UNKNOWN;
  const tokens: string[] = [];
  let word = "";
  for (const ch of expr) {
    if (ch === "(" || ch === ")" || ch === " " || ch === "\t") {
      if (word !== "") tokens.push(word);
      word = "";
      if (ch === "(" || ch === ")") tokens.push(ch);
    } else word += ch;
  }
  if (word !== "") tokens.push(word);
  let pos = 0;
  let broken = false;
  const isOp = (t: string | undefined, op: string): boolean => t !== undefined && t.toUpperCase() === op;
// A licence or an exception id: an SPDX-shaped word that is not one of the operators.
const isId = (t: string): boolean => SPDX_ID.test(t) && !isOp(t, "AND") && !isOp(t, "OR") && !isOp(t, "WITH");
  const term = (depth: number): Verdict => {
    const t = tokens[pos];
    if (t === undefined || depth > LICENCE_DEPTH_MAX) {
      broken = true;
      return UNKNOWN;
    }
    pos++;
    if (t === "(") {
      const v = orExpr(depth + 1);
      if (tokens[pos] !== ")") broken = true;
      else pos++;
      return v;
    }
    if (!isId(t)) {
      broken = true;
      return UNKNOWN;
    }
    if (isOp(tokens[pos], "WITH")) {
      pos++;
      if (tokens[pos] === undefined || !isId(tokens[pos]!)) broken = true;
      else pos++;
    }
    return judgeId(t, rules);
  };
  const andExpr = (depth: number): Verdict => {
    let v = term(depth);
    while (!broken && isOp(tokens[pos], "AND")) {
      pos++;
      v = worst(v, term(depth));
    }
    return v;
  };
  const orExpr = (depth: number): Verdict => {
    let v = andExpr(depth);
    while (!broken && isOp(tokens[pos], "OR")) {
      pos++;
      const w = andExpr(depth);
      if (v.ok || w.ok) v = { ok: true };
      else if (w.rank < v.rank) v = w;
    }
    return v;
  };
  const v = orExpr(0);
  if (broken || pos !== tokens.length) return UNKNOWN;
  return v;
}

/** undefined when the licences pass the rules; otherwise the reason. The entries of the list all have to pass. */
export function judgeLicences(licences: string[], rules: LicenceRules): string | undefined {
  if (licences.length === 0) return UNKNOWN.why;
  const v = licences.reduce<Verdict>((acc, l) => worst(acc, judgeExpression(l, rules)), { ok: true });
  return v.ok ? undefined : v.why;
}

// ── DEPENDENCY_KEPT ──
/** The `DEPENDENCY_KEPT: <tool>:<name> <version> — <reason>` lines of the texts, by osvKey. */
export function parseKept(texts: Array<string | undefined>): Map<string, string> {
  const out = new Map<string, string>();
  for (const text of texts) {
    for (const raw of String(text ?? "").split("\n")) {
      const line = raw.trim().slice(0, 600);
      if (!line.startsWith("DEPENDENCY_KEPT:")) continue;
      const tokens = line.slice("DEPENDENCY_KEPT:".length).split(" ").filter((t) => t !== "");
      const [coord = "", version = "", sep = ""] = tokens;
      const reason = oneLine(tokens.slice(3).join(" "), 200);
      const colon = coord.indexOf(":");
      const tool = coord.slice(0, colon);
      const name = coord.slice(colon + 1);
      if (colon < 1 || name === "" || version === "" || !KEPT_TOOLS.has(tool) || !["—", "-", "--"].includes(sep) || reason === "") continue;
      out.set(osvKey(tool, name, version), reason);
    }
  }
  return out;
}

// ── the verdict ──
export interface DepFinding { dep: string; version: string; file: string; problems: string[]; kept?: string }
export interface NewDepsResult { blocked: boolean; problems: string[]; findings: DepFinding[]; checked: number }
export interface JudgeInput {
  added: AddedDep[];
  /** Problems found before the scan (a file that could not be read). */
  problems: string[];
  scan: OsvPackagesResult;
  licences: boolean;
  rules: LicenceRules;
  kept: Map<string, string>;
  /** The folder the scan ran in: an absolute `source.path` of the report is made relative to it. */
  root?: string;
}

const dirOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf("/")));
const normName = (tool: string, name: string): string => (tool === "pip" ? name.toLowerCase().replace(/[-_.]+/g, "-") : name);

/** The folder of a report source, relative to the scan folder; undefined when the report names no source. */
function sourceDir(p: OsvPackage, root: string | undefined): string | undefined {
  const rel = relativeSource(p.source, root);
  return rel === "" ? undefined : dirOf(rel);
}

/** The path of a report source relative to the scan folder, without a leading "./". */
export function relativeSource(source: string, root: string | undefined): string {
  let s = source.replace(/\\/g, "/");
  const r = (root ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (r !== "" && s.startsWith(r + "/")) s = s.slice(r.length + 1);
  while (s.startsWith("./")) s = s.slice(2);
  return s;
}

interface Match { version: string; vulnerable: boolean; ids: string[]; licences?: string[]; incomplete: boolean }

function merge(pkgs: OsvPackage[]): Match[] {
  const byVersion = new Map<string, Match>();
  for (const p of pkgs) {
    const m = byVersion.get(p.version);
    if (!m) {
      byVersion.set(p.version, { version: p.version, vulnerable: p.vulnerable, ids: [...p.ids], ...(p.licences ? { licences: [...p.licences] } : {}), incomplete: p.licencesIncomplete });
      continue;
    }
    m.vulnerable ||= p.vulnerable;
    m.ids = [...new Set([...m.ids, ...p.ids])];
    if (p.licences) m.licences = [...new Set([...(m.licences ?? []), ...p.licences])];
    m.incomplete ||= p.licencesIncomplete;
  }
  return [...byVersion.values()];
}

export function judgeNewDeps(i: JudgeInput): NewDepsResult {
  const problems: string[] = i.problems.map((p) => `Could not check: ${p}`);
  const findings: DepFinding[] = [];
  if (i.rules.bad.length > 0) problems.push(`Could not check: licence rule not understood: ${i.rules.bad.slice(0, 5).join(", ")}`);
  if (!i.scan.ok) problems.push(`Could not check: osv-scanner did not finish${i.scan.note ? ` (${i.scan.note})` : ""}`);
  if (i.scan.ok) {
    const byKey = new Map<string, OsvPackage[]>();
    const byName = new Map<string, OsvPackage[]>();
    const push = (m: Map<string, OsvPackage[]>, k: string, p: OsvPackage): void => {
      const l = m.get(k);
      if (l) l.push(p);
      else m.set(k, [p]);
    };
    for (const p of i.scan.packages) {
      for (const tool of OSV_TOOLS[p.ecosystem] ?? []) {
        push(byKey, osvKey(tool, p.name, p.version), p);
        push(byName, `${tool}\u0000${normName(tool, p.name)}`, p);
      }
    }
    if (i.licences && !i.scan.packages.some((p) => p.licences !== undefined)) {
      problems.push("Could not check: the licence run returned no licence data for any package");
    }
    // The lock file that owns a manifest: the nearest folder at or above it that the report has a source in. A workspace
    // member is resolved by the lock of the root, so its own folder may have none. undefined when no folder owns it.
    const sourceDirs = new Set<string>();
    for (const p of i.scan.packages) {
      const d = sourceDir(p, i.root);
      if (d !== undefined) sourceDirs.add(d);
    }
    const owner = (file: string): string | undefined => {
      let d = dirOf(file);
      for (;;) {
        if (sourceDirs.has(d)) return d;
        if (d === "") return undefined;
        d = dirOf(d);
      }
    };
    const seenProblem = new Set<string>();
    for (const dep of i.added) {
      const label = `${dep.tool}:${dep.name}`;
      const pinned = dep.version !== "";
      const found = pinned
        ? (byKey.get(osvKey(dep.tool, dep.name, dep.version)) ?? [])
        : (byName.get(`${dep.tool}\u0000${normName(dep.tool, dep.name)}`) ?? []).filter((p) => {
          const o = owner(dep.file);
          // a stale lock (x@1.0.0 for a changed `^2`) is not what the declaration asks for, so it does not count as checked
          return o !== undefined && sourceDir(p, i.root) === o && satisfies(dep.tool, dep.spec, p.version) === true;
        });
      if (found.length === 0) {
        const text = `Not checked: ${label} ${dep.version || dep.spec} (${dep.file}) is not in the osv-scanner report for its directory with a version that satisfies ${dep.spec || "its declaration"}, so it was not checked — pin it or add it to the lock file`;
        if (!seenProblem.has(text)) problems.push(text);
        seenProblem.add(text);
        continue;
      }
      for (const m of merge(found)) {
        const why: string[] = [];
        if (m.vulnerable) why.push(`known vulnerability ${m.ids.length > 0 ? m.ids.join(", ") : "(see osv.dev)"}`);
        if (i.licences) {
          if (m.incomplete) problems.push(`Could not check: ${label} ${m.version}: licence data incomplete`);
          else {
            const l = m.licences === undefined ? "licence unknown" : judgeLicences(m.licences, i.rules);
            if (l !== undefined) why.push(l);
          }
        }
        if (why.length === 0) continue;
        const kept = i.kept.get(osvKey(dep.tool, dep.name, m.version));
        findings.push({ dep: label, version: m.version, file: dep.file, problems: why, ...(kept !== undefined ? { kept } : {}) });
      }
    }
  }
  const blocked = problems.length > 0 || findings.some((f) => f.kept === undefined);
  return { blocked, problems, findings, checked: i.added.length };
}

/** What the step prints. The last line is the verdict. */
export function newDepsText(r: NewDepsResult): string {
  const lines: string[] = [];
  const open = r.findings.filter((f) => f.kept === undefined);
  const kept = r.findings.filter((f) => f.kept !== undefined);
  for (const f of open.slice(0, FINDINGS_SHOWN_MAX)) lines.push(`${f.dep} ${f.version} (${f.file}): ${f.problems.join("; ")}`);
  if (open.length > FINDINGS_SHOWN_MAX) lines.push(`… and ${open.length - FINDINGS_SHOWN_MAX} more`);
  for (const f of kept.slice(0, FINDINGS_SHOWN_MAX)) lines.push(`kept: ${f.dep} ${f.version} (${f.problems.join("; ")}) — ${f.kept}`);
  for (const p of r.problems.slice(0, FINDINGS_SHOWN_MAX)) lines.push(p);
  if (r.problems.length > FINDINGS_SHOWN_MAX) lines.push(`… and ${r.problems.length - FINDINGS_SHOWN_MAX} more problems`);
  if (open.length > 0) {
    lines.push("Replace or remove each package above, or keep it with a line in your answer: DEPENDENCY_KEPT: <tool>:<name> <version> — <why it must stay>");
  }
  if (r.problems.length > 0) lines.push("The check could not finish, and DEPENDENCY_KEPT cannot clear that. Fix the cause (pin the version, add a lock file) or set deps_check: no.");
  lines.push(
    r.blocked
      ? `dependency check: FAILED — ${open.length} open finding(s), ${r.problems.length} problem(s)`
      : `dependency check: passed — ${r.checked} new dependencies checked (${kept.length} kept)`,
  );
  return lines.join("\n");
}

// Does a locked version satisfy the range a manifest declares? The dependency check matches an unpinned declaration (`^2`) with
// the version the scanner found in a lock file; a stale lock (`x@1.0.0` for `^2`) must not count as having checked it.
// Answers true, false, or undefined when it cannot tell (a tag, a prerelease, a shape not read): undefined never counts as true.
// Only npm and pip ranges are read. An empty spec (a managed version) accepts any version; any other spec of another tool is
// undefined. All patterns are linear: no nested quantifier.
import { pep440Compare } from "./ecosystems.js";

type Triple = [number, number, number];
interface Partial3 { major: number; minor?: number; patch?: number }
const WILD = /^(?:x|X|\*)$/;
const NUMBER = /^\d{1,9}$/;

const cmp3 = (a: Triple, b: Triple): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function triple(v: string): Triple | undefined {
  const m = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** "any" for `*`/`x`; undefined for anything else that is not a (partial) number version. */
function partial(text: string): Partial3 | "any" | undefined {
  const parts = text.replace(/^[v=]+/, "").split(".");
  if (parts.length > 3 || parts[0] === "") return undefined;
  const nums: Array<number | undefined> = [];
  for (const p of parts) {
    if (WILD.test(p)) nums.push(undefined);
    else if (NUMBER.test(p)) nums.push(Number(p));
    else return undefined;
  }
  // a wildcard may only be followed by wildcards
  for (let i = 1; i < nums.length; i++) if (nums[i - 1] === undefined && nums[i] !== undefined) return undefined;
  if (nums[0] === undefined) return "any";
  const out: Partial3 = { major: nums[0] };
  if (nums[1] !== undefined) out.minor = nums[1];
  if (nums[2] !== undefined) out.patch = nums[2];
  return out;
}

type Test = (v: Triple) => boolean;

function comparator(token: string): Test | undefined {
  const op = /^(?:\^|~>|~|>=|<=|>|<|=)?/.exec(token)![0];
  const p = partial(token.slice(op.length));
  if (p === undefined) return undefined;
  if (p === "any") return op === "" || op === "=" || op === "^" || op === "~" || op === "~>" || op === ">=" ? () => true : undefined;
  const lo: Triple = [p.major, p.minor ?? 0, p.patch ?? 0];
  // the first version above everything the partial version names: 1 → 2.0.0, 1.2 → 1.3.0
  const next: Triple = p.minor === undefined ? [p.major + 1, 0, 0] : [p.major, p.minor + 1, 0];
  const exact = p.patch !== undefined;
  switch (op) {
    case "":
    case "=": return exact ? (v) => cmp3(v, lo) === 0 : (v) => cmp3(v, lo) >= 0 && cmp3(v, next) < 0;
    case "~":
    case "~>": return (v) => cmp3(v, lo) >= 0 && cmp3(v, next) < 0;
    case "^": {
      let up: Triple;
      if (p.major > 0) up = [p.major + 1, 0, 0];
      else if (p.minor === undefined) up = [1, 0, 0];
      else if (p.minor > 0) up = [0, p.minor + 1, 0];
      else up = p.patch === undefined ? [0, 1, 0] : [0, 0, p.patch + 1];
      return (v) => cmp3(v, lo) >= 0 && cmp3(v, up) < 0;
    }
    case ">=": return (v) => cmp3(v, lo) >= 0;
    case ">": return exact ? (v) => cmp3(v, lo) > 0 : (v) => cmp3(v, next) >= 0;
    case "<": return (v) => cmp3(v, lo) < 0;
    case "<=": return exact ? (v) => cmp3(v, lo) <= 0 : (v) => cmp3(v, next) < 0;
    default: return undefined;
  }
}

/** One set of an npm range (no `||`): comparators separated by spaces, or a hyphen range. */
function npmSet(set: string): Test | undefined {
  const tokens = set.replace(/(\^|~>?|>=|<=|>|<|=)\s+/g, "$1").split(/\s+/).filter((t) => t !== "");
  if (tokens.length === 0) return () => true;
  const tests: Test[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i + 1] === "-" && tokens[i + 2] !== undefined) {
      const a = comparator(`>=${tokens[i]}`);
      const b = comparator(`<=${tokens[i + 2]}`);
      if (!a || !b) return undefined;
      tests.push(a, b);
      i += 2;
      continue;
    }
    const t = comparator(tokens[i]!);
    if (!t) return undefined;
    tests.push(t);
  }
  return (v) => tests.every((t) => t(v));
}

function npmSatisfies(spec: string, version: string): boolean | undefined {
  const v = triple(version);
  if (!v || spec.length > 200) return undefined;
  const sets = spec.split("||").map(npmSet);
  if (sets.some((s) => s === undefined)) return undefined;
  return sets.some((s) => s!(v));
}

// ── pip ──
const releaseOf = (s: string): number[] => (/^v?(?:\d{1,9}!)?(\d{1,9}(?:\.\d{1,9}){0,8})/.exec(s)?.[1] ?? "").split(".").filter((x) => x !== "").map(Number);
const epochOf = (s: string): number => Number(/^v?(\d{1,9})!/.exec(s)?.[1] ?? 0);
/** Same epoch, and the release of `version` starts with the release of `prefix` (1!1.* is not 1.*). */
const hasPrefix = (version: string, prefix: string): boolean => {
  const p = releaseOf(prefix);
  const v = releaseOf(version);
  return p.length > 0 && epochOf(version) === epochOf(prefix) && p.every((n, i) => v[i] === n);
};

function pipClause(clause: string, version: string): boolean | undefined {
  const m = /^(===|==|!=|~=|<=|>=|<|>)(.{1,64})$/.exec(clause);
  if (!m) return undefined;
  const op = m[1]!;
  const arg = m[2]!;
  if (op === "===") return version === arg;
  if ((op === "==" || op === "!=") && arg.endsWith(".*")) {
    const hit = hasPrefix(version, arg.slice(0, -2));
    return op === "==" ? hit : !hit;
  }
  const c = pep440Compare(version, arg);
  if (c === undefined || arg.includes("*")) return undefined;
  switch (op) {
    case "==": return c === 0;
    case "!=": return c !== 0;
    case "<": return c < 0;
    case "<=": return c <= 0;
    case ">": return c > 0;
    case ">=": return c >= 0;
    case "~=": {
      const rel = releaseOf(arg);
      if (rel.length < 2) return undefined;
      // the prefix keeps the epoch: ~=1!2.2 compares with 1!2.*
      const prefix = `${epochOf(arg)}!${rel.slice(0, -1).join(".")}`;
      return c >= 0 && hasPrefix(version, prefix);
    }
    default: return undefined;
  }
}

function pipSatisfies(spec: string, version: string): boolean | undefined {
  const results = spec.replace(/\s+/g, "").split(",").map((c) => pipClause(c, version));
  if (results.includes(false)) return false;
  return results.includes(undefined) ? undefined : true;
}

/** Does the locked `version` satisfy the declared `spec`? An empty spec (a managed version) accepts any version. */
export function satisfies(tool: string, spec: string, version: string): boolean | undefined {
  if (version === "") return undefined;
  if (spec.trim() === "") return tool === "npm" || tool === "pip" || tool === "maven" || tool === "gradle" ? true : undefined;
  if (tool === "npm") return npmSatisfies(spec.trim(), version);
  if (tool === "pip") return pipSatisfies(spec, version);
  return undefined;
}

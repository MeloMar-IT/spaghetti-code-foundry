// OSV scanner findings for the weekly dependency check: a finding marks the update row of the same package and version as security.
// The check of the dependencies a story adds (new-check.ts) reads the whole report, not only the vulnerable packages.
import { isObj, oneLine, toolFailure, type ToolRun } from "./ecosystems.js";

export const OSV_ARGS = ["--format", "json", "--recursive", "."];
export const OSV_ALL_ARGS = ["--all-packages", ...OSV_ARGS];
export const OSV_LICENCE_ARGS = ["--licenses", "--all-packages", ...OSV_ARGS];
export const OSV_TIMEOUT_MS = 5 * 60_000;
export const OSV_MISSING_NOTE = "osv-scanner is not installed; only npm audit marks updates as security";
export const OSV_IDS_MAX = 10;
export const OSV_LICENCES_MAX = 20;
export const OSV_LICENCE_LEN_MAX = 200;

export interface OsvFinding { ecosystem: string; name: string; version: string }
export interface OsvResult { installed: boolean; ok: boolean; note?: string; findings: OsvFinding[] }

/** One package of the report, vulnerable or not (the report lists all of them after --all-packages). */
export interface OsvPackage extends OsvFinding {
  vulnerable: boolean;
  /** At most OSV_IDS_MAX ids of at most 100 characters: for display only. */
  ids: string[];
  /** The `source.path` of the report entry: the lock or manifest file the package comes from. */
  source: string;
  /** Only when the package has a `licenses` list. */
  licences?: string[];
  /** The licence list was longer than the caps, so it is cut and cannot be judged. */
  licencesIncomplete: boolean;
}
export interface OsvPackagesResult { installed: boolean; ok: boolean; note?: string; packages: OsvPackage[] }

/** The OSV ecosystem → the tools whose update rows it marks. */
export const OSV_TOOLS: Record<string, string[]> = {
  npm: ["npm"], Maven: ["maven", "gradle"], PyPI: ["pip"], Go: ["go"], "GitHub Actions": ["actions"],
};

/** The same package in the report of a tool and in the report of OSV: pip names are PEP 503 names, a leading "v" is dropped. */
export function osvKey(tool: string, name: string, version: string): string {
  const n = tool === "pip" ? name.toLowerCase().replace(/[-_.]+/g, "-") : tool === "actions" ? name.toLowerCase() : name;
  return `${tool}\u0000${n}\u0000${version.replace(/^v/, "")}`;
}

function readLicences(p: Record<string, unknown>): { licences?: string[]; incomplete: boolean } {
  if (!Array.isArray(p.licenses)) return { incomplete: false };
  const out: string[] = [];
  let incomplete = p.licenses.length > OSV_LICENCES_MAX;
  for (const l of p.licenses.slice(0, OSV_LICENCES_MAX)) {
    if (typeof l !== "string" || l.length > OSV_LICENCE_LEN_MAX) incomplete = true;
    else out.push(l);
  }
  return { licences: out, incomplete };
}

/** Every package of the JSON report of osv-scanner, merged by ecosystem, name, version and source. undefined when it is not a report. */
export function parseOsvPackages(text: string): OsvPackage[] | undefined {
  let j: unknown;
  try {
    j = JSON.parse(String(text ?? "").trim() || "{}");
  } catch {
    return undefined;
  }
  if (!isObj(j)) return undefined;
  const out: OsvPackage[] = [];
  const index = new Map<string, OsvPackage>();
  for (const res of Array.isArray(j.results) ? j.results : []) {
    if (!isObj(res)) continue;
    const source = isObj(res.source) && typeof res.source.path === "string" ? res.source.path.slice(0, 500) : "";
    for (const p of Array.isArray(res.packages) ? res.packages : []) {
      if (!isObj(p) || !isObj(p.package)) continue;
      const { name, version, ecosystem } = p.package;
      if (typeof name !== "string" || typeof version !== "string" || typeof ecosystem !== "string" || name.length > 300 || version.length > 100) continue;
      const eco = ecosystem.split(":")[0]!;
      const vulns = Array.isArray(p.vulnerabilities) ? p.vulnerabilities : [];
      const ids = vulns.map((v) => (isObj(v) && typeof v.id === "string" ? v.id.slice(0, 100) : "")).filter((id) => id !== "");
      const lic = readLicences(p);
      const key = `${eco}\u0000${name}\u0000${version}\u0000${source}`;
      const have = index.get(key);
      if (!have) {
        const pkg: OsvPackage = {
          ecosystem: eco, name, version, vulnerable: vulns.length > 0, ids: [...new Set(ids)].slice(0, OSV_IDS_MAX), source, licencesIncomplete: lic.incomplete,
        };
        if (lic.licences) pkg.licences = lic.licences;
        index.set(key, pkg);
        out.push(pkg);
        continue;
      }
      if (vulns.length > 0) have.vulnerable = true;
      have.ids = [...new Set([...have.ids, ...ids])].slice(0, OSV_IDS_MAX);
      if (lic.licences) have.licences = [...new Set([...(have.licences ?? []), ...lic.licences])].slice(0, OSV_LICENCES_MAX);
      if (lic.incomplete) have.licencesIncomplete = true;
    }
  }
  return out;
}

/** The packages with at least one vulnerability in the JSON report of osv-scanner. undefined when it is not a report. */
export function parseOsvReport(text: string): OsvFinding[] | undefined {
  const all = parseOsvPackages(text);
  if (!all) return undefined;
  const out: OsvFinding[] = [];
  const seen = new Set<string>();
  for (const p of all) {
    if (!p.vulnerable) continue;
    const key = `${p.ecosystem}\u0000${p.name}\u0000${p.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ecosystem: p.ecosystem, name: p.name, version: p.version });
  }
  return out;
}

/** Exit 0 (nothing found) and 1 (something found) are normal; 128 means the scanner found no package files. */
export function osvPackagesFromRun(r: ToolRun): OsvPackagesResult {
  const none = (note: string): OsvPackagesResult => ({ installed: true, ok: false, note, packages: [] });
  if (r.error?.code === "ENOENT") return { installed: false, ok: false, packages: [] };
  const f = toolFailure("osv-scanner", r, OSV_TIMEOUT_MS);
  if (f) return none(f);
  if (r.status === 128) return { installed: true, ok: true, packages: [] };
  if (r.status !== 0 && r.status !== 1) return none(`osv-scanner failed with exit code ${r.status ?? "none"}`);
  const packages = parseOsvPackages(r.stdout ?? "");
  if (!packages) return none(oneLine("the output of osv-scanner is not a JSON report"));
  return { installed: true, ok: true, packages };
}

export function osvFromRun(r: ToolRun): OsvResult {
  const p = osvPackagesFromRun(r);
  if (!p.ok) return { installed: p.installed, ok: false, ...(p.note !== undefined ? { note: p.note } : {}), findings: [] };
  return { installed: true, ok: true, findings: parseOsvReport(r.status === 128 ? "" : (r.stdout ?? "")) ?? [] };
}

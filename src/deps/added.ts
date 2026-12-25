// The dependencies a story adds (issue-gitflow dependency check): which packages a changed manifest declares that the
// old version of the file did not. Pure logic: tools/deps-new.mjs runs git and the scanner and hands the file texts to these
// functions. A declaration the parsers cannot read is never taken for "no dependency": it is reported, and the check blocks.
import { isDepName, type DepTool } from "./check.js";
import { GO_PATH, PIP_NAME, isExactVersion, isObj, oneLine } from "./ecosystems.js";

export type NewDepTool = Exclude<DepTool, "actions">;
export type ManifestKind =
  | "package-json" | "package-lock" | "pom" | "gradle-lock" | "gradle-build" | "requirements"
  | "poetry-lock" | "pipfile-lock" | "go-mod" | "yarn-lock" | "pnpm-lock";

/** `version` is "" when the declaration does not name one release; `spec` is the raw specifier. */
export interface ManifestDep { tool: NewDepTool; name: string; version: string; spec: string }
export interface AddedDep extends ManifestDep { file: string }
/** One changed file: the text before (when it existed) and after (when it still exists), or why the text could not be read. */
export interface ManifestChange { path: string; before?: string; after?: string; problem?: string }
export type ParseResult = { ok: true; deps: ManifestDep[]; unknown: string[] } | { ok: false; reason: string };

export const MANIFEST_MAX_BYTES = 32 * 1024 * 1024;
export const MANIFEST_FILES_MAX = 64;
export const ADDED_MAX = 5000;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const bad = (reason: string): ParseResult => ({ ok: false, reason });

/** The kind of a file by its base name; undefined for other files and for anything below node_modules/ or vendor/. */
export function manifestKind(path: string): ManifestKind | undefined {
  const parts = path.split("/");
  const base = parts[parts.length - 1] ?? "";
  if (parts.slice(0, -1).some((p) => p === "node_modules" || p === "vendor")) return undefined;
  switch (base) {
    case "package.json": return "package-json";
    case "package-lock.json": return "package-lock";
    case "pom.xml": return "pom";
    case "gradle.lockfile": return "gradle-lock";
    case "build.gradle":
    case "build.gradle.kts": return "gradle-build";
    case "poetry.lock": return "poetry-lock";
    case "Pipfile.lock": return "pipfile-lock";
    case "go.mod": return "go-mod";
    case "yarn.lock": return "yarn-lock";
    case "pnpm-lock.yaml": return "pnpm-lock";
    default: return /^requirements[A-Za-z0-9_.-]{0,60}\.txt$/.test(base) ? "requirements" : undefined;
  }
}

// ── package.json and package-lock.json ──
const NPM_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const NPM_LOCAL = /^(?:file|link|workspace|portal):/;
const NPM_OTHER_SOURCE = /^(?:npm:|git|github:|gitlab:|bitbucket:|https?:|[^\s/@]{1,100}\/[^\s/]{1,100}$)/;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parsePackageJson(text: string): ParseResult {
  const j = parseJson(text);
  if (!isObj(j)) return bad("not a JSON object");
  const deps: ManifestDep[] = [];
  const unknown: string[] = [];
  for (const field of NPM_FIELDS) {
    const m = j[field];
    if (m === undefined) continue;
    if (!isObj(m)) return bad(`"${field}" is not an object`);
    for (const [name, spec] of Object.entries(m)) {
      if (!isDepName("npm", name) || typeof spec !== "string" || spec.length > 200) {
        unknown.push(oneLine(`${field}: ${name}`, 120));
        continue;
      }
      if (NPM_LOCAL.test(spec)) continue;
      if (NPM_OTHER_SOURCE.test(spec)) {
        unknown.push(oneLine(`${field}: ${name}: ${spec}`, 120));
        continue;
      }
      deps.push({ tool: "npm", name, version: isExactVersion("npm", spec) ? spec : "", spec });
    }
  }
  return { ok: true, deps, unknown };
}

function parsePackageLock(text: string): ParseResult {
  const j = parseJson(text);
  if (!isObj(j)) return bad("not a JSON object");
  if (!isObj(j.packages)) return bad('no "packages" list (lockfile version 1 is not read)');
  const deps: ManifestDep[] = [];
  const unknown: string[] = [];
  for (const [key, e] of Object.entries(j.packages)) {
    if (key === "") continue;
    const at = key.lastIndexOf("node_modules/");
    if (at < 0) continue; // a workspace folder, not an installed package
    if (!isObj(e)) {
      unknown.push(oneLine(key, 120));
      continue;
    }
    if (e.link === true || (typeof e.resolved === "string" && NPM_LOCAL.test(e.resolved))) continue;
    const name = typeof e.name === "string" ? e.name : key.slice(at + "node_modules/".length);
    if (!isDepName("npm", name) || typeof e.version !== "string" || e.version.length > 100) {
      unknown.push(oneLine(key, 120));
      continue;
    }
    deps.push({ tool: "npm", name, version: isExactVersion("npm", e.version) ? e.version : "", spec: e.version });
  }
  return { ok: true, deps, unknown };
}

// ── pom.xml (indexOf loops: no regular expression over the file) ──
function stripXmlComments(text: string): string | undefined {
  let out = "";
  let at = 0;
  for (;;) {
    const open = text.indexOf("<!--", at);
    if (open < 0) return out + text.slice(at);
    const close = text.indexOf("-->", open + 4);
    if (close < 0) return undefined;
    out += text.slice(at, open);
    at = close + 3;
  }
}

function tagText(block: string, tag: string): string | undefined {
  const open = block.indexOf(`<${tag}>`);
  if (open < 0) return undefined;
  const close = block.indexOf(`</${tag}>`, open);
  return close < 0 ? undefined : block.slice(open + tag.length + 2, close).trim();
}

/** The block without the text between <tag> and </tag> (all of them). */
function withoutTag(block: string, tag: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const open = block.indexOf(`<${tag}>`, at);
    if (open < 0) return out + block.slice(at);
    const close = block.indexOf(`</${tag}>`, open);
    if (close < 0) return out + block.slice(at, open);
    out += block.slice(at, open);
    at = close + tag.length + 3;
  }
}

function pomProperties(text: string): Map<string, string> {
  const props = new Map<string, string>();
  const body = tagText(text, "properties");
  if (body === undefined) return props;
  let at = 0;
  for (;;) {
    const open = body.indexOf("<", at);
    if (open < 0) return props;
    const end = body.indexOf(">", open);
    if (end < 0) return props;
    const tag = body.slice(open + 1, end);
    const close = body.indexOf(`</${tag}>`, end);
    if (tag === "" || tag.startsWith("/") || tag.startsWith("!") || close < 0 || tag.length > 100) {
      at = end + 1;
      continue;
    }
    props.set(tag, body.slice(end + 1, close).trim());
    at = close + tag.length + 3;
  }
}

function parsePom(text: string): ParseResult {
  const clean = stripXmlComments(text);
  if (clean === undefined) return bad("an XML comment is not closed");
  const props = pomProperties(clean);
  const deps: ManifestDep[] = [];
  const unknown: string[] = [];
  // Any spelling of the tags: `<dependency >`, a line break before `>`, `</dependency >`. Linear: no nested quantifier.
  const OPEN = /<dependency(?=[\s>])/g;
  const CLOSE = /<\/dependency\s*>/g;
  let at = 0;
  for (;;) {
    OPEN.lastIndex = at;
    const o = OPEN.exec(clean);
    if (!o) break;
    const gt = clean.indexOf(">", o.index);
    CLOSE.lastIndex = o.index;
    const c = CLOSE.exec(clean);
    if (!c || gt < 0 || gt > c.index) return bad("a <dependency> is not closed");
    const block = withoutTag(clean.slice(gt + 1, c.index), "exclusions");
    at = c.index + c[0].length;
    const group = tagText(block, "groupId");
    const artifact = tagText(block, "artifactId");
    const name = group !== undefined && artifact !== undefined ? `${group}:${artifact}` : "";
    if (!isDepName("maven", name) || name.split(":").length !== 2) {
      unknown.push(oneLine(block.replace(/\s+/g, " "), 120));
      continue;
    }
    const raw = tagText(block, "version") ?? "";
    const prop = /^\$\{([^{}]{1,100})\}$/.exec(raw);
    const resolved = prop ? (props.get(prop[1]!) ?? raw) : raw;
    deps.push({ tool: "maven", name, version: isExactVersion("maven", resolved) ? resolved : "", spec: raw });
  }
  return { ok: true, deps, unknown };
}

// ── Gradle ──
const GRADLE_CONFIGS = new Set([
  "implementation", "api", "compileOnly", "runtimeOnly", "annotationProcessor", "kapt", "ksp", "classpath", "developmentOnly",
  "testImplementation", "testRuntimeOnly", "testCompileOnly", "compile", "runtime", "testCompile", "testRuntime",
]);
const isGradleConfig = (w: string): boolean => GRADLE_CONFIGS.has(w) || /(?:Implementation|Api|CompileOnly|RuntimeOnly)$/.test(w);

function parseGradleLock(text: string): ParseResult {
  const deps: ManifestDep[] = [];
  const unknown: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("empty=")) continue;
    const eq = line.indexOf("=");
    const parts = (eq < 0 ? line : line.slice(0, eq)).split(":");
    const name = `${parts[0] ?? ""}:${parts[1] ?? ""}`;
    const version = parts[2] ?? "";
    if (parts.length !== 3 || !isDepName("maven", name) || version === "") {
      unknown.push(oneLine(line, 120));
      continue;
    }
    deps.push({ tool: "gradle", name, version: isExactVersion("gradle", version) ? version : "", spec: version });
  }
  return { ok: true, deps, unknown };
}

/** One declaration: a dependency, "skip" (a project or file dependency), or undefined (not understood). */
function gradleDecl(stmt: string): ManifestDep | "skip" | undefined {
  const w = /^[A-Za-z][A-Za-z0-9_]*/.exec(stmt)?.[0];
  if (w === undefined || !isGradleConfig(w)) return undefined;
  let rest = stmt.slice(w.length).trim();
  if (/^\(?\s*(?:project|files|fileTree)\(/.test(rest)) return "skip";
  if (rest.startsWith("(") && rest.endsWith(")")) rest = rest.slice(1, -1).trim();
  const wrapped = /^(?:platform|enforcedPlatform)\((.*)\)$/.exec(rest);
  if (wrapped) rest = wrapped[1]!.trim();
  const q = /^(["'])([^"'$\\]{1,300})\1$/.exec(rest);
  if (!q) return undefined;
  const parts = q[2]!.split(":");
  if (parts.length < 2 || parts.length > 4) return undefined;
  const name = `${parts[0]}:${parts[1]}`;
  const spec = (parts[2] ?? "").split("@")[0]!;
  if (!isDepName("maven", name) || spec.length > 100) return undefined;
  return { tool: "gradle", name, version: isExactVersion("gradle", spec) ? spec : "", spec };
}

function parseGradleBuild(text: string): ParseResult {
  const deps: ManifestDep[] = [];
  const unknown: string[] = [];
  const decl = (stmt: string): void => {
    const r = gradleDecl(stmt);
    if (r === "skip") return;
    if (r === undefined) unknown.push(oneLine(stmt, 120));
    else deps.push(r);
  };
  // stack: one entry per open brace; true marks a `dependencies {` block. Text directly in such a block is a declaration.
  const stack: boolean[] = [];
  let inComment = false;
  for (const line of text.split("\n")) {
    let quote = "";
    let out = ""; // text outside any dependencies block
    let cur = ""; // text directly inside one
    const direct = (): boolean => stack.length > 0 && stack.lastIndexOf(true) === stack.length - 1;
    const outside = (): boolean => !stack.includes(true);
    const flush = (): void => {
      for (const s of cur.split(";")) if (s.trim() !== "") decl(s.trim());
      cur = "";
    };
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (inComment) {
        if (ch === "*" && line[i + 1] === "/") {
          inComment = false;
          i++;
        }
        continue;
      }
      if (quote !== "") {
        if (direct()) cur += ch;
        else if (outside()) out += ch;
        if (ch === "\\" && i + 1 < line.length) {
          i++;
          if (direct()) cur += line[i]!;
          else if (outside()) out += line[i]!;
        } else if (ch === quote) quote = "";
        continue;
      }
      if (ch === "/" && line[i + 1] === "/") break;
      if (ch === "/" && line[i + 1] === "*") {
        inComment = true;
        i++;
        continue;
      }
      if (ch === "{") {
        if (direct()) {
          flush();
          stack.push(false);
        } else if (outside()) {
          const isDeps = /(?:^|[^\w.])dependencies\s*$/.test(out);
          stack.push(isDeps);
          if (isDeps) out = "";
        } else stack.push(false);
        continue;
      }
      if (ch === "}") {
        if (direct()) flush();
        stack.pop();
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      if (direct()) cur += ch;
      else if (outside()) out += ch;
    }
    if (direct()) flush();
    const t = out.trim();
    if (outside() && /^[A-Za-z]\w*[\s(]/.test(t)) {
      const w = /^[A-Za-z]\w*/.exec(t)![0];
      if (isGradleConfig(w)) decl(t);
    }
  }
  return { ok: true, deps, unknown };
}

// ── pip ──
const PIP_CLAUSE = /^(?:===|==|!=|~=|<=|>=|<|>)[A-Za-z0-9.*+!_-]{1,64}$/;

function parseRequirements(text: string): ParseResult {
  const deps: ManifestDep[] = [];
  const unknown: string[] = [];
  const lines = text.replace(/\\\r?\n/g, " ").split("\n");
  for (const raw of lines) {
    let line = raw;
    const hash = line.search(/(?:^|\s)#/);
    if (hash >= 0) line = line.slice(0, hash);
    const opt = line.indexOf(" --");
    if (opt >= 0) line = line.slice(0, opt);
    line = line.trim();
    if (line === "") continue;
    if (line.startsWith("-")) {
      // An included file (-r, -c) holds dependencies this check does not read, so it is reported. So is an editable URL.
      // The other option lines (--index-url, --hash …) declare no dependency.
      if (/^(?:-r|-c|--requirement|--constraint)/.test(line) || (/^(?:-e|--editable)[\s=]/.test(line) && (line.includes("://") || line.includes("git+")))) {
        unknown.push(oneLine(line, 120));
      }
      continue;
    }
    const semi = line.indexOf(";");
    if (semi >= 0) line = line.slice(0, semi).trim();
    const name = /^[A-Za-z0-9][A-Za-z0-9._-]{0,98}/.exec(line)?.[0];
    if (name === undefined || !PIP_NAME.test(name)) {
      unknown.push(oneLine(line, 120));
      continue;
    }
    let rest = line.slice(name.length).trim();
    if (rest.startsWith("[")) {
      const end = rest.indexOf("]");
      if (end < 0) {
        unknown.push(oneLine(line, 120));
        continue;
      }
      rest = rest.slice(end + 1).trim();
    }
    const spec = rest.replace(/\s+/g, "");
    if (spec === "") {
      deps.push({ tool: "pip", name, version: "", spec: "" });
      continue;
    }
    const clauses = spec.split(",");
    if (spec.length > 200 || !clauses.every((c) => PIP_CLAUSE.test(c))) {
      unknown.push(oneLine(line, 120));
      continue;
    }
    const pin = clauses.length === 1 && spec.startsWith("==") && !spec.startsWith("===") ? spec.slice(2) : "";
    deps.push({ tool: "pip", name, version: isExactVersion("pip", pin) ? pin : "", spec });
  }
  return { ok: true, deps, unknown };
}

const POETRY_PACKAGE_KEYS = new Set([
  "name", "version", "description", "optional", "python-versions", "category", "files", "groups", "markers", "develop",
]);
const POETRY_SECTIONS = new Set(["[package.dependencies]", "[package.extras]", "[package.source]", "[metadata]", "[metadata.files]", "[package.files]"]);

const POETRY_METADATA_KEYS = new Set(["lock-version", "python-versions", "content-hash"]);
/** Is this key allowed in a table of poetry.lock that is not a [[package]]? Before any table, and in [metadata], only known keys. */
function poetryKeyOk(section: string, key: string): boolean {
  if (section === "") return false;
  if (section === "[metadata]") return POETRY_METADATA_KEYS.has(key);
  return /^(?:[A-Za-z0-9_-]{1,100}|"[^"]{1,100}")$/.test(key);
}

function parsePoetryLock(text: string): ParseResult {
  const deps: ManifestDep[] = [];
  const unknown: string[] = [];
  let pkg: { name?: string; version?: string } | undefined;
  let inPackage = false; // directly in a [[package]] table (not in one of its sub-tables)
  let inArray = false;
  let section = ""; // the header line of the table the lines belong to; "" before the first one
  const endPackage = (): void => {
    if (!pkg) return;
    const v = pkg.version ?? "";
    if (pkg.name === undefined || !PIP_NAME.test(pkg.name) || v === "" || !/^[A-Za-z0-9][A-Za-z0-9._+!-]{0,63}$/.test(v)) {
      unknown.push(oneLine(`package ${pkg.name ?? "(no name)"} ${v}`, 120));
    } else deps.push({ tool: "pip", name: pkg.name, version: isExactVersion("pip", v) ? v : "", spec: v });
    pkg = undefined;
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (inArray) {
      if (line.startsWith("]")) inArray = false;
      continue;
    }
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      endPackage();
      inPackage = false;
      section = line;
      if (line === "[[package]]") {
        pkg = {};
        inPackage = true;
      } else if (!POETRY_SECTIONS.has(line)) unknown.push(oneLine(line, 120));
      continue;
    }
    const eq = line.indexOf("=");
    const key = eq < 0 ? "" : line.slice(0, eq).trim();
    const value = eq < 0 ? "" : line.slice(eq + 1).trim();
    if (inPackage && pkg) {
      if (!POETRY_PACKAGE_KEYS.has(key)) {
        unknown.push(oneLine(line, 120));
        continue;
      }
      if (key === "name" || key === "version") {
        const m = /^"([^"\\]{1,100})"$/.exec(value);
        if (!m) unknown.push(oneLine(line, 120));
        else pkg[key] = m[1]!;
        continue;
      }
    } else if (!poetryKeyOk(section, key)) {
      // a key outside a known table (such as `package = [{ name = … }]` at the top or in [metadata]) could declare a package
      unknown.push(oneLine(line, 120));
      continue;
    }
    if (value.endsWith("[") || value === "[") inArray = true;
  }
  endPackage();
  return { ok: true, deps, unknown };
}

function parsePipfileLock(text: string): ParseResult {
  const j = parseJson(text);
  if (!isObj(j)) return bad("not a JSON object");
  if (!isObj(j.default) && !isObj(j.develop)) return bad('no "default" or "develop" section');
  const deps: ManifestDep[] = [];
  const unknown: string[] = [];
  for (const section of ["default", "develop"]) {
    const m = j[section];
    if (m === undefined) continue;
    if (!isObj(m)) return bad(`"${section}" is not an object`);
    for (const [name, e] of Object.entries(m)) {
      if (!PIP_NAME.test(name) || !isObj(e) || typeof e.version !== "string" || e.version.length > 100) {
        unknown.push(oneLine(`${section}: ${name}`, 120));
        continue;
      }
      const pin = e.version.startsWith("==") && !e.version.startsWith("===") ? e.version.slice(2) : "";
      deps.push({ tool: "pip", name, version: isExactVersion("pip", pin) ? pin : "", spec: e.version });
    }
  }
  return { ok: true, deps, unknown };
}

// ── go.mod ──
function goDep(path: string, version: string): ManifestDep | undefined {
  if (!GO_PATH.test(path) || !isExactVersion("go", version)) return undefined;
  return { tool: "go", name: path, version, spec: version };
}

function parseGoMod(text: string): ParseResult {
  const deps: ManifestDep[] = [];
  const unknown: string[] = [];
  let block = ""; // the directive of the open ( ... ) block
  const words = (s: string): string[] => s.split(/[ \t]+/).filter((x) => x !== "");
  const require = (body: string, whole: string): void => {
    const [path = "", version = "", ...more] = words(body);
    const d = more.length === 0 ? goDep(path, version) : undefined;
    if (d) deps.push(d);
    else unknown.push(oneLine(whole, 120));
  };
  const replace = (body: string, whole: string): void => {
    const sides = body.split("=>");
    const right = sides.length === 2 ? words(sides[1]!) : [];
    const left = sides.length === 2 ? words(sides[0]!) : [];
    if (left.length < 1 || left.length > 2 || right.length < 1 || right.length > 2) {
      unknown.push(oneLine(whole, 120));
      return;
    }
    const target = right[0]!;
    if (right.length === 1 && /^(?:\.{1,2}\/|\/)/.test(target)) return; // a local path: local code
    const d = right.length === 2 ? goDep(target, right[1]!) : undefined;
    if (d) deps.push(d);
    else if (!(right.length === 1 && /^(?:\.{1,2}|\/)/.test(target))) unknown.push(oneLine(whole, 120));
  };
  for (const raw of text.split("\n")) {
    const c = raw.indexOf("//");
    const line = (c >= 0 ? raw.slice(0, c) : raw).trim();
    if (line === "") continue;
    if (block !== "") {
      if (line === ")") block = "";
      else if (block === "require") require(line, line);
      else if (block === "replace") replace(line, line);
      continue;
    }
    const w = words(line);
    const directive = w[0]!;
    const body = line.slice(directive.length).trim();
    if (body === "(") {
      block = directive;
      continue;
    }
    if (directive === "require") require(body, line);
    else if (directive === "replace") replace(body, line);
  }
  return { ok: true, deps, unknown };
}

/** The dependencies a file declares, and the declarations it could not read. */
export function parseManifest(kind: ManifestKind, text: string): ParseResult {
  switch (kind) {
    case "package-json": return parsePackageJson(text);
    case "package-lock": return parsePackageLock(text);
    case "pom": return parsePom(text);
    case "gradle-lock": return parseGradleLock(text);
    case "gradle-build": return parseGradleBuild(text);
    case "requirements": return parseRequirements(text);
    case "poetry-lock": return parsePoetryLock(text);
    case "pipfile-lock": return parsePipfileLock(text);
    case "go-mod": return parseGoMod(text);
    case "yarn-lock":
    case "pnpm-lock": return { ok: true, deps: [], unknown: [] };
    default: {
      const never: never = kind;
      return bad(`unknown kind ${String(never)}`);
    }
  }
}

const tupleKey = (d: ManifestDep): string => `${d.tool}\u0000${d.name}\u0000${d.spec}\u0000${d.version}`;
const dirOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf("/")));

/** The packages the changed files declare that their old text did not (a changed specifier or version counts), and why a file could not be checked. */
export function addedDeps(changes: ManifestChange[]): { added: AddedDep[]; problems: string[] } {
  const problems: string[] = [];
  const found = new Map<string, AddedDep>();
  const list = changes.filter((c) => manifestKind(c.path) !== undefined);
  if (list.length > MANIFEST_FILES_MAX) problems.push(`${list.length} dependency files changed (more than ${MANIFEST_FILES_MAX}), so they were not checked`);
  for (const change of list.slice(0, MANIFEST_FILES_MAX)) {
    const kind = manifestKind(change.path)!;
    const path = oneLine(change.path, 200);
    if (change.problem !== undefined) {
      problems.push(`${path} could not be read (${change.problem}); its dependencies were not checked`); // the tool's own words
      continue;
    }
    if (change.after === undefined) continue;
    if (kind === "yarn-lock" || kind === "pnpm-lock") {
      // Not read: its additions (transitive packages too) cannot be listed, so a direct dependency in package.json does not vouch for it.
      problems.push(`${path}: a yarn or pnpm lock file changed; its packages are not read, so the new ones cannot be checked — set deps_check: no`);
      continue;
    }
    const after = parseManifest(kind, change.after);
    if (!after.ok) {
      problems.push(`${path} could not be read (${after.reason}); its dependencies were not checked`); // a fixed reason of a parser
      continue;
    }
    const before = change.before === undefined ? undefined : parseManifest(kind, change.before);
    const oldDeps = new Set(before?.ok ? before.deps.map(tupleKey) : []);
    const oldUnknown = new Set(before?.ok ? before.unknown : []);
    for (const d of after.deps) {
      if (oldDeps.has(tupleKey(d))) continue;
      const key = `${tupleKey(d)}\u0000${dirOf(change.path)}`;
      if (!found.has(key)) found.set(key, { ...d, file: change.path });
    }
    for (const u of after.unknown) {
      if (!oldUnknown.has(u)) problems.push(`${path}: a dependency declaration was not understood: ${u}`);
    }
  }
  let added = [...found.values()].sort((a, b) => cmp(a.tool, b.tool) || cmp(a.name, b.name) || cmp(a.version, b.version) || cmp(a.file, b.file));
  if (added.length > ADDED_MAX) {
    problems.push(`${added.length} new dependencies (more than ${ADDED_MAX}), so they were not checked`);
    added = added.slice(0, ADDED_MAX);
  }
  return { added, problems };
}

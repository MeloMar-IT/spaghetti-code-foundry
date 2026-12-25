import { describe, expect, it } from "vitest";
import { addedDeps, manifestKind, parseManifest, ADDED_MAX, type AddedDep, type ManifestChange } from "../src/deps/added.js";
import { isExactVersion } from "../src/deps/ecosystems.js";
import { judgeLicences, judgeNewDeps, newDepsText, parseKept, parseLicenceRules, relativeSource } from "../src/deps/new-check.js";
import { OSV_ARGS, osvFromRun, osvPackagesFromRun, parseOsvPackages, parseOsvReport, type OsvPackage } from "../src/deps/osv.js";

// The dependency check of issue-gitflow, as pure functions: no git, no process, no network.

const parse = (kind: Parameters<typeof parseManifest>[0], text: string) => {
  const r = parseManifest(kind, text);
  if (!r.ok) throw new Error(`not ok: ${r.reason}`);
  return r;
};
const names = (kind: Parameters<typeof parseManifest>[0], text: string) => parse(kind, text).deps.map((d) => `${d.name}@${d.version || "?"}|${d.spec}`);

describe("manifestKind", () => {
  it("knows the formats and skips node_modules and vendor", () => {
    expect(manifestKind("web/package.json")).toBe("package-json");
    expect(manifestKind("package-lock.json")).toBe("package-lock");
    expect(manifestKind("a/pom.xml")).toBe("pom");
    expect(manifestKind("gradle.lockfile")).toBe("gradle-lock");
    expect(manifestKind("app/build.gradle.kts")).toBe("gradle-build");
    expect(manifestKind("requirements-dev.txt")).toBe("requirements");
    expect(manifestKind("poetry.lock")).toBe("poetry-lock");
    expect(manifestKind("Pipfile.lock")).toBe("pipfile-lock");
    expect(manifestKind("go.mod")).toBe("go-mod");
    expect(manifestKind("yarn.lock")).toBe("yarn-lock");
    expect(manifestKind("pnpm-lock.yaml")).toBe("pnpm-lock");
    expect(manifestKind("node_modules/x/package.json")).toBeUndefined();
    expect(manifestKind("vendor/x/go.mod")).toBeUndefined();
    expect(manifestKind("README.md")).toBeUndefined();
  });
});

describe("isExactVersion", () => {
  it("accepts one release and rejects ranges, tags and wildcards", () => {
    expect(isExactVersion("npm", "4.17.20")).toBe(true);
    expect(isExactVersion("npm", "1.0.0-beta.1")).toBe(true);
    for (const v of ["^2", "latest", "1.x", "~1.2.3", ">=1.0.0", "*", "1.2"]) expect(isExactVersion("npm", v)).toBe(false);
    expect(isExactVersion("maven", "2.3.1")).toBe(true);
    expect(isExactVersion("maven", "1.x")).toBe(false);
    expect(isExactVersion("maven", "[1.0,2.0)")).toBe(false);
    expect(isExactVersion("maven", "1.0-SNAPSHOT")).toBe(false);
    expect(isExactVersion("pip", "1.2.3")).toBe(true);
    expect(isExactVersion("pip", "1.0rc1")).toBe(true);
    expect(isExactVersion("pip", "1.*")).toBe(false);
    expect(isExactVersion("go", "v1.2.3")).toBe(true);
    expect(isExactVersion("go", "1.2.3")).toBe(false);
  });
});

describe("parseManifest", () => {
  it("package.json: ranges keep their spec, local specs are skipped, other sources are unknown", () => {
    const r = parse("package-json", JSON.stringify({
      dependencies: { a: "^1", b: "2.0.0", c: "file:../c", d: "workspace:*", e: "npm:other@1.0.0", f: "user/repo", g: "latest" },
      devDependencies: { h: "1.x" },
      peerDependencies: { "@s/p": ">=1" },
    }));
    expect(r.deps.map((d) => `${d.name}|${d.version}|${d.spec}`)).toEqual(["a||^1", "b|2.0.0|2.0.0", "g||latest", "h||1.x", "@s/p||>=1"]);
    expect(r.unknown).toHaveLength(2);
    expect(parseManifest("package-json", "{")).toMatchObject({ ok: false });
    expect(parseManifest("package-json", '{"dependencies": []}')).toMatchObject({ ok: false });
  });

  it("package-lock.json v3: a scoped name, nested paths, links; no packages list is not ok", () => {
    const text = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "x" },
        "node_modules/lodash": { version: "4.17.20" },
        "node_modules/a/node_modules/@s/b": { version: "1.0.0" },
        "node_modules/l": { link: true },
        "packages/ws": { version: "1.0.0" },
      },
    });
    expect(names("package-lock", text)).toEqual(["lodash@4.17.20|4.17.20", "@s/b@1.0.0|1.0.0"]);
    expect(parseManifest("package-lock", '{"lockfileVersion":1,"dependencies":{}}')).toMatchObject({ ok: false });
  });

  it("pom.xml: properties, comments, exclusions; a block without artifactId is unknown", () => {
    const pom = `<project><properties><junit.version>4.12</junit.version></properties><dependencies>
      <!-- <dependency><groupId>x</groupId><artifactId>old</artifactId><version>1</version></dependency> -->
      <dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>\${junit.version}</version></dependency>
      <dependency><groupId>g</groupId><artifactId>managed</artifactId>
        <exclusions><exclusion><groupId>e</groupId><artifactId>e</artifactId></exclusion></exclusions></dependency>
      <dependency><groupId>g</groupId></dependency>
      <dependency><groupId>g</groupId><artifactId>range</artifactId><version>[1,2)</version></dependency>
    </dependencies></project>`;
    const r = parse("pom", pom);
    expect(r.deps.map((d) => `${d.name}|${d.version}|${d.spec}`)).toEqual(["junit:junit|4.12|${junit.version}", "g:managed||", "g:range||[1,2)"]);
    expect(r.unknown).toHaveLength(1);
    expect(parseManifest("pom", "<!-- open")).toMatchObject({ ok: false });
  });

  it("pom.xml: any spelling of the dependency tags is read; an unclosed one is not ok", () => {
    const pom = "<project><dependencies><dependency >\n<groupId>g</groupId><artifactId>a</artifactId><version>1.0</version></dependency\n >\n</dependencies></project>";
    expect(names("pom", pom)).toEqual(["g:a@1.0|1.0"]);
    expect(parseManifest("pom", "<dependency >\n<groupId>g</groupId>")).toMatchObject({ ok: false });
  });

  it("Gradle lock file and build file", () => {
    expect(names("gradle-lock", "# c\norg.a:b:1.2.3=compileClasspath\nempty=x\n")).toEqual(["org.a:b@1.2.3|1.2.3"]);
    const build = [
      "plugins { id 'java' }",
      "dependencies {",
      '  implementation "org.a:b:1.0"',
      "  implementation('org.c:d:2.+')",
      '  api(project(":x"))',
      "  testImplementation libs.junit",
      "  implementation(\"g:h:3\") { exclude group: 'x' }",
      "}",
      'dependencies { implementation("g:a:1") }',
      'dependencies { implementation(libs.foo) }',
      "implementation(libs.bar)",
      "// implementation 'ignored:ignored:1'",
    ].join("\n");
    const r = parse("gradle-build", build);
    expect(r.deps.map((d) => `${d.name}|${d.version}`)).toEqual(["org.a:b|1.0", "org.c:d|", "g:h|3", "g:a|1"]);
    expect(r.unknown).toEqual(["testImplementation libs.junit", "implementation(libs.foo)", "implementation(libs.bar)"]);
  });

  it("requirements.txt: extras, markers, continuations, ranges; a VCS line is unknown", () => {
    const text = [
      "# comment", "-r base.txt", "--index-url https://example.invalid/simple",
      "requests[security]==2.0.1 ; python_version > '3'", "Django>=3.0,<4", "pkg==1.0 \\", "    --hash=sha256:abc", "bare",
      "git+https://example.invalid/x.git#egg=x", "-e git+https://example.invalid/y.git",
    ].join("\n");
    const r = parse("requirements", text);
    expect(r.deps.map((d) => `${d.name}|${d.version}|${d.spec}`)).toEqual(["requests|2.0.1|==2.0.1", "Django||>=3.0,<4", "pkg|1.0|==1.0", "bare||"]);
    // -r (an included file), the git+ line and the editable git+ line are reported; --index-url is not a dependency
    expect(r.unknown).toHaveLength(3);
    expect(r.unknown.some((u) => u.includes("-r base.txt"))).toBe(true);
    expect(r.unknown.some((u) => u.includes("--index-url"))).toBe(false);
  });

  it("poetry.lock: strict shapes; a malformed, single-quoted or dotted section is unknown", () => {
    const good = '[[package]]\nname = "left-pad"\nversion = "1.0.0"\nfiles = [\n    {file = "a.whl", hash = "sha256:x"},\n]\n\n[package.dependencies]\nfoo = ">=1"\n\n[metadata]\nlock-version = "2.0"\n';
    expect(names("poetry-lock", good)).toEqual(["left-pad@1.0.0|1.0.0"]);
    expect(parse("poetry-lock", '[[package]]\nname = "x"\n').unknown).toHaveLength(1);
    expect(parse("poetry-lock", "[[package]]\nname = 'x'\nversion = \"1\"\n").unknown.length).toBeGreaterThan(0);
    expect(parse("poetry-lock", '[[package]]\nname.x = "x"\nversion = "1"\n').unknown.length).toBeGreaterThan(0);
    expect(parse("poetry-lock", '[[package]]\nname = {a = "x"}\nversion = "1"\n').unknown.length).toBeGreaterThan(0);
    expect(parse("poetry-lock", '[[package.weird]]\nname = "x"\n').unknown.length).toBeGreaterThan(0);
    // a key that could declare a package outside a [[package]] table: at the top, or in [metadata]
    expect(parse("poetry-lock", 'package = [{ name = "bad", version = "1.0.0" }]\n').unknown.length).toBeGreaterThan(0);
    expect(parse("poetry-lock", '[metadata]\nlock-version = "2.0"\npackage = [{ name = "bad", version = "1.0.0" }]\n').unknown.length).toBeGreaterThan(0);
    expect(parse("poetry-lock", '[metadata]\nlock-version = "2.0"\ncontent-hash = "abc"\npython-versions = ">=3.8"\n').unknown).toEqual([]);
  });

  it("Pipfile.lock", () => {
    const text = JSON.stringify({ _meta: {}, default: { Flask: { version: "==2.0.0" }, odd: { git: "https://example.invalid/x" } }, develop: { pytest: { version: "==7.1.0" } } });
    const r = parse("pipfile-lock", text);
    expect(r.deps.map((d) => `${d.name}|${d.version}`)).toEqual(["Flask|2.0.0", "pytest|7.1.0"]);
    expect(r.unknown).toHaveLength(1);
    expect(parseManifest("pipfile-lock", "{}")).toMatchObject({ ok: false });
  });

  it("go.mod: blocks, single lines, replace to a module or a path", () => {
    const text = [
      "module example.invalid/m", "go 1.21", "require (", "\texample.invalid/a v1.2.3 // indirect", "\texample.invalid/b v0.0.0-20200101000000-abcdef123456", ")",
      "require example.invalid/c v2.0.0",
      "replace example.invalid/a => example.invalid/fork v1.0.0",
      "replace example.invalid/b => ../b",
      "replace (", "\texample.invalid/c => example.invalid/c2 v2.1.0", "\texample.invalid/d => example.invalid/weird", ")",
    ].join("\n");
    const r = parse("go-mod", text);
    expect(r.deps.map((d) => `${d.name}|${d.version}`)).toEqual([
      "example.invalid/a|v1.2.3", "example.invalid/b|v0.0.0-20200101000000-abcdef123456", "example.invalid/c|v2.0.0", "example.invalid/fork|v1.0.0", "example.invalid/c2|v2.1.0",
    ]);
    expect(r.unknown).toEqual(["example.invalid/d => example.invalid/weird"]);
  });

  it("a long line of quotes or angle brackets finishes quickly", () => {
    const t0 = Date.now();
    for (const kind of ["pom", "gradle-build", "requirements", "go-mod", "poetry-lock"] as const) {
      parseManifest(kind, '"'.repeat(1_000_000));
      parseManifest(kind, "<".repeat(1_000_000));
    }
    expect(Date.now() - t0).toBeLessThan(10_000);
  });
});

describe("addedDeps", () => {
  const pj = (deps: Record<string, string>) => JSON.stringify({ dependencies: deps });
  const change = (path: string, before: string | undefined, after: string | undefined): ManifestChange => ({ path, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) });
  const list = (added: AddedDep[]) => added.map((d) => `${d.name}|${d.spec}`);

  it("lists new, changed-version and changed-specifier packages, not removed or unchanged ones", () => {
    const r = addedDeps([change("package.json", pj({ a: "1.0.0", b: "^1", c: "1.0.0" }), pj({ a: "1.0.1", b: "^2", c: "1.0.0", d: "3.0.0" }))]);
    expect(list(r.added)).toEqual(["a|1.0.1", "b|^2", "d|3.0.0"]);
    expect(r.problems).toEqual([]);
  });

  it("a new file lists everything, a deleted file nothing", () => {
    expect(list(addedDeps([change("package.json", undefined, pj({ a: "1.0.0" }))]).added)).toEqual(["a|1.0.0"]);
    expect(addedDeps([change("package.json", pj({ a: "1.0.0" }), undefined)]).added).toEqual([]);
  });

  it("an old unknown declaration does not count, a new one does", () => {
    const old = "dependencies { implementation(libs.a) }";
    expect(addedDeps([change("build.gradle", old, old + "\n// x")]).problems).toEqual([]);
    const r = addedDeps([change("build.gradle", old, old + "\ndependencies { implementation(libs.b) }")]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain("build.gradle: a dependency declaration was not understood: implementation(libs.b)");
  });

  it("a file that could not be read or parsed is a problem", () => {
    expect(addedDeps([{ path: "pom.xml", problem: "it is too large" }]).problems[0]).toContain("pom.xml could not be read (it is too large)");
    expect(addedDeps([change("package.json", undefined, "{")]).problems[0]).toContain("package.json could not be read");
  });

  it("a changed yarn.lock or pnpm-lock.yaml is always a problem: its packages are not read, whatever package.json adds", () => {
    expect(addedDeps([change("yarn.lock", "a", "b")]).problems[0]).toContain("yarn.lock: a yarn or pnpm lock file changed");
    expect(addedDeps([change("pnpm-lock.yaml", "a", "b")]).problems).toHaveLength(1);
    const both = addedDeps([change("yarn.lock", "a", "b"), change("package.json", pj({}), pj({ x: "^1" }))]);
    expect(both.problems).toHaveLength(1);
    expect(list(both.added)).toEqual(["x|^1"]); // the direct dependency is still listed and checked
    expect(addedDeps([change("yarn.lock", "a", undefined)]).problems).toEqual([]); // a deleted lock adds nothing
  });

  it("a package in two files of one folder appears once; too many packages is a problem", () => {
    const lock = JSON.stringify({ packages: { "node_modules/a": { version: "1.0.0" } } });
    expect(addedDeps([change("package.json", undefined, pj({ a: "1.0.0" })), change("package-lock.json", undefined, lock)]).added).toHaveLength(1);
    const many = JSON.stringify({ packages: Object.fromEntries(Array.from({ length: ADDED_MAX + 1 }, (_, i) => [`node_modules/p${i}`, { version: "1.0.0" }])) });
    const r = addedDeps([change("package-lock.json", undefined, many)]);
    expect(r.added).toHaveLength(ADDED_MAX);
    expect(r.problems[0]).toContain("more than 5000");
  });

  it("more than 64 changed manifests is a problem", () => {
    const files = Array.from({ length: 65 }, (_, i) => change(`m${i}/package.json`, undefined, pj({})));
    expect(addedDeps(files).problems[0]).toContain("more than 64");
  });
});

// ── the scanner's report ──
const pkg = (name: string, version: string, extra: Record<string, unknown> = {}, ecosystem = "npm") => ({ package: { name, version, ecosystem }, ...extra });
const report = (source: string, packages: unknown[]) => ({ results: [{ source: { path: source, type: "lockfile" }, packages }] });

describe("parseOsvPackages and osvPackagesFromRun", () => {
  it("keeps clean packages with their licences, source and capped ids", () => {
    const ids = Array.from({ length: 15 }, (_, i) => ({ id: `GHSA-${i}` }));
    const text = JSON.stringify(report("/w/package-lock.json", [pkg("a", "1.0.0", { licenses: ["MIT"] }), pkg("b", "2.0.0", { vulnerabilities: ids })]));
    const all = parseOsvPackages(text)!;
    expect(all.map((p) => [p.name, p.vulnerable, p.source, p.licences])).toEqual([["a", false, "/w/package-lock.json", ["MIT"]], ["b", true, "/w/package-lock.json", undefined]]);
    expect(all[1]!.ids).toHaveLength(10);
  });

  it("a licence list over the caps is incomplete", () => {
    const long = Array.from({ length: 21 }, (_, i) => `L${i}`);
    expect(parseOsvPackages(JSON.stringify(report("x", [pkg("a", "1", { licenses: long })])))![0]!.licencesIncomplete).toBe(true);
    expect(parseOsvPackages(JSON.stringify(report("x", [pkg("a", "1", { licenses: ["x".repeat(201)] })])))![0]!.licencesIncomplete).toBe(true);
  });

  it("merges one package of one source and keeps the same package of another source apart", () => {
    const text = JSON.stringify({ results: [report("a", [pkg("p", "1")]).results[0], report("a", [pkg("p", "1", { vulnerabilities: [{ id: "X" }] })]).results[0], report("b", [pkg("p", "1")]).results[0]] });
    const all = parseOsvPackages(text)!;
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ source: "a", vulnerable: true, ids: ["X"] });
  });

  it("reads exit codes like osvFromRun, and parseOsvReport is unchanged", () => {
    expect(osvPackagesFromRun({ error: { code: "ENOENT" } })).toMatchObject({ installed: false, ok: false });
    expect(osvPackagesFromRun({ status: 128 })).toEqual({ installed: true, ok: true, packages: [] });
    expect(osvPackagesFromRun({ status: 2 })).toMatchObject({ ok: false });
    expect(osvPackagesFromRun({ status: 0, stdout: "nope" })).toMatchObject({ ok: false });
    const text = JSON.stringify(report("s", [pkg("a", "1", { vulnerabilities: [{ id: "V" }] }), pkg("b", "1")]));
    expect(parseOsvReport(text)).toEqual([{ ecosystem: "npm", name: "a", version: "1" }]);
    expect(osvFromRun({ status: 1, stdout: text })).toEqual({ installed: true, ok: true, findings: [{ ecosystem: "npm", name: "a", version: "1" }] });
    expect(OSV_ARGS).toEqual(["--format", "json", "--recursive", "."]);
  });
});

describe("licences", () => {
  const rules = (a: string, r = "") => parseLicenceRules(a, r);
  it("parses the rules and names bad entries", () => {
    expect(parseLicenceRules("MIT, Apache-2.0", "GPL-3.0-only")).toEqual({ allowed: ["mit", "apache-2.0"], refused: ["gpl-3.0-only"], bad: [] });
    expect(parseLicenceRules("MIT;rm", "").bad).toEqual(["MIT;rm"]);
  });

  it("judges allowed, refused and unknown licences, case ignored", () => {
    expect(judgeLicences(["MIT"], rules("MIT"))).toBeUndefined();
    expect(judgeLicences(["mit"], rules("MIT"))).toBeUndefined();
    expect(judgeLicences(["GPL-3.0-only"], rules("MIT"))).toContain("not on the allowed list");
    expect(judgeLicences(["GPL-3.0-only"], rules("", "gpl-3.0-only"))).toContain("is refused");
    expect(judgeLicences(["MIT"], rules("", "GPL-3.0-only"))).toBeUndefined();
    for (const l of ["UNKNOWN", "NOASSERTION", "non-standard"]) expect(judgeLicences([l], rules("MIT"))).toBe("licence unknown");
    expect(judgeLicences([], rules("MIT"))).toBe("licence unknown");
  });

  it("judges expressions: OR, AND, parentheses, WITH", () => {
    expect(judgeLicences(["MIT OR GPL-3.0-only"], rules("MIT"))).toBeUndefined();
    expect(judgeLicences(["MIT AND GPL-3.0-only"], rules("MIT"))).toContain("GPL-3.0-only");
    expect(judgeLicences(["(MIT OR GPL-3.0-only) AND Apache-2.0"], rules("MIT, Apache-2.0"))).toBeUndefined();
    expect(judgeLicences(["(MIT OR GPL-3.0-only) AND Apache-2.0"], rules("MIT"))).toContain("Apache-2.0");
    expect(judgeLicences(["GPL-2.0-only WITH Classpath-exception-2.0"], rules("", "GPL-2.0-only"))).toContain("is refused");
    expect(judgeLicences(["GPL-2.0-only WITH Classpath-exception-2.0"], rules("GPL-2.0-only"))).toBeUndefined();
    expect(judgeLicences(["(MIT"], rules("MIT"))).toBe("licence unknown");
    expect(judgeLicences([`${"(".repeat(12)}MIT${")".repeat(12)}`], rules("MIT"))).toBe("licence unknown");
    expect(judgeLicences(["MIT OR"], rules("MIT"))).toBe("licence unknown");
    // malformed: an operator in an id position, a missing exception, a second WITH, a non-SPDX word
    for (const bad of ["MIT WITH OR", "MIT WITH", "AND MIT", "MIT OR WITH x", "MIT WITH x WITH y", "MIT$", "MIT WITH Classpath$"]) {
      expect(judgeLicences([bad], rules("MIT")), bad).toBe("licence unknown");
    }
  });
});

describe("parseKept", () => {
  it("reads the three separators, scoped names, the Go v prefix and keeps ecosystems apart", () => {
    const kept = parseKept([
      "text\nDEPENDENCY_KEPT: npm:@s/p 1.0.0 — needed\nDEPENDENCY_KEPT: go:example.invalid/x v1.2.3 - old api\nDEPENDENCY_KEPT: pip:Foo_Bar 2.0 -- legacy\nDEPENDENCY_KEPT: maven:g:a 1.0 — bom\nDEPENDENCY_KEPT: npm:noreason 1.0 —\nDEPENDENCY_KEPT: ruby:x 1 — no",
    ]);
    expect([...kept.values()].sort((a, b) => (a < b ? -1 : 1))).toEqual(["bom", "legacy", "needed", "old api"]);
    expect(kept.has("go\u0000example.invalid/x\u00001.2.3")).toBe(true);
    expect(kept.has("pip\u0000foo-bar\u00002.0")).toBe(true);
    expect(kept.has("npm\u0000noreason\u00001.0")).toBe(false);
  });
});

// ── the verdict ──
const p = (o: Partial<OsvPackage> & { name: string; version: string }): OsvPackage => ({ ecosystem: "npm", vulnerable: false, ids: [], source: "package-lock.json", licencesIncomplete: false, ...o });
const dep = (o: Partial<AddedDep> & { name: string }): AddedDep => ({ tool: "npm", version: "1.0.0", spec: "1.0.0", file: "package-lock.json", ...o });
const input = (o: Partial<Parameters<typeof judgeNewDeps>[0]>) => ({
  added: [], problems: [], scan: { installed: true, ok: true, packages: [] }, licences: false, rules: parseLicenceRules("", ""), kept: new Map<string, string>(), ...o,
});

describe("judgeNewDeps and newDepsText", () => {
  it("a vulnerable pinned package blocks; a clean one passes", () => {
    const bad = judgeNewDeps(input({ added: [dep({ name: "lodash" })], scan: { installed: true, ok: true, packages: [p({ name: "lodash", version: "1.0.0", vulnerable: true, ids: ["GHSA-1"] })] } }));
    expect(bad.blocked).toBe(true);
    expect(newDepsText(bad)).toContain("npm:lodash 1.0.0 (package-lock.json): known vulnerability GHSA-1");
    const ok = judgeNewDeps(input({ added: [dep({ name: "lodash" })], scan: { installed: true, ok: true, packages: [p({ name: "lodash", version: "1.0.0" })] } }));
    expect(ok.blocked).toBe(false);
    expect(newDepsText(ok)).toBe("dependency check: passed — 1 new dependencies checked (0 kept)");
  });

  it("a Maven result marks a Gradle package", () => {
    const r = judgeNewDeps(input({
      added: [dep({ tool: "gradle", name: "g:a", version: "1", file: "gradle.lockfile" })],
      scan: { installed: true, ok: true, packages: [p({ ecosystem: "Maven", name: "g:a", version: "1", vulnerable: true, ids: ["V"], source: "gradle.lockfile" })] },
    }));
    expect(r.findings[0]).toMatchObject({ dep: "gradle:g:a", version: "1" });
  });

  it("an unpinned package matches by name in its own directory only", () => {
    const added = [dep({ name: "x", version: "", spec: "^1", file: "web/package.json" })];
    const scan = (source: string) => ({ installed: true, ok: true, packages: [p({ name: "x", version: "1.5.0", vulnerable: true, ids: ["V"], source })] });
    const same = judgeNewDeps(input({ added, scan: scan("/repo/web/package-lock.json"), root: "/repo" }));
    expect(same.findings.map((f) => f.version)).toEqual(["1.5.0"]);
    const other = judgeNewDeps(input({ added, scan: scan("/repo/other/package-lock.json"), root: "/repo" }));
    expect(other.blocked).toBe(true);
    expect(other.findings).toEqual([]);
    expect(other.problems[0]).toContain("Not checked: npm:x");
    const none = judgeNewDeps(input({ added, scan: { installed: true, ok: true, packages: [] } }));
    expect(none.blocked).toBe(true);
  });

  it("a workspace member is matched by the lock file above it, and a sibling lock file does not count", () => {
    const added = [dep({ name: "x", version: "", spec: "^1", file: "packages/app/package.json" })];
    const scan = (source: string) => ({ installed: true, ok: true, packages: [p({ name: "x", version: "1.5.0", vulnerable: true, ids: ["V"], source })] });
    const up = judgeNewDeps(input({ added, scan: scan("/repo/package-lock.json"), root: "/repo" }));
    expect(up.findings.map((f) => f.version)).toEqual(["1.5.0"]);
    const sibling = judgeNewDeps(input({ added, scan: scan("/repo/other/package-lock.json"), root: "/repo" }));
    expect(sibling.findings).toEqual([]);
    expect(sibling.blocked).toBe(true);
  });

  it("a stale lock does not count: a changed range needs a locked version that satisfies it", () => {
    const added = [dep({ name: "x", version: "", spec: "^2", file: "package.json" })];
    const scan = (version: string) => ({ installed: true, ok: true, packages: [p({ name: "x", version, source: "package-lock.json" })] });
    const stale = judgeNewDeps(input({ added, scan: scan("1.0.0") }));
    expect(stale.blocked).toBe(true);
    expect(stale.problems[0]).toContain("satisfies ^2");
    const fresh = judgeNewDeps(input({ added, scan: scan("2.3.1") }));
    expect(fresh.blocked).toBe(false);
    // a range this check cannot read never counts as satisfied
    expect(judgeNewDeps(input({ added: [dep({ name: "x", version: "", spec: "latest", file: "package.json" })], scan: scan("2.3.1") })).blocked).toBe(true);
    // a stale and a fresh version side by side: only the fresh one is judged
    const both = judgeNewDeps(input({
      added,
      scan: { installed: true, ok: true, packages: [p({ name: "x", version: "1.0.0", vulnerable: true, ids: ["OLD"] }), p({ name: "x", version: "2.1.0", vulnerable: true, ids: ["NEW"] })] },
    }));
    expect(both.findings.map((f) => f.version)).toEqual(["2.1.0"]);
  });

  it("an added package missing from the report blocks and kept cannot clear it", () => {
    const kept = parseKept(["DEPENDENCY_KEPT: npm:a 1.0.0 — fine"]);
    const r = judgeNewDeps(input({ added: [dep({ name: "a" })], kept }));
    expect(r.blocked).toBe(true);
    expect(r.problems).toHaveLength(1);
  });

  it("a failed scan and a problem before the scan block", () => {
    expect(judgeNewDeps(input({ scan: { installed: true, ok: false, note: "osv-scanner failed with exit code 2", packages: [] } })).problems[0]).toContain("exit code 2");
    expect(judgeNewDeps(input({ problems: ["package.json could not be read"] })).blocked).toBe(true);
  });

  it("licence mode: no data anywhere blocks; unknown, refused and incomplete data", () => {
    const rules = parseLicenceRules("MIT", "");
    const base = { licences: true, rules, added: [dep({ name: "a" })] };
    const scan = (pk: OsvPackage[]) => ({ installed: true, ok: true, packages: pk });
    expect(judgeNewDeps(input({ ...base, scan: scan([p({ name: "a", version: "1.0.0" })]) })).problems[0]).toContain("no licence data for any package");
    const mixed = [p({ name: "a", version: "1.0.0" }), p({ name: "z", version: "1", licences: ["MIT"] })];
    expect(judgeNewDeps(input({ ...base, scan: scan(mixed) })).findings[0]!.problems).toEqual(["licence unknown"]);
    const refused = judgeNewDeps(input({ ...base, scan: scan([p({ name: "a", version: "1.0.0", licences: ["GPL-3.0-only"] })]), kept: parseKept(["DEPENDENCY_KEPT: npm:a 1.0.0 — ok"]) }));
    expect(refused.findings[0]).toMatchObject({ kept: "ok" });
    expect(refused.blocked).toBe(false);
    const cut = judgeNewDeps(input({ ...base, scan: scan([p({ name: "a", version: "1.0.0", licences: ["MIT"], licencesIncomplete: true })]), kept: parseKept(["DEPENDENCY_KEPT: npm:a 1.0.0 — ok"]) }));
    expect(cut.blocked).toBe(true);
    expect(cut.problems[0]).toContain("licence data incomplete");
  });

  it("a bad licence rule blocks", () => {
    expect(judgeNewDeps(input({ rules: parseLicenceRules("MIT;x", "") })).blocked).toBe(true);
  });

  it("60 findings give 50 lines and a count; the last line counts kept findings", () => {
    const pkgs = Array.from({ length: 60 }, (_, i) => p({ name: `p${i}`, version: "1.0.0", vulnerable: true, ids: ["V"] }));
    const r = judgeNewDeps(input({ added: pkgs.map((x) => dep({ name: x.name })), scan: { installed: true, ok: true, packages: pkgs } }));
    const lines = newDepsText(r).split("\n");
    expect(lines.filter((l) => l.includes("known vulnerability"))).toHaveLength(50);
    expect(lines).toContain("… and 10 more");
    const keptAll = judgeNewDeps(input({
      added: [dep({ name: "a" })], scan: { installed: true, ok: true, packages: [p({ name: "a", version: "1.0.0", vulnerable: true, ids: ["V"] })] },
      kept: parseKept(["DEPENDENCY_KEPT: npm:a 1.0.0 — needed"]),
    }));
    const text = newDepsText(keptAll);
    expect(text).toContain("kept: npm:a 1.0.0");
    expect(text.split("\n").at(-1)).toBe("dependency check: passed — 1 new dependencies checked (1 kept)");
  });

  it("relativeSource strips the scan folder and ./", () => {
    expect(relativeSource("/repo/web/package-lock.json", "/repo")).toBe("web/package-lock.json");
    expect(relativeSource("./a/b.lock", "/repo")).toBe("a/b.lock");
  });
});

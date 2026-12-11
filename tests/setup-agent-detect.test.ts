import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectRepository, readBranches, RepoDetectionSchema } from "../src/setup-agent/detect.js";
import { DETECT_LIMITS, ciSystemOf, isTestFile, runnerOfConfig, runnerOfDependency, runnersOfTestScript, safeBranch } from "../src/setup-agent/detect-rules.js";

const tmps: string[] = [];
const make = (files: Record<string, string> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "detect-"));
  tmps.push(root);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  return root;
};
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});
const pkg = (o: object) => JSON.stringify(o);
const snapshot = (dir: string, base = ""): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? snapshot(join(dir, e.name), `${base}${e.name}/`) : [`${base}${e.name}=${readFileSync(join(dir, e.name), "utf8")}`],
  ).sort((a, b) => (a < b ? -1 : 1));
const L = { refs: 500, gitVisits: 5000, packedRefsBytes: 1048576, totalBytes: 4194304, depth: 12 };

describe("rules", () => {
  it("finds test files by name", () => {
    const yes = ["a.test.ts", "test_x.py", "x_test.go", "FooIT.java", "spec/a_spec.rb", "tests/it.rs", "src/test/java/A.java", "a/__tests__/b.js", "FooTest.php", "FooTests.cs"];
    const no = ["a.ts", "tests/a.go", "contest.py", "a.rs"];
    expect(yes.filter((p) => !isTestFile(p))).toEqual([]);
    expect(no.filter((p) => isTestFile(p))).toEqual([]);
  });
  it("finds CI files at the root only", () => {
    expect(ciSystemOf(".github/workflows/a.yml")).toBe("github-actions");
    expect(ciSystemOf(".github/workflows/README.md")).toBeUndefined();
    expect(ciSystemOf("sub/.gitlab-ci.yml")).toBeUndefined();
    expect(ciSystemOf("sub/Jenkinsfile")).toBeUndefined();
    expect(["Jenkinsfile", ".circleci/config.yml", ".woodpecker/a.yaml", "azure-pipelines.yml", ".buildkite/p.yml"].map(ciSystemOf)).toEqual([
      "jenkins", "circleci", "woodpecker", "azure-pipelines", "buildkite",
    ]);
  });
  it("maps configs, dependencies and scripts to runners", () => {
    expect(runnerOfConfig("e2e/playwright.config.ts")).toBe("playwright");
    expect(runnerOfConfig("a.ts")).toBeUndefined();
    expect(runnerOfDependency("org.junit.jupiter:junit-jupiter:5.10")).toBe("junit5");
    expect(runnerOfDependency("junit:junit:4.13")).toBe("junit4");
    expect(runnerOfDependency("react")).toBeUndefined();
    expect(runnersOfTestScript("vitest run && node --test")).toEqual(["vitest", "node-test"]);
    expect(runnersOfTestScript(`jest ${"x".repeat(600)}`)).toEqual([]);
  });
  it("drops unsafe branch names", () => {
    expect(["a..b", "x.lock", "a b", "a\u0007b", "a/", "-x", ""].filter(safeBranch)).toEqual([]);
    expect(["main", "feature/x", "v1.2"].filter((n) => !safeBranch(n))).toEqual([]);
  });
});

describe("empty and no tests", () => {
  it("handles an empty folder and a folder with only .git/HEAD", () => {
    for (const root of [make(), make({ ".git/HEAD": "ref: refs/heads/main\n" })]) {
      const d = detectRepository(root);
      expect(d).toMatchObject({ language: null, build: null, test: null, testRunners: [], ci: [], testSuite: { files: 0 } });
      expect(RepoDetectionSchema.safeParse(d).success).toBe(true);
    }
    expect(detectRepository(make()).branches.git).toBe(false);
  });
  it("gives test null for npm without tests", () => {
    for (const test of [undefined, 'echo "Error: no test specified" && exit 1']) {
      const d = detectRepository(make({ "package.json": pkg({ scripts: { build: "tsc", ...(test ? { test } : {}) } }), "src/a.ts": "x" }));
      expect(d.language).toBe("typescript");
      expect(d.build).toMatchObject({ command: "npm run build", path: "package.json" });
      expect(d.test).toBeNull();
      expect(d.testRunners).toEqual([]);
      expect(d.testSuite.files).toBe(0);
    }
  });
  it("gives test null for a Go repository without tests, and the command with tests", () => {
    const none = detectRepository(make({ "go.mod": "module a\n", "main.go": "package main\n" }));
    expect(none.test).toBeNull();
    expect(none.build?.command).toBe("go build ./...");
    expect(none.testRunners).toEqual([]);
    const some = detectRepository(make({ "go.mod": "module a\n", "main_test.go": "package main\n" }));
    expect(some.test?.command).toBe("go test ./...");
    expect(some.testRunners.map((r) => r.name)).toEqual(["go-test"]);
  });
});

describe("several runners", () => {
  it("lists each runner once and chooses the root command", () => {
    const d = detectRepository(
      make({
        "package.json": pkg({ devDependencies: { vitest: "^1.0.0" }, scripts: { test: "vitest run" } }),
        "pnpm-lock.yaml": "x",
        "e2e/playwright.config.ts": "x",
        "services/api/go.mod": "module api\n",
        "services/api/main_test.go": "package main\n",
        "services/ml/pyproject.toml": '[project]\nname = "ml"\ndependencies = ["pytest"]\n',
        "services/ml/tests/test_x.py": "x",
        "src/a.test.ts": "x",
      }),
    );
    expect(d.testRunners.map((r) => r.name)).toEqual(["go-test", "playwright", "pytest", "vitest"]);
    expect(d.testRunners.find((r) => r.name === "playwright")?.path).toBe("e2e/playwright.config.ts");
    expect(d.test?.command).toBe("pnpm test");
    expect(d.testSuite.files).toBe(3);
    expect(d.language).toBe("typescript");
  });
  it("finds JVM runners and commands", () => {
    const m = detectRepository(
      make({
        "pom.xml": "<project><dependencies>\n<dependency>\n<groupId>org.junit.jupiter</groupId>\n<artifactId>junit-jupiter</artifactId>\n</dependency>\n</dependencies></project>",
        "src/test/java/FooTest.java": "class FooTest {}",
      }),
    );
    expect(m.test?.command).toBe("mvn test");
    expect(m.build?.command).toBe("mvn package");
    expect(m.testRunners.map((r) => r.name)).toEqual(["junit5"]);
    expect(m.language).toBe("java");
    const g = detectRepository(make({ "build.gradle": "dependencies {\n  testImplementation 'junit:junit:4.13'\n}\n", gradlew: "#!/bin/sh", "src/test/java/ATest.java": "x" }));
    expect(g.test?.command).toBe("./gradlew test");
    expect(g.testRunners.map((r) => r.name)).toEqual(["junit4"]);
  });
});

describe("commands", () => {
  it("lets a pinned command win and still lists the others", () => {
    const d = detectRepository(
      make({
        ".claude-factory/config.yaml": "vars:\n  test_cmd: make check\n",
        "package.json": pkg({ scripts: { test: "vitest", build: "tsc" } }),
      }),
    );
    expect(d.test).toMatchObject({ command: "make check", path: ".claude-factory/config.yaml" });
    expect(d.commands.map((c) => c.command)).toEqual(expect.arrayContaining(["make check", "npm test", "npm run build"]));
  });
  it("falls back to the root script when the pin is rejected", () => {
    const d = detectRepository(
      make({ ".claude-factory/config.yaml": "vars:\n  test_cmd: curl https://example.invalid/x\n", "package.json": pkg({ scripts: { test: "vitest" } }) }),
    );
    expect(d.test?.command).toBe("npm test");
  });
  it("prefers the root, then the shallowest folder", () => {
    const d = detectRepository(make({ "a/b/package.json": pkg({ scripts: { test: "jest" } }), "z/package.json": pkg({ scripts: { test: "jest" } }) }));
    expect(d.test?.path).toBe("z/package.json");
  });
  it("judges implied test commands per folder: a Go module without tests does not claim a JavaScript package's tests", () => {
    const d = detectRepository(
      make({
        "go.mod": "module a\n",
        "main.go": "package main\n",
        "web/package.json": pkg({ scripts: { test: "jest" } }),
        "web/a.test.ts": "x",
      }),
    );
    expect(d.test).toMatchObject({ command: "npm test", path: "web/package.json" });
    expect(d.testRunners.map((r) => r.name)).toEqual(["jest"]);
    expect(d.testSuite.files).toBe(1);
  });
  it("keeps the chosen commands when there are more than 20", () => {
    const files: Record<string, string> = { "package.json": pkg({ scripts: { test: "jest", build: "tsc" } }) };
    for (let i = 0; i < 12; i++) files[`p${String(i).padStart(2, "0")}/package.json`] = pkg({ scripts: { test: "jest", build: "tsc", lint: "eslint ." } });
    const d = detectRepository(make(files));
    expect(d.commands).toHaveLength(20);
    expect(d.commands.slice(0, 2).map((c) => c.path)).toEqual(["package.json", "package.json"]);
    expect(d.truncated.output).toBe(true);
  });
});

describe("CI and language", () => {
  it("finds root CI files only", () => {
    const d = detectRepository(
      make({ ".github/workflows/a.yml": "x", ".github/workflows/README.md": "x", ".gitlab-ci.yml": "x", "sub/.gitlab-ci.yml": "x", "sub/Jenkinsfile": "x", Jenkinsfile: "x" }),
    );
    expect(d.ci).toEqual([
      { system: "github-actions", path: ".github/workflows/a.yml" },
      { system: "gitlab-ci", path: ".gitlab-ci.yml" },
      { system: "jenkins", path: "Jenkinsfile" },
    ]);
  });
  it("counts code files only, ties by name, and skips dependency folders", () => {
    const files: Record<string, string> = { "a.go": "x", "b.rs": "x", "node_modules/p/a.test.js": "x", "dist/a.test.js": "x" };
    for (let i = 0; i < 10; i++) files[`d${i}.md`] = "x";
    expect(detectRepository(make(files))).toMatchObject({ language: "go", testSuite: { files: 0 } });
    expect(detectRepository(make({ "a.md": "x", "b.json": "{}" })).language).toBeNull();
    const d = detectRepository(make({ "a.py": "x", "b.py": "x", "c.go": "x" }));
    expect(d.languages).toEqual([{ name: "python", files: 2 }, { name: "go", files: 1 }]);
  });
});

describe("branches", () => {
  const repo = () =>
    make({
      ".git/HEAD": "ref: refs/heads/feature/x\n",
      ".git/refs/heads/main": "a\n",
      ".git/refs/heads/feature/x": "a\n",
      ".git/refs/remotes/origin/HEAD": "ref: refs/remotes/origin/main\n",
      ".git/packed-refs": `# pack-refs\n${"a".repeat(40)} refs/heads/develop\n^${"b".repeat(40)}\n${"a".repeat(40)} refs/remotes/origin/main\n${"a".repeat(40)} refs/heads/x.lock\n${"a".repeat(40)} refs/heads/a..b\n`,
    });
  it("reads loose refs, packed-refs, HEAD and origin/HEAD", () => {
    expect(readBranches(repo(), L)).toMatchObject({
      git: true, local: ["develop", "feature/x", "main"], remote: ["origin/main"], default: "main", current: "feature/x", detached: false, truncated: false,
    });
  });
  it("handles a detached HEAD and the default without origin/HEAD", () => {
    const b = readBranches(make({ ".git/HEAD": `${"a".repeat(40)}\n`, ".git/refs/heads/master": "a" }), L);
    expect(b).toMatchObject({ current: null, detached: true, default: "master" });
    expect(readBranches(make({ ".git/HEAD": "ref: refs/heads/x y\n" }), L)).toMatchObject({ current: null, detached: false, default: null });
  });
  it("drops unsafe names in loose refs", () => {
    const b = readBranches(make({ ".git/refs/heads/a..b": "a", ".git/refs/heads/x.lock": "a", ".git/refs/heads/a b": "a", ".git/refs/heads/ok": "a" }), L);
    expect(b.local).toEqual(["ok"]);
  });
  it("reads a worktree with commondir", () => {
    // One unique parent folder holds the worktree, its git folder and the common folder; only that parent is removed.
    const base = make({
      "wt/.git": "gitdir: ../gd\n",
      "gd/HEAD": "ref: refs/heads/w\n",
      "gd/commondir": "../common\n",
      "common/refs/heads/w": "a",
      "common/refs/heads/main": "a",
    });
    expect(readBranches(join(base, "wt"), L)).toMatchObject({ git: true, current: "w", local: ["main", "w"] });
  });
  it("does not follow symlinks", () => {
    const outside = make({ "refs/heads/leak": "a", "x": "a" });
    const root = make({ ".git/HEAD": "ref: refs/heads/main\n", ".git/refs/heads/main": "a" });
    symlinkSync(outside, join(root, ".git/refs/heads/link"));
    symlinkSync(join(outside, "x"), join(root, ".git/refs/heads/file"));
    expect(readBranches(root, L).local).toEqual(["main"]);
    const root2 = make({ ".git/HEAD": "ref: refs/heads/main\n" });
    symlinkSync(join(outside, "refs"), join(root2, ".git/refs"));
    expect(readBranches(root2, L).local).toEqual([]);
  });
  it("stops when the visit budget or the refs limit is used up", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 5; i++) files[`.git/refs/heads/b${i}`] = "a";
    expect(readBranches(make(files), { ...L, refs: 2 })).toMatchObject({ truncated: true });
    expect(readBranches(make(files), { ...L, gitVisits: 3 })).toMatchObject({ truncated: true });
  });
  it("survives a very long packed-refs line", () => {
    const b = readBranches(make({ ".git/packed-refs": `${"a".repeat(40)} refs/heads/${"x".repeat(50000)}\n` }), L);
    expect(b.local).toEqual([]);
  });
});

describe("limits and safety", () => {
  it("sets truncated flags", () => {
    const files: Record<string, string> = { "package.json": pkg({ scripts: { build: "tsc" } }), ".git/refs/heads/a": "x", ".git/refs/heads/b": "x" };
    for (let i = 0; i < 5; i++) files[`f${i}.ts`] = "x";
    const root = make(files);
    expect(detectRepository(root, { limits: { files: 3 } }).truncated.files).toBe(true);
    expect(detectRepository(root, { limits: { refs: 1 } }).truncated.refs).toBe(true);
    expect(detectRepository(root, { limits: { totalBytes: 10 } }).truncated.bytes).toBe(true);
    expect(detectRepository(root, { limits: { files: 1e9, refs: -1 } }).truncated).toEqual({ files: false, bytes: false, refs: false, output: false });
    expect(DETECT_LIMITS.files).toBe(20000);
  });
  it("does not count test files behind a symlinked folder", () => {
    const outside = make({ "a.test.ts": "x" });
    const root = make({ "a.ts": "x" });
    symlinkSync(outside, join(root, "linked"));
    expect(detectRepository(root).testSuite.files).toBe(0);
  });
  it("leaves the folder unchanged", () => {
    const root = make({ "package.json": pkg({ scripts: { test: "jest" } }), "a.test.ts": "x", ".git/HEAD": "ref: refs/heads/main\n", ".git/refs/heads/main": "a" });
    const before = snapshot(root);
    detectRepository(root);
    expect(snapshot(root)).toEqual(before);
  });
  it("throws for a file and survives huge text and invalid UTF-8", () => {
    const root = make({ "package.json": pkg({ scripts: { test: `jest ${"x".repeat(50000)}` } }) });
    expect(() => detectRepository(join(root, "package.json"))).toThrow("not a folder");
    expect(detectRepository(root).testRunners).toEqual([]);
    const bad = make({ "package.json": "\u0000{" });
    writeFileSync(join(bad, "go.mod"), Buffer.from([0xff, 0xfe, 0xfd]));
    expect(detectRepository(bad).test).toBeNull();
  });
  it("tolerates a file that is gone before it is read", () => {
    const root = make({ "package.json": pkg({ scripts: { build: "tsc" } }) });
    symlinkSync(join(root, "nowhere"), join(root, "Makefile"));
    expect(detectRepository(root).build?.command).toBe("npm run build");
  });
});

/** Limits and name tables for detectRepository (see detect.ts). Data and small pure helpers only. */

export const DETECT_LIMITS = {
  files: 20000, // file entries listed by the walk
  directories: 5000, // folders entered
  depth: 12, // folder levels below the root
  dirEntries: 5000, // entries read from one folder
  fileBytes: 262144, // largest file that is read
  totalBytes: 4194304, // all content read (manifests and git files)
  refs: 500, // branch names kept per list
  gitVisits: 5000, // entries looked at below refs/ (also empty folders and invalid names)
  packedRefsBytes: 1048576, // largest packed-refs file that is read
} as const;

export type DetectLimitName = keyof typeof DETECT_LIMITS;

/** Languages that are data or markup, not code: they never decide the main language. */
export const NON_CODE_LANGUAGES: ReadonlySet<string> = new Set(["markdown", "yaml", "json", "toml", "html", "css", "scss", "sql", "terraform"]);

const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** CI system of a file, from its path relative to the repository root. Only root locations count. */
export function ciSystemOf(relPath: string): string | undefined {
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(relPath)) return "github-actions";
  if (relPath === ".gitlab-ci.yml") return "gitlab-ci";
  if (relPath === "Jenkinsfile") return "jenkins";
  if (/^azure-pipelines\.ya?ml$/.test(relPath) || /^\.azure-pipelines\/[^/]+\.ya?ml$/.test(relPath)) return "azure-pipelines";
  if (relPath === ".circleci/config.yml") return "circleci";
  if (relPath === "bitbucket-pipelines.yml") return "bitbucket";
  if (relPath === ".travis.yml") return "travis";
  if (relPath === ".drone.yml") return "drone";
  if (/^\.buildkite\/[^/]+\.ya?ml$/.test(relPath)) return "buildkite";
  if (relPath === ".woodpecker.yml" || /^\.woodpecker\/[^/]+\.ya?ml$/.test(relPath)) return "woodpecker";
  return undefined;
}

/** True when the file name or place says it holds tests. Decided by the path alone. */
export function isTestFile(relPath: string): boolean {
  const b = baseOf(relPath);
  const under = (dir: string) => relPath.startsWith(`${dir}/`) || relPath.includes(`/${dir}/`);
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(b)) return true;
  if (/\.[cm]?[jt]sx?$/.test(b) && under("__tests__")) return true;
  if (/^test_[^/]*\.py$/.test(b) || b.endsWith("_test.py")) return true;
  if (b.endsWith("_test.go")) return true;
  if (/(?:Tests?|IT)\.(?:java|kt)$/.test(b)) return true;
  if (/\.(?:java|kt|scala|groovy)$/.test(b) && under("src/test")) return true;
  if (b.endsWith("_spec.rb") || b.endsWith("_test.rb")) return true;
  if (b.endsWith("Test.php")) return true;
  if (/Tests?\.cs$/.test(b)) return true;
  if (b.endsWith(".rs") && under("tests")) return true;
  return false;
}

/** Test runner a config file name shows. */
export function runnerOfConfig(relPath: string): string | undefined {
  const b = baseOf(relPath);
  if (/^vitest\.(?:config|workspace)\./.test(b)) return "vitest";
  if (/^jest\.config\./.test(b)) return "jest";
  if (/^playwright\.config\./.test(b)) return "playwright";
  if (/^cypress\.config\./.test(b)) return "cypress";
  if (b.startsWith(".mocharc.")) return "mocha";
  if (/^karma\.conf\./.test(b)) return "karma";
  if (b === "pytest.ini" || b === "conftest.py") return "pytest";
  if (b === "phpunit.xml" || b === "phpunit.xml.dist") return "phpunit";
  if (b === ".rspec") return "rspec";
  return undefined;
}

const DEPENDENCY_RUNNERS: Record<string, string> = {
  vitest: "vitest", jest: "jest", mocha: "mocha", ava: "ava", jasmine: "jasmine", karma: "karma", tap: "tap",
  "@playwright/test": "playwright", cypress: "cypress", pytest: "pytest",
  "junit:junit": "junit4", "org.testng:testng": "testng",
  "org.springframework.boot:spring-boot-starter-test": "junit5",
  rspec: "rspec", "rspec-core": "rspec", minitest: "minitest", "phpunit/phpunit": "phpunit",
};

/** Test runner a dependency name shows. Maven and Gradle names may carry a version after a second colon. */
export function runnerOfDependency(name: string): string | undefined {
  const key = name.split(":").slice(0, 2).join(":");
  if (key.startsWith("org.junit.jupiter:")) return "junit5";
  return Object.hasOwn(DEPENDENCY_RUNNERS, key) ? DEPENDENCY_RUNNERS[key] : undefined;
}

const SCRIPT_RUNNER = /\b(vitest|jest|mocha|ava|playwright|cypress|tap)\b/g;

/** Runners named in a package.json test script. A long script body is ignored. */
export function runnersOfTestScript(body: string): string[] {
  if (body.length > 500) return [];
  const found = new Set<string>();
  for (const m of body.matchAll(SCRIPT_RUNNER)) if (m[1]) found.add(m[1]);
  if (/\bnode\s+--test\b/.test(body)) found.add("node-test");
  return [...found];
}

export const BRANCH_RE = /^[A-Za-z0-9][\w./-]{0,199}$/;

/** A branch name that is safe to keep: plain characters, and none of the forms git itself refuses. */
export function safeBranch(name: string): boolean {
  return (
    BRANCH_RE.test(name) &&
    !name.includes("..") &&
    !name.includes("//") &&
    !name.endsWith(".lock") &&
    !name.includes(".lock/") &&
    !name.endsWith("/") &&
    !name.endsWith(".")
  );
}

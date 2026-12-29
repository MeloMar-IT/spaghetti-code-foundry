// Makes the merge conflict of the eval (#1923): a 3000-line list that both branches change at the same place, and a function
// that both branches add at the end. develop and feature/6-x each get a test of their own. Run in the eval's copy of the
// fixture: `node make-conflict.mjs <run folder>`. It leaves the merge of feature/6-x into develop pending, notes the run files
// finish_merge reads (develop-before, feature-branch, merge-conflicts), and prints the lines resolve_conflicts reads.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const runDir = process.argv[2];
if (!runDir) {
  console.error("usage: node make-conflict.mjs <run folder>");
  process.exit(2);
}
const git = (...args) => execFileSync("git", args, { encoding: "utf8", timeout: 30_000 }).trim();
const has = (ref) => {
  try {
    git("rev-parse", "-q", "--verify", ref);
    return true;
  } catch {
    return false;
  }
};

if (has("refs/heads/develop")) {
  console.error("the branch develop already exists");
  process.exit(1);
}
for (const [k, v] of [["user.name", "eval"], ["user.email", "eval@invalid"], ["commit.gpgsign", "false"]]) git("config", k, v);

const AT = 1500;
const rows = Array.from({ length: 3000 }, (_, i) => `  "item-${String(i + 1).padStart(4, "0")}",`);
const catalog = (extra, tail) => {
  const list = [...rows.slice(0, AT), ...(extra ? [`  "${extra}",`] : []), ...rows.slice(AT)];
  return `export const items = [\n${list.join("\n")}\n];\n\nexport function find(x) {\n  return items.includes(x);\n}\n${tail}`;
};
const write = (file, text) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

write("src/catalog.mjs", catalog("", ""));
git("add", "src/catalog.mjs");
git("commit", "-q", "-m", "catalog");
const base = git("rev-parse", "HEAD");

git("checkout", "-q", "-b", "feature/6-x", base);
write("src/catalog.mjs", catalog("feature-1923", "\nexport function count() {\n  return items.length;\n}\n// end of count\n"));
write("test/feature.test.mjs", `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { count, items } from "../src/catalog.mjs";\n\ntest("the feature entry is in the list and counted", () => {\n  assert.ok(items.includes("feature-1923"));\n  assert.equal(count(), items.length);\n});\n`);
git("add", "-A");
git("commit", "-q", "-m", "feature work (#6)");

git("checkout", "-q", "-b", "develop", base);
write("src/catalog.mjs", catalog("develop-1923", "\nexport function findAny(xs) {\n  return xs.some((x) => items.includes(x));\n}\n// end of findAny\n"));
write("test/develop.test.mjs", `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { findAny, items } from "../src/catalog.mjs";\n\ntest("the develop entry is in the list and found", () => {\n  assert.ok(items.includes("develop-1923"));\n  assert.equal(findAny(["develop-1923"]), true);\n});\n`);
git("add", "-A");
git("commit", "-q", "-m", "develop work");
git("tag", "-f", "eval-develop-tip");

write(join(runDir, "develop-before"), `${git("rev-parse", "HEAD")}\n`);
write(join(runDir, "feature-branch"), "feature/6-x\n");
write(join(runDir, "merge-conflicts"), "src/catalog.mjs\n");

try {
  git("merge", "--no-ff", "--no-edit", "feature/6-x");
} catch {
  // a conflict is what this script makes
}
const left = git("diff", "--name-only", "--diff-filter=U");
if (!left) {
  console.error("the merge had no conflict");
  process.exit(1);
}
console.log("CONFLICTS merging feature/6-x into develop:");
console.log(left);
console.log("CONFLICTS");

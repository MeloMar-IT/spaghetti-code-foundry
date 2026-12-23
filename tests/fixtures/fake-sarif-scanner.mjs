#!/usr/bin/env node
// A fake scanner for the tests of the fast scanners (#1717). It reports every line that holds the marker below, in the files git
// knows (tracked or not ignored), as rule fixture/unsafe-eval, level error. It writes SARIF 2.1.0 to $FACTORY_SARIF_FILE when that
// is set, else to its output, and exits 1 when it found something (the exit code is ignored by the tool).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const MARKER = "UNSAFE_EVAL_FIXTURE";
const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { encoding: "utf8" }).split("\n").filter(Boolean);
const results = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  for (const [i, l] of text.split("\n").entries()) {
    if (!l.includes(MARKER)) continue;
    results.push({
      ruleId: "fixture/unsafe-eval",
      level: "error",
      message: { text: "eval of unchecked input" },
      locations: [{ physicalLocation: { artifactLocation: { uri: file }, region: { startLine: i + 1 } } }],
    });
  }
}
const doc = { version: "2.1.0", runs: [{ tool: { driver: { name: "fake-scanner" } }, results }] };
const out = JSON.stringify(doc);
if (process.env.FACTORY_SARIF_FILE) writeFileSync(process.env.FACTORY_SARIF_FILE, out);
else process.stdout.write(out);
process.exit(results.length > 0 ? 1 : 0);

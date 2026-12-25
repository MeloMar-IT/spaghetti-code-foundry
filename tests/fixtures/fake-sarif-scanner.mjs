#!/usr/bin/env node
// A fake scanner for the tests of the fast scanners (#1717). It reports every line that holds the marker below, in the files git
// knows (tracked or not ignored), as rule fixture/unsafe-eval, level error. It writes SARIF 2.1.0 to $FACTORY_SARIF_FILE when that
// is set, else to its output, and exits 1 when it found something (the fast scan ignores the exit code; the merge gate accepts 0 and 1).
// Options of the merge gate tests (#1720): FAKE_SARIF_MARKER (the text to find, default below), FAKE_SARIF_LEVEL (error, warning or
// note, default error) and FAKE_SARIF_EXIT (the exit status whatever it found).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const MARKER = process.env.FAKE_SARIF_MARKER || "UNSAFE_EVAL_FIXTURE";
const LEVEL = process.env.FAKE_SARIF_LEVEL || "error";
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
      level: LEVEL,
      message: { text: "eval of unchecked input" },
      locations: [{ physicalLocation: { artifactLocation: { uri: file }, region: { startLine: i + 1 } } }],
    });
  }
}
const doc = { version: "2.1.0", runs: [{ tool: { driver: { name: "fake-scanner" } }, results }] };
const out = JSON.stringify(doc);
if (process.env.FACTORY_SARIF_FILE) writeFileSync(process.env.FACTORY_SARIF_FILE, out);
else process.stdout.write(out);
const forced = Number.parseInt(process.env.FAKE_SARIF_EXIT ?? "", 10);
process.exit(Number.isInteger(forced) ? forced : results.length > 0 ? 1 : 0);

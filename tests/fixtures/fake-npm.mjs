#!/usr/bin/env node
// A fake of `npm` for the calls the Foundry makes (src/deps): --version, `outdated --json`, `audit --json` and `ci`.
// It looks at package.json and package-lock.json in the working folder, as the real tool does. Answers are those of npm 12.
// FAKE_NPM_OUTDATED: the JSON that `outdated --json` prints (it exits 1 when that is not {}); default {}.
// FAKE_NPM_AUDIT: the JSON that `audit --json` prints (it exits 1 when its "vulnerabilities" is not empty); default: a report with none.
// FAKE_NPM_CI_FAIL: `ci` fails with that text. FAKE_NPM_LOG: one JSON line per call (the arguments only).
import { appendFileSync, existsSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_NPM_LOG) appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify(args) + "\n");
const out = (s) => process.stdout.write(s);
const err = (s) => process.stderr.write(s.split("\n").map((l) => `npm error${l ? ` ${l}` : ""}`).join("\n") + "\n");
const cmd = args.find((a) => !a.startsWith("-"));

if (args[0] === "--version" || args[0] === "-v") {
  out("12.0.1\n");
} else if (cmd === "outdated") {
  const text = process.env.FAKE_NPM_OUTDATED ?? "{}";
  out(`${text}\n`);
  process.exitCode = Object.keys(JSON.parse(text)).length ? 1 : 0;
} else if (cmd === "audit") {
  if (!existsSync("package-lock.json")) {
    const summary = "This command requires an existing lockfile.";
    const detail = "Try creating one first with: npm i --package-lock-only\nOriginal error: loadVirtual requires existing package-lock.json file";
    out(`${JSON.stringify({ error: { code: "ENOLOCK", summary, detail } }, null, 2)}\n`);
    err(`code ENOLOCK\naudit ${summary}\naudit ${detail.split("\n").join("\naudit ")}`);
    process.exitCode = 1;
  } else {
    const empty = { auditReportVersion: 2, vulnerabilities: {}, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 }, dependencies: { prod: 1, dev: 0, optional: 0, peer: 0, peerOptional: 0, total: 0 } } };
    const report = process.env.FAKE_NPM_AUDIT ? JSON.parse(process.env.FAKE_NPM_AUDIT) : empty;
    out(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = Object.keys(report.vulnerabilities ?? {}).length ? 1 : 0;
  }
} else if (cmd === "ci") {
  if (!existsSync("package-lock.json")) {
    err("code EUSAGE\n\nThe `npm ci` command can only install with an existing\npackage-lock.json with lockfileVersion >= 1. Run an install with npm@5\nor later to generate a package-lock.json file, then try again.\n\nClean install a project\n\nUsage:\nnpm ci");
    process.exitCode = 1;
  } else if (process.env.FAKE_NPM_CI_FAIL) {
    err(`code E500\n${process.env.FAKE_NPM_CI_FAIL}`);
    process.exitCode = 1;
  } else {
    out("\nup to date in 1ms\n");
  }
} else {
  out(`Unknown command: "${cmd ?? ""}"\n\nTo see a list of supported npm commands, run:\n  npm help\n`);
  process.exitCode = 1;
}

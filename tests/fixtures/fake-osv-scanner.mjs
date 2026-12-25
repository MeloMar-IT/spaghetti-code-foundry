#!/usr/bin/env node
// A fake osv-scanner for the tests of the dependency check (tools/deps-new.mjs). It never reads the checkout or the network.
// FAKE_OSV_LOG    a file: one JSON line per call, {args, leaked} (leaked: FACTORY_OUT_ and SCF_OUT_ variables it could see)
// FAKE_OSV_OUT    the JSON report it prints (default {"results":[]}); exit 1 when a package of it has vulnerabilities
// FAKE_OSV_EXIT   a number: exit with it instead (not for --version)
// FAKE_OSV_SLEEP  milliseconds to wait before answering (a scanner that does not finish)
// FAKE_OSV_LICENCE_FAIL  set: a call with --licenses exits 2
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const leaked = Object.keys(process.env).filter((k) => /^(?:FACTORY|SCF)_OUT_/.test(k));
if (process.env.FAKE_OSV_LOG) appendFileSync(process.env.FAKE_OSV_LOG, JSON.stringify({ args, leaked }) + "\n");
if (args[0] === "--version") {
  console.log("osv-scanner version: 0.0.0-fake");
  process.exit(0);
}
if (leaked.length > 0) {
  console.error(`the scanner saw ${leaked.join(", ")}`);
  process.exit(99);
}
if (process.env.FAKE_OSV_SLEEP) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_OSV_SLEEP));
if (args.includes("--licenses") && process.env.FAKE_OSV_LICENCE_FAIL) process.exit(2);
if (process.env.FAKE_OSV_EXIT) process.exit(Number(process.env.FAKE_OSV_EXIT));
const out = process.env.FAKE_OSV_OUT || '{"results":[]}';
console.log(out);
let found = false;
try {
  for (const r of JSON.parse(out).results ?? []) for (const p of r.packages ?? []) if ((p.vulnerabilities ?? []).length > 0) found = true;
} catch {
  // not JSON: the tool under test has to cope with it
}
process.exit(found ? 1 : 0);

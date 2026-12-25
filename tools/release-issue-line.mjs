#!/usr/bin/env node
// Prints the line of one issue in the body of a release pull request (#1806): `Closes #N` for an ordinary story, which GitHub
// closes when the release merges into main; `Fault check #N` for the bug story of a product fault, which GitHub does not close
// (the check after the release closes it). Usage: node release-issue-line.mjs <issue number>
// The story is read with `story body` (FACTORY_TOOLS names the folder). A failed read exits 1: a fault story is never closed by mistake.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The hidden marker that the Foundry writes into the bug story of a product fault (the same text as src/product-faults/stories.ts). */
export const FAULT_MARKER = "<!-- claude-factory product-fault=";

/** The line for issue `n`, given the text of its body. */
export function issueLine(n, body) {
  return body.includes(FAULT_MARKER) ? `Fault check #${n}` : `Closes #${n}`;
}

function main() {
  const n = process.argv[2];
  if (!/^[1-9][0-9]{0,14}$/.test(n ?? "")) {
    process.stderr.write("release-issue-line: give one issue number\n");
    process.exit(1);
  }
  const tools = process.env.FACTORY_TOOLS || dirname(fileURLToPath(import.meta.url));
  const body = execFileSync("node", [join(tools, "story"), "body"], { env: { ...process.env, FACTORY_VAR_ISSUE: n }, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  process.stdout.write(`${issueLine(n, body)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

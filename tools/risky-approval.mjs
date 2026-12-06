#!/usr/bin/env node
// The reliability approval of a story and what makes it out of date (#1130). Run in the top folder of the repository.
//
//   risky-approval.mjs approve <run-dir>
//       Records the code of the working tree as approved; clears the list of repaired files.
//   risky-approval.mjs mark-stale <run-dir> staged|conflicts
//       A repair changed code after the approval: notes the code files (the staged ones, or the files that were in conflict).
//       A documentation file is not code. Prints `RISKY_STALE: none` or the count.
//   risky-approval.mjs check <run-dir> tree|events|stale
//       Prints `RISKY_APPROVAL: ok|recheck|cannot-check — <why>`. Exit 0 for ok, 1 for recheck, 3 for cannot-check.
//   Env: FACTORY_VAR_DEVELOP_BRANCH (default develop).
// Exit 2 for bad usage or an error.
const [command, runDir, arg, ...rest] = process.argv.slice(2);
const bad = (text) => {
  process.stderr.write(`${text}\nusage: risky-approval.mjs approve <run-dir> | mark-stale <run-dir> staged|conflicts | check <run-dir> tree|events|stale\n`);
  process.exitCode = 2;
};
const lib = await import(new URL("../dist/engine/risky-approval.js", import.meta.url).href).catch(() => undefined);
if (!lib) {
  process.stderr.write("risky-approval: the Foundry is not built (dist/engine/risky-approval.js is missing)\n");
  process.exitCode = 2;
} else if (!runDir || rest.length) {
  bad("bad arguments");
} else {
  try {
    if (command === "approve" && arg === undefined) {
      lib.approve(process.cwd(), runDir);
      console.log("RISKY_APPROVAL: recorded");
    } else if (command === "mark-stale" && (arg === "staged" || arg === "conflicts")) {
      const files = lib.markStale(process.cwd(), runDir, arg);
      console.log(files.length ? `RISKY_STALE: ${files.length} code file(s) repaired after the approval, for example ${files[0]}` : "RISKY_STALE: none");
    } else if (command === "check" && (arg === "tree" || arg === "events" || arg === "stale")) {
      const r = lib.checkApproval(process.cwd(), runDir, arg);
      console.log(`RISKY_APPROVAL: ${r.verdict} — ${r.detail.replace(/[\r\n]+/g, " ")}`);
      process.exitCode = { ok: 0, recheck: 1, "cannot-check": 3 }[r.verdict];
    } else {
      bad("bad command");
    }
  } catch (e) {
    process.stderr.write(`risky-approval: ${e?.message ?? "failed"}\n`);
    process.exitCode = 2;
  }
}

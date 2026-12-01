// A second process for tests/resume-driver.test.ts: resumes one run when the test says so.
// Usage: node --import tsx tests/fixtures/driver-resume.ts <runsDir> <runId>. Prints "ready", waits for a line on stdin,
// then prints one JSON line with the end of the resume.
import { resumeRun } from "../../src/engine/runner.js";
import { ConfigSchema } from "../../src/config.js";

const [runsDir, runId] = process.argv.slice(2) as [string, string];
process.stdin.once("data", () => {
  process.stdin.pause();
  resumeRun({ runsDir, runId, config: ConfigSchema.parse({ protected_branches: [] }), actor: { kind: "cli" } }).then(
    (s) => process.stdout.write(JSON.stringify({ pid: process.pid, status: s.status }) + "\n"),
    (e: Error) => process.stdout.write(JSON.stringify({ pid: process.pid, refused: e.message }) + "\n"),
  );
});
process.stdout.write("ready\n");

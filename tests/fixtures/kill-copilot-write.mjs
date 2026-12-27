// Preload (`node --import`) for tests/copilot-token-pending.test.ts and tests/deploy-token-recovery.test.ts: ends this
// process with SIGKILL at one write boundary of a Copilot or deploy token change, named by SCF_TEST_KILL_AT.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const at = process.env.SCF_TEST_KILL_AT;
const die = () => process.kill(process.pid, "SIGKILL");
const { writeSync, rmSync, renameSync } = fs;

// the marker of an async change is saved, the secret store is not yet changed (tests/copilot-token-async.test.ts)
fs.renameSync = (from, to) => {
  renameSync(from, to);
  if (at === "after-busy" && /copilot-token-busy\.json$/.test(String(to))) die();
};

// the store is changed, the audit line is not yet written (the line is compact JSON, the pending file is not)
fs.writeSync = (fd, data, ...rest) => {
  if (at === "before-audit" && Buffer.isBuffer(data) && (data.includes('"action":"copilot-token-') || data.includes('"action":"deploy-token-'))) die();
  return writeSync(fd, data, ...rest);
};
// the audit line is written, the pending record is not yet removed
fs.rmSync = (path, options) => {
  if (at === "before-clear" && /(copilot|deploy)-token-pending\.json$/.test(String(path))) die();
  return rmSync(path, options);
};
syncBuiltinESMExports();

// Child process of tests/sonar-hold-recovery.test.ts (#1620) and tests/signing-recovery.test.ts (#1818): changes the settings of one repository and stops itself with
// SIGKILL right after the nth rename onto the named data file. Arguments: id, file name, nth, settings (JSON).
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const [id = "", fileName = "", nth = "1", settings = "{}"] = process.argv.slice(2);

const rename = fs.renameSync;
let seen = 0;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (basename(String(to)) === fileName && ++seen === Number.parseInt(nth, 10)) process.kill(process.pid, "SIGKILL");
};
syncBuiltinESMExports();

const { setRepoSettings } = await import("../../src/auth/repos.js");
setRepoSettings(id, JSON.parse(settings));
console.log("finished");

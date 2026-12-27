// Child process of tests/repo-add-recovery.test.ts (#1860): adds a repository and stops itself with SIGKILL right after the
// rename onto repos.json, before the token is saved. Arguments: owner, url, token.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const [owner = "", url = "", token = ""] = process.argv.slice(2);

const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (basename(String(to)) === "repos.json") process.kill(process.pid, "SIGKILL");
};
syncBuiltinESMExports();

const { addRepo } = await import("../../src/auth/repos.js");
addRepo(owner, { url, method: "github-token", token }, { ownerOk: () => true });
console.log("finished");

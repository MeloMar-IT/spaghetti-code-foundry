// Child process of tests/second-factor-crash.test.ts: the built server on a free port, data folder from FACTORY_HOME.
// With SCF_TEST_KILL_AT=use-code it ends itself with SIGKILL when it starts writing second-factors.json, that is after
// the session was saved and before the code is used up. Prints one line: {"port":N}.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.SCF_TEST_KILL_AT === "use-code") {
  const { writeFileSync } = fs;
  fs.writeFileSync = (path, ...rest) => {
    if (String(path).endsWith("second-factors.json.tmp")) process.kill(process.pid, "SIGKILL");
    return writeFileSync(path, ...rest);
  };
  syncBuiltinESMExports();
}

const dir = process.argv[2];
const { startServer } = await import(new URL("../../dist/server/server.js", import.meta.url).href);
const s = await startServer({
  repo: dir,
  runsDir: join(dir, "runs"),
  claudeBin: fileURLToPath(new URL("./fake-claude.mjs", import.meta.url)),
  watchers: false,
  port: 0,
});
process.stdout.write(JSON.stringify({ port: s.port }) + "\n");

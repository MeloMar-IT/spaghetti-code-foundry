#!/usr/bin/env node
// Runs inside the Linux sandbox of a team's step (see src/platform/linux-net.ts). The step has a network of its own with
// nothing but loopback. This listens there on each allowed port and passes the bytes to the server's Unix socket for it,
// then runs the command and ends with its exit code.
//   net-forward.mjs <port>=<socket>… -- <command> [args…]
// It guards nothing: what a step can reach is decided by which sockets are mounted.
import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";
import { constants } from "node:os";

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const [cmd, ...args] = argv.slice(split + 1);
if (split < 0 || !cmd) {
  console.error("usage: net-forward <port>=<socket>… -- <command> [args…]");
  process.exit(2);
}

function listen(port, path, host, needed) {
  return new Promise((done) => {
    const server = createServer({ allowHalfOpen: true }, (client) => {
      const up = connect({ path, allowHalfOpen: true });
      client.on("error", () => up.destroy());
      up.on("error", () => client.destroy());
      client.on("close", () => up.destroy());
      up.on("close", (failed) => failed && client.destroy());
      client.pipe(up);
      up.pipe(client);
    });
    server.once("error", (e) => {
      if (!needed) return done(); // no IPv6 loopback
      console.error(`net-forward: cannot listen on ${host}:${port} (${e.code ?? "error"})`);
      process.exit(126);
    });
    server.listen({ port, host }, () => {
      server.unref();
      done();
    });
  });
}

for (const map of argv.slice(0, split)) {
  const at = map.indexOf("=");
  const port = Number(map.slice(0, at));
  const path = map.slice(at + 1);
  await listen(port, path, "127.0.0.1", true);
  await listen(port, path, "::1", false);
}

// a signal to the process group reaches the command itself; this process waits for it to end
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => {});
const child = spawn(cmd, args, { stdio: "inherit" });
child.on("error", (e) => {
  console.error(`net-forward: cannot start ${cmd} (${e.code ?? "error"})`);
  process.exit(127);
});
child.on("exit", (code, signal) => process.exit(code ?? 128 + (constants.signals[signal] ?? 0)));

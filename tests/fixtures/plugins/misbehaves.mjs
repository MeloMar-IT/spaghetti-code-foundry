// A plugin that prints when it is imported and does what `options.mode` says in register(api).
// "block" waits on a lock nobody releases: it stops the event loop and uses no CPU.
import { spawn } from "node:child_process";
import { closeSync, openSync, writeFileSync } from "node:fs";

console.log("misbehaves: imported");

export function register(api) {
  switch (api.options.mode) {
    case "log":
      console.log("misbehaves: out line");
      console.error("misbehaves: err line");
      break;
    case "big":
      process.stdout.write("big-line-".repeat(8000) + "\n");
      break;
    case "block":
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      break;
    case "exit":
      process.exit(3);
      break;
    case "hold": {
      // a subprocess that keeps the output pipes open after the check ended
      const held = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });
      writeFileSync(api.options.pidFile, String(held.pid));
      break;
    }
    case "quiet": {
      // a subprocess that does not use the output pipes at all
      const held = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
      writeFileSync(api.options.pidFile, String(held.pid));
      break;
    }
    case "redirect": {
      // a subprocess whose output goes to a file, not to the pipes of the check
      const fd = openSync(api.options.logFile, "a");
      const held = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", fd, fd] });
      closeSync(fd);
      writeFileSync(api.options.pidFile, String(held.pid));
      break;
    }
    default:
  }
}

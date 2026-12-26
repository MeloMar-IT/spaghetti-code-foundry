import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

// A plugin whose register(api) never finishes must end the process with a message and a failure code, not silently with 0.
// Run in a child process: in the test runner other handles would keep the loop alive and hide the problem.
// A plugin that blocks the event loop (Atomics.wait: no CPU) cannot be timed out on that loop: the stall guard thread ends the process.

const SCRIPT = `
const { loadPlugins } = await import(process.env.LOAD_JS);
const { startStallGuard } = await import(process.env.GUARD_JS);
const guard = process.env.GUARD === "off" ? undefined : await startStallGuard({ graceMs: 200, writeWaitMs: Number(process.env.WRITE_WAIT ?? 500) });
try {
  await loadPlugins([{ module: process.env.PLUGIN, options: JSON.parse(process.env.OPTIONS ?? "{}") }], { blockedDirs: [], timeoutMs: 200, ...(guard ? { guard } : {}) });
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  guard?.stop();
}
`;

function run(plugin: string, env: Record<string, string> = {}, stdio?: "ignore") {
  return spawnSync(process.execPath, ["--input-type=module", "-e", SCRIPT], {
    encoding: "utf8",
    timeout: 20_000,
    ...(stdio ? { stdio: ["ignore", "ignore", stdio] as const } : {}),
    env: {
      ...process.env,
      LOAD_JS: pathToFileURL(resolve("dist/plugins/load.js")).href,
      GUARD_JS: pathToFileURL(resolve("dist/plugins/stall-guard.js")).href,
      PLUGIN: plugin,
      ...env,
    },
  });
}

describe("a plugin that hangs at start", () => {
  it("makes the process exit non-zero and name the plugin, and the guard does not kill it", () => {
    const plugin = resolve("tests/fixtures/plugins/hangs.mjs");
    const r = run(plugin);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`plugin "${plugin}"`);
    expect(r.stderr).toContain("did not finish within");
  });
});

describe("a plugin that blocks the event loop", () => {
  it("ends the process with SIGKILL when register(api) blocks, and names the plugin", () => {
    const plugin = resolve("tests/fixtures/plugins/misbehaves.mjs");
    const r = run(plugin, { OPTIONS: JSON.stringify({ mode: "block" }) });
    expect(r.signal).toBe("SIGKILL");
    expect(r.stderr).toContain(`plugin "${plugin}" register(api) did not finish within 200 ms`);
  });

  it("ends the process with SIGKILL when the import blocks", () => {
    const plugin = resolve("tests/fixtures/plugins/blocks-import.mjs");
    const r = run(plugin);
    expect(r.signal).toBe("SIGKILL");
    expect(r.stderr).toContain(`plugin "${plugin}" import did not finish within 200 ms`);
  });

  it("ends the process also when stderr goes nowhere (the kill does not wait for the line)", () => {
    const plugin = resolve("tests/fixtures/plugins/misbehaves.mjs");
    const r = run(plugin, { OPTIONS: JSON.stringify({ mode: "block" }), WRITE_WAIT: "100" }, "ignore");
    expect(r.signal).toBe("SIGKILL");
  });
});

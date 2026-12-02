import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fakeGithub } from "./helpers/fake-github.js";

// The start-up wiring of the built-in monitor (#1030): a real server, a fake `gh`.
describe("the built-in monitor in the server", () => {
  const home = process.env.FACTORY_HOME!;
  let gh: ReturnType<typeof fakeGithub>;
  beforeAll(() => {
    delete process.env.FACTORY_NO_BUILTIN_MONITOR;
    gh = fakeGithub();
  });
  afterAll(() => {
    process.env.FACTORY_NO_BUILTIN_MONITOR = "1";
  });

  const start = async (yaml: string) => {
    const file = join(home, "config.yaml");
    writeFileSync(file, yaml);
    const dir = mkdtempSync(join(tmpdir(), "factory-builtin-"));
    const lines: string[] = [];
    const { startServer } = await import("../src/server/server.js");
    const server = await startServer({ repo: dir, runsDir: join(dir, "runs"), port: 0, log: (m: string) => lines.push(m) });
    return { server, lines, file };
  };
  const monitorRows = (s: Awaited<ReturnType<typeof start>>["server"]) => s.ctx.watchers.statuses().filter((w) => w.source === "monitor");

  it("runs without being set up, finishes a check, and stops when turned off", async () => {
    const { server, lines, file } = await start("protected_branches: []\n");
    try {
      expect(lines.filter((l) => l.includes("the built-in monitor checks"))).toHaveLength(1);
      expect(monitorRows(server)).toMatchObject([{ id: "monitor", builtin: true, enabled: true }]);
      await vi.waitFor(() => expect(server.ctx.watchers.monitorLastCheck()).toBeDefined(), { timeout: 10_000, interval: 20 });
      expect(readFileSync(file, "utf8")).toBe("protected_branches: []\n");
      writeFileSync(file, "protected_branches: []\nmonitor:\n  enabled: false\n");
      server.ctx.reloadConfig();
      server.ctx.watchers.sync();
      expect(server.ctx.watchers.monitorRunning()).toBe(false);
      expect(lines.some((l) => l.includes("monitor stopped"))).toBe(true);
    } finally {
      server.close();
    }
  });

  it("leaves a monitor of config.yaml as it is", async () => {
    const yaml = "protected_branches: []\nwatchers:\n  - id: mine\n    source: monitor\n    every: 10m\n";
    const { server, lines, file } = await start(yaml);
    try {
      expect(monitorRows(server)).toMatchObject([{ id: "mine", every: "10m" }]);
      expect(monitorRows(server)[0]).not.toHaveProperty("builtin");
      expect(lines.some((l) => l.includes("built-in monitor"))).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(yaml);
    } finally {
      server.close();
    }
  });

  it("says at the start that the monitor is off", async () => {
    const { server, lines } = await start("protected_branches: []\nmonitor:\n  enabled: false\n");
    try {
      expect(lines.filter((l) => l.includes("! the monitor is off (monitor.enabled: false)"))).toHaveLength(1);
      expect(server.ctx.watchers.monitorRunning()).toBe(false);
    } finally {
      server.close();
    }
  });
});

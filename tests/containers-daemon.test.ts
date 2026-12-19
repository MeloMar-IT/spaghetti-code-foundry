import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTAINERS_LABEL, CONTAINERS_UNIT, containersDaemonInstalled, installContainersDaemon, startContainersDaemon, uninstallContainersDaemon } from "../src/containers/daemon.js";
import type { SystemdHost } from "../src/platform/linux-services.js";
import type { ServiceHost } from "../src/service.js";

describe("starting the installed container service (#1599)", () => {
  const root = mkdtempSync(join(tmpdir(), "daemon-start-"));
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const calls: string[] = [];
  const systemd = (over: Partial<SystemdHost> = {}): SystemdHost => ({ systemctl: (a) => (calls.push(`sync ${a.join(" ")}`), ""), loginctl: () => "", unitDir: root, uid: 1000, user: "scf", pause: () => {}, ...over });
  const host = (platform: NodeJS.Platform, over: Partial<ServiceHost> = {}): ServiceHost => ({
    platform, agentsDir: root, domain: "gui/1", launchctl: (a) => (calls.push(`sync ${a.join(" ")}`), ""), writeFile: () => {}, removeFile: () => {}, systemd: systemd(), ...over,
  });

  it.each([
    ["darwin", `${CONTAINERS_LABEL}.plist`],
    ["linux", CONTAINERS_UNIT],
  ] as const)("knows whether it is installed on %s", (platform, file) => {
    mkdirSync(root, { recursive: true });
    expect(containersDaemonInstalled(host(platform))).toBe(false);
    writeFileSync(join(root, file), "");
    expect(containersDaemonInstalled(host(platform))).toBe(true);
    expect(containersDaemonInstalled(host("win32"))).toBe(false);
  });

  it("uses the call that does not block when the host has one, else the other", async () => {
    calls.length = 0;
    const later = async (a: string[]) => (calls.push(`async ${a.join(" ")}`), "");
    expect(await startContainersDaemon(host("darwin", { launchctlAsync: later }))).toBe(`launchctl kickstart gui/1/${CONTAINERS_LABEL}`);
    await startContainersDaemon(host("darwin"));
    expect(await startContainersDaemon(host("linux", { systemd: systemd({ systemctlAsync: later }) }))).toBe(`systemctl --user start ${CONTAINERS_UNIT}`);
    await startContainersDaemon(host("linux"));
    expect(calls).toEqual([`async kickstart gui/1/${CONTAINERS_LABEL}`, `sync kickstart gui/1/${CONTAINERS_LABEL}`, `async start ${CONTAINERS_UNIT}`, `sync start ${CONTAINERS_UNIT}`]);
  });

  it("throws when the start fails, as root and on another system", async () => {
    const failing = host("darwin", { launchctlAsync: async () => Promise.reject(new Error("no such job")) });
    await expect(startContainersDaemon(failing)).rejects.toThrow("no such job");
    await expect(startContainersDaemon(host("linux", { systemd: systemd({ uid: 0 }) }))).rejects.toThrow("never runs as root");
    await expect(startContainersDaemon(host("win32"))).rejects.toThrow("macOS");
  });
});

describe("scf containers install on a Mac", () => {
  const root = mkdtempSync(join(tmpdir(), "daemon-"));
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("writes a login agent that is kept alive, loads it, and removes it", () => {
    const files = new Map<string, string>();
    const calls: string[] = [];
    let loaded = false;
    const host: ServiceHost = {
      platform: "darwin",
      agentsDir: join(root, "agents"),
      domain: "gui/1",
      launchctl: (args) => {
        calls.push(args[0]!);
        if (args[0] === "bootstrap") loaded = true;
        if (args[0] === "bootout") loaded = false;
        if (args[0] === "print" && !loaded) throw Object.assign(new Error("Could not find service"), { status: 113, stderr: "Could not find service" });
        return "";
      },
      writeFile: (p, data) => void files.set(p, data),
      removeFile: (p) => void files.delete(p),
    };
    installContainersDaemon({ cliPath: "/x/dist/cli.js", tcp: "127.0.0.1:4780", home: root }, host, () => {});
    const plist = [...files.values()][0]!;
    expect(plist).toContain(`<string>${CONTAINERS_LABEL}</string>`);
    expect(plist).toContain("<string>containers</string>\n    <string>--tcp</string>\n    <string>127.0.0.1:4780</string>");
    expect(plist).toContain("<key>KeepAlive</key><true/>");
    expect(calls).toContain("bootstrap");
    expect(uninstallContainersDaemon(host, () => {})).toBeDefined();
    expect(calls.filter((c) => c === "bootout").length).toBeGreaterThan(1);
  });
});

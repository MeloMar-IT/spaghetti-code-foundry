import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTAINERS_LABEL, installContainersDaemon, uninstallContainersDaemon } from "../src/containers/daemon.js";
import type { ServiceHost } from "../src/service.js";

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

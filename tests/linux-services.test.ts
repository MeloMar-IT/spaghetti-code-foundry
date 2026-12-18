import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installAnalyst, uninstallAnalyst } from "../src/analyst/cli.js";
import { agentPid, restartAgent } from "../src/ops/watchdog.js";
import { installJob, jobState, uninstallJob } from "../src/ops/schedule.js";
import { installServer, jobUnits, restartServer, serverPid, serverStatus, serverUnit, systemdHost, uninstallServer, type SystemdHost } from "../src/platform/linux-services.js";
import { linuxPlatform } from "../src/platform/index.js";
import type { ServiceHost } from "../src/service.js";

const FAKE = resolve("tests/fixtures/fake-systemd.mjs");
const KEYS = ["PATH", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "FAKE_SYSTEMD_STATE", "FAKE_SYSTEMD_NO_BUS", "FAKE_SYSTEMD_FAIL", "FAKE_LINGER_FAIL", "FACTORY_HOME", "SCF_HOME"] as const;

describe("systemd services, schedules and watchdog (fake systemctl and loginctl on PATH)", () => {
  let dir: string;
  let saved: Record<string, string | undefined>;
  let host: SystemdHost;
  let sh: ServiceHost;
  const calls = () => (existsSync(join(dir, "state", "calls.log")) ? readFileSync(join(dir, "state", "calls.log"), "utf8").trim().split("\n") : []);
  const state = () => JSON.parse(readFileSync(join(dir, "state", "state.json"), "utf8")) as { enabled: string[]; active: string[]; linger: boolean };
  const unit = (n: string) => join(dir, "cfg", "systemd", "user", n);
  const o = { cliPath: "/opt/scf/dist/cli.js", port: 4777, repo: "/srv/repo" };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "scf-linux-svc-"));
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const tool of ["systemctl", "loginctl"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" ${tool} "$@"\n`);
      chmodSync(join(bin, tool), 0o755);
    }
    process.env.PATH = `${bin}:${process.env.PATH}`;
    process.env.XDG_CONFIG_HOME = join(dir, "cfg");
    process.env.XDG_RUNTIME_DIR = join(dir, "run");
    process.env.FAKE_SYSTEMD_STATE = join(dir, "state");
    process.env.FACTORY_HOME = join(dir, "data");
    for (const k of ["FAKE_SYSTEMD_NO_BUS", "FAKE_SYSTEMD_FAIL", "FAKE_LINGER_FAIL", "SCF_HOME"]) delete process.env[k];
    host = { ...systemdHost(), uid: 1000, user: "scf", pause: () => {} };
    sh = { platform: "linux", systemd: host } as unknown as ServiceHost;
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes a unit that restarts the server, quotes its words and passes no listen address", () => {
    process.env.SCF_HOME = "/data/my home";
    const text = serverUnit({ cliPath: "/opt/my scf/cli.js", port: 4777, repo: "/srv/repo $x %h", logFile: "/data/service.log" });
    expect(text).toContain("Restart=always");
    expect(text).toContain("KillMode=mixed");
    expect(text).toContain(`ExecStart="${process.execPath}" "/opt/my scf/cli.js" "serve" "--port" "4777" "--repo" "/srv/repo $$x %%h"`);
    expect(text).toContain("WorkingDirectory=/srv/repo $x %%h\n"); // systemd takes this one unquoted
    expect(text).toContain('Environment="SCF_HOME=/data/my home"');
    expect(text).toContain("WantedBy=default.target");
    expect(text).not.toMatch(/listen|0\.0\.0\.0/i);
    expect(() => serverUnit({ cliPath: "/x\ny", port: 1, repo: "/r", logFile: "/l" })).toThrow(/line break/);
  });

  it("installs the analyst as a timer, like the other helpers, and removes it", async () => {
    expect(installAnalyst("/opt/scf/dist/cli.js", sh)).toContain("every 6 hours");
    expect(readFileSync(unit("scf-analyst.service"), "utf8")).toContain('"analyst" "run"');
    expect(jobState("analyst", sh)).toBe("loaded");
    expect(uninstallAnalyst(sh)).toBe("analyst removed");
    expect(existsSync(unit("scf-analyst.timer"))).toBe(false);
  });

  it("installs, shows the status, keeps linger, and removes everything on uninstall", () => {
    expect(serverStatus(host)).toBe("not installed");
    const out = installServer(o, host);
    expect(out).toContain("http://localhost:4777");
    expect(readFileSync(unit("scf-server.service"), "utf8")).toContain("Restart=always");
    expect(state()).toMatchObject({ enabled: ["scf-server.service"], active: ["scf-server.service"], linger: true });
    expect(serverStatus(host)).toBe("installed · running (pid 4242)");
    expect(serverPid(host)).toBe(4242);
    installServer(o, host); // a second install replaces it
    expect(state().enabled).toEqual(["scf-server.service"]);
    expect(uninstallServer(host)).toBe("service removed");
    expect(existsSync(unit("scf-server.service"))).toBe(false);
    expect(state()).toMatchObject({ enabled: [], active: [], linger: false });
    expect(serverStatus(host)).toBe("not installed");
    expect(serverPid(host)).toBeUndefined();
  });

  it("leaves linger alone when it was on before, and warns when it cannot be switched on", () => {
    mkdirSync(join(dir, "state"));
    writeFileSync(join(dir, "state", "state.json"), JSON.stringify({ enabled: [], active: [], linger: true }));
    installServer(o, host);
    uninstallServer(host);
    expect(state().linger).toBe(true);
    rmSync(join(dir, "state"), { recursive: true });
    process.env.FAKE_LINGER_FAIL = "1";
    const out = installServer(o, host);
    expect(out).toMatch(/warning: linger is off.*loginctl enable-linger scf/);
    expect(serverStatus(host)).toContain("linger is off");
  });

  it("refuses root and says what to do when the user manager does not answer", () => {
    expect(() => installServer(o, { ...host, uid: 0 })).toThrow(/never runs as root/);
    process.env.FAKE_SYSTEMD_NO_BUS = "1";
    expect(() => installServer(o, host)).toThrow(/user manager.*enable-linger scf/);
    expect(existsSync(unit("scf-server.service"))).toBe(false);
    expect(serverStatus(host)).toBe("not installed");
  });

  it("takes a failed first install back, and puts the previous unit back after a failed second one", () => {
    process.env.FAKE_SYSTEMD_FAIL = "restart";
    expect(() => installServer(o, host)).toThrow(/could not install the service/);
    expect(existsSync(unit("scf-server.service"))).toBe(false);
    delete process.env.FAKE_SYSTEMD_FAIL;
    installServer(o, host);
    const first = readFileSync(unit("scf-server.service"), "utf8");
    process.env.FAKE_SYSTEMD_FAIL = "enable";
    expect(() => installServer({ ...o, port: 5000 }, host)).toThrow(/could not install the service/);
    expect(readFileSync(unit("scf-server.service"), "utf8")).toBe(first);
  });

  it("restarts the server unit for the watchdog", () => {
    installServer(o, host);
    restartServer(host);
    expect(calls().filter((c) => c.endsWith("restart scf-server.service")).length).toBe(2);
    process.env.FAKE_SYSTEMD_FAIL = "restart";
    expect(() => restartServer(host)).toThrow();
  });

  it("makes one timer and one service per helper, and reports their state", () => {
    const daily = jobUnits({ name: "digest", daily: { hour: 7, minute: 5 } }, { cliPath: "/c.js", logFile: "/l" });
    expect(daily.timer).toContain("OnCalendar=*-*-* 07:05:00");
    expect(daily.timer).toContain("Persistent=true");
    expect(daily.service).toContain("Type=oneshot");
    expect(daily.service).toContain(`ExecStart="${process.execPath}" "/c.js" "digest" "run"`);
    const every = jobUnits({ name: "governor", everySec: 120 }, { cliPath: "/c.js", logFile: "/l" });
    expect(every.timer).toContain("OnUnitInactiveSec=120s");
    expect(every.timer).toContain("OnActiveSec=");

    expect(jobState("digest", sh)).toBe("not installed");
    expect(installJob({ name: "digest", daily: { hour: 7, minute: 30 } }, "/x/cli.js", sh)).toContain("every day at 07:30");
    expect(existsSync(unit("scf-digest.timer")) && existsSync(unit("scf-digest.service"))).toBe(true);
    expect(jobState("digest", sh)).toBe("loaded");
    // the timer file is there but systemd does not run it
    writeFileSync(join(dir, "state", "state.json"), JSON.stringify({ enabled: [], active: [], linger: true }));
    expect(jobState("digest", sh)).toBe("not loaded");
    process.env.FAKE_SYSTEMD_NO_BUS = "1";
    expect(jobState("digest", sh)).toBe("unknown");
    delete process.env.FAKE_SYSTEMD_NO_BUS;
    expect(uninstallJob("digest", sh)).toBe("digest removed");
    expect(existsSync(unit("scf-digest.timer"))).toBe(false);
    expect(uninstallJob("digest", sh)).toBe("digest was not installed");
    expect(jobState("digest", sh)).toBe("not installed");
    expect(() => jobState("../x", sh)).toThrow(/not a helper name/);
  });

  it("keeps linger while a helper is left, and drops it with the last unit", () => {
    installServer(o, host);
    installJob({ name: "analyst", everySec: 21600 }, "/x/cli.js", sh);
    uninstallServer(host);
    expect(state().linger).toBe(true);
    uninstallJob("analyst", sh);
    expect(state().linger).toBe(false);
  });

  it("is what the service host of the watchdog and the Linux platform use", () => {
    expect(agentPid(sh)).toBeUndefined();
    const p = linuxPlatform();
    expect(p.parts().filter((x) => ["services", "schedules", "watchdog"].includes(x.part)).map((x) => x.level)).toEqual(["full", "full", "full"]);
    installServer(o, host);
    expect(agentPid(sh)).toBe(4242);
    restartAgent(sh);
    expect(calls().at(-1)).toBe("systemctl --user restart scf-server.service");
  });
});

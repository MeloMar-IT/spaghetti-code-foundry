import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetSandboxCache, runSandbox, sandboxHomeEnv, stepProfile, stepSandboxPaths, type SandboxPaths, withSandboxProblem } from "../src/engine/os-sandbox.js";
import { bwrapArgs, BWRAP_MISSING, LINUX_NETWORK_RULES, LINUX_PROFILE_PREFIX, linuxProfile, linuxSandboxProbe, linuxSpawnWords, USERNS_OFF, type LinuxFs } from "../src/platform/linux-sandbox.js";
import { setupCheck, type Probe, type ProbeResult } from "../src/setup-check.js";
import { spawnTarget } from "../src/steps/process.js";

// Unit tests of the argument building (any computer, no real bwrap) and escape tests with the real bubblewrap (Linux only).
const same = (p: string) => p;
const fsOf = (files: string[], dirs: string[] = [], links: Record<string, string> = {}): LinuxFs => ({
  exists: (p) => files.includes(p) || dirs.includes(p),
  isDir: (p) => dirs.includes(p),
  link: (p) => links[p],
  list: () => [],
});
const base: SandboxPaths = {
  home: "/home/ubuntu",
  data: "/home/ubuntu/.scf",
  runs: "/home/ubuntu/.scf/runs",
  runDir: "/home/ubuntu/.scf/runs/r1",
  tools: "/srv/scf/tools",
  hooks: "/home/ubuntu/.scf/hooks",
  learnings: "/home/ubuntu/.scf/learnings/app.md",
  lockDir: "/home/ubuntu/.scf/locks",
  compiled: { dir: "/srv/scf/dist", files: ["/srv/scf/package.json"], dirs: ["/srv/scf/node_modules/yaml"] },
  ghDir: "/tmp/scf-gh-1",
  programs: ["/usr/bin/node", "/usr/bin/git", "/home/ubuntu/.nvm/bin/claude", "/home/ubuntu/claude"],
};
const R = "/home/ubuntu/.scf/runs/r1";
const sys = fsOf(["/usr", "/etc", `${R}/run.json`, `${R}/live.log`, `${R}/logs`], ["/home/ubuntu/.scf/delivery-keys"], { "/bin": "usr/bin", "/lib": "usr/lib", "/lib64": "usr/lib64", "/etc/resolv.conf": "../run/systemd/resolve/stub-resolv.conf" });
sys.exists = ((orig) => (p: string) => orig(p) || p === "/home/ubuntu/.scf/delivery-keys")(sys.exists);
const triples = (args: string[]): string[] => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) if (args[i]!.startsWith("--") && ["--bind", "--bind-try", "--ro-bind", "--ro-bind-try", "--tmpfs", "--symlink"].includes(args[i]!)) out.push([args[i], args[i + 1], ...(args[i] === "--tmpfs" ? [] : [args[i + 2]])].join(" "));
  return out;
};

describe("bwrapArgs", () => {
  const args = bwrapArgs(base, same, sys);
  const t = triples(args);

  it("starts a new PID, IPC and cgroup view and dies with the server", () => {
    for (const f of ["--die-with-parent", "--unshare-pid", "--unshare-ipc"]) expect(args).toContain(f);
    expect(args).not.toContain("--unshare-net");
    expect(args).toContain("--proc");
  });

  it("mounts the system read-only and a private tmp, and nothing of the home or the data folder", () => {
    expect(t).toContain("--ro-bind /usr /usr");
    expect(t).toContain("--ro-bind-try /etc /etc");
    expect(t).toContain("--symlink usr/bin /bin");
    expect(t).toContain("--ro-bind-try /run/systemd/resolve /run/systemd/resolve");
    expect(t).toContain("--tmpfs /tmp");
    for (const bad of ["--ro-bind /home /home", "--bind /home/ubuntu /home/ubuntu", "--ro-bind-try /home/ubuntu /home/ubuntu", "--bind /home/ubuntu/.scf /home/ubuntu/.scf", "--bind-try /home/ubuntu/.scf/runs /home/ubuntu/.scf/runs"]) expect(t).not.toContain(bad);
  });

  it("opens the run folder for writing and the tools, compiled code and hooks for reading", () => {
    expect(t).toContain(`--bind ${R} ${R}`);
    expect(t).toContain("--bind-try /home/ubuntu/.scf/locks /home/ubuntu/.scf/locks");
    expect(t).toContain("--bind-try /tmp/scf-gh-1 /tmp/scf-gh-1");
    expect(t).toContain("--bind-try /home/ubuntu/.scf/learnings/app.md /home/ubuntu/.scf/learnings/app.md");
    for (const p of ["/srv/scf/tools", "/srv/scf/dist", "/srv/scf/package.json", "/srv/scf/node_modules/yaml", "/home/ubuntu/.scf/hooks"]) expect(t).toContain(`--ro-bind-try ${p} ${p}`);
  });

  it("opens the folder of a program under the home, but never the home itself", () => {
    expect(t).toContain("--ro-bind-try /home/ubuntu/.nvm/bin /home/ubuntu/.nvm/bin");
    // a program that lies directly in the home would open the whole home (and the agents' logins): its folder is not mounted
    expect(t.filter((x) => /^--\S+ \/home\/ubuntu \/home\/ubuntu$/.test(x))).toEqual([]);
  });

  it("mounts what the server alone writes read-only, after the run folder, and only what exists", () => {
    for (const f of ["run.json", "live.log", "logs"]) {
      const m = `--ro-bind ${R}/${f} ${R}/${f}`;
      expect(t, f).toContain(m);
      expect(t.indexOf(m)).toBeGreaterThan(t.indexOf(`--bind ${R} ${R}`));
    }
    expect(t.filter((x) => x.includes("skill-lock") || x.includes("evidence"))).toEqual([]);
  });

  it("mounts the provenance folder of the run read-only when it exists, and not otherwise (#1723)", () => {
    const m = `--ro-bind ${R}/provenance ${R}/provenance`;
    expect(t).not.toContain(m);
    const withDir = fsOf(["/usr", "/etc", `${R}/provenance`], ["/home/ubuntu/.scf/delivery-keys"], { "/bin": "usr/bin" });
    const u = triples(bwrapArgs(base, same, withDir));
    expect(u).toContain(m);
    expect(u.indexOf(m)).toBeGreaterThan(u.indexOf(`--bind ${R} ${R}`));
  });

  it("hides the delivery keys again after every mount, also when user_read opens the data folder; without it they are not mounted at all", () => {
    const k = "--tmpfs /home/ubuntu/.scf/delivery-keys";
    expect(t).not.toContain(k);
    const u = triples(bwrapArgs({ ...base, userRead: ["/home/ubuntu/.scf"] }, same, sys));
    expect(u).toContain(k);
    expect(u.indexOf(k)).toBe(u.length - 1);
  });

  it("hides an evaluation limit's folders and files inside what is mounted", () => {
    const d = bwrapArgs({ ...base, userRead: ["/srv/shared"], denyRead: ["/srv/shared/private", "/srv/shared/key.txt"], outbound: [] }, same, fsOf(["/usr", "/etc", "/srv/shared/private", "/srv/shared/key.txt"], ["/srv/shared/private"]));
    const u = triples(d);
    expect(u).toContain("--tmpfs /srv/shared/private");
    expect(u).toContain("--ro-bind /dev/null /srv/shared/key.txt");
    expect(d).toContain("--unshare-net");
  });

  it("a read-only workspace keeps the run folder read-only except home, tmp and the request folders", () => {
    const u = triples(bwrapArgs({ ...base, workspaceReadOnly: true, requestsDir: `${R}/requests`, pushLogDir: `${R}/push` }, same, sys));
    expect(u).toContain(`--ro-bind-try ${R} ${R}`);
    expect(u).not.toContain(`--bind ${R} ${R}`);
    for (const w of [`${R}/home`, `${R}/tmp`, `${R}/requests`, `${R}/push`]) expect(u).toContain(`--bind-try ${w} ${w}`);
  });

  it("hides the connectors folder with a tmpfs after the run folder's mount, and keeps only the step's own folder (#1741)", () => {
    const all = `${R}/connectors`;
    const own = `${all}/abc`;
    const fs = fsOf(["/usr", "/etc", `${R}/run.json`, `${R}/live.log`, `${R}/logs`], ["/home/ubuntu/.scf/delivery-keys", all, own], { "/bin": "usr/bin", "/lib": "usr/lib", "/lib64": "usr/lib64" });
    for (const workspaceReadOnly of [false, true]) {
      const u = triples(bwrapArgs({ ...base, workspaceReadOnly, connectorFolder: { all, own } }, same, fs));
      expect(u).toContain(`--tmpfs ${all}`);
      expect(u.indexOf(`--ro-bind ${own} ${own}`)).toBeGreaterThan(u.indexOf(`--tmpfs ${all}`));
      expect(u.findIndex((m) => m.endsWith(` ${R} ${R}`))).toBeLessThan(u.indexOf(`--tmpfs ${all}`));
      const none = triples(bwrapArgs({ ...base, workspaceReadOnly, connectorFolder: { all } }, same, fs));
      expect(none).toContain(`--tmpfs ${all}`);
      expect(none.some((m) => m.startsWith("--ro-bind ") && m.includes(own))).toBe(false);
    }
    expect(triples(bwrapArgs(base, same, fs))).not.toContain(`--tmpfs ${all}`);
  });

  it("hides the request folders with a tmpfs and binds only the step's own writable, also for a read-only workspace (#1876)", () => {
    const all = `${R}/platform-requests`;
    const own = `${all}/0123456789abcdef`;
    const fs = fsOf(["/usr", "/etc", `${R}/run.json`, `${R}/live.log`, `${R}/logs`], ["/home/ubuntu/.scf/delivery-keys", all, own], { "/bin": "usr/bin", "/lib": "usr/lib", "/lib64": "usr/lib64" });
    for (const workspaceReadOnly of [false, true]) {
      const u = triples(bwrapArgs({ ...base, workspaceReadOnly, platformRequests: { all, own } }, same, fs));
      expect(u).toContain(`--tmpfs ${all}`);
      expect(u.indexOf(`--bind ${own} ${own}`)).toBeGreaterThan(u.indexOf(`--tmpfs ${all}`));
      expect(u.findIndex((m) => m.endsWith(` ${R} ${R}`))).toBeLessThan(u.indexOf(`--tmpfs ${all}`));
      const none = triples(bwrapArgs({ ...base, workspaceReadOnly, platformRequests: { all } }, same, fs));
      expect(none).toContain(`--tmpfs ${all}`);
      expect(none.some((m) => m.includes(own))).toBe(false);
    }
    expect(triples(bwrapArgs(base, same, fs))).not.toContain(`--tmpfs ${all}`);
  });

  it("hides the security request folders the same way: a tmpfs, and only the step's own bound (#1987)", () => {
    const all = `${R}/security-requests`;
    const own = `${all}/0123456789abcdef`;
    const fs = fsOf(["/usr", "/etc", `${R}/run.json`, `${R}/live.log`, `${R}/logs`], ["/home/ubuntu/.scf/delivery-keys", all, own], { "/bin": "usr/bin", "/lib": "usr/lib", "/lib64": "usr/lib64" });
    const u = triples(bwrapArgs({ ...base, securityRequests: { all, own } }, same, fs));
    expect(u).toContain(`--tmpfs ${all}`);
    expect(u.indexOf(`--bind ${own} ${own}`)).toBeGreaterThan(u.indexOf(`--tmpfs ${all}`));
    const none = triples(bwrapArgs({ ...base, securityRequests: { all } }, same, fs));
    expect(none).toContain(`--tmpfs ${all}`);
    expect(none.some((m) => m.includes(own))).toBe(false);
    expect(triples(bwrapArgs(base, same, fs))).not.toContain(`--tmpfs ${all}`);
  });

  it("makes the connectors folder before the profile, so the tmpfs has a mount point on a read-only run folder (#1741)", () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "scf-linux-conn-")));
    try {
      const runDir = join(tmp, "data", "runs", "r1");
      mkdirSync(runDir, { recursive: true });
      const all = join(runDir, "connectors");
      const paths = stepSandboxPaths({ runDir, learnings: join(tmp, "data", "learnings", "app.md"), lockDir: join(tmp, "data", "locks"), workspaceReadOnly: true, connectorFolder: { all } });
      expect(existsSync(all)).toBe(false);
      const text = linuxProfile(paths, same, undefined, "/usr/bin/bwrap");
      expect(existsSync(all)).toBe(true);
      expect(text.startsWith(LINUX_PROFILE_PREFIX)).toBe(true);
      expect(text).toContain(`--tmpfs","${all}"`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses a network rule without the bridge of openStepSandbox, and port rules outside a team's run", () => {
    expect(() => bwrapArgs({ ...base, network: { proxyPort: 3128, localPorts: [] } }, same, sys)).toThrow(LINUX_NETWORK_RULES);
    expect(() => bwrapArgs({ ...base, outbound: ["*:443"] }, same, sys)).toThrow(LINUX_NETWORK_RULES);
  });

  it("is a profile text that spawnTarget turns into a bwrap command, and never for a macOS profile", () => {
    const text = linuxProfile(base, same, sys, "/usr/bin/bwrap");
    expect(text.startsWith(LINUX_PROFILE_PREFIX)).toBe(true);
    const target = spawnTarget("/bin/sh", ["-c", "echo $X"], text);
    expect(target.cmd).toBe("/usr/bin/bwrap");
    expect(target.args.slice(-4)).toEqual(["--", "/bin/sh", "-c", "echo $X"]);
    expect(linuxSpawnWords("(version 1)(allow default)", "x", [])).toBeUndefined();
    expect(spawnTarget("x", [], "(version 1)").cmd).toBe("/usr/bin/sandbox-exec");
    expect(() => linuxProfile(base, same, sys, "")).toThrow(BWRAP_MISSING);
  });
});

describe("linuxSandboxProbe", () => {
  const run = (status: number | null, stderr = "") => (() => ({ status, stderr })) as unknown as typeof spawnSync;
  it("is not available without bwrap, and says how to install it", () => {
    const r = linuxSandboxProbe(() => undefined, run(0));
    expect(r).toEqual({ ok: false, problem: BWRAP_MISSING });
    expect(r.problem).toContain("apt install bubblewrap");
  });
  it("is available when a start works", () => expect(linuxSandboxProbe(() => "/usr/bin/bwrap", run(0))).toEqual({ ok: true, bwrap: "/usr/bin/bwrap" }));
  it("says that user namespaces are off when the start is refused", () => {
    for (const err of ["bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.", "bwrap: setting up uid map: Permission denied"]) {
      const r = linuxSandboxProbe(() => "/usr/bin/bwrap", run(1, err));
      expect(r).toMatchObject({ ok: false, problem: USERNS_OFF });
    }
    expect(USERNS_OFF).toContain("sysctl");
    // Docker needs both options: without the second one bwrap cannot mount /proc
    expect(USERNS_OFF).toContain("seccomp=unconfined --security-opt systempaths=unconfined");
    expect(USERNS_OFF).toContain("bwrap-userns-restrict");
  });
  it("is not available when bwrap fails for another reason, and names it", () => {
    const r = linuxSandboxProbe(() => "/usr/bin/bwrap", run(1, "bwrap: weird"));
    expect(r.ok).toBe(false);
    expect(r.problem).toContain("bwrap: weird");
  });
  it("is not available when bwrap does not answer", () => {
    expect(linuxSandboxProbe(() => "/usr/bin/bwrap", (() => { throw new Error("timeout"); }) as unknown as typeof spawnSync).ok).toBe(false);
  });
});

describe("a team's run and the setup check on Linux", () => {
  it("a refusal on Linux adds what is wrong and how to fix it", () => {
    expect(withSandboxProblem("Refused.", "linux", () => ({ problem: USERNS_OFF }))).toBe(`Refused. ${USERNS_OFF}`);
    expect(withSandboxProblem("Refused.", "linux", () => ({}))).toBe("Refused.");
    expect(withSandboxProblem("Refused.", "darwin", () => ({ problem: USERNS_OFF }))).toBe("Refused.");
  });

  it("a test's own `available` is asked for a team's run, without a trial of this computer", () => {
    const r = runSandbox({ workspace: "team-a" }, { sandbox: { user_runs: "on", user_read: [] } }, () => true);
    expect(r).toBe("on");
  });

  it("the setup check shows bubblewrap as an optional item with the install command", async () => {
    const miss: ProbeResult = { code: null, out: "", missing: true };
    const probe: Probe = async (cmd) => (cmd === "bwrap" ? miss : { code: 0, out: "x", missing: false });
    const r = await setupCheck({ probe, claudeBin: "claude", codexBin: "codex", platform: "linux" });
    const item = r.items.find((i) => i.id === "bubblewrap");
    expect(item).toMatchObject({ needed: false, state: "missing", command: "sudo apt install bubblewrap" });
    expect((await setupCheck({ probe, claudeBin: "claude", codexBin: "codex", platform: "darwin" })).items.some((i) => i.id === "bubblewrap")).toBe(false);
  });
});

const real = process.platform === "linux" && linuxSandboxProbe().ok;
if (!real) console.warn(`os-sandbox-linux escape tests skipped: ${process.platform === "linux" ? linuxSandboxProbe().problem : "they need Linux"}`);

describe.skipIf(!real)("a user's step in bubblewrap (real)", () => {
  let tmp: string;
  let data: string;
  let runDir: string;
  let saved: string | undefined;
  let profile: string;
  let env: NodeJS.ProcessEnv;
  const sh = (cmd: string): { out: string; code: number | null } => {
    const t = spawnTarget("/bin/sh", ["-c", cmd], profile);
    const r = spawnSync(t.cmd, t.args, { cwd: join(runDir, "workspace"), env, encoding: "utf8" });
    return { out: `${r.stdout}${r.stderr}`, code: r.status };
  };

  beforeAll(() => {
    resetSandboxCache();
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "scf-bwrap-")));
    data = join(tmp, "data");
    saved = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = data;
    runDir = join(data, "runs", "r1");
    for (const d of [join(runDir, "workspace"), join(runDir, "logs"), join(data, "runs", "r2"), join(data, "delivery-keys"), join(tmp, "scf-gh-other"), join(data, "locks")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(runDir, "run.json"), '{"runId":"r1"}');
    writeFileSync(join(runDir, "live.log"), "log");
    writeFileSync(join(data, "runs", "r2", "secret.txt"), "OTHER-RUN-SECRET");
    writeFileSync(join(data, "users.json"), "DATA-SECRET");
    writeFileSync(join(data, "delivery-keys", "key"), "KEY-SECRET");
    writeFileSync(join(tmp, "scf-gh-other", "hosts.yml"), "GH-SECRET");
    writeFileSync(join(tmp, "elsewhere.txt"), "ELSEWHERE");
    profile = stepProfile(stepSandboxPaths({ runDir, learnings: join(data, "learnings", "app.md"), lockDir: join(data, "locks"), runsDir: join(data, "runs") }));
    env = { ...process.env, ...sandboxHomeEnv(runDir) };
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = saved;
    resetSandboxCache();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("cannot read another run, users.json, the delivery keys, another step's gh folder or any other file of the machine's user", () => {
    const { out } = sh(`cat ${data}/runs/r2/secret.txt ${data}/users.json ${data}/delivery-keys/key ${tmp}/scf-gh-other/hosts.yml ${tmp}/elsewhere.txt; ls ${data}/runs ${tmp}`);
    for (const s of ["OTHER-RUN-SECRET", "DATA-SECRET", "KEY-SECRET", "GH-SECRET", "ELSEWHERE"]) expect(out).not.toContain(s);
    expect(out).toMatch(/No such file or directory/);
    expect(sh(`ls ${data}/runs`).out.trim()).toBe("r1");
  });

  it("sees no other home and no process of the machine", () => {
    expect(sh("ls /home /root 2>&1; ls /proc | grep -c '^[0-9]*$'").out).not.toMatch(/\n[0-9]{3,}/);
    expect(sh("echo $HOME").out.trim()).toBe(join(runDir, "home"));
  });

  it("cannot write outside its run folder, to run.json, live.log or logs, and cannot remove them", () => {
    const outside = join(tmp, "outside.txt");
    const { out } = sh(`echo x > ${outside}; echo x >> ${runDir}/run.json; echo x > ${runDir}/live.log; echo x > ${runDir}/logs/a; echo x > /usr/zz; rm -f ${runDir}/run.json; rm -rf ${runDir}/logs; echo end`);
    expect(out).toMatch(/(Read-only file system|Device or resource busy)/);
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(join(runDir, "logs"))).toBe(true);
    expect(readFileSync(join(runDir, "run.json"), "utf8")).toBe('{"runId":"r1"}');
    expect(readFileSync(join(runDir, "live.log"), "utf8")).toBe("log");
  });

  it("can write in the workspace, its home and its tmp, and takes the learnings file", () => {
    const { out, code } = sh(`echo a > workspace-file && echo b > $HOME/h && echo c > $TMPDIR/t && echo d >> ${data}/learnings/app.md && cat workspace-file $HOME/h $TMPDIR/t`);
    expect(code).toBe(0);
    expect(out.replace(/\s+/g, "")).toBe("abc");
    expect(readFileSync(join(runDir, "workspace", "workspace-file"), "utf8")).toBe("a\n");
    expect(readFileSync(join(data, "learnings", "app.md"), "utf8")).toBe("d\n");
  });

  it("can run git and node, and reach the network stack", () => {
    const g = sh("git init -q g && cd g && git -c user.name=a -c user.email=a@b.c commit -q --allow-empty -m first && git log --format=%s");
    expect(g.out.trim()).toBe("first");
    expect(sh("node -e 'console.log(6*7)'").out.trim()).toBe("42");
    expect(sh("node -e 'require(\"net\").createServer().listen(0,\"127.0.0.1\",function(){console.log(\"listening\");process.exit(0)})'").out.trim()).toBe("listening");
  });

  it("starts a read-only step whose run folder has no connectors folder yet, and hides a sibling's connector config (#1741)", () => {
    const all = join(runDir, "connectors");
    const ro = stepProfile(stepSandboxPaths({ runDir, learnings: join(data, "learnings", "app.md"), lockDir: join(data, "locks"), runsDir: join(data, "runs"), workspaceReadOnly: true, connectorFolder: { all } }));
    expect(existsSync(all)).toBe(true); // made by the profile
    mkdirSync(join(all, "sibling"), { recursive: true });
    writeFileSync(join(all, "sibling", "a-1-claude.json"), "SIBLING-CONFIG");
    const t = spawnTarget("/bin/sh", ["-c", `echo started; cat ${all}/sibling/a-1-claude.json 2>&1; ls ${all} 2>&1`], ro);
    const r = spawnSync(t.cmd, t.args, { cwd: join(runDir, "workspace"), env, encoding: "utf8" });
    const out = `${r.stdout}${r.stderr}`;
    expect(out).toContain("started");
    expect(out).not.toContain("SIBLING-CONFIG");
  });

  it("cannot use the Docker socket or the system's secrets", () => {
    const { out } = sh("ls /var/run/docker.sock /run/docker.sock /etc/shadow 2>&1; cat /etc/shadow 2>&1; echo end");
    expect(out).not.toContain("root:");
    expect(out).toMatch(/No such file or directory|Permission denied/);
  });
});

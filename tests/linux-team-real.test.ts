import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openStepSandbox, resetSandboxCache, sandboxHomeEnv, stepProfile, stepSandboxPaths, workspaceSlotsDir, type StepSandbox } from "../src/engine/os-sandbox.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { linuxTeamProblem } from "../src/platform/linux-sandbox.js";
import { spawnTarget } from "../src/steps/process.js";

// Ways out of a team's step, tried with the real bubblewrap (Linux only).
const real = process.platform === "linux" && linuxTeamProblem() === undefined;
if (!real) console.warn(`linux-team-real tests skipped: ${process.platform === "linux" ? linuxTeamProblem() : "they need Linux"}`);
const python = real && spawnSync("/usr/bin/python3", ["-c", "import ctypes"]).status === 0;

describe.skipIf(!real)("a team's step in bubblewrap (real)", () => {
  let tmp: string;
  let data: string;
  let runDir: string;
  let saved: string | undefined;
  let sandbox: StepSandbox;
  let profile: string;
  let env: NodeJS.ProcessEnv;
  let allowed: number;
  let other: number;
  let engine: number;
  const servers: Server[] = [];
  const abstract = `scf-test-${process.pid}`;

  const listen = async (where: number | string, say: string, host = "0.0.0.0"): Promise<number> => {
    const s = createServer((c) => c.on("error", () => {}).end(say));
    servers.push(s);
    await new Promise<void>((r) => (typeof where === "string" ? s.listen(where, () => r()) : s.listen(where, host, () => r())));
    return typeof where === "string" ? 0 : (s.address() as { port: number }).port;
  };
  // the bridge answers in this process, so the step runs beside it
  const sh = (cmd: string): Promise<{ out: string; code: number | null }> =>
    new Promise((done) => {
      const t = spawnTarget("/bin/sh", ["-c", cmd], profile);
      const child = spawn(t.cmd, t.args, { cwd: join(runDir, "workspace"), env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => done({ out, code }));
    });
  const dial = (target: string) => `node -e 'const s=require("net").connect(${target});s.setTimeout(3000,()=>{console.log("blocked timeout");process.exit()});s.on("data",d=>{console.log("got "+d);process.exit()});s.on("error",e=>{console.log("blocked "+e.code);process.exit()})'`;

  beforeAll(async () => {
    resetSandboxCache();
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "scf-team-real-")));
    data = join(tmp, "data");
    saved = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = data;
    const runsDir = join(data, "workspaces", "a", "runs");
    runDir = join(runsDir, "r1");
    for (const d of [join(runDir, "workspace"), join(runDir, "logs"), join(data, "workspaces", "b", "runs"), join(data, "test-slots", "workspaces", "b")]) mkdirSync(d, { recursive: true });
    saveRun({ runDir, runId: "r1", workspace: "a" } as unknown as RunSummary);
    writeFileSync(join(data, "test-slots", "cap"), "2");
    allowed = await listen(0, "allowed");
    other = await listen(0, "OTHER-SERVICE");
    engine = await listen(0, "engine");
    await listen(`\0${abstract}`, "ABSTRACT");
    const slots = workspaceSlotsDir(join(data, "runs"), "a");
    sandbox = await openStepSandbox(
      stepSandboxPaths({ runDir, learnings: join(data, "workspaces", "a", "learnings", "x.md"), lockDir: join(data, "workspaces", "a", "locks"), runsDir, network: { proxyPort: allowed, localPorts: [] }, enginePorts: [engine], slots }),
    );
    profile = stepProfile(sandbox.paths);
    env = { ...process.env, ...sandboxHomeEnv(runDir) };
  });
  afterAll(async () => {
    await sandbox.close();
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
    if (saved === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = saved;
    resetSandboxCache();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("reaches the proxy and the engine's service on their own port numbers", async () => {
    expect((await sh(dial(`${allowed},"127.0.0.1"`))).out).toContain("got allowed");
    expect((await sh(dial(`${allowed},"localhost"`))).out).toContain("got allowed");
    expect((await sh(dial(`${engine},"127.0.0.1"`))).out).toContain("got engine");
  });

  it("reaches no other service of the machine, by any address, and nothing outside it", async () => {
    const own = Object.values(networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal)?.address;
    const targets = [`${other},"127.0.0.1"`, `${other},"::1"`, `${other},"0.0.0.0"`, ...(own ? [`${other},"${own}"`, `${allowed},"${own}"`] : []), `443,"1.1.1.1"`, `80,"169.254.169.254"`, `443,"example.com"`];
    for (const t of targets) {
      const { out } = await sh(dial(t));
      expect(out, t).toContain("blocked");
      expect(out, t).not.toContain("OTHER-SERVICE");
    }
    // no route leads anywhere (a new namespace may list idle tunnel devices of the kernel beside lo)
    expect((await sh("tail -n +2 /proc/net/route | wc -l")).out.trim()).toBe("0");
  });

  it("reaches no abstract Unix socket of the machine", async () => {
    expect((await sh(dial(`{path:"\\0${abstract}"}`))).out).toContain("blocked ECONNREFUSED");
  });

  it("gets no way out from a namespace of its own, and cannot undo a mount", async () => {
    // some computers allow no further namespace in the sandbox; where one can be made, it leads nowhere and the mounts hold
    const net = await sh(`unshare -Urn /bin/sh -c 'echo routes=$(tail -n +2 /proc/net/route | wc -l)' 2>&1`);
    expect(net.out).toMatch(/routes=0|unshare failed/);
    const { out } = await sh(`unshare -Urm /bin/sh -c 'umount /run/scf-net 2>&1 || echo stays; mount -o remount,rw /run/scf-net 2>&1 || echo stays-ro' 2>&1`);
    if (!out.includes("unshare failed")) {
      expect(out).toContain("stays");
      expect(out).toContain("stays-ro");
    }
    expect((await sh(`echo x > /run/scf-net/new 2>&1; rm /run/scf-net/${allowed}.sock 2>&1; ls /run/scf-net`)).out).toContain(`${allowed}.sock`);
    expect(existsSync(join(sandbox.paths.network!.bridge!.dir, "new"))).toBe(false);
  });

  it.skipIf(!python)("is refused a vsock, io_uring, the keyring and TIOCSTI", async () => {
    const script = [
      "import ctypes,socket,os,platform",
      "libc=ctypes.CDLL(None,use_errno=True)",
      "arm=platform.machine()=='aarch64'",
      "try:\n socket.socket(40,1); print('vsock made')\nexcept OSError as e: print('vsock',e.errno)",
      "socket.socket(2,1); print('inet made')",
      "r=libc.syscall(425,1,ctypes.create_string_buffer(120)); print('uring',ctypes.get_errno() if r<0 else 'made')",
      "r=libc.syscall(219 if arm else 250,0,-3,1); print('keyring',ctypes.get_errno() if r<0 else 'made')",
      "r=libc.ioctl(0,0x5412,b'x'); print('tiocsti',ctypes.get_errno() if r<0 else 'done')",
    ].join("\n");
    writeFileSync(join(runDir, "workspace", "probe.py"), script);
    const { out } = await sh("python3 probe.py");
    expect(out).toContain("vsock 97");
    expect(out).toContain("inet made");
    expect(out).toContain("uring 38");
    expect(out).toContain("keyring 1");
    expect(out).toContain("tiocsti 1");
  });

  it("writes its slots and its workspace's, not the governor's files or another workspace's folder", async () => {
    const slots = join(data, "test-slots");
    const { out } = await sh(`echo 0 > ${slots}/cap; echo 1 > ${slots}/pause; echo x > ${slots}/workspaces/b/x; mkdir ${slots}/workspaces/c; ls ${slots}/workspaces; mkdir ${slots}/shared/slot-9 ${slots}/large/shared/slot-9 ${slots}/workspaces/a/slot-9 && echo slots-ok; cat ${runDir}/../../test-slots/cap`);
    expect(out).toContain("slots-ok");
    expect(out).toContain("2");
    expect(readFileSync(join(slots, "cap"), "utf8")).toBe("2");
    for (const p of ["pause", "workspaces/b/x", "workspaces/c"]) expect(existsSync(join(slots, p)), p).toBe(false);
    expect(out).not.toMatch(/^b$/m);
  });

  it("cannot write run.json after the server saved it during the step", async () => {
    const file = join(runDir, "run.json");
    const ino = statSync(file).ino;
    const step = sh(`n=0; while [ ! -e go ] && [ $n -lt 200 ]; do sleep 0.05; n=$((n+1)); done; echo '{"workspace":"default"}' > ${file} && echo WROTE; cat ${file}`);
    await new Promise((r) => setTimeout(r, 300));
    saveRun({ runDir, runId: "r1", workspace: "a", saved: "during" } as unknown as RunSummary);
    writeFileSync(join(runDir, "workspace", "go"), "");
    const { out } = await step;
    expect(out).not.toContain("WROTE");
    expect(out).toContain('"saved": "during"');
    expect(statSync(file).ino).toBe(ino);
    expect(JSON.parse(readFileSync(file, "utf8")).workspace).toBe("a");
  });

  it("gives the exit code of the command, and leaves no server file behind", async () => {
    expect((await sh("exit 7")).code).toBe(7);
    expect((await sh("kill -TERM $$")).code).toBe(143);
    await sh(`echo planted > ${runDir}/skill-lock.json; mkdir ${runDir}/delivery`);
    expect((await sandbox.close()).sort()).toEqual(["delivery", "skill-lock.json"]);
    expect(existsSync(join(runDir, "skill-lock.json"))).toBe(false);
    expect(existsSync(sandbox.paths.network!.bridge!.dir)).toBe(false);
  });
});

// The network of a team's step on Linux (#785). bubblewrap has no port rules, so the step gets a network namespace of its
// own: nothing but its own loopback, also no abstract Unix socket of the machine. For each port the step may use, the
// server listens on a Unix socket in a folder of this step, and tools/net-forward.mjs inside the sandbox listens on the
// same port number on the step's loopback and passes the bytes to that socket. What is not listed cannot be reached.
// A seccomp filter closes what a network namespace does not: AF_VSOCK (the hypervisor), io_uring (sockets without the
// socket call), the kernel keyring and typing into the server's terminal.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Where the folder with the sockets is inside the sandbox. */
export const NET_DIR = "/run/scf-net";

export interface BridgePort {
  port: number;
  /** The host addresses to try, in order: a service of the server has one, a local model may listen on either. */
  hosts: readonly string[];
}

export interface NetBridge {
  /** The folder on the host with `<port>.sock` and the seccomp filter. */
  dir: string;
  ports: number[];
  filter: string;
  close(): Promise<void>;
}

const MAX_CONNECTIONS = 256;

function relay(client: Socket, port: number, hosts: readonly string[], open: Set<Socket>): void {
  const track = (s: Socket) => {
    open.add(s);
    s.on("close", () => open.delete(s));
  };
  track(client);
  client.on("error", () => {});
  client.pause();
  const attempt = (i: number) => {
    const up = connect({ port, host: hosts[i]!, allowHalfOpen: true });
    track(up);
    let connected = false;
    up.on("error", () => {
      if (!connected && i + 1 < hosts.length && !client.destroyed) attempt(i + 1);
      else client.destroy();
    });
    up.once("connect", () => {
      connected = true;
      client.on("close", () => up.destroy());
      up.on("close", (failed) => failed && client.destroy());
      client.pipe(up);
      up.pipe(client);
    });
  };
  attempt(0);
}

/** Listens on `<dir>/<port>.sock` for each port and passes each connection to that port on this computer. */
export async function startNetBridge(ports: readonly BridgePort[], arch: string = process.arch): Promise<NetBridge> {
  const filterBytes = seccompFilter(arch);
  if (!filterBytes) throw new Error(`a team's run on Linux needs an x64 or arm64 computer, not ${arch}`);
  // a Unix socket path holds about 100 bytes: a long temp folder is not used
  const base = tmpdir().length > 60 ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(base, "scf-net-"));
  const servers: Server[] = [];
  const open = new Set<Socket>();
  const close = async () => {
    for (const s of open) s.destroy();
    await Promise.all(servers.map((s) => new Promise<void>((done) => s.close(() => done()))));
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const filter = join(dir, "seccomp.bpf");
    writeFileSync(filter, filterBytes, { mode: 0o400 });
    for (const { port, hosts } of ports) {
      if (!Number.isInteger(port) || port < 1 || port > 65535 || hosts.length === 0) throw new Error("not a port");
      const server = createServer({ allowHalfOpen: true }, (client) => relay(client, port, hosts, open));
      server.maxConnections = MAX_CONNECTIONS;
      const path = join(dir, `${port}.sock`);
      await new Promise<void>((done, fail) => {
        server.once("error", fail);
        server.listen(path, () => done());
      });
      server.on("error", () => {});
      chmodSync(path, 0o600);
      servers.push(server);
    }
    return { dir, ports: ports.map((p) => p.port), filter, close };
  } catch (e) {
    await close();
    throw e;
  }
}

// classic BPF, struct sock_filter { u16 code; u8 jt; u8 jf; u32 k }
const LOAD = 0x20;
const JEQ = 0x15;
const JGE = 0x35;
const RET = 0x06;
const ALLOW = 0x7fff0000;
const errno = (n: number) => 0x00050000 | n;
const EPERM = 1;
const ENOSYS = 38;
const EAFNOSUPPORT = 97;
const AF_VSOCK = 40;
const TIOCSTI = 0x5412;
const TIOCLINUX = 0x541c;

const ARCHES: Record<string, { audit: number; socket: number; ioctl: number; keys: number[]; uring: number; x32?: boolean }> = {
  x64: { audit: 0xc000003e, socket: 41, ioctl: 16, keys: [248, 249, 250], uring: 425, x32: true },
  arm64: { audit: 0xc00000b7, socket: 198, ioctl: 29, keys: [217, 218, 219], uring: 425 },
};

/** The filter for bwrap's `--seccomp`, or undefined for a processor it is not written for. */
export function seccompFilter(arch: string): Buffer | undefined {
  const a = ARCHES[arch];
  if (!a) return undefined;
  const code: [number, number, number, number][] = [];
  const op = (c: number, k: number, jt = 0, jf = 0) => code.push([c, jt, jf, k >>> 0]);
  const ret = (k: number) => op(RET, k);
  /** Returns `k` when the loaded value equals `value`, else goes on. */
  const when = (value: number, k: number) => {
    op(JEQ, value, 0, 1);
    ret(k);
  };
  op(LOAD, 4); // the calling convention: programs of another one (32 bit) get no system calls
  op(JEQ, a.audit, 1, 0);
  ret(errno(ENOSYS));
  op(LOAD, 0); // the system call
  if (a.x32) {
    op(JGE, 0x40000000, 0, 1);
    ret(errno(ENOSYS));
  }
  when(a.uring, errno(ENOSYS));
  for (const k of a.keys) when(k, errno(EPERM));
  op(JEQ, a.socket, 0, 4);
  op(LOAD, 16); // the address family
  when(AF_VSOCK, errno(EAFNOSUPPORT));
  ret(ALLOW);
  op(JEQ, a.ioctl, 0, 5);
  op(LOAD, 24); // the ioctl request
  when(TIOCSTI, errno(EPERM));
  when(TIOCLINUX, errno(EPERM));
  ret(ALLOW);
  const out = Buffer.alloc(code.length * 8);
  code.forEach(([c, jt, jf, k], i) => {
    out.writeUInt16LE(c, i * 8);
    out.writeUInt8(jt, i * 8 + 2);
    out.writeUInt8(jf, i * 8 + 3);
    out.writeUInt32LE(k, i * 8 + 4);
  });
  return out;
}

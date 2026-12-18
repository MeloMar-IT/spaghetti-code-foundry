import { fileURLToPath } from "node:url";
import { installContainersDaemon, uninstallContainersDaemon } from "./daemon.js";
import type { ServiceHost } from "../service.js";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../config.js";
import { ensureInstall } from "../data/install.js";
import { factoryHome } from "../home.js";
import { inContainer } from "../platform/setup.js";
import { type KeptDockerExec, keptDockerExec } from "./kept-exec.js";
import { containersDir, containersSocket, containersTokenFile, parseTcpAddress, TOKEN_RE } from "./requests.js";
import { type DockerExec, dockerExec, startContainerService } from "./service.js";

export interface CommandDeps {
  /** How launchd and systemd are reached; tests pass a fake. */
  host?: ServiceHost;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  uid?: number;
  gid?: number;
  home?: string;
  docker?: DockerExec;
  /** The runner of the `docker exec` of a step; default: a keeper process that outlives this service (#1467). */
  keptExec?: KeptDockerExec;
}

/** `scf containers`: runs the service in the foreground until SIGINT or SIGTERM. */
export async function containersCommand(args: string[], io: { out(s: string): void }, deps?: CommandDeps): Promise<number> {
  const d = deps ?? {};
  const usage = "Usage: scf containers [install] [--tcp host:port] | scf containers uninstall";
  if (args.length === 1 && args[0] === "uninstall") {
    io.out(uninstallContainersDaemon(d.host));
    return 0;
  }
  const install_ = args[0] === "install";
  if (install_) args = args.slice(1);
  let tcpText: string | undefined;
  if (args.length === 2 && args[0] === "--tcp") tcpText = args[1];
  else if (args.length > 0) {
    io.out(usage);
    return 2;
  }
  const tcpAddr = tcpText === undefined ? undefined : parseTcpAddress(tcpText);
  if (tcpText !== undefined && !tcpAddr) {
    io.out(`${usage}\nThe address must be an IPv4 address or a name and a port (not 0.0.0.0).`);
    return 2;
  }
  if (inContainer(d.env ?? process.env)) {
    io.out("The container service needs a server that runs on the host. It is not available when the Foundry runs in its own container (Compose). Run it on the host with `scf containers --tcp host:port` and set SCF_CONTAINERS_URL for the Foundry in the container.");
    return 1;
  }
  if ((d.platform ?? process.platform) === "win32") {
    io.out("The container service is not available on Windows.");
    return 1;
  }
  const uid = d.uid ?? process.getuid?.();
  if (uid === undefined || uid === 0) {
    io.out("The container service must not run as root.");
    return 1;
  }
  const home = d.home ?? factoryHome();
  if (install_) {
    io.out(installContainersDaemon({ cliPath: fileURLToPath(new URL("../cli.js", import.meta.url)), home, ...(tcpText ? { tcp: tcpText } : {}) }, d.host));
    return 0;
  }
  const install = ensureInstall(home);
  if (!install) {
    io.out("The install record of this data folder cannot be read or written, so the container service does not start.");
    return 1;
  }
  // a server in a container connects over TCP with a token; the token is a file in the service's folder, made once
  let tcp: { host: string; port: number; token: string } | undefined;
  if (tcpAddr) {
    const file = containersTokenFile(home);
    mkdirSync(containersDir(home), { recursive: true, mode: 0o700 });
    if (!existsSync(file)) {
      const fd = openSync(file, "wx", 0o600);
      writeSync(fd, `${randomBytes(32).toString("hex")}\n`);
      closeSync(fd);
    }
    chmodSync(file, 0o600);
    const token = readFileSync(file, "utf8").trim();
    if (!TOKEN_RE.test(token)) {
      io.out(`The token file ${file} is not valid. Remove it and start again.`);
      return 1;
    }
    tcp = { ...tcpAddr, token };
  }
  const log = (line: string): void => io.out(`${new Date().toISOString()} ${line}`);
  try {
    const service = await startContainerService({
      socketPath: containersSocket(home),
      dataDir: home,
      runsDir: join(home, "runs"),
      installId: install.id,
      config: () => loadConfig().containers,
      docker: d.docker ?? dockerExec("docker"),
      // a custom `docker` (tests) runs in this process; the real one in a keeper that survives a restart of this service
      ...(d.docker && !d.keptExec ? {} : { keptExec: d.keptExec ?? keptDockerExec("docker") }),
      ...(tcp ? { tcp } : {}),
      log,
      uid,
      gid: d.gid ?? process.getgid?.() ?? uid,
    });
    io.out(`The container service is listening on ${containersSocket(home)}`);
    if (tcp) io.out(`It also listens on ${tcp.host}:${tcp.port} for a Foundry in a container. The token is in ${containersTokenFile(home)}; give that file to the container as the secret scf-containers-token.`);
    await new Promise<void>((resolve) => {
      const done = (): void => resolve();
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
    await service.close();
    io.out(`The container service stopped. Containers keep running (folder ${dirname(containersSocket(home))}).`);
    return 0;
  } catch (e) {
    io.out(`The container service did not start: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

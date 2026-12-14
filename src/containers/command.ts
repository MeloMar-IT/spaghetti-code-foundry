import { dirname, join } from "node:path";
import { loadConfig } from "../config.js";
import { ensureInstall } from "../data/install.js";
import { factoryHome } from "../home.js";
import { inContainer } from "../platform/setup.js";
import { type KeptDockerExec, keptDockerExec } from "./kept-exec.js";
import { containersSocket } from "./requests.js";
import { type DockerExec, dockerExec, startContainerService } from "./service.js";

export interface CommandDeps {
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
  if (args.length > 0) {
    io.out("Usage: scf containers");
    return 2;
  }
  if (inContainer(d.env ?? process.env)) {
    io.out("The container service needs a server that runs on the host. It is not available when the Foundry runs in its own container (Compose).");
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
  const install = ensureInstall(home);
  if (!install) {
    io.out("The install record of this data folder cannot be read or written, so the container service does not start.");
    return 1;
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
      log,
      uid,
      gid: d.gid ?? process.getgid?.() ?? uid,
    });
    io.out(`The container service is listening on ${containersSocket(home)}`);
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

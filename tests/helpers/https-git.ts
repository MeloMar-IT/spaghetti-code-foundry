import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// A local HTTPS git server for tests (smart HTTP through `git http-backend`). It listens on 127.0.0.1 only.

export interface HttpsGit {
  port: number;
  root: string;
  /** The number of `git http-backend` processes still running. */
  liveChildren(): number;
  close(): Promise<void>;
}

const TIMEOUT_MS = 10_000;
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

/** True when this git has `git-http-backend` (found through `git --exec-path`). Bounded by a timeout. */
export function hasHttpBackend(): boolean {
  try {
    const exec = execFileSync("git", ["--exec-path"], { timeout: TIMEOUT_MS, killSignal: "SIGKILL", env: { PATH: process.env.PATH ?? "", ...GIT_ENV }, encoding: "utf8" }).trim();
    return existsSync(join(exec, "git-http-backend"));
  } catch {
    return false;
  }
}

/** A bare repository at `<root>/<path>` with one commit and `http.receivepack=true`. Removes what it made if setup fails. */
export function makeBareRepo(root: string, path: string): void {
  const bare = join(root, path);
  const work = mkdtempSync(join(tmpdir(), "https-git-work-"));
  const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, timeout: TIMEOUT_MS, killSignal: "SIGKILL", stdio: "pipe", env: { PATH: process.env.PATH ?? "", HOME: work, ...GIT_ENV } });
  try {
    mkdirSync(dirname(bare), { recursive: true });
    mkdirSync(bare);
    git(bare, ["init", "--bare", "-b", "main"]);
    git(bare, ["config", "http.receivepack", "true"]);
    git(work, ["init", "-b", "main"]);
    writeFileSync(join(work, "README.md"), "test\n");
    git(work, ["add", "README.md"]);
    git(work, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "first"]);
    git(work, ["push", `file://${bare}`, "main"]);
  } catch (e) {
    rmSync(bare, { recursive: true, force: true });
    throw e;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** A local HTTPS git server serving the bare repositories under `root`. */
export function startHttpsGit(o: { key: string; cert: string; root: string }): Promise<HttpsGit> {
  const children = new Set<ChildProcess>();
  const server: Server = createServer({ key: o.key, cert: o.cert }, (req, res) => {
    const url = new URL(req.url ?? "/", "https://localhost");
    const header = (n: string) => {
      const v = req.headers[n];
      return typeof v === "string" ? v : "";
    };
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: o.root,
      ...GIT_ENV,
      GIT_PROJECT_ROOT: o.root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: decodeURIComponent(url.pathname),
      QUERY_STRING: url.search.replace(/^\?/, ""),
      REQUEST_METHOD: req.method ?? "GET",
      CONTENT_TYPE: header("content-type"),
      REMOTE_ADDR: "127.0.0.1",
    };
    if (header("content-encoding")) env.HTTP_CONTENT_ENCODING = header("content-encoding");
    if (header("git-protocol")) env.HTTP_GIT_PROTOCOL = header("git-protocol");
    const child = spawn("git", ["http-backend"], { env, timeout: TIMEOUT_MS, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "ignore"] });
    children.add(child);
    let answered = false;
    const fail = () => {
      if (!answered) {
        answered = true;
        res.statusCode = 500;
        res.end();
      }
      child.kill("SIGKILL");
    };
    const out: Buffer[] = [];
    child.on("error", fail);
    child.stdin.on("error", () => undefined); // the child may end before it has read the whole request
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.on("close", (code) => {
      children.delete(child);
      if (answered) return;
      const all = Buffer.concat(out);
      let at = all.indexOf("\r\n\r\n");
      let gap = 4;
      if (at < 0) {
        at = all.indexOf("\n\n");
        gap = 2;
      }
      if (code !== 0 || at < 0) return fail();
      answered = true;
      let status = 200;
      for (const line of all.subarray(0, at).toString("utf8").split(/\r?\n/)) {
        const i = line.indexOf(":");
        if (i < 0) continue;
        const name = line.slice(0, i).trim();
        const value = line.slice(i + 1).trim();
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10) || 200;
        else res.setHeader(name, value);
      }
      res.statusCode = status;
      res.end(all.subarray(at + gap));
    });
    req.on("aborted", fail);
    req.on("error", fail);
    req.pipe(child.stdin);
  });
  server.on("clientError", (_e, socket) => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") return reject(new Error("the HTTPS git server has no port"));
      resolve({
        port: addr.port,
        root: o.root,
        liveChildren: () => children.size,
        close: async () => {
          const ending = [...children].map((c) => new Promise<void>((done) => (c.exitCode !== null || c.signalCode !== null ? done() : c.once("exit", () => done()))));
          for (const c of children) c.kill("SIGKILL");
          await Promise.all(ending);
          server.closeAllConnections();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

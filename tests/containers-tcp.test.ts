// The container service over TCP, for a Foundry that runs in a container: a token on the first line, and the setting that names the address.
import { createServer } from "node:net";
import { connect } from "node:net";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { containerRequest } from "../src/containers/client.js";
import { containerTarget, containersSocket, parseTcpAddress } from "../src/containers/requests.js";
import { type DockerExec, startContainerService } from "../src/containers/service.js";
import { harness } from "./containers-helpers.js";

const root = realpathSync(mkdtempSync("/tmp/scft-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});
const TOKEN = "ab".repeat(32);
/** A docker that knows no container: every status says absent. */
const noDocker: DockerExec = async () => ({ code: 0, stdout: "", stderr: "", timedOut: false });
const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

describe("parseTcpAddress", () => {
  it("takes a name or an IPv4 address and a port, and refuses the address that listens everywhere", () => {
    expect(parseTcpAddress("127.0.0.1:4780")).toEqual({ host: "127.0.0.1", port: 4780 });
    expect(parseTcpAddress("host.docker.internal:4780")).toEqual({ host: "host.docker.internal", port: 4780 });
    for (const bad of ["0.0.0.0:4780", "127.0.0.1", "127.0.0.1:0", "127.0.0.1:70000", ":4780", "a b:1", "127.0.0.1:4780/x", "[::1]:4780"]) expect(parseTcpAddress(bad), bad).toBeUndefined();
  });
});

describe("containerTarget", () => {
  const home = "/data";
  it("is the socket of the data folder without SCF_CONTAINERS_URL", () => {
    expect(containerTarget(home, {})).toBe(containersSocket(home));
  });
  it("is the address and the token of the file with it", () => {
    const t = containerTarget(home, { SCF_CONTAINERS_URL: "tcp://host.docker.internal:4780", SCF_CONTAINERS_TOKEN_FILE: "/t" }, () => `${TOKEN}\n`);
    expect(t).toEqual({ host: "host.docker.internal", port: 4780, token: TOKEN });
  });
  it("reads /run/secrets/scf-containers-token when no file is named", () => {
    let read = "";
    containerTarget(home, { SCF_CONTAINERS_URL: "tcp://h:1" }, (f) => ((read = f), TOKEN));
    expect(read).toBe("/run/secrets/scf-containers-token");
  });
  it("throws a plain sentence for an address, a missing file or a token that is not valid, without the token", () => {
    expect(() => containerTarget(home, { SCF_CONTAINERS_URL: "http://h:1" })).toThrow(/tcp:\/\/host:port/);
    expect(() => containerTarget(home, { SCF_CONTAINERS_URL: "tcp://h:1" }, () => { throw new Error("ENOENT"); })).toThrow(/cannot be read/);
    const bad = "not-a-token-SECRET";
    let msg = "";
    try {
      containerTarget(home, { SCF_CONTAINERS_URL: "tcp://h:1" }, () => bad);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/not valid/);
    expect(msg).not.toContain(bad);
  });
});

describe("the service on TCP", () => {
  const start = async () => {
    const port = await freePort();
    const h = harness(root, { docker: noDocker });
    const svc = await startContainerService({ ...h.o, tcp: { host: "127.0.0.1", port, token: TOKEN } });
    closers.push(() => svc.close());
    return { h, port };
  };

  it("answers a request with the token, and the socket still answers without one", async () => {
    const { h, port } = await start();
    expect(await containerRequest({ host: "127.0.0.1", port, token: TOKEN }, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "absent" });
    expect(await containerRequest(h.o.socketPath, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "absent" });
  });

  it("closes a connection with another token, with none, or with a first line that is not the token, and gives no answer", async () => {
    const { port } = await start();
    await expect(containerRequest({ host: "127.0.0.1", port, token: "cd".repeat(32) }, { op: "status", runId: "r1" }, { timeoutMs: 2000 })).rejects.toThrow(/closed|Cannot reach/);
    for (const first of [`{"op":"status","runId":"r1"}\n`, "AUTH\n", `AUTH ${TOKEN}x\n`, `auth ${TOKEN}\n`, "x".repeat(500)]) {
      const got = await new Promise<string>((resolve) => {
        const s = connect({ host: "127.0.0.1", port });
        let data = "";
        s.setEncoding("utf8");
        s.on("data", (d: string) => (data += d));
        s.on("close", () => resolve(data));
        s.on("error", () => resolve(data));
        s.on("connect", () => s.write(first));
        setTimeout(() => s.destroy(), 3000).unref();
      });
      expect(got, first).toBe("");
    }
  });

  it("does not listen on TCP when no address is given", async () => {
    const h = harness(root, { docker: noDocker });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    const port = await freePort();
    await expect(containerRequest({ host: "127.0.0.1", port, token: TOKEN }, { op: "status", runId: "r1" }, { timeoutMs: 1000 })).rejects.toThrow();
  });
});

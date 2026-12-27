// The server side of the steps in a run container (#1451): the step request, the lifecycle calls and their failure paths. Unit tests: no Docker, no process.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { takeGateFiles } from "../src/containers/accepted-files.js";
import { containerCommand } from "../src/containers/run-git.js";
import { watchRunHeartbeat, watchedRuns } from "../src/containers/heartbeats.js";
import type { ContainerRequest, ContainerResponse } from "../src/containers/requests.js";
import { imageMissingText, releaseVersion, versionMismatchText } from "../src/containers/run-image.js";
import {
  CONTAINER_PATH,
  DEFAULT_CONTAINER_IMAGE,
  MAX_STEP_REQUEST_BYTES,
  RUN_DOCKER_SOCKET,
  containerImageRefusal,
  containerStepRefusal,
  replaceRunContainer,
  RUN_CONTAINER_HINT,
  containerRunRefusal,
  relayTarget,
  startRunContainer,
  stepRequest,
  stopRunContainer,
  writeStepRequest,
  type ContainerClient,
  type StepContainer,
} from "../src/containers/run-steps.js";
import { explainError, matchesRule } from "../src/errors.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "scf-steps-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
const saved: Record<string, string | undefined> = {};
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
const setEnv = (k: string, v: string) => {
  if (!(k in saved)) saved[k] = process.env[k];
  process.env[k] = v;
};

/** A run folder with its workspace, and a step container whose folders are made. */
function makeRun(over: Partial<StepContainer> = {}) {
  const runDir = join(root, `run${n++}`);
  const workspace = join(runDir, "workspace");
  const tools = join(root, "tools");
  const hooks = join(root, "hooks");
  for (const d of [workspace, tools, hooks, join(runDir, "container", "requests"), join(runDir, "container", "results")]) mkdirSync(d, { recursive: true });
  const c: StepContainer = {
    runId: "r1",
    runDir,
    requestsDir: join(runDir, "container", "requests"),
    resultsDir: join(runDir, "container", "results"),
    roots: [
      { host: workspace, target: "/work" },
      { host: tools, target: "/scf/tools" },
      { host: hooks, target: "/scf/hooks" },
    ],
    relayScript: join(tools, "containers", "step-runner.mjs"),
    client: { request: () => Promise.reject(new Error("not used here")) },
    commands: "name",
    ...over,
  };
  return { runDir, workspace, tools, hooks, c };
}
const input = (over: Record<string, unknown> = {}) => ({ cmd: "/bin/sh", args: ["-c", "true"], cwd: "", env: {}, stdin: "", ...over });

describe("stepRequest", () => {
  it("maps the workspace, the tools and the hooks into the container, in the folder, arguments, environment and input", () => {
    const { workspace, tools, hooks, c } = makeRun();
    const r = stepRequest(c, "a".repeat(32), input({ cwd: join(workspace, "sub"), args: ["-c", `ls ${workspace}/x ${workspace}2`], stdin: `work in ${workspace}.`, env: { FACTORY_TOOLS: tools, FACTORY_WORKDIR: workspace, GIT_CONFIG_VALUE_0: hooks, FACTORY_SECRET_SCAN: join(tools, "secret-scan") } }));
    expect(r.cwd).toBe("/work/sub");
    expect(r.args).toEqual(["-c", `ls /work/x ${workspace}2`]); // a folder that only starts like the workspace is left alone
    expect(r.stdin).toBe("work in /work.");
    expect(r.env).toMatchObject({ FACTORY_TOOLS: "/scf/tools", FACTORY_WORKDIR: "/work", GIT_CONFIG_VALUE_0: "/scf/hooks", FACTORY_SECRET_SCAN: "/scf/tools/secret-scan" });
    expect(r).toMatchObject({ v: 3, id: "a".repeat(32), cmd: "/bin/sh" });
  });

  it("refuses a folder outside the workspace", () => {
    const { c } = makeRun();
    expect(() => stepRequest(c, "a".repeat(32), input({ cwd: tmpdir() }))).toThrow(/outside the workspace/);
    expect(() => stepRequest(c, "a".repeat(32), input({ cwd: `${c.roots[0]!.host}/../elsewhere` }))).toThrow(/outside the workspace/);
  });

  it("passes only the step's own variables, the locale and a fixed HOME, PATH and TMPDIR", () => {
    setEnv("SCF_TEST_SERVER_ONLY", "leak");
    setEnv("LANG", "C.UTF-8");
    setEnv("TZ", "UTC");
    const { workspace, c } = makeRun();
    const r = stepRequest(c, "a".repeat(32), input({ cwd: workspace, env: { A: "1", GONE: undefined, HOME: "/Users/someone", PATH: "/Users/someone/bin" } }));
    expect(r.env).toEqual(expect.objectContaining({ A: "1", LANG: "C.UTF-8", TZ: "UTC", HOME: "/home/scf", PATH: CONTAINER_PATH, TMPDIR: "/tmp" }));
    expect(Object.keys(r.env as object)).not.toContain("SCF_TEST_SERVER_ONLY");
    expect(Object.keys(r.env as object)).not.toContain("GONE");
  });

  it("points every package tool at the run's own cache, also over the step's own setting (#1455)", () => {
    const { workspace, c } = makeRun();
    const r = stepRequest(c, "a".repeat(32), input({ cwd: workspace, env: { npm_config_cache: "/elsewhere", MAVEN_OPTS: "-Xmx1g" } }));
    expect(r.env).toMatchObject({
      npm_config_cache: "/scf/cache/run/npm",
      YARN_CACHE_FOLDER: "/scf/cache/run/yarn",
      GRADLE_USER_HOME: "/scf/cache/run/gradle",
      MAVEN_OPTS: "-Xmx1g -Dmaven.repo.local=/scf/cache/run/m2",
      PIP_CACHE_DIR: "/scf/cache/run/pip",
      GOMODCACHE: "/scf/cache/run/go-mod",
      GOCACHE: "/scf/cache/run/go-build",
    });
    const plain = stepRequest(c, "a".repeat(32), input({ cwd: workspace }));
    expect((plain.env as Record<string, string>).MAVEN_OPTS).toBe("-Dmaven.repo.local=/scf/cache/run/m2");
  });

  it("starts a program of the image by its name, but keeps system paths and mapped paths (and keeps all in test mode)", () => {
    const { workspace, tools, c } = makeRun();
    const cmd = (c2: StepContainer, p: string) => stepRequest(c2, "a".repeat(32), input({ cmd: p, cwd: workspace })).cmd;
    expect(cmd(c, "/Users/someone/.nvm/bin/claude")).toBe("claude");
    expect(cmd(c, "/usr/bin/git")).toBe("/usr/bin/git");
    expect(cmd(c, "claude")).toBe("claude");
    expect(cmd(c, join(tools, "x"))).toBe("/scf/tools/x");
    expect(cmd({ ...c, commands: "keep" }, "/Users/someone/.nvm/bin/claude")).toBe("/Users/someone/.nvm/bin/claude");
  });
});

describe("the run's own Docker in a step request (#1240)", () => {
  it("sets FACTORY_RUN_DOCKER=on, the socket and no Ryuk when the container has Docker, over the step's own DOCKER_HOST", () => {
    const { workspace, c } = makeRun({ docker: true });
    const r = stepRequest(c, "a".repeat(32), input({ cwd: workspace, env: { DOCKER_HOST: "unix:///var/run/docker.sock", FACTORY_RUN_DOCKER: "off" } }));
    expect(r.env).toMatchObject({ FACTORY_RUN_DOCKER: "on", DOCKER_HOST: `unix://${RUN_DOCKER_SOCKET}`, TESTCONTAINERS_RYUK_DISABLED: "true" });
    expect(RUN_DOCKER_SOCKET).toBe("/tmp/scf-docker/docker.sock");
  });

  it("sets FACTORY_RUN_DOCKER=off and no DOCKER_HOST without it, also when the step sets one", () => {
    const { workspace, c } = makeRun();
    const r = stepRequest(c, "a".repeat(32), input({ cwd: workspace, env: { DOCKER_HOST: "unix:///var/run/docker.sock", FACTORY_RUN_DOCKER: "on" } }));
    expect(r.env).toMatchObject({ FACTORY_RUN_DOCKER: "off" });
    expect(Object.keys(r.env as object)).not.toContain("DOCKER_HOST");
    expect(Object.keys(r.env as object)).not.toContain("TESTCONTAINERS_RYUK_DISABLED");
  });

  it("sends docker: true with the start request only when asked, and records it on the container", async () => {
    const seen: ContainerRequest[] = [];
    const run = (docker?: boolean) => {
      const runDir = join(root, `run${n++}`);
      mkdirSync(runDir, { recursive: true });
      const client: ContainerClient = {
        request: async (req): Promise<ContainerResponse> => {
          seen.push(req);
          if (req.op === "status") return { ok: true, state: "absent" };
          if (req.op === "start") writeFileSync(join(runDir, "container", "results", "ready"), JSON.stringify({ protocol: 3 }));
          return { ok: true };
        },
      };
      return startRunContainer({ client, summary: { runId: "r1", runDir }, log: () => undefined, readyMs: 2000, pollMs: 5, ...(docker === undefined ? {} : { docker }) });
    };
    expect((await run(true)).docker).toBe(true);
    expect((await run()).docker).toBe(false);
    expect(seen.filter((r) => r.op === "start")).toMatchObject([{ docker: true }, {}]);
    expect(seen.filter((r) => r.op === "start")[1]).not.toHaveProperty("docker");
  });
});

describe("the run's credentials in a step request (#1452)", () => {
  const VALUE = "fake-credential-value-aaaa";
  const refs = new Map([[VALUE, "claude"]]);

  it("turns a value that is a credential into a reference, and leaves other values alone", () => {
    const { workspace, c } = makeRun({ credentialRefs: refs });
    const r = stepRequest(c, "a".repeat(32), input({ cwd: workspace, env: { CLAUDE_CODE_OAUTH_TOKEN: VALUE, OTHER: "plain", NOT_EQUAL: `${VALUE}x` } }));
    expect(r.credentials).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "claude" });
    expect(r.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(r.env).toMatchObject({ OTHER: "plain", NOT_EQUAL: `${VALUE}x` });
    // a request of a run without credentials has no such field
    expect(stepRequest({ ...c, credentialRefs: undefined }, "a".repeat(32), input({ cwd: workspace })).credentials).toBeUndefined();
  });

  it("refuses a provider key that changed during the run, and writes no request file for it", () => {
    // the sign-in of step one was given to the container at the start; the account was rotated before step two
    const ROTATED = "fake-rotated-claude-value-0007";
    const { workspace, c } = makeRun({ credentialRefs: refs });
    expect(stepRequest(c, "a".repeat(32), input({ cwd: workspace, env: { CLAUDE_CODE_OAUTH_TOKEN: VALUE } })).credentials).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "claude" });
    expect(() => stepRequest(c, "a".repeat(32), input({ cwd: workspace, env: { CLAUDE_CODE_OAUTH_TOKEN: ROTATED } }))).toThrow(/not given to the run container/);
    expect(() => writeStepRequest(c, input({ cwd: workspace, env: { ANTHROPIC_API_KEY: ROTATED } }))).toThrow(/ANTHROPIC_API_KEY/);
    expect(readdirSync(c.requestsDir)).toEqual([]);
    // a provider key of a name the config names (keyVars) is covered too; any other variable is not refused
    const other = makeRun({ keyVars: ["PROXY_KEY_VAR"] });
    expect(() => stepRequest(other.c, "a".repeat(32), input({ cwd: other.workspace, env: { PROXY_KEY_VAR: ROTATED } }))).toThrow(/PROXY_KEY_VAR/);
    expect(stepRequest(other.c, "a".repeat(32), input({ cwd: other.workspace, env: { OTHER: ROTATED } })).env).toMatchObject({ OTHER: ROTATED });
  });

  it("never writes the value to the request file", () => {
    const { workspace, c } = makeRun({ credentialRefs: refs });
    const id = writeStepRequest(c, input({ cwd: workspace, env: { CLAUDE_CODE_OAUTH_TOKEN: VALUE } }));
    const text = readFileSync(join(c.requestsDir, `${id}.json`), "utf8");
    expect(text).not.toContain(VALUE);
    expect(JSON.parse(text)).toMatchObject({ v: 3, credentials: { CLAUDE_CODE_OAUTH_TOKEN: "claude" } });
  });
});

describe("the proxy of a run container in a step request (#1468)", () => {
  const proxy = { host: "scf-egress", port: 3128 };
  /** The environment of a step request, for a step with this environment in the workspace. */
  const envOf = (c: StepContainer, workspace: string, env: Record<string, string> = {}) => stepRequest(c, "a".repeat(32), input({ cwd: workspace, env })).env as Record<string, string>;

  it("gives the step the proxy variables, an empty NO_PROXY and no non-essential agent traffic", () => {
    const { c, workspace } = makeRun({ proxy });
    const env = envOf(c, workspace);
    for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "npm_config_proxy", "npm_config_https_proxy"]) expect(env[k]).toBe("http://scf-egress:3128");
    expect(env.NO_PROXY).toBe("");
    expect(env.no_proxy).toBe("");
    expect(env.JAVA_TOOL_OPTIONS).toContain("-Dhttps.proxyHost=scf-egress");
    expect(env.JAVA_TOOL_OPTIONS).toContain("-Dhttps.proxyPort=3128");
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
  });

  it("replaces a proxy variable the step brought, and a NO_PROXY list", () => {
    const { c, workspace } = makeRun({ proxy });
    const env = envOf(c, workspace, { HTTPS_PROXY: "http://127.0.0.1:9", http_proxy: "http://127.0.0.1:9", NO_PROXY: "*", no_proxy: "github.com" });
    expect(env.HTTPS_PROXY).toBe("http://scf-egress:3128");
    expect(env.http_proxy).toBe("http://scf-egress:3128");
    expect(env.NO_PROXY).toBe("");
    expect(env.no_proxy).toBe("");
  });

  it("sets nothing of this without a proxy", () => {
    const { c, workspace } = makeRun();
    const env = envOf(c, workspace, { HTTPS_PROXY: "http://example.invalid:1" });
    expect(env.HTTPS_PROXY).toBe("http://example.invalid:1");
    expect(env).not.toHaveProperty("NO_PROXY");
    expect(env).not.toHaveProperty("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC");
  });
});

describe("writeStepRequest", () => {
  it("writes the request with mode 0600, leaves no temp file, and gives a new random id each time", () => {
    const { workspace, c } = makeRun();
    const a = writeStepRequest(c, input({ cwd: workspace, env: { TOKEN_LIKE: "fake-value" } }));
    const b = writeStepRequest(c, input({ cwd: workspace }));
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    expect(readdirSync(c.requestsDir).sort((x, y) => (x < y ? -1 : 1))).toEqual([`${a}.json`, `${b}.json`].sort((x, y) => (x < y ? -1 : 1)));
    expect(statSync(join(c.requestsDir, `${a}.json`)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(c.requestsDir, `${a}.json`), "utf8"))).toMatchObject({ v: 3, id: a, cwd: "/work" });
  });

  it("refuses a request that is too large, and one whose folder is outside the workspace, and leaves nothing", () => {
    const { workspace, c } = makeRun();
    expect(() => writeStepRequest(c, input({ cwd: workspace, stdin: "x".repeat(MAX_STEP_REQUEST_BYTES) }))).toThrow(/too large/);
    expect(() => writeStepRequest(c, input({ cwd: tmpdir() }))).toThrow(/outside the workspace/);
    expect(readdirSync(c.requestsDir)).toEqual([]);
  });

  it("names the relay: this node, the script, the folders and the id", () => {
    const { c } = makeRun();
    expect(relayTarget(c, "b".repeat(32))).toEqual({ cmd: process.execPath, args: [c.relayScript, "relay", c.requestsDir, c.resultsDir, "b".repeat(32)] });
  });
});

describe("the accepted findings in a run container (#1721)", () => {
  const ACCEPTED_IN_BOX = "/scf/requests/security/accepted.json";
  const serverFile = (runDir: string) => join(runDir, "logs", "security-accepted.json");
  const given = (c: StepContainer) => join(c.requestsDir, "security", "accepted.json");
  const writeServer = (runDir: string, text: string) => {
    mkdirSync(join(runDir, "logs"), { recursive: true });
    writeFileSync(serverFile(runDir), text);
  };

  it("names the read-only copy in the step's environment, over a value the step brings", () => {
    const { workspace, c } = makeRun();
    const own = stepRequest(c, "a".repeat(32), input({ cwd: workspace }));
    expect((own.env as Record<string, string>).FACTORY_SECURITY_ACCEPTED_FILE).toBe(ACCEPTED_IN_BOX);
    const forged = stepRequest(c, "a".repeat(32), input({ cwd: workspace, env: { FACTORY_SECURITY_ACCEPTED_FILE: "/scf/files/logs/security-accepted.json" } }));
    expect((forged.env as Record<string, string>).FACTORY_SECURITY_ACCEPTED_FILE).toBe(ACCEPTED_IN_BOX);
  });

  it("copies the server's file into the request folder before a step, and never the container's own file", () => {
    const { runDir, workspace, c } = makeRun();
    // what a step wrote into the files folder of the container: it is not the server's file and is never copied
    mkdirSync(join(runDir, "files", "logs"), { recursive: true });
    writeFileSync(join(runDir, "files", "logs", "security-accepted.json"), "forged");
    writeStepRequest(c, input({ cwd: workspace }));
    expect(existsSync(given(c))).toBe(false);
    writeServer(runDir, "{\"version\":1,\"accepted\":[]}\n");
    writeStepRequest(c, input({ cwd: workspace }));
    expect(readFileSync(given(c), "utf8")).toBe("{\"version\":1,\"accepted\":[]}\n");
    expect(statSync(given(c)).mode & 0o777).toBe(0o600);
  });

  it("replaces the copy with the server's newest file, and removes it when the server's file is gone", () => {
    const { runDir, workspace, c } = makeRun();
    writeServer(runDir, "one");
    writeStepRequest(c, input({ cwd: workspace }));
    writeServer(runDir, "two");
    writeStepRequest(c, input({ cwd: workspace }));
    expect(readFileSync(given(c), "utf8")).toBe("two");
    rmSync(serverFile(runDir));
    writeStepRequest(c, input({ cwd: workspace }));
    expect(existsSync(given(c))).toBe(false);
  });

  it("gives no copy of a link or of a file larger than the limit", () => {
    const { runDir, workspace, c } = makeRun();
    mkdirSync(join(runDir, "logs"), { recursive: true });
    writeFileSync(join(runDir, "elsewhere.json"), "x");
    symlinkSync(join(runDir, "elsewhere.json"), serverFile(runDir));
    writeStepRequest(c, input({ cwd: workspace }));
    expect(existsSync(given(c))).toBe(false);
    rmSync(serverFile(runDir));
    writeFileSync(serverFile(runDir), Buffer.alloc(8_388_608 + 1));
    writeStepRequest(c, input({ cwd: workspace }));
    expect(existsSync(given(c))).toBe(false);
  });
});

describe("the commit the merge gate approved, in a run container (#1861)", () => {
  const SHA = "a".repeat(40);
  const given = (c: StepContainer) => join(c.requestsDir, "security", "merge-approved");
  const stepWrites = (runDir: string, text: string) => {
    mkdirSync(join(runDir, "files", "merge-gate"), { recursive: true });
    writeFileSync(join(runDir, "files", "merge-gate", "approved"), text);
  };

  it("names the read-only copy in the step's environment, over a value the step brings", () => {
    const { workspace, c } = makeRun();
    const forged = stepRequest(c, "a".repeat(32), input({ cwd: workspace, env: { FACTORY_MERGE_APPROVED_FILE: "/scf/files/merge-gate/approved" } }));
    expect((forged.env as Record<string, string>).FACTORY_MERGE_APPROVED_FILE).toBe("/scf/requests/security/merge-approved");
  });

  it("gives the step only what the server took after an earlier step, never what the container holds now", () => {
    const { runDir, workspace, c } = makeRun();
    stepWrites(runDir, SHA);
    writeStepRequest(c, input({ cwd: workspace }));
    expect(existsSync(given(c))).toBe(false);
    takeGateFiles(runDir);
    writeStepRequest(c, input({ cwd: workspace }));
    expect(readFileSync(given(c), "utf8")).toBe(SHA);
    // a step changes the file in the container: the copy stays until the server takes it again
    stepWrites(runDir, "b".repeat(40));
    writeStepRequest(c, input({ cwd: workspace }));
    expect(readFileSync(given(c), "utf8")).toBe(SHA);
  });

  it("takes nothing that is not a commit id, and drops the copy when the gate removed the file", () => {
    const { runDir, workspace, c } = makeRun();
    stepWrites(runDir, SHA);
    takeGateFiles(runDir);
    stepWrites(runDir, "not a commit");
    takeGateFiles(runDir);
    writeStepRequest(c, input({ cwd: workspace }));
    expect(existsSync(given(c))).toBe(false);
  });
});

describe("taking the gate's files, when something fails (#1897)", () => {
  const SHA = "a".repeat(40);
  const root0 = typeof process.getuid === "function" && process.getuid() === 0;
  const ENTRY = { fingerprint: "1".repeat(64), commit: "b".repeat(40), by: "11111111-2222-4333-8444-555555555555", at: "2026-01-31T12:00:00.000Z", reason: "checked by hand" };
  const recordText = `${JSON.stringify({ version: 1, base: "d".repeat(40), head: ENTRY.commit, level: "error", accepted: [{ ...ENTRY, finding: { rule: "r1" } }] })}\n`;
  const RECORD = `acceptance-${createHash("sha256").update(recordText).digest("hex").slice(0, 16)}.json`;
  const box = (runDir: string) => join(runDir, "files", "merge-gate");
  const serverGate = (runDir: string) => join(runDir, "merge-gate");
  const pending = (runDir: string) => join(runDir, "pending-gate");
  const BLOCKING = "{\"version\":1}\n";
  const NEW_BLOCKING = "{\"version\":1,\"new\":true}\n";
  const writeList = (runDir: string, entries: unknown[]) => {
    mkdirSync(join(runDir, "logs"), { recursive: true });
    writeFileSync(join(runDir, "logs", "security-accepted.json"), `${JSON.stringify({ version: 1, accepted: entries })}\n`);
  };
  const inBox = (runDir: string, files: Record<string, string>) => {
    mkdirSync(box(runDir), { recursive: true });
    for (const [k, v] of Object.entries(files)) writeFileSync(join(box(runDir), k), v);
  };
  const serverHas = (runDir: string, name: string) => existsSync(join(serverGate(runDir), name));
  const codeOf = (fn: () => void): unknown => {
    try {
      fn();
    } catch (e) {
      return (e as NodeJS.ErrnoException).code ?? "error";
    }
    return undefined;
  };

  it("fails when the server's folder cannot be written, keeps the container's files, and brings them over once it can", () => {
    const { runDir } = makeRun();
    writeList(runDir, [ENTRY]);
    inBox(runDir, { approved: SHA, [RECORD]: recordText });
    writeFileSync(serverGate(runDir), "in the way"); // a plain file where the folder belongs
    expect(codeOf(() => takeGateFiles(runDir))).toBeDefined();
    const both = [RECORD, "approved"].sort((a, b) => a.localeCompare(b));
    expect(readdirSync(box(runDir)).sort((a, b) => a.localeCompare(b))).toEqual(both);
    // an approval is never kept in pending (an old one must not count after a rerun): only the record is
    expect(readdirSync(pending(runDir))).toEqual([RECORD]);
    rmSync(serverGate(runDir));
    takeGateFiles(runDir);
    expect(readFileSync(join(serverGate(runDir), "approved"), "utf8")).toBe(SHA);
    expect(readFileSync(join(serverGate(runDir), RECORD), "utf8")).toBe(recordText);
    expect(existsSync(pending(runDir))).toBe(false);
  });

  it("takes what the container no longer has from the folder of the failed take, and lets the container's own file win", () => {
    const { runDir } = makeRun();
    writeList(runDir, [ENTRY]);
    inBox(runDir, { "blocking.json": BLOCKING, approved: SHA, [RECORD]: recordText });
    writeFileSync(serverGate(runDir), "in the way");
    expect(codeOf(() => takeGateFiles(runDir))).toBeDefined();
    // the gate runs again: it clears its list at its start and then fails before it writes anything
    rmSync(box(runDir), { recursive: true });
    rmSync(serverGate(runDir));
    takeGateFiles(runDir);
    expect(readFileSync(join(serverGate(runDir), "blocking.json"), "utf8")).toBe(BLOCKING);
    expect(serverHas(runDir, RECORD)).toBe(true);
    expect(existsSync(pending(runDir))).toBe(false);
    // a rerun that writes its own list wins over an older pending one
    mkdirSync(pending(runDir), { recursive: true });
    writeFileSync(join(pending(runDir), "blocking.json"), "{\"old\":true}\n");
    inBox(runDir, { "blocking.json": "{\"new\":true}\n" });
    takeGateFiles(runDir);
    expect(readFileSync(join(serverGate(runDir), "blocking.json"), "utf8")).toBe("{\"new\":true}\n");
    expect(existsSync(pending(runDir))).toBe(false);
  });

  it.skipIf(root0)("keeps the server's list and throws when the container's list cannot be read", () => {
    const { runDir } = makeRun();
    mkdirSync(serverGate(runDir), { recursive: true });
    writeFileSync(join(serverGate(runDir), "blocking.json"), BLOCKING);
    inBox(runDir, { "blocking.json": "{\"new\":true}\n" });
    chmodSync(join(box(runDir), "blocking.json"), 0o000);
    try {
      expect(codeOf(() => takeGateFiles(runDir))).toBe("EACCES");
    } finally {
      chmodSync(join(box(runDir), "blocking.json"), 0o600);
    }
    expect(readFileSync(join(serverGate(runDir), "blocking.json"), "utf8")).toBe(BLOCKING);
  });

  it("keeps the server's list when the step has none and did not pass: a stale block, never a lost one (#1897)", () => {
    const { runDir } = makeRun();
    mkdirSync(serverGate(runDir), { recursive: true });
    writeFileSync(join(serverGate(runDir), "blocking.json"), BLOCKING);
    mkdirSync(box(runDir), { recursive: true });
    expect(codeOf(() => takeGateFiles(runDir))).toBeUndefined();
    expect(readFileSync(join(serverGate(runDir), "blocking.json"), "utf8")).toBe(BLOCKING);
  });

  it("removes the server's list when the step passed (the approval is in the container)", () => {
    const { runDir } = makeRun();
    mkdirSync(serverGate(runDir), { recursive: true });
    writeFileSync(join(serverGate(runDir), "blocking.json"), BLOCKING);
    inBox(runDir, { approved: SHA });
    expect(codeOf(() => takeGateFiles(runDir))).toBeUndefined();
    expect(serverHas(runDir, "blocking.json")).toBe(false);
    expect(readFileSync(join(serverGate(runDir), "approved"), "utf8")).toBe(SHA);
  });

  it("keeps the server's list when the step made its list a link and did not pass", () => {
    const { runDir } = makeRun();
    mkdirSync(serverGate(runDir), { recursive: true });
    writeFileSync(join(serverGate(runDir), "blocking.json"), BLOCKING);
    inBox(runDir, { "elsewhere.json": BLOCKING });
    symlinkSync(join(box(runDir), "elsewhere.json"), join(box(runDir), "blocking.json"));
    expect(codeOf(() => takeGateFiles(runDir))).toBeUndefined();
    expect(readFileSync(join(serverGate(runDir), "blocking.json"), "utf8")).toBe(BLOCKING);
  });

  it("does not bring back an approval of an earlier take once a rerun blocks: the new list wins (#1897)", () => {
    const { runDir } = makeRun();
    inBox(runDir, { "blocking.json": BLOCKING, approved: SHA });
    writeFileSync(serverGate(runDir), "in the way");
    expect(codeOf(() => takeGateFiles(runDir))).toBeDefined();
    expect(existsSync(join(pending(runDir), "approved"))).toBe(false);
    // the rerun blocks again: its approval is gone from the container and its own list is there
    rmSync(serverGate(runDir));
    rmSync(join(box(runDir), "approved"));
    writeFileSync(join(box(runDir), "blocking.json"), NEW_BLOCKING);
    takeGateFiles(runDir);
    expect(readFileSync(join(serverGate(runDir), "blocking.json"), "utf8")).toBe(NEW_BLOCKING);
    expect(existsSync(join(serverGate(runDir), "approved"))).toBe(false);
    expect(existsSync(pending(runDir))).toBe(false);
  });

  it("does not bring back a list an earlier take kept once the rerun passed (#1897)", () => {
    const { runDir } = makeRun();
    inBox(runDir, { "blocking.json": BLOCKING, approved: SHA });
    writeFileSync(serverGate(runDir), "in the way");
    expect(codeOf(() => takeGateFiles(runDir))).toBeDefined();
    // the rerun passed: its list is gone from the container and the approval is there
    rmSync(serverGate(runDir));
    rmSync(join(box(runDir), "blocking.json"));
    takeGateFiles(runDir);
    expect(existsSync(join(serverGate(runDir), "blocking.json"))).toBe(false);
    expect(readFileSync(join(serverGate(runDir), "approved"), "utf8")).toBe(SHA);
    expect(existsSync(pending(runDir))).toBe(false);
  });

  it.skipIf(root0)("fails both writes, keeps the server's list, and a resume does not delete it (#1897)", () => {
    const { runDir } = makeRun();
    mkdirSync(serverGate(runDir), { recursive: true });
    writeFileSync(join(serverGate(runDir), "blocking.json"), BLOCKING);
    inBox(runDir, { "blocking.json": NEW_BLOCKING });
    writeFileSync(pending(runDir), "in the way"); // the pending copy cannot be made either
    chmodSync(serverGate(runDir), 0o500); // the server's folder cannot be written
    try {
      expect(codeOf(() => takeGateFiles(runDir))).toBeDefined();
      // the resume: the rerun removed its list from the container and wrote nothing; the take must not delete the server's list
      rmSync(join(box(runDir), "blocking.json"));
      expect(codeOf(() => takeGateFiles(runDir))).toBeUndefined();
    } finally {
      chmodSync(serverGate(runDir), 0o700);
    }
    expect(readFileSync(join(serverGate(runDir), "blocking.json"), "utf8")).toBe(BLOCKING);
  });

  it.skipIf(root0)("removes the server's copy of the approval and throws when the approval cannot be read", () => {
    const { runDir } = makeRun();
    mkdirSync(serverGate(runDir), { recursive: true });
    writeFileSync(join(serverGate(runDir), "approved"), SHA);
    inBox(runDir, { approved: SHA });
    chmodSync(join(box(runDir), "approved"), 0o000);
    try {
      expect(codeOf(() => takeGateFiles(runDir))).toBe("EACCES");
    } finally {
      chmodSync(join(box(runDir), "approved"), 0o600);
    }
    expect(serverHas(runDir, "approved")).toBe(false);
  });

  it.skipIf(root0)("throws when the server's list of acceptances cannot be read, and the container's records stay", () => {
    const { runDir } = makeRun();
    writeList(runDir, [ENTRY]);
    mkdirSync(serverGate(runDir), { recursive: true });
    inBox(runDir, { [RECORD]: recordText });
    const list = join(runDir, "logs", "security-accepted.json");
    chmodSync(list, 0o000);
    try {
      expect(codeOf(() => takeGateFiles(runDir))).toBe("EACCES");
    } finally {
      chmodSync(list, 0o600);
    }
    expect(readFileSync(join(box(runDir), RECORD), "utf8")).toBe(recordText);
    expect(readdirSync(serverGate(runDir))).toEqual([]);
    takeGateFiles(runDir);
    expect(serverHas(runDir, RECORD)).toBe(true);
  });

  it("counts a missing list of acceptances as no entries: a record is then not taken, and nothing throws", () => {
    const { runDir } = makeRun();
    inBox(runDir, { [RECORD]: recordText });
    expect(codeOf(() => takeGateFiles(runDir))).toBeUndefined();
    expect(serverHas(runDir, RECORD)).toBe(false);
  });
});

describe("the decisions of a run container, each on its own", () => {
  it("refuses the default image only when runs are on and the version is unknown (the image is checked by the service)", () => {
    expect(ConfigSchema.parse({}).containers.image).toBe(DEFAULT_CONTAINER_IMAGE);
    expect(containerImageRefusal({ runs: "on", image: DEFAULT_CONTAINER_IMAGE }, { version: undefined })).toMatch(/cannot be read/);
    expect(containerImageRefusal({ runs: "on", image: DEFAULT_CONTAINER_IMAGE }, { version: "9.8.7" })).toBeUndefined();
    expect(containerImageRefusal({ runs: "on", image: "example.invalid/scf:1" }, { version: undefined })).toBeUndefined();
    expect(containerImageRefusal({ runs: "off", image: DEFAULT_CONTAINER_IMAGE }, { version: undefined })).toBeUndefined();
  });

  it("refuses a sandboxed shell step with its own image only inside a container", () => {
    expect(containerStepRefusal({ type: "shell", sandbox: true }, "node:22-slim", true)).toMatch(/own Docker image/);
    expect(containerStepRefusal({ type: "shell", sandbox: true }, "node:22-slim", false)).toBeUndefined();
    expect(containerStepRefusal({ type: "shell", sandbox: false }, "node:22-slim", true)).toBeUndefined();
    expect(containerStepRefusal({ type: "claude", sandbox: true }, "node:22-slim", true)).toBeUndefined();
  });

  it("refuses a step that names the run's home or sign-in folder, and allows a folder that only starts the same", () => {
    const { runDir, c } = makeRun();
    const cwd = c.roots[0]!.host;
    expect(() => stepRequest(c, "a".repeat(32), input({ cwd, env: { CODEX_HOME: join(runDir, "home", ".codex") } }))).toThrow(/folder of the run/);
    expect(() => stepRequest(c, "a".repeat(32), input({ cwd, env: { KEY: join(runDir, "sign-in", "k") } }))).toThrow(/folder of the run/);
    expect(() => stepRequest(c, "a".repeat(32), input({ cwd, env: { OTHER: join(runDir, "homework") } }))).not.toThrow();
  });
});

describe("containerRunRefusal", () => {
  const ok = (runDir: string) => ({ workspace: undefined, flowDef: { workspace: "empty" as const }, workdir: join(runDir, "workspace"), runDir });
  it("lets a workspace: empty run in its own workspace through", () => {
    expect(containerRunRefusal(ok("/r/a") as never)).toBeUndefined();
    expect(containerRunRefusal({ ...ok("/r/a"), workdir: "/r/a/workspace/sub" } as never)).toBeUndefined();
  });

  it("refuses a team's run, a held workspace, inplace and worktree flows, and a folder outside the workspace", () => {
    expect(containerRunRefusal({ ...ok("/r/a"), workspace: "team1" } as never)).toMatch(/team/);
    // in a Foundry in Docker, switching run containers off would not help, so the message must not say so
    const inDocker = containerRunRefusal({ ...ok("/r/a"), workspace: "team1" } as never, true);
    expect(inDocker).toMatch(/Docker/);
    expect(inDocker).not.toMatch(/containers\.runs/);
    expect(containerRunRefusal({ ...ok("/r/a"), flowDef: { workspace: "inplace" } } as never)).toMatch(/"inplace"/);
    expect(containerRunRefusal({ ...ok("/r/a"), flowDef: { workspace: "worktree" } } as never)).toMatch(/"worktree"/);
    expect(containerRunRefusal({ ...ok("/r/a"), workdir: "/somewhere/else" } as never)).toMatch(/not inside its workspace/);
    expect(containerRunRefusal({ ...ok("/r/a"), workdir: "/r/a/workspace2" } as never)).toMatch(/not inside its workspace/);
  });
});

/** A container service of one run, answered from memory. */
function fakeService(over: { state?: "absent" | "running"; startFails?: boolean | string; startLosesAnswer?: boolean | string; ready?: string | null; readyLateMs?: number; stopFails?: boolean; statusThrows?: boolean; onStart?: () => Promise<void> } = {}) {
  const calls: string[] = [];
  const requests: ContainerRequest[] = [];
  const runDirRef: { dir?: string } = {};
  let present = over.state === "running";
  const client: ContainerClient = {
    async request(req: ContainerRequest, o): Promise<ContainerResponse> {
      calls.push(req.op);
      requests.push(req);
      if (req.op === "status") {
        if (over.statusThrows) throw new Error("Cannot reach the container service: ENOENT");
        return { ok: true, state: present ? "running" : "absent" };
      }
      if (req.op === "stop") {
        if (over.stopFails) return { ok: false, error: "docker failed: busy" };
        present = false;
        return { ok: true, state: "stopped" };
      }
      if (req.op === "start") {
        present = true;
        if (over.onStart) await over.onStart();
        if (o?.signal?.aborted) throw new Error("The request to the container service was cancelled.");
        if (over.startFails) return { ok: false, error: typeof over.startFails === "string" ? over.startFails : "docker failed: no image" };
        if (over.startLosesAnswer) throw new Error(typeof over.startLosesAnswer === "string" ? over.startLosesAnswer : "The container service did not answer in time.");
        // the runner writes `ready` when it starts: `readyLateMs` puts that after the answer of the start, as a real container does
        const write = (): void => {
          if (over.ready !== null && runDirRef.dir) writeFileSync(join(runDirRef.dir, "container", "results", "ready"), over.ready ?? '{"protocol":3}');
        };
        if (over.readyLateMs) setTimeout(write, over.readyLateMs);
        else write();
        return { ok: true, state: "running" };
      }
      return { ok: true };
    },
  };
  return { client, calls, requests, runDirRef, isPresent: () => present };
}

describe("startRunContainer", () => {
  const start = (runDir: string, svc: ReturnType<typeof fakeService>, over: Record<string, unknown> = {}) => {
    svc.runDirRef.dir = runDir;
    const summary = { runId: "r1", runDir, containerStarts: undefined as { at: string; ms: number }[] | undefined };
    const logs: string[] = [];
    return { summary, logs, done: startRunContainer({ client: svc.client, summary, log: (l) => logs.push(l), readyMs: 150, pollMs: 5, toolsDir: join(root, "tools"), hooksDir: join(root, "hooks"), ...over }) };
  };

  it("maps the context folder to the read-only request folder, and nothing else of the run folder (#1574)", async () => {
    const { runDir, workspace } = makeRun();
    const c = await start(runDir, fakeService()).done;
    const r = stepRequest(c, "a".repeat(32), input({ cwd: workspace, args: ["--settings", `Read(/${runDir}/context/**)`], stdin: `${runDir}/context/s-0123456789abcdef ${runDir}/context.json` }));
    expect(r.stdin).toBe("/scf/requests/context/s-0123456789abcdef /scf/files/context.json");
    expect(r.args).toEqual(["--settings", "Read(//scf/requests/context/**)"]);
  });

  it("makes the folders, starts, waits for the runner, and records the start time", async () => {
    const { runDir } = makeRun();
    rmSync(join(runDir, "container"), { recursive: true });
    const svc = fakeService();
    const s = start(runDir, svc);
    const c = await s.done;
    expect(svc.calls).toEqual(["status", "start"]);
    expect(c.requestsDir).toBe(join(runDir, "container", "requests"));
    expect(statSync(c.requestsDir).mode & 0o777).toBe(0o700);
    expect(s.summary.containerStarts).toHaveLength(1);
    expect(Number.isInteger(s.summary.containerStarts?.[0]?.ms)).toBe(true);
    expect(s.logs.join("\n")).toMatch(/run container started in \d+ ms/);
  });

  it("sends the credentials with the start, and keeps them out of the container object's JSON (#1452)", async () => {
    const { runDir } = makeRun();
    const svc = fakeService();
    const credentials = [{ id: "claude", value: "fake-credential-value-aaaa" }];
    const c = await start(runDir, svc, { credentials }).done;
    expect(svc.requests.find((r) => r.op === "start")).toEqual({ op: "start", runId: "r1", serverVersion: releaseVersion(), credentials });
    expect(JSON.stringify(c)).not.toContain("fake-credential-value-aaaa");
    expect(c.credentialRefs?.get("fake-credential-value-aaaa")).toBe("claude");
  });

  it("sends the hosts of the run's proxy with the start, and gives the container the proxy it reaches (#1468)", async () => {
    const { runDir } = makeRun();
    const svc = fakeService();
    const hosts = ["github.com", "api.anthropic.com:443"];
    const c = await start(runDir, svc, { hosts }).done;
    expect(svc.requests.find((r) => r.op === "start")).toEqual({ op: "start", runId: "r1", serverVersion: releaseVersion(), hosts });
    expect(c.proxy).toEqual({ host: "scf-egress", port: 3128 });
  });

  it("sends a plain start when the run has no credentials", async () => {
    const { runDir } = makeRun();
    const svc = fakeService();
    await start(runDir, svc, { credentials: [] }).done;
    expect(svc.requests.find((r) => r.op === "start")).toEqual({ op: "start", runId: "r1", serverVersion: releaseVersion() });
  });

  it("keeps the last 50 start times", async () => {
    const { runDir } = makeRun();
    const svc = fakeService();
    const s = start(runDir, svc);
    s.summary.containerStarts = Array.from({ length: 50 }, (_, i) => ({ at: "t", ms: i }));
    await s.done;
    expect(s.summary.containerStarts).toHaveLength(50);
    expect(s.summary.containerStarts?.[0]?.ms).toBe(1);
  });

  it("removes a container of a crashed process first, then deletes the old exchange files, then starts", async () => {
    const { runDir } = makeRun();
    writeFileSync(join(runDir, "container", "requests", "old.json"), "secret-like-old-request");
    const svc = fakeService({ state: "running" });
    const s = start(runDir, svc);
    await s.done;
    expect(svc.calls).toEqual(["status", "stop", "start"]);
    expect(existsSync(join(runDir, "container", "requests", "old.json"))).toBe(false);
  });

  it("keeps the old files and starts nothing when the leftover cannot be removed", async () => {
    const { runDir } = makeRun();
    writeFileSync(join(runDir, "container", "requests", "old.json"), "x");
    const svc = fakeService({ state: "running", stopFails: true });
    await expect(start(runDir, svc).done).rejects.toThrow(/did not answer: busy|busy/);
    expect(svc.calls).toEqual(["status", "stop"]);
    expect(existsSync(join(runDir, "container", "requests", "old.json"))).toBe(true);
  });

  it("fails with the hint when the service cannot be reached", async () => {
    const { runDir } = makeRun();
    await expect(start(runDir, fakeService({ statusThrows: true })).done).rejects.toThrow(new RegExp(RUN_CONTAINER_HINT.replace(/[`()]/g, "\\$&")));
  });

  it("asks status and stop when the start fails, and leaves no container", async () => {
    const { runDir } = makeRun();
    const svc = fakeService({ startFails: true });
    await expect(start(runDir, svc).done).rejects.toThrow(/could not be started: docker failed: no image/);
    expect(svc.calls).toEqual(["status", "start", "status", "stop"]);
    expect(svc.isPresent()).toBe(false);
    expect(existsSync(join(runDir, "container"))).toBe(false);
  });

  it("passes the refusal of a missing image or another version on as it is, without the hint to start the service", async () => {
    for (const text of [imageMissingText("scf-run:9.8.7"), versionMismatchText("9.9.0", "9.8.7")]) {
      const { runDir } = makeRun();
      const svc = fakeService({ startFails: text });
      const got = await start(runDir, svc).done.then(() => "", (e: unknown) => (e instanceof Error ? e.message : String(e)));
      expect(got).toBe(text);
      expect(got).not.toContain(RUN_CONTAINER_HINT);
      expect(svc.isPresent()).toBe(false);
      expect(existsSync(join(runDir, "container"))).toBe(false);
    }
  });

  it("sends the version of the server with the start request", async () => {
    const { runDir } = makeRun();
    const svc = fakeService();
    await start(runDir, svc).done;
    const req = svc.requests.find((r) => r.op === "start");
    expect(req).toMatchObject({ op: "start", serverVersion: releaseVersion() });
    expect(releaseVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("removes a container whose start answer was lost", async () => {
    const { runDir } = makeRun();
    const svc = fakeService({ startLosesAnswer: true });
    await expect(start(runDir, svc).done).rejects.toThrow(/did not answer in time/);
    expect(svc.isPresent()).toBe(false);
  });

  it.each(["The container service did not answer in time.", "The container service closed the connection."])("explains a start that lost its connection as the service not running (#1610): %s", async (text) => {
    const { runDir } = makeRun();
    const svc = fakeService({ startLosesAnswer: text });
    const reason = await start(runDir, svc).done.then(() => "", (e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(reason).toContain(`the run container could not be started: ${text}`);
    expect(explainError(reason).why).toBe("the run container service is not running");
    expect(matchesRule(reason)).toBe(true);
    expect(svc.isPresent()).toBe(false);
  });

  it("removes the container when the run is cancelled during the start, and says it was cancelled", async () => {
    const { runDir } = makeRun();
    const controller = new AbortController();
    const svc = fakeService({ onStart: async () => controller.abort() });
    await expect(start(runDir, svc, { signal: controller.signal }).done).rejects.toThrow(/cancelled/);
    expect(svc.isPresent()).toBe(false);
  });

  it("gives the runner its full wait after a slow start, not from before it (an image pull)", async () => {
    const { runDir } = makeRun();
    // the start answers after 300 ms; the runner writes `ready` 100 ms after that. The wait of 200 ms counts from the answer.
    const svc = fakeService({ onStart: () => new Promise((r) => setTimeout(r, 300)), readyLateMs: 100 });
    const c = await start(runDir, svc, { readyMs: 200 }).done;
    expect(c.runId).toBe("r1");
  });

  it("fails with the restart hint when the container has no step runner (no ready file)", async () => {
    const { runDir } = makeRun();
    const svc = fakeService({ ready: null });
    await expect(start(runDir, svc).done).rejects.toThrow(/did not start in time.*scf containers/);
    expect(svc.isPresent()).toBe(false);
  });

  it("fails with the restart hint for a runner of another protocol", async () => {
    const { runDir } = makeRun();
    const svc = fakeService({ ready: '{"protocol":1}' });
    await expect(start(runDir, svc).done).rejects.toThrow(/another version.*scf containers/);
    expect(svc.isPresent()).toBe(false);
  });

  it("does not read a ready file that is a link", async () => {
    const { runDir } = makeRun();
    const target = join(root, "ready-target");
    writeFileSync(target, '{"protocol":3}');
    const svc = fakeService({ ready: null, onStart: async () => (await import("node:fs")).symlinkSync(target, join(runDir, "container", "results", "ready")) });
    await expect(start(runDir, svc).done).rejects.toThrow(/did not start in time/);
  });
});

describe("replaceRunContainer (#1573)", () => {
  const deps = (runDir: string, svc: ReturnType<typeof fakeService>) => {
    svc.runDirRef.dir = runDir;
    return { client: svc.client, summary: { runId: "r1", runDir }, log: () => {}, readyMs: 150, pollMs: 5, deps: ["node_modules" as const] };
  };

  it("removes the old container and its folders, then starts a new one with the folders", async () => {
    const { runDir } = makeRun();
    const left = join(runDir, "container", "results", "left");
    writeFileSync(left, "x");
    const svc = fakeService({ state: "running" });
    await replaceRunContainer(deps(runDir, svc));
    expect(svc.calls.filter((c) => c === "stop" || c === "start")).toEqual(["stop", "start"]);
    expect(svc.requests.find((r) => r.op === "start")).toMatchObject({ deps: ["node_modules"] });
    expect(existsSync(left)).toBe(false);
  });

  it("starts nothing when the old container cannot be removed", async () => {
    const { runDir } = makeRun();
    const svc = fakeService({ state: "running", stopFails: true });
    await expect(replaceRunContainer(deps(runDir, svc))).rejects.toThrow(/could not be replaced/);
    expect(svc.calls).not.toContain("start");
  });

  it("stops watching the old heartbeat, so it never counts as a stopped one (#1572)", async () => {
    const { runDir } = makeRun();
    watchRunHeartbeat("r1", join(runDir, "container", "results"));
    await expect(replaceRunContainer(deps(runDir, fakeService({ state: "running", stopFails: true })))).rejects.toThrow(/could not be replaced/);
    expect(watchedRuns().has("r1")).toBe(false);
  });
});

describe("containerCommand (#1573)", () => {
  it("asks for the program with none of the git restrictions of the fact readers, and no sign-in", async () => {
    const { runDir, workspace, c } = makeRun();
    let sent: { cmd: string; args: string[]; env: Record<string, string>; cwd: string } | undefined;
    const client: ContainerClient = {
      request: async (req): Promise<ContainerResponse> => {
        if (req.op !== "exec") return { ok: true, state: "running" };
        sent = JSON.parse(readFileSync(join(runDir, "container", "requests", `${req.stepId}.json`), "utf8"));
        return { ok: false, error: "not now" };
      },
    };
    const box = { ...c, client, relayScript: resolve("tools/containers/step-runner.mjs") };
    const r = await containerCommand(box, "npm", ["ci"], { cwd: workspace, timeoutMs: 10_000 });
    expect(r.code).not.toBe(0);
    expect(sent).toMatchObject({ cmd: "npm", args: ["ci"], cwd: "/work" });
    const names = Object.keys(sent!.env);
    for (const n of ["GIT_ALLOW_PROTOCOL", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_NO_LAZY_FETCH", "GIT_OPTIONAL_LOCKS", "GIT_NO_REPLACE_OBJECTS", "GH_TOKEN"]) expect(names).not.toContain(n);
    expect(sent!.env.npm_config_cache).toBe("/scf/cache/run/npm");
  });
});

describe("stopRunContainer", () => {
  it("removes the container and then the exchange folders", async () => {
    const { runDir } = makeRun();
    const svc = fakeService({ state: "running" });
    const logs: string[] = [];
    await stopRunContainer({ client: svc.client, summary: { runId: "r1", runDir }, log: (l) => logs.push(l) });
    expect(svc.calls).toEqual(["stop"]);
    expect(existsSync(join(runDir, "container"))).toBe(false);
    expect(logs).toEqual([]);
  });

  it("keeps the folders and logs when the container cannot be removed, and never throws", async () => {
    const { runDir } = makeRun();
    const svc = fakeService({ state: "running", stopFails: true });
    const logs: string[] = [];
    await stopRunContainer({ client: svc.client, summary: { runId: "r1", runDir }, log: (l) => logs.push(l) });
    expect(existsSync(join(runDir, "container", "requests"))).toBe(true);
    expect(logs.join("\n")).toMatch(/could not be removed/);
  });

  it("counts a container that is absent after a failed stop as gone", async () => {
    const { runDir } = makeRun();
    const svc = fakeService({ state: "absent", stopFails: true });
    await stopRunContainer({ client: svc.client, summary: { runId: "r1", runDir }, log: () => {} });
    expect(existsSync(join(runDir, "container"))).toBe(false);
  });

  it("does not throw when the service cannot be reached", async () => {
    const { runDir } = makeRun();
    const client: ContainerClient = { request: () => Promise.reject(new Error("Cannot reach the container service")) };
    const logs: string[] = [];
    await stopRunContainer({ client, summary: { runId: "r1", runDir }, log: (l) => logs.push(l) });
    expect(logs.join("\n")).toMatch(/Cannot reach/);
    expect(existsSync(join(runDir, "container"))).toBe(true);
  });
});

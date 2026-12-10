import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { flowPath } from "./helpers/fake-github.js";

const TOOL = resolve("tools/git-retry");

let home: string;
let bin: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "git-retry-"));
  bin = join(home, "bin");
  mkdirSync(bin);
  // A sleep that does not wait: the tests never sleep for real.
  write("sleep", `#!/bin/sh\necho "$1" >> "${home}/sleeps"\n`);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const write = (name: string, body: string) => {
  writeFileSync(join(bin, name), body);
  chmodSync(join(bin, name), 0o755);
};
/** A fake `git`: one answer per call (the last repeats). An answer is "<exit code>|<stderr text>|<stdout text>". */
const fakeGit = (answers: string[]) => {
  writeFileSync(join(home, "answers"), answers.join("\n") + "\n");
  write(
    "git",
    `#!/bin/sh
n=$(cat "${home}/count" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${home}/count"
echo "$*" >> "${home}/calls"
line=$(sed -n "\${n}p" "${home}/answers"); [ -n "$line" ] || line=$(tail -n 1 "${home}/answers")
code=\${line%%|*}; rest=\${line#*|}; err=\${rest%%|*}; out=\${rest#*|}
env | grep '^GIT_CONFIG' | sort >> "${home}/env"
[ -n "$err" ] && echo "$err" >&2
[ -n "$out" ] && echo "$out"
exit "$code"
`,
  );
};
const calls = () => (existsSync(join(home, "count")) ? Number(readFileSync(join(home, "count"), "utf8")) : 0);
const sleeps = () => (existsSync(join(home, "sleeps")) ? readFileSync(join(home, "sleeps"), "utf8").trim().split("\n").map(Number) : []);

const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync("sh", [TOOL, ...args], {
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, TMPDIR: home, ...env },
  });

describe("tools/git-retry", () => {
  it("runs a command that works once and passes its output on", () => {
    fakeGit(["0||tip of main"]);
    const r = run(["git", "fetch"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("tip of main\n");
    expect(calls()).toBe(1);
    expect(sleeps()).toEqual([]);
  });

  it("tries again after a cut connection and succeeds when the second try works", () => {
    fakeGit(["128|fatal: early EOF|", "0||done"]);
    const r = run(["git", "fetch"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("done\n");
    expect(r.stderr).toContain("early EOF");
    expect(r.stderr).toContain("network error (try 1 of 4)");
    expect(calls()).toBe(2);
  });

  it("waits longer each time: about 5 s, 15 s and 45 s, each with up to 5 s added", () => {
    fakeGit(["128|error: RPC failed; curl 92 HTTP/2 stream 5 was not closed cleanly|"]);
    const r = run(["git", "fetch"]);
    expect(r.status).toBe(128);
    expect(calls()).toBe(4);
    const [a, b, c] = sleeps();
    expect(sleeps()).toHaveLength(3);
    expect(a).toBeGreaterThanOrEqual(5); expect(a).toBeLessThanOrEqual(10);
    expect(b).toBeGreaterThanOrEqual(15); expect(b).toBeLessThanOrEqual(20);
    expect(c).toBeGreaterThanOrEqual(45); expect(c).toBeLessThanOrEqual(50);
  });

  it("does not wait at all when the pause is 0", () => {
    fakeGit(["128|fatal: early EOF|", "0||ok"]);
    const r = run(["git", "fetch"], { FACTORY_GIT_RETRY_PAUSE: "0" });
    expect(r.status).toBe(0);
    expect(sleeps()).toEqual([0]);
  });

  it("gives up after the last try and returns the exit code of the command", () => {
    fakeGit(["128|fatal: unable to access: Could not resolve host: github.com|"]);
    const r = run(["git", "fetch"], { FACTORY_GIT_RETRY_TRIES: "3", FACTORY_GIT_RETRY_PAUSE: "0" });
    expect(r.status).toBe(128);
    expect(calls()).toBe(3);
  });

  it("does not try again when waiting cannot help", () => {
    for (const err of [
      "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/o/r.git/'",
      "fatal: couldn't find remote ref refs/heads/nope",
      "remote: Repository not found.",
      " ! [rejected]        main -> main (non-fast-forward)",
    ]) {
      rmSync(join(home, "count"), { force: true });
      fakeGit([`1|${err.replace(/\n/g, " ")}|`]);
      const r = run(["git", "push"], { FACTORY_GIT_RETRY_PAUSE: "0" });
      expect(r.status, err).toBe(1);
      expect(calls(), err).toBe(1);
    }
  });

  it("tries again after an HTTP 5xx and after a timeout, and waits a minute for a rate limit", () => {
    for (const err of ["fatal: The requested URL returned error: 502", "error: RPC failed; HTTP 503 curl 22", "fatal: unable to access: TLS handshake timeout", "gh: API rate limit exceeded"]) {
      rmSync(join(home, "count"), { force: true });
      rmSync(join(home, "sleeps"), { force: true });
      fakeGit([`1|${err}|`, "0||ok"]);
      const r = run(["git", "fetch"]);
      expect(r.status, err).toBe(0);
      expect(calls(), err).toBe(2);
      if (/rate limit/.test(err)) expect(sleeps()).toEqual([60]);
    }
  });

  it("makes git end a stalled transfer, and keeps the settings that are already there", () => {
    fakeGit(["0||"]);
    run(["git", "fetch"], { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.x", GIT_CONFIG_VALUE_0: "1", FACTORY_GIT_STALL_SEC: "30" });
    const env = readFileSync(join(home, "env"), "utf8");
    expect(env).toContain("GIT_CONFIG_COUNT=3");
    expect(env).toContain("GIT_CONFIG_KEY_0=core.x");
    expect(env).toContain("GIT_CONFIG_KEY_1=http.lowSpeedLimit");
    expect(env).toContain("GIT_CONFIG_VALUE_1=1000");
    expect(env).toContain("GIT_CONFIG_KEY_2=http.lowSpeedTime");
    expect(env).toContain("GIT_CONFIG_VALUE_2=30");
  });

  it("ignores a setting that is not a number, and needs a command", () => {
    fakeGit(["128|fatal: early EOF|"]);
    const r = run(["git", "fetch"], { FACTORY_GIT_RETRY_TRIES: "many", FACTORY_GIT_RETRY_PAUSE: "0" });
    expect(calls()).toBe(4);
    expect(r.status).toBe(128);
    expect(run([]).status).toBe(2);
  });
});

describe("the clone step", () => {
  const flow = () => parseFlow(readFileSync(flowPath("epic-questions"), "utf8"), flowPath("epic-questions"));
  const step = (workspace: string) =>
    runShellStepAlone({ flow: flow(), stepId: "clone", workspace, runDir: home, runId: "r-1", fakeTools: bin, vars: { github_repo: "acme/app", develop_branch: "develop" } });

  it("fails when the fetch fails after every try, even with a repository that has a valid HEAD", async () => {
    const ws = join(home, "ws");
    mkdirSync(join(ws, ".git"), { recursive: true });
    fakeGit(["128|fatal: early EOF|"]);
    const r = await step(ws);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("could not fetch origin");
    expect(calls()).toBe(4); // the first try and three more, not the `git log` that follows
    expect(readFileSync(join(home, "calls"), "utf8")).not.toContain("log");
  });

  it("goes on when the second fetch works", async () => {
    const ws = join(home, "ws");
    mkdirSync(join(ws, ".git"), { recursive: true });
    fakeGit(["128|fatal: early EOF|", "0||", "0||abc1234 tip"]);
    const r = await step(ws);
    expect(r.exitCode).toBe(0);
    expect(sleeps()).toHaveLength(1);
  });

  it("does not try a failure that waiting cannot fix again", async () => {
    const ws = join(home, "ws");
    mkdirSync(join(ws, ".git"), { recursive: true });
    fakeGit(["128|fatal: Authentication failed for 'https://github.com/acme/app.git/'|"]);
    const r = await step(ws);
    expect(r.exitCode).toBe(1);
    expect(calls()).toBe(1);
  });

  it("clones with gh through the retry when there is no repository yet", async () => {
    const ws = join(home, "ws");
    mkdirSync(ws);
    write("gh", `#!/bin/sh\nn=$(cat "${home}/ghcount" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${home}/ghcount"\n[ "$n" -eq 1 ] && { echo "error: RPC failed; early EOF" >&2; exit 1; }\nmkdir -p .git; exit 0\n`);
    fakeGit(["0||abc1234 tip"]);
    const r = await step(ws);
    expect(r.exitCode).toBe(0);
    expect(readFileSync(join(home, "ghcount"), "utf8").trim()).toBe("2");
  });
});

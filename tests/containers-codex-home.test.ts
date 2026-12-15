// The clean Codex folder of a run container (#1511). Unit tests: the runner's functions on temporary folders, the request, the
// Codex environment and the credential check. The whole chain with the fake Codex is in run-containers.test.ts.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  CODEX_CONFIG_ENTRIES as SERVER_ENTRIES,
  CODEX_CONTAINER_NO_KEY,
  CODEX_HOME_CHANGED,
  CODEX_HOME_CONTAINER_GONE,
  CODEX_PUSH_RULES as SERVER_RULES,
  CODEX_PUSH_RULES_TEXT as SERVER_RULES_TEXT,
  CODEX_PUSH_UNHELD,
  codexResumeRefusal,
  containerCodexHomeId,
  prepareContainerCodex,
} from "../src/agents/codex-home.js";
import { CODEX_CONTAINER_SIGN_IN_STOP, codexModelTargets, codexStepTargets, runCredentials, type CredentialDeps } from "../src/containers/credentials.js";
import { CODEX_HOME_IN_CONTAINER, stepRequest, type StepContainer } from "../src/containers/run-steps.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import type { ToolProfile } from "../src/tool-profile/schema.js";
import {
  CODEX_CONFIG_ENTRIES,
  CODEX_HOME_DIR,
  CODEX_PUSH_RULES,
  CODEX_PUSH_RULES_TEXT,
  acquireCodexLock,
  clearCodexLogin,
  prepareCodexHome,
  runStep,
  validateRequest,
  withCodexLock,
} from "../tools/containers/step-runner.mjs";

const root = realpathSync(mkdtempSync(join(tmpdir(), "scf-codex-home-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** A home with its (not yet made) Codex folder. */
function home() {
  const h = join(root, `h${n++}`);
  mkdirSync(h);
  return { home: h, dir: join(h, ".codex") };
}
const write = (file: string, text = "x") => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

describe("the runner's copies of the server's constants", () => {
  it("are equal", () => {
    expect([...CODEX_CONFIG_ENTRIES]).toEqual([...SERVER_ENTRIES]);
    expect(CODEX_PUSH_RULES).toBe(SERVER_RULES);
    expect(CODEX_PUSH_RULES_TEXT).toBe(SERVER_RULES_TEXT);
    expect(CODEX_HOME_DIR).toBe(CODEX_HOME_IN_CONTAINER);
  });
});

describe("prepareCodexHome", () => {
  it("removes every configuration, skill and sign-in, writes the push rule, and keeps the sessions", () => {
    const { home: h, dir } = home();
    for (const name of CODEX_CONFIG_ENTRIES) write(join(dir, name, "inner"));
    write(join(dir, "auth.json"));
    write(join(dir, ".auth.json.tmp"));
    write(join(dir, "sessions", "s1"));
    write(join(h, ".agents", "skills", "x"));
    expect(prepareCodexHome(dir, false)).toBe(true);
    expect(readdirSync(dir).sort((a, b) => a.localeCompare(b))).toEqual(["rules", "sessions"]);
    expect(readdirSync(join(dir, "rules"))).toEqual([CODEX_PUSH_RULES]);
    expect(readFileSync(join(dir, "rules", CODEX_PUSH_RULES), "utf8")).toBe(CODEX_PUSH_RULES_TEXT);
    expect(statSync(join(dir, "rules", CODEX_PUSH_RULES)).mode & 0o777).toBe(0o600);
    expect(existsSync(join(h, ".agents"))).toBe(false);
  });

  it("writes no push rule when the session may push", () => {
    const { dir } = home();
    expect(prepareCodexHome(dir, true)).toBe(true);
    expect(readdirSync(join(dir, "rules"))).toEqual([]);
  });

  it("removes a link in place of the folder and does not follow it", () => {
    const { dir } = home();
    const other = join(root, `other${n++}`);
    write(join(other, "config.toml"));
    symlinkSync(other, dir);
    expect(prepareCodexHome(dir, false)).toBe(true);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(readdirSync(other)).toEqual(["config.toml"]);
  });

  it("is false when the home is missing or is a link", () => {
    const { home: h, dir } = home();
    expect(prepareCodexHome(join(h, "missing", ".codex"), false)).toBe(false);
    const link = join(root, `link${n++}`);
    symlinkSync(h, link);
    expect(prepareCodexHome(join(link, ".codex"), false)).toBe(false);
    expect(existsSync(dir)).toBe(false);
  });
});

describe("clearCodexLogin", () => {
  it("removes the sign-in and its temp file", () => {
    const { dir } = home();
    write(join(dir, "auth.json"));
    write(join(dir, ".auth.json.tmp"));
    expect(clearCodexLogin(dir)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("is false when the folder was replaced by a link", () => {
    const { dir } = home();
    const other = join(root, `other${n++}`);
    mkdirSync(other);
    symlinkSync(other, dir);
    expect(clearCodexLogin(dir)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("is false when the sign-in cannot be removed", () => {
    const { dir } = home();
    write(join(dir, "auth.json"));
    chmodSync(dir, 0o500);
    cleanups.push(() => chmodSync(dir, 0o700));
    expect(clearCodexLogin(dir)).toBe(false);
  });
});

describe("validateRequest: the Codex folder", () => {
  const raw = (extra: Record<string, unknown>) => {
    const id = "a".repeat(32);
    return { id, text: JSON.stringify({ v: 3, id, cmd: "/bin/sh", args: [], cwd: "/work", env: {}, stdin: "", ...extra }) };
  };
  it("takes exactly { push: boolean }", () => {
    const good = raw({ codexHome: { push: false } });
    expect(validateRequest(good.text, good.id)).toMatchObject({ ok: true, request: { codexHome: { push: false } } });
    const none = raw({});
    expect(validateRequest(none.text, none.id)).toMatchObject({ ok: true });
  });
  it.each([[true], [{}], [{ push: "no" }], [{ push: false, x: 1 }], [[]], [null]])("refuses %j", (bad) => {
    const r = raw({ codexHome: bad });
    expect(validateRequest(r.text, r.id)).toEqual({ ok: false, error: "the Codex folder is not valid" });
  });
});

describe("the Codex lock", () => {
  // the waits below are decided by a promise the test controls, not by the clock: a lock that failed would show in the order
  it("lets one holder in at a time: the second enters only after the first releases", async () => {
    const lock = join(root, `lock${n++}`);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const events: string[] = [];
    const first = withCodexLock(lock, { pollMs: 1 }, async () => {
      events.push("a in");
      await gate;
      events.push("a out");
    });
    const second = withCodexLock(lock, { pollMs: 1 }, async () => {
      events.push("b in");
    });
    open();
    await Promise.all([first, second]);
    expect(events).toEqual(["a in", "a out", "b in"]);
    expect(existsSync(lock)).toBe(false);
  });

  it("ends the wait of a cancelled waiter and leaves the lock with its holder", async () => {
    const lock = join(root, `lock${n++}`);
    const release = await acquireCodexLock(lock, {});
    const controller = new AbortController();
    controller.abort();
    await expect(acquireCodexLock(lock, { signal: controller.signal, pollMs: 1 })).rejects.toThrow(/cancelled/);
    expect(existsSync(lock)).toBe(true);
    release();
    expect(existsSync(lock)).toBe(false);
  });

  it("gives up at the wait limit, and releases when the work fails", async () => {
    const lock = join(root, `lock${n++}`);
    const release = await acquireCodexLock(lock, {});
    await expect(acquireCodexLock(lock, { waitMs: 0, pollMs: 1 })).rejects.toThrow(/waited too long/);
    release();
    await expect(withCodexLock(lock, {}, () => Promise.reject(new Error("work failed")))).rejects.toThrow("work failed");
    expect(existsSync(lock)).toBe(false);
  });

  it("takes over a lock whose owner is gone", async () => {
    const lock = join(root, `lock${n++}`);
    write(join(lock, "owner"), "999999999 left-behind");
    const release = await acquireCodexLock(lock, { pollMs: 1 });
    expect(readFileSync(join(lock, "owner"), "utf8")).toMatch(new RegExp(`^${process.pid} `));
    release();
    expect(existsSync(lock)).toBe(false);
  });

  it("keeps a live lock when a second process competes to take over the same stale lock", async () => {
    const lock = join(root, `lock${n++}`);
    write(join(lock, "owner"), "999999999 left-behind");
    // the first reaper is in the middle of taking over: a competitor tries now and must not remove what the first makes
    let competitor: Promise<unknown> | undefined;
    const release = await acquireCodexLock(lock, {
      pollMs: 1,
      beforeRemove: () => {
        competitor = acquireCodexLock(lock, { waitMs: 0, pollMs: 1 }).then(
          () => "entered",
          (e: Error) => e.message,
        );
      },
    });
    await expect(competitor).resolves.toMatch(/waited too long/);
    expect(readFileSync(join(lock, "owner"), "utf8")).toMatch(new RegExp(`^${process.pid} `));
    release();
    expect(existsSync(lock)).toBe(false);
  });

  it("does not release a lock that another process took over", async () => {
    const lock = join(root, `lock${n++}`);
    const release = await acquireCodexLock(lock, {});
    write(join(lock, "owner"), "1 someone-else");
    release();
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe("1 someone-else");
  });
});

describe("runStep with a Codex folder", () => {
  /** Runs a script as a step with a `codexHome` request; returns the exit code and what the step printed. */
  async function step(script: string, over: { push?: boolean; opts?: Record<string, unknown>; signal?: AbortSignal } = {}) {
    const base = join(root, `s${n++}`);
    const requests = join(base, "requests");
    const results = join(base, "results");
    const work = join(base, "work");
    for (const d of [requests, results, work]) mkdirSync(d, { recursive: true });
    const { home: h, dir } = home();
    const id = randomBytes(16).toString("hex");
    writeFileSync(join(requests, `${id}.json`), JSON.stringify({ v: 3, id, cmd: "/bin/sh", args: ["-c", script], cwd: work, env: { PATH: "/usr/bin:/bin" }, stdin: "", codexHome: { push: over.push ?? false } }));
    const run = (extra: Record<string, unknown> = {}) =>
      runStep({ requestsDir: requests, resultsDir: results, id, secretsDir: "", codexHomeDir: dir, codexLockPollMs: 5, killGraceMs: 100, pollMs: 10, signal: over.signal, ...over.opts, ...extra }) as Promise<number>;
    return { run, dir, home: h, requests, results, id, output: () => readFileSync(join(results, id, "stdout"), "utf8"), result: () => JSON.parse(readFileSync(join(results, id, "exit.json"), "utf8")) as Record<string, unknown> };
  }

  it("gives the step the folder as CODEX_HOME and removes the sign-in it wrote", async () => {
    const s = await step('echo "$CODEX_HOME"; echo tok > "$CODEX_HOME/auth.json"');
    expect(await s.run()).toBe(0);
    expect(s.output().trim()).toBe(s.dir);
    expect(existsSync(join(s.dir, "auth.json"))).toBe(false);
    expect(existsSync(join(s.dir, "rules", CODEX_PUSH_RULES))).toBe(true);
  });

  it("removes the sign-in after a non-zero exit too", async () => {
    const s = await step('echo tok > "$CODEX_HOME/auth.json"; exit 3');
    expect(await s.run()).toBe(3);
    expect(existsSync(join(s.dir, "auth.json"))).toBe(false);
  });

  it("removes the sign-in after a cancellation", async () => {
    const controller = new AbortController();
    const s = await step('echo tok > "$CODEX_HOME/auth.json"; echo up; sleep 30', { signal: controller.signal });
    const done = s.run();
    const until = Date.now() + 10_000;
    while (!existsSync(join(s.dir, "auth.json")) && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    controller.abort();
    await done;
    expect(existsSync(join(s.dir, "auth.json"))).toBe(false);
    expect(existsSync(join(s.dir, "..", ".codex.lock"))).toBe(false);
  });

  it("fails the step, with no secret in the text, when the sign-in cannot be removed (the folder became a link)", async () => {
    const other = join(root, `elsewhere${n++}`);
    mkdirSync(other);
    const s = await step('rm -rf "$CODEX_HOME"; ln -s "' + other + '" "$CODEX_HOME"; echo tok-secret-value > "$CODEX_HOME/auth.json"');
    expect(await s.run()).toBe(125);
    const result = s.result();
    expect(String(result.error)).toBe("the Codex sign-in could not be removed in the run container");
    expect(JSON.stringify(result)).not.toContain("tok-secret-value");
    expect(existsSync(join(s.dir, "..", ".codex.lock"))).toBe(false);
  });

  it("fails with 125 and the error in exit.json when the folder cannot be made, and takes no lock for good", async () => {
    // the home is a link: the folder is not made, and the lock that was taken is released
    const target = join(root, `target${n++}`);
    const linked = join(root, `linked${n++}`);
    mkdirSync(target);
    symlinkSync(target, linked);
    const s = await step("true", { opts: { codexHomeDir: join(linked, ".codex") } });
    expect(await s.run()).toBe(125);
    expect(s.result().error).toBe("the clean Codex folder could not be made in the run container");
    expect(readdirSync(target)).toEqual([]);
  });

  it("does not touch the Codex folder while another Codex step holds its lock", async () => {
    const s = await step('echo ran > "$CODEX_HOME/ran"');
    const release = await acquireCodexLock(`${s.dir}.lock`, {});
    // the wait is over at once (no clock involved): the step fails before its folder is made or its process starts
    expect(await s.run({ codexLockWaitMs: 0 })).toBe(125);
    expect(String(s.result().error)).toMatch(/waited too long/);
    expect(existsSync(s.dir)).toBe(false);
    release();
  });
});

describe("stepRequest for a Codex step", () => {
  function container(over: Partial<StepContainer> = {}): StepContainer {
    const runDir = join(root, `run${n++}`);
    const workspace = join(runDir, "workspace");
    mkdirSync(workspace, { recursive: true });
    return {
      runId: "r1",
      runDir,
      requestsDir: join(runDir, "q"),
      resultsDir: join(runDir, "r"),
      roots: [{ host: workspace, target: "/work" }],
      relayScript: join(runDir, "relay.mjs"),
      client: { request: () => Promise.reject(new Error("not used")) },
      commands: "name",
      ...over,
    };
  }
  const input = (c: StepContainer, env: Record<string, string>) => ({ cmd: "codex", args: [], cwd: join(c.runDir, "workspace"), env, stdin: "" });

  it("sets CODEX_HOME in the container and names the folder request, whatever CODEX_HOME the server had", () => {
    const c = container({ codexHome: { push: false } });
    const r = stepRequest(c, "a".repeat(32), input(c, { CODEX_HOME: join(root, "personal", ".codex") })) as { env: Record<string, string>; codexHome: unknown };
    expect(r.env.CODEX_HOME).toBe(CODEX_HOME_IN_CONTAINER);
    expect(r.codexHome).toEqual({ push: false });
  });

  it("still refuses a folder of the run that the container does not have, for any other step", () => {
    const c = container();
    expect(() => stepRequest(c, "a".repeat(32), input(c, { CODEX_HOME: join(c.runDir, "home", ".codex") }))).toThrow(/folder of the run/);
    expect(() => stepRequest(c, "a".repeat(32), input(c, { X: join(c.runDir, "sign-in", "a") }))).toThrow(/folder of the run/);
    expect("codexHome" in stepRequest(c, "a".repeat(32), input(c, {}))).toBe(false);
  });
});

describe("the Codex environment of a run container", () => {
  const profile = { version: 1 } as unknown as ToolProfile;
  const base = (over: Partial<Parameters<typeof prepareContainerCodex>[0]> = {}) => {
    const runDir = join(root, `cr${n++}`);
    mkdirSync(runDir);
    return { runDir, env: { CODEX_API_KEY: "fake-key-for-tests" }, local: false, isolated: false, sandbox: "workspace-write" as const, profile, ...over };
  };

  it("names the folder request and drops CODEX_HOME", () => {
    const made = prepareContainerCodex(base({ env: { CODEX_API_KEY: "fake-key-for-tests", CODEX_HOME: "/somewhere" } }));
    expect("refused" in made).toBe(false);
    if ("refused" in made) return;
    expect(made.containerHome).toEqual({ push: false });
    expect(made.env.CODEX_HOME).toBeUndefined();
    expect(made.cleanEnv).toBe(true);
    expect(made.done()).toBe("none");
  });

  it("refuses with no key, and counts that as an access failure", () => {
    expect(prepareContainerCodex(base({ env: {} }))).toEqual({ refused: CODEX_CONTAINER_NO_KEY, access: true });
  });

  it("takes OPENAI_API_KEY alone, and a local model with no key", () => {
    expect("refused" in prepareContainerCodex(base({ env: { OPENAI_API_KEY: "fake-key-for-tests" } }))).toBe(false);
    expect("refused" in prepareContainerCodex(base({ env: {}, local: true }))).toBe(false);
  });

  it("refuses bypassPermissions with no sandbox and no push", () => {
    expect(prepareContainerCodex(base({ sandbox: "danger-full-access" }))).toEqual({ refused: CODEX_PUSH_UNHELD });
  });

  it("gives the folder id of the container, and resumes only in the same container", () => {
    expect(containerCodexHomeId("2026-01-01T00:00:00.000Z")).toBe("container:2026-01-01T00:00:00.000Z");
    expect(containerCodexHomeId(undefined)).toBe("container:unknown");
    expect(codexResumeRefusal("container:a", "container:a")).toBeUndefined();
    expect(codexResumeRefusal("container:a", "container:b")).toBe(CODEX_HOME_CONTAINER_GONE);
    expect(codexResumeRefusal("run", "container:b")).toBe(CODEX_HOME_CHANGED);
  });
});

describe("the sign-in check of a run with a Codex step", () => {
  const cfg = (): Config => ConfigSchema.parse({ protected_branches: [] });
  const flow = (steps: string, name = "t") => parseFlow(`name: ${name}\nsteps:\n${steps}`);
  const CODEX = flow("  - {id: a, type: claude, agent: codex, prompt: x}", "codex");
  const flows: Record<string, ReturnType<typeof flow>> = { codex: CODEX, outer: flow("  - {id: a, type: flow, flow: codex}", "outer") };
  const load = (name: string) => {
    const f = flows[name];
    if (!f) throw new Error("no such flow");
    return { flow: f, path: `/flows/${name}.yaml` };
  };
  const stopOf = async (over: Partial<CredentialDeps> = {}, env: NodeJS.ProcessEnv = {}) => {
    let asked = 0;
    const r = await runCredentials({
      runId: "r-codex",
      config: cfg(),
      flow: CODEX,
      repo: "/repo",
      vars: { github_repo: "acme/app" },
      env,
      readToken: () => undefined,
      repoToken: async () => ({ token: "fake-github-token-for-tests" }) as { token: string } | { none: string; signIn?: boolean },
      visibility: async () => (asked++, "private" as const),
      load,
      codexCheck: true,
      ...over,
    });
    return { stop: r.stop, asked };
  };

  it("stops when no key is set, and not when OPENAI_API_KEY or CODEX_API_KEY is", async () => {
    expect((await stopOf()).stop).toBe(CODEX_CONTAINER_SIGN_IN_STOP);
    expect((await stopOf({}, { OPENAI_API_KEY: "fake-openai-key-for-tests" })).stop).toBeUndefined();
    expect((await stopOf({}, { CODEX_API_KEY: "fake-codex-key-for-tests" })).stop).toBeUndefined();
  });

  it("the stop message names every way to fix it and holds no secret", async () => {
    for (const part of ["OPENAI_API_KEY", "CODEX_API_KEY", "AI account", "run containers off"]) {
      expect(CODEX_CONTAINER_SIGN_IN_STOP).toContain(part);
    }
    expect(CODEX_CONTAINER_SIGN_IN_STOP).not.toContain("fake-openai-key-for-tests");
    expect(CODEX_CONTAINER_SIGN_IN_STOP).not.toContain("fake-codex-key-for-tests");
    expect((await stopOf()).stop).toBe(CODEX_CONTAINER_SIGN_IN_STOP);
  });

  it("does not stop without codexCheck (a run with work behind it)", async () => {
    expect((await stopOf({ codexCheck: false })).stop).toBeUndefined();
  });

  it("does not ask for the visibility of the repository once it has a reason to stop", async () => {
    const r = await stopOf({ repoToken: async () => ({ none: "no token", signIn: true }) });
    expect(r.stop).toBe(CODEX_CONTAINER_SIGN_IN_STOP);
    expect(r.asked).toBe(0);
  });

  it("stops for a Codex step of a sub-flow", async () => {
    expect((await stopOf({ flow: flows.outer! })).stop).toBe(CODEX_CONTAINER_SIGN_IN_STOP);
  });

  it("does not count a step that may be skipped, or a Codex fallback", () => {
    const skip = flow("  - {id: a, type: claude, agent: codex, skip_if_signed_out: true, prompt: x}");
    expect(codexStepTargets(skip, cfg(), "/repo", load)).toEqual([]);
    const claudeOnly = flow("  - {id: a, type: claude, prompt: x}");
    expect(codexStepTargets(claudeOnly, cfg(), "/repo", load)).toEqual([]);
    expect(codexStepTargets(CODEX, cfg(), "/repo", load)).toHaveLength(1);
  });

  it("stops for a Codex step that a router rule sends to Codex on a later visit", async () => {
    const later = ConfigSchema.parse({ protected_branches: [], router: { rules: [{ step: "^a$", min_visit: 2, model: "codex" }] } });
    const claudeFirst = flow("  - {id: a, type: claude, prompt: x}", "later");
    expect(codexStepTargets(claudeFirst, later, "/repo", load).map((t) => t.agent)).toEqual(["codex"]);
    const r = await runCredentials({ runId: "r-later", config: later, flow: claudeFirst, repo: "/repo", vars: { github_repo: "acme/app" }, env: {}, readToken: () => undefined, repoToken: async () => ({ token: "fake-github-token-for-tests" }), load, codexCheck: true });
    expect(r.stop).toBe(CODEX_CONTAINER_SIGN_IN_STOP);
  });

  it("does not stop for a local provider", () => {
    const config = ConfigSchema.parse({ protected_branches: [], providers: { ollama: { kind: "ollama" } } });
    const local = flow("  - {id: a, type: claude, agent: codex, model: 'ollama:qwen3-coder', prompt: x}");
    expect(codexStepTargets(local, config, "/repo", load)).toEqual([]);
  });
});

describe("the model check of a run with a Codex step (#1516)", () => {
  const KEY = { OPENAI_API_KEY: "fake-openai-key-for-tests" };
  const cfg = (extra: Record<string, unknown> = {}): Config => ConfigSchema.parse({ protected_branches: [], ...extra });
  const flow = (steps: string, name = "t") => parseFlow(`name: ${name}\nsteps:\n${steps}`);
  const WRONG = flow("  - {id: a, type: claude, agent: codex, model: gpt-5-codex, prompt: x}", "wrong");
  const flows: Record<string, ReturnType<typeof flow>> = { wrong: WRONG, outer: flow("  - {id: a, type: flow, flow: wrong}", "outer") };
  const load = (name: string) => {
    const f = flows[name];
    if (!f) throw new Error("no such flow");
    return { flow: f, path: `/flows/${name}.yaml` };
  };
  const stopOf = async (f: ReturnType<typeof flow>, over: Partial<CredentialDeps> = {}, env: NodeJS.ProcessEnv = KEY) =>
    (await runCredentials({ runId: "r-model", config: cfg(), flow: f, repo: "/repo", vars: { github_repo: "acme/app" }, env, readToken: () => undefined, repoToken: async () => ({ token: "fake-github-token-for-tests" }), load, codexCheck: true, ...over })).stop;

  it("stops a step with a model OpenAI refuses, and names it", async () => {
    const stop = await stopOf(WRONG);
    expect(stop).toContain("gpt-5-codex");
    expect(stop).toContain("roles.reviewer");
    expect(stop).not.toMatch(/containers off/i);
  });

  it("stops also a step that may be skipped, and a step of a sub-flow", async () => {
    const skip = flow("  - {id: a, type: claude, agent: codex, model: gpt-5, skip_if_signed_out: true, prompt: x}");
    expect(await stopOf(skip)).toContain("gpt-5");
    expect(await stopOf(flows.outer!)).toContain("gpt-5-codex");
  });

  it("stops for a role setting with a refused model on a reviewer step", async () => {
    const review = flow("  - {id: a, type: claude, agent_role: reviewer, permission_mode: dontAsk, prompt: x}");
    expect(await stopOf(review, { roles: { reviewer: "codex:gpt-5-codex" } })).toContain("gpt-5-codex");
  });

  it("stops for a configured Codex fallback with a refused model", async () => {
    const claudeOnly = flow("  - {id: a, type: claude, prompt: x}");
    expect(await stopOf(claudeOnly, { config: cfg({ router: { fallback: ["codex:gpt-5-codex"] } }) })).toContain("gpt-5-codex");
  });

  it("does not stop for the default model, no model or a current model", async () => {
    expect(await stopOf(flow("  - {id: a, type: claude, agent: codex, model: gpt-6.3-astra, prompt: x}"))).toBeUndefined();
    expect(await stopOf(flow("  - {id: a, type: claude, agent: codex, prompt: x}"))).toBeUndefined();
  });

  it("does not stop for a stale Codex fallback when the flow has no agent step", async () => {
    const shell = flow("  - {id: s, type: shell, run: 'echo ok'}");
    expect(await stopOf(shell, { config: cfg({ router: { fallback: ["codex:gpt-5-codex"] } }) })).toBeUndefined();
  });

  it("does not stop for a stale Codex fallback when rate-limit fallbacks are off", async () => {
    const claudeOnly = flow("  - {id: a, type: claude, prompt: x}");
    const off = cfg({ router: { fallback: ["codex:gpt-5-codex"], fallback_on: ["budget"] } });
    expect(await stopOf(claudeOnly, { config: off })).toBeUndefined();
  });

  it("does not stop without codexCheck (a run with work behind it)", async () => {
    expect(await stopOf(WRONG, { codexCheck: false })).toBeUndefined();
  });

  it("with no key, the sign-in stop comes first", async () => {
    expect(await stopOf(WRONG, {}, {})).toBe(CODEX_CONTAINER_SIGN_IN_STOP);
  });

  it("codexModelTargets counts a step that may be skipped, codexStepTargets does not", () => {
    const skip = flow("  - {id: a, type: claude, agent: codex, model: gpt-5, skip_if_signed_out: true, prompt: x}");
    expect(codexStepTargets(skip, cfg(), "/repo", load)).toEqual([]);
    expect(codexModelTargets(skip, cfg(), "/repo", load)).toHaveLength(1);
  });
});

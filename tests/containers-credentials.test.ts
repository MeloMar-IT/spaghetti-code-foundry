// The credentials a run container gets (#1452): which ones, from where, and that no value reaches a line. Unit tests: every source is injected.
import { afterEach, describe, expect, it, vi } from "vitest";
import { codexStepTargets, containerRepoVisibility, type CredentialDeps,flowAgentTargets,releaseRunCredentials, runCredentials, runTools } from "../src/containers/credentials.js";
import { redactText } from "../src/credentials/redact.js";
import { containerSignInEnv } from "../src/engine/short-env.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";

const cfg = (over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ protected_branches: [], ...over });
const flow = (steps: string, name = "t") => parseFlow(`name: ${name}\nsteps:\n${steps}`);

// clearly fake values: none is shaped like a real token
const STORED = "fake-stored-claude-token-0001";
const ENV_TOKEN = "fake-env-claude-token-0002";
const OPENAI = "fake-openai-key-value-0003";
const ACCOUNT = "fake-account-secret-value-0004";
const KEY = "fake-provider-key-value-0005";
const GH = "fake-github-app-token-0006";
const ALL = [STORED, ENV_TOKEN, OPENAI, ACCOUNT, KEY, GH];

const SHELL = flow('  - {id: a, type: shell, run: "true"}', "shell");
const CLAUDE = flow("  - {id: a, type: claude, prompt: x}", "claude");
const CODEX = flow("  - {id: a, type: claude, agent: codex, prompt: x}", "codex");

const flows: Record<string, ReturnType<typeof flow>> = { shell: SHELL, claude: CLAUDE, codex: CODEX, loop: flow("  - {id: a, type: flow, flow: loop}", "loop") };
const load = (name: string) => {
  const f = flows[name];
  if (!f) throw new Error("no such flow");
  return { flow: f, path: `/flows/${name}.yaml` };
};

const ids = (c: { credentials: { id: string }[] }) => c.credentials.map((x) => x.id);

function deps(over: Partial<CredentialDeps> = {}) {
  const readToken = vi.fn(() => STORED as string | undefined);
  const repoToken = vi.fn(async () => ({ token: GH }) as { token: string } | { none: string });
  const d: CredentialDeps = { runId: "r1", config: cfg(), flow: CLAUDE, repo: "/repo", vars: { github_repo: "acme/app" }, env: {}, readToken, repoToken, load, ...over };
  return { d, readToken, repoToken };
}

afterEach(() => releaseRunCredentials("r1"));

describe("the sign-in step stop (#2078)", () => {
  const PUSH = flow('  - {id: push, type: shell, repo_access: true, run: "true"}', "push");
  it("sets the stop only when githubSteps is given", async () => {
    const find = vi.fn(() => undefined);
    const stopped = await runCredentials(deps({ flow: PUSH, githubSteps: { owner: "u1", source: undefined, find } }).d);
    expect(stopped.stop).toContain("GitHub App or a stored token");
    releaseRunCredentials("r1");
    expect((await runCredentials(deps({ flow: PUSH }).d)).stop).toBeUndefined();
  });

  it("keeps an earlier private-repository stop and looks nothing up", async () => {
    const find = vi.fn(() => undefined);
    const { d } = deps({
      flow: PUSH,
      githubSteps: { owner: "u1", source: undefined, find },
      repoToken: async () => ({ none: "no sign-in", signIn: true }),
      visibility: async () => "private",
    });
    const c = await runCredentials(d);
    expect(c.stop).toContain("the repository is private");
    expect(find).not.toHaveBeenCalled();
  });
});

describe("the agent sign-in of a run container", () => {
  it("gives a shell-only flow none, and reads no token", async () => {
    const { d, readToken } = deps({ flow: SHELL });
    const c = await runCredentials(d);
    expect(ids(c)).toEqual(["github"]);
    expect(readToken).not.toHaveBeenCalled();
  });

  it("gives a Claude flow the stored token, and a Codex flow the key of its variable", async () => {
    expect((await runCredentials(deps().d)).credentials).toContainEqual({ id: "claude", value: STORED });
    const codex = await runCredentials(deps({ flow: CODEX, env: { OPENAI_API_KEY: OPENAI } }).d);
    expect(codex.credentials).toContainEqual({ id: "codex", value: OPENAI });
    expect(ids(codex)).not.toContain("claude");
  });

  it("prefers the server's token variable to the stored token, and does not read the Keychain then", async () => {
    const { d, readToken } = deps({ env: { CLAUDE_CODE_OAUTH_TOKEN: ENV_TOKEN } });
    expect((await runCredentials(d)).credentials).toContainEqual({ id: "claude", value: ENV_TOKEN });
    expect(readToken).not.toHaveBeenCalled();
  });

  it("prefers the owner's AI account to the stored token", async () => {
    const readAccount = vi.fn(() => ({ id: "a1", name: "Team", kind: "claude-oauth-token" as const, secret: ACCOUNT }));
    const { d } = deps({ accounts: { claude: "a1" } as never, readAccount });
    const c = await runCredentials(d);
    expect(c.credentials).toContainEqual({ id: "claude", value: ACCOUNT });
    expect(c.credentials.map((x) => x.value)).not.toContain(STORED);
  });

  it("gives an unreadable AI account no credential and says so", async () => {
    const readAccount = () => {
      throw new Error("gone");
    };
    const c = await runCredentials(deps({ accounts: { claude: "a1" } as never, readAccount }).d);
    expect(ids(c)).toEqual(["github"]);
    expect(c.lines.join("\n")).toContain("AI account");
  });

  it("counts an agent step of a sub-flow, a provider of a later visit and a fallback; a flow that loads itself ends", async () => {
    const outer = flow("  - {id: a, type: flow, flow: codex}");
    expect(ids(await runCredentials(deps({ flow: outer, env: { OPENAI_API_KEY: OPENAI } }).d))).toContain("codex");

    const later = cfg({ router: { rules: [{ step: "a", min_visit: 2, model: "codex" }] } });
    const c = await runCredentials(deps({ config: later, env: { OPENAI_API_KEY: OPENAI } }).d);
    expect(ids(c)).toEqual(expect.arrayContaining(["claude", "codex"]));

    const fallback = cfg({ router: { fallback: ["codex"] } });
    expect(ids(await runCredentials(deps({ config: fallback, env: { OPENAI_API_KEY: OPENAI } }).d))).toContain("codex");

    expect(flowAgentTargets(flow("  - {id: a, type: flow, flow: loop}"), cfg(), "/repo", load)).toEqual([]);
  });

  it("counts both a max_risk rule's model and the step's own, before a run has a score", async () => {
    const config = cfg({ router: { rules: [{ step: "a", max_risk: 30, model: "codex" }] } });
    const c = await runCredentials(deps({ config, env: { OPENAI_API_KEY: OPENAI } }).d);
    expect(ids(c)).toEqual(expect.arrayContaining(["claude", "codex"]));
    expect(codexStepTargets(CLAUDE, config, "/repo", load).map((t) => t.label)).toEqual(["codex:openai"]);
  });

  it("counts the else model of the rule that matches a step, and keeps the rule's model when `else` is bad", () => {
    const config = cfg({ router: { rules: [{ step: "^a$", model: "ollama:q", else: "codex" }] } });
    expect(flowAgentTargets(CLAUDE, config, "/repo", load).map((t) => t.label)).toEqual(expect.arrayContaining(["claude:ollama:q", "codex:openai"]));
    expect(runTools({ flow: CLAUDE, config, repo: "/repo", load })).toContain("codex");
    const bad = cfg({ router: { rules: [{ step: "^a$", model: "ollama:q", else: "claude:openai" }] } });
    expect(flowAgentTargets(CLAUDE, bad, "/repo", load).map((t) => t.label)).toEqual(["claude:ollama:q"]);
  });

  it("gives a local provider nothing, and a provider with api_key_env its own variable", async () => {
    const local = flow("  - {id: a, type: claude, model: ollama:qwen, prompt: x}");
    const l = await runCredentials(deps({ flow: local, env: { OPENAI_API_KEY: OPENAI } }).d);
    expect(ids(l)).toEqual(["github"]);
    const conf = cfg({ providers: { proxy: { kind: "anthropic-compatible", base_url: "https://example.invalid", api_key_env: "PROXY_KEY_VAR" } } });
    const f = flow("  - {id: a, type: claude, provider: proxy, prompt: x}");
    const c = await runCredentials(deps({ flow: f, config: conf, env: { PROXY_KEY_VAR: KEY } }).d);
    expect(c.credentials).toContainEqual({ id: "provider-1", value: KEY });
  });

  it("skips a value a container cannot hold, with a line", async () => {
    const c = await runCredentials(deps({ env: { CLAUDE_CODE_OAUTH_TOKEN: "short" } }).d);
    expect(ids(c)).toEqual(["github"]);
    expect(c.lines.join("\n")).toContain("cannot be given to a container");
  });

  it("gives two targets with the same value one entry", async () => {
    const f = flow("  - {id: a, type: claude, prompt: x}\n  - {id: b, type: claude, agent: codex, prompt: x}");
    const c = await runCredentials(deps({ flow: f, env: { OPENAI_API_KEY: OPENAI, CODEX_API_KEY: OPENAI } }).d);
    expect(c.credentials.filter((x) => x.value === OPENAI)).toHaveLength(1);
  });
});

describe("the GitHub token of a run container", () => {
  it("is not asked for when the run has no repository", async () => {
    const { d, repoToken } = deps({ vars: {} });
    const c = await runCredentials(d);
    expect(ids(c)).not.toContain("github");
    expect(repoToken).not.toHaveBeenCalled();
    expect(c.lines.join("\n")).toContain("no GitHub token: the run has no repository");
  });

  it("is given as `github`, or explained in a line when there is none", async () => {
    expect(await runCredentials(deps({ flow: SHELL }).d)).toMatchObject({ credentials: [{ id: "github", value: GH }], lines: expect.arrayContaining(["GitHub token (read-only, the run's repository)"]) });
    const none = await runCredentials(deps({ flow: SHELL, repoToken: async () => ({ none: "the repository signs in with a personal token, which cannot be limited to reading" }) }).d);
    expect(none.credentials).toEqual([]);
    expect(none.lines).toContain("no GitHub token: the repository signs in with a personal token, which cannot be limited to reading");
    expect(none.lines).toContain("the run container got no credentials");
    const broken = await runCredentials(
      deps({
        flow: SHELL,
        repoToken: async () => {
          throw new Error(GH);
        },
      }).d,
    );
    expect(broken.credentials).toEqual([]);
    expect(broken.lines.join("\n")).not.toContain(GH);
  });
});

describe("the sign-in an admin's step gets in a run container", () => {
  const source = { ANTHROPIC_API_KEY: STORED, CLAUDE_CODE_OAUTH_TOKEN: ENV_TOKEN, OPENAI_API_KEY: OPENAI, CODEX_API_KEY: OPENAI, CLAUDE_CONFIG_DIR: "/host/claude", HOME: "/host" };

  it("gives a Claude step on anthropic the server's sign-in variables, and nothing else of the server", () => {
    expect(containerSignInEnv({ A: "1" }, { agent: "claude", kind: "anthropic" }, source)).toEqual({ A: "1", ANTHROPIC_API_KEY: STORED, CLAUDE_CODE_OAUTH_TOKEN: ENV_TOKEN });
  });

  it("gives a Codex step on a local provider none of the cloud keys", () => {
    expect(containerSignInEnv({ A: "1" }, { agent: "codex", kind: "ollama" }, source)).toEqual({ A: "1" });
    expect(containerSignInEnv({ A: "1" }, { agent: "codex", kind: "openai" }, source)).toEqual({ A: "1", OPENAI_API_KEY: OPENAI, CODEX_API_KEY: OPENAI });
    expect(containerSignInEnv({}, { agent: "claude", kind: "anthropic-compatible" }, source)).toEqual({});
  });

  it("keeps a variable the step's environment already has or removed", () => {
    const out = containerSignInEnv({ ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: "mine" }, { agent: "claude", kind: "anthropic" }, source);
    expect(out).toEqual({ ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: "mine" });
  });
});

describe("the lines and the hidden values", () => {
  it("name the kinds and never a value", async () => {
    const { d } = deps({ flow: flow("  - {id: a, type: claude, prompt: x}\n  - {id: b, type: claude, agent: codex, prompt: x}"), env: { OPENAI_API_KEY: OPENAI, CLAUDE_CODE_OAUTH_TOKEN: ENV_TOKEN } });
    const c = await runCredentials(d);
    expect(c.lines).toContain("agent sign-in for claude (anthropic)");
    expect(c.lines).toContain("agent sign-in for codex (openai)");
    for (const v of ALL) expect(c.lines.join("\n")).not.toContain(v);
  });

  it("hides the values in output until the run's credentials are released", async () => {
    await runCredentials(deps({ flow: SHELL }).d);
    expect(redactText(`token ${GH} end`)).not.toContain(GH);
    releaseRunCredentials("r1");
    expect(redactText(`token ${GH} end`)).toContain(GH);
  });
});

describe("the tools the run image must have (#1465)", () => {
  const tools = (over: Partial<Parameters<typeof runTools>[0]> = {}) => runTools({ flow: CLAUDE, config: cfg(), repo: "/repo", load, ...over });

  it("is git and gh for a shell-only flow, and adds the agent a step uses", () => {
    expect(tools({ flow: SHELL })).toEqual(["git", "gh"]);
    expect(tools({ flow: CLAUDE })).toEqual(["claude", "git", "gh"]);
    expect(tools({ flow: CODEX })).toEqual(["codex", "git", "gh"]);
  });

  it("counts a sub-flow and a fallback", () => {
    expect(tools({ flow: flow("  - {id: a, type: flow, flow: codex}") })).toEqual(["codex", "git", "gh"]);
    expect(tools({ config: cfg({ router: { fallback: ["codex"] } }) })).toEqual(["claude", "codex", "git", "gh"]);
  });

  it("asks for git and gh only when the walk fails", () => {
    const broken = (): never => {
      throw new Error("cannot load");
    };
    expect(tools({ flow: flow("  - {id: a, type: flow, flow: codex}"), load: broken })).toEqual(["git", "gh"]);
  });
});

describe("a private repository without a GitHub token (#1508)", () => {
  const REASON = "the repository signs in with a personal token, which cannot be limited to reading";
  const noToken = async () => ({ none: REASON, signIn: true as const });
  const run = (over: Partial<CredentialDeps>) => runCredentials(deps({ flow: SHELL, repoToken: noToken, ...over }).d);

  it("says why the run must stop, and what to do, when the repository is private", async () => {
    const c = await run({ visibility: async () => "private" });
    expect(c.stop).toContain(REASON);
    expect(c.stop).toContain("GitHub App");
    expect(c.stop).toContain("switch run containers off");
    expect(c.lines).toContain(`no GitHub token: ${REASON}`);
  });

  it("goes on when the visibility is not known or the lookup fails", async () => {
    expect((await run({ visibility: async () => "unknown" })).stop).toBeUndefined();
    const failing = async (): Promise<"private"> => {
      throw new Error("offline");
    };
    expect((await run({ visibility: failing })).stop).toBeUndefined();
  });

  it("asks nothing with a token, without a repository, for another reason, or without a lookup", async () => {
    const visibility = vi.fn(async () => "private" as const);
    expect((await run({ visibility, repoToken: async () => ({ token: GH }) })).stop).toBeUndefined();
    expect((await run({ visibility, vars: {} })).stop).toBeUndefined();
    expect((await run({ visibility, repoToken: async () => ({ none: "a policy refused reading this repository" }) })).stop).toBeUndefined();
    expect(visibility).not.toHaveBeenCalled();
    expect((await run({})).stop).toBeUndefined();
  });

  it("does not look up a local, empty or malformed name", async () => {
    const fetchFake = vi.fn<typeof fetch>();
    const ghFake = vi.fn(async () => "true");
    for (const github_repo of ["local:app-0123abcd", "", "not a repo", "a/b/c", "--hostname=x"]) {
      expect(await containerRepoVisibility({ vars: { github_repo } }, cfg(), { fetch: fetchFake, gh: ghFake, env: {} }), github_repo).toBe("unknown");
    }
    expect(fetchFake).not.toHaveBeenCalled();
    expect(ghFake).not.toHaveBeenCalled();
  });
});

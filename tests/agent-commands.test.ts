import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { liveLogFile } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";

// Only for the tests of the Keychain guard: run.ts looks for the wrapper in this folder when it is set.
const toolsDir = vi.hoisted(() => ({ override: undefined as string | undefined }));
vi.mock("../src/engine/guards.js", async (original) => {
  const real = await original<typeof import("../src/engine/guards.js")>();
  return {
    ...real,
    get TOOLS_DIR() {
      return toolsDir.override ?? real.TOOLS_DIR;
    },
  };
});

// Steps with allow_commands, run by the fake claude (RUN <command>) with fake image tools on the PATH. No time is waited for.

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const cfg = (): Config => ConfigSchema.parse({ protected_branches: [] });

let tmp: string;
let repo: string;
let runsDir: string;
let tools: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "factory-cmds-"));
  repo = join(tmp, "repo");
  runsDir = join(tmp, "runs");
  tools = join(tmp, "tools");
  mkdirSync(repo);
  mkdirSync(tools);
  const fake = (name: string, body: string) => {
    writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(tools, name), 0o755);
  };
  fake("magick", 'cp "$1" "$2"');
  fake("cwebp", 'cp "$1" "$3"');
  // a fake Keychain: no test reaches the real `security`
  fake("security", `echo "$*" >> "${join(tmp, "security.log")}"`);
  writeFileSync(join(repo, "photo.jpg"), "jpeg");
  vi.stubEnv("PATH", `${tools}${delimiter}${process.env.PATH}`);
});
afterEach(() => {
  toolsDir.override = undefined;
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const lines = (prompt: string) => prompt.split("\n").map((l) => `      ${l}`).join("\n");
const flow = (prompt: string, extra = "", more = "") => `name: t
workspace: inplace
steps:
  - id: a
    type: claude
    prompt: |
${lines(prompt)}
${extra}${more}`;
const start = (yaml: string) => runFlow(parseFlow(yaml), { task: "t", repo, runsDir, claudeBin, config: cfg() });

describe("allow_commands: read_only", () => {
  const readOnly = "    allow_commands: [read_only]\n";
  const SECRET = "fake-test-value";
  // Only the integration case below needs a real repository and a bare origin; the refusal cases need neither.
  const gitRepo = () => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: repo, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-q", "-m", "first commit");
    git("init", "-q", "--bare", join(tmp, "origin.git"));
    git("remote", "add", "origin", join(tmp, "origin.git"));
  };
  beforeEach(() => {
    writeFileSync(join(repo, "target.txt"), "keep me\n");
    writeFileSync(join(tools, "gh"), `#!/bin/sh\necho "$1 $2" >> '${join(tmp, "gh-calls")}'\n`);
    chmodSync(join(tools, "gh"), 0o755);
  });

  it("runs read-only git and gh checks without a denial", async () => {
    gitRepo();
    const s = await start(flow("RUN git log -1 --format=%s > log.txt\nRUN git ls-remote origin\nRUN gh run list", readOnly));
    expect(s.status).toBe("succeeded");
    expect(s.history[0]!.denied).toBeUndefined();
    expect(readFileSync(join(repo, "log.txt"), "utf8")).toBe("first commit\n");
    expect(readFileSync(join(tmp, "gh-calls"), "utf8")).toBe("run list\n");
  });

  it("records gate refusals without secrets and goes on without the marker", async () => {
    const s = await start(flow(`RUN git log --output=target.txt\nRUN gh api -X POST x\nRUN gh api -H "Authorization: ${SECRET}" x`, readOnly));
    expect(s.status).toBe("succeeded");
    expect(s.history[0]!.denied).toEqual(["Bash: git log --output=target.txt", "Bash: gh api -X POST x", "Bash: gh api -H Authorization: *** x"]);
    expect(JSON.stringify(s.history[0]!.denied)).not.toContain(SECRET);
    expect(readFileSync(join(repo, "target.txt"), "utf8")).toBe("keep me\n");
    expect(existsSync(join(tmp, "gh-calls"))).toBe(false);
  });

  it("stops on a gate refusal with the marker", async () => {
    const s = await start(flow("RUN git log --output=x\nSAY REFUSED_COMMAND: git log --output=x", readOnly));
    expect(s.status).toBe("stopped");
    expect(s.reason).toContain("git log --output=x");
  });
});

describe("allow_commands: images", () => {
  const images = "    allow_commands: [images]\n";

  it("lets the step make a png and a webp, and the next step sees them", async () => {
    const s = await start(
      flow("RUN magick photo.jpg photo.png\nRUN cwebp photo.jpg -o photo.webp", images, "  - {id: check, type: shell, run: test -s photo.png && test -s photo.webp}\n"),
    );
    expect(s.status).toBe("succeeded");
    expect(s.history[0]!.denied).toBeUndefined();
    expect(existsSync(join(repo, "photo.webp"))).toBe(true);
    // the wrappers and logs of the attempt are gone
    expect(readdirSync(join(s.runDir, "image-bin"))).toEqual([]);
    expect(readdirSync(join(s.runDir, "image-log"))).toEqual([]);
  });

  it("still refuses a command outside the set, and records it", async () => {
    const s = await start(flow("RUN curl https://example.test", images));
    expect(s.status).toBe("succeeded");
    expect(s.history[0]!.denied).toEqual(["Bash: curl https://example.test"]);
  });

  it("stops when the gate refuses a path outside the workspace, even if the step answers ok", async () => {
    const s = await start(flow("RUN magick /etc/hosts out.png", images));
    expect(s.status).toBe("stopped");
    expect(existsSync(join(repo, "out.png"))).toBe(false);
    expect(s.reason).toContain("magick /etc/hosts out.png");
    expect(s.history).toHaveLength(1);
    expect(s.history[0]!.denied).toEqual(["Bash: magick /etc/hosts out.png"]);
  });

  it("names the line of the story that asks for the refused command (#1088)", async () => {
    const story = "### Acceptance criteria\\n- [ ] with stress --cpu 8 running alongside, the test passes\\n";
    const yaml = flow("RUN stress --cpu 8\nSAY REFUSED_COMMAND: stress --cpu 8", images).replace("steps:\n", `steps:\n  - {id: story, type: shell, run: "printf '${story}' > {{run.dir}}/issue-body.md"}\n`);
    const s = await start(yaml);
    expect(s.status).toBe("stopped");
    expect(s.reason).toBe('step "a" is blocked by a refused command: stress --cpu 8. The story asks for it: "- [ ] with stress --cpu 8 running alongside, the test passes". Change the story instead of resuming the run.');
  });

  it("stops once on the marker line with a real refusal, does not follow on_failure, and a resume runs the step again", async () => {
    const yaml = flow("RUN npx foo --flag\nSAY REFUSED_COMMAND: npx foo --flag", `${images}    on_failure: never\n`, "  - {id: never, type: shell, run: echo no}\n");
    const s = await start(yaml);
    expect(s.status).toBe("stopped");
    expect(s.reason).toBe('step "a" is blocked by a refused command: npx foo --flag. Allow it in the flow or install the tool, then resume the run.');
    expect(s.history.map((h) => h.id)).toEqual(["a"]);
    expect(s.history[0]!.ok).toBe(false);
    expect(s.state.next).toBe("a");
    const again = await resumeRun({ runId: s.runId, runsDir, claudeBin, config: cfg() });
    expect(again.history.filter((h) => h.id === "a")).toHaveLength(2);
    expect(again.status).toBe("stopped");
  });

  it("does not stop on a marker without a refusal of that program", async () => {
    expect((await start(flow("DENY Bash awk x\nSAY REFUSED_COMMAND: npx foo", images))).status).toBe("succeeded");
    expect((await start(flow("SAY REFUSED_COMMAND: npx foo", images))).status).toBe("succeeded");
  });

  it("names the matching refusal among commands that share their first 90 characters", async () => {
    const prefix = `npx ${"p".repeat(90)}`;
    const six = Array.from({ length: 6 }, (_, i) => `DENY Bash ${prefix} ${i}`).join("\n");
    const s = await start(flow(`${six}\nSAY REFUSED_COMMAND: ${prefix} 5`, images));
    expect(s.status).toBe("stopped");
    expect(s.reason).toContain(" 5");
    // the display list cuts at 80 characters before it removes repeats
    expect(s.history[0]!.denied).toHaveLength(1);
  });

  it("does not count a refused VAR=value plus an allowed command, but does when the rule was not passed", async () => {
    const run = "RUN FOO=1 npx foo\nSAY REFUSED_COMMAND: npx foo";
    const allowed = '    allowed_tools: [Read, Edit, Write, "Bash(npx *)"]\n';
    expect((await start(flow(run, images + allowed))).status).toBe("succeeded");
    expect((await start(flow(run, images))).status).toBe("stopped");
  });

  it("excuses a refused VAR=value plus a script rule that the session was given by allow_commands", async () => {
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { build: "true" } }));
    const s = await start(flow("RUN FOO=1 npm run build\nSAY REFUSED_COMMAND: npm run build", "    allow_commands: [project_scripts]\n"));
    expect(s.status).toBe("succeeded");
    expect(s.history[0]!.denied).toEqual(["Bash: FOO=1 npm run build"]);
  });

  it("cuts a long command in the reason at spaces only, and stores neither refusals nor rules", async () => {
    const path = Array.from({ length: 60 }, (_, i) => `dir${i}`).join("/");
    const s = await start(flow(`RUN magick /etc/${path}/a.png ${path}/b.png`, images));
    expect(s.status).toBe("stopped");
    const command = /refused command: (.*)\. Allow it/.exec(s.reason ?? "")![1]!;
    expect(command.length).toBeLessThanOrEqual(200);
    expect(command.endsWith(" …")).toBe(true);
    const kept = command.slice(0, -2).split(" ");
    expect(kept).toEqual(`magick /etc/${path}/a.png ${path}/b.png`.split(" ").slice(0, kept.length));
    const saved = JSON.stringify(s.history);
    expect(saved).not.toContain("refusals");
    expect(saved).not.toContain("allowRules");
  });

  it("ignores the marker in a step without allow_commands", async () => {
    const s = await start(flow("SAY REFUSED_COMMAND: cwebp x"));
    expect(s.status).toBe("succeeded");
  });

  it("does not stop a fix loop on a program refused again without the marker", async () => {
    const yaml = `name: t
workspace: inplace
steps:
  - {id: t, type: shell, run: test -f never.txt, on_failure: fix}
  - id: fix
    type: claude
    allow_commands: [images]
    max_visits: 3
    on_success: t
    prompt: |
      DENY Bash curl x
`;
    const s = await start(yaml);
    expect(s.status).not.toBe("stopped");
    expect(s.reason ?? "").not.toContain("blocked by a refused command");
    const fixes = s.history.filter((h) => h.id === "fix");
    expect(fixes.length).toBeGreaterThan(1);
    for (const h of fixes) expect(h.denied).toEqual(["Bash: curl x"]);
  });

  it("stops the parent run when a sub-flow step needs a refused command", async () => {
    const dir = join(repo, ".claude-factory", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "sub.yaml"), flow("DENY Bash magick a b\nSAY REFUSED_COMMAND: magick a b", images).replace("name: t", "name: sub"));
    const s = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: s, type: flow, flow: sub, on_failure: never}\n  - {id: never, type: shell, run: echo no}\n");
    expect(s.status).toBe("stopped");
    expect(s.reason).toContain("magick a b");
    expect(s.history.some((h) => h.id === "never")).toBe(false);
  });
});

describe("Keychain commands", () => {
  const named = ["security dump-keychain", "security find-generic-password -s x", "security find-internet-password -s h", "security delete-generic-password -s x"];
  const all = [...named, "security -q find-generic-password -s x", "security -i", "security list-keychains"];
  const prompt = all.map((c) => `RUN ${c}`).join("\n");
  const securityLog = () => join(tmp, "security.log");

  it("are refused even when the flow allows `security`", async () => {
    const s = await start(flow(prompt, '    allowed_tools: [Read, "Bash(security *)"]\n'));
    expect(s.status, s.reason).toBe("succeeded");
    expect(s.history[0]!.denied).toEqual(named.map((c) => `Bash: ${c}`));
    expect(readFileSync(securityLog(), "utf8")).toBe("list-keychains\n");
  });

  it("do not run in a step that allows nothing", async () => {
    const s = await start(flow(prompt));
    // the step keeps at most five refusals
    expect(s.history[0]!.denied).toEqual(all.slice(0, 5).map((c) => `Bash: ${c}`));
    expect(existsSync(securityLog())).toBe(false);
  });

  it.each(["issue-gitflow", "issue-code-daily"])("%s tells its code steps to use a fake Keychain", (name) => {
    const f = parseFlow(readFileSync(resolve(`flows/${name}.yaml`), "utf8"));
    const code = f.steps.flatMap((x) => (x.type === "claude" && x.allow_commands ? [x] : []));
    expect(code.length).toBeGreaterThan(0);
    for (const x of code) {
      expect(x.prompt, x.id).toContain("fake Keychain");
      expect(x.prompt, x.id).toContain("always refused");
    }
  });

  it.each(["missing", "0644"])("a step does not start when the guard is %s", async (kind) => {
    const dir = join(tmp, "broken-tools");
    mkdirSync(join(dir, "agent-bin"), { recursive: true });
    if (kind === "0644") writeFileSync(join(dir, "agent-bin", "security"), "#!/bin/sh\n", { mode: 0o644 });
    toolsDir.override = dir;
    // "signed in": the fake then records the arguments of every start
    const argsFile = join(tmp, "claude-args");
    vi.stubEnv("FAKE_CLAUDE_AUTH_FILE", join(repo, "photo.jpg"));
    vi.stubEnv("FAKE_CLAUDE_ARGS_FILE", argsFile);
    const s = await start(flow("WRITE started.txt x"));
    const guard = `the Keychain guard ${join(dir, "agent-bin", "security")} is missing or not executable`;
    expect(s.status).toBe("failed");
    expect(s.history).toHaveLength(1);
    expect(s.history[0]!.error).toContain(guard);
    expect(existsSync(argsFile)).toBe(false);
    expect(existsSync(join(repo, "started.txt"))).toBe(false);
    expect(readFileSync(liveLogFile(s.runDir), "utf8").split(`! ${guard}`)).toHaveLength(2);
  });
});

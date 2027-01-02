import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IMAGE_TOOLS, imageProbeOnly, commandParts, commandProgram, cutCommand, deniedProgram, excusedRefusal, findOnPath, gateDenied, imageToolRules, installedImageTools, projectScriptRules, readGateRefusals, refusedCommand, refusedCommandReason, refusedCommandStop, ruleAllows, stepCommands,
} from "../src/agents/command-allow.js";
import { allowedCommand, deliberateRefusal, lookupCommand, refusedCommandName } from "../src/agents/command-allow.js";
import { readOnlyGitRules } from "../src/agents/read-only-set.js";
import { mergeRules, writable } from "../src/agents/run.js";
import { PERSON_MARK, lineForCommand } from "../src/stories/refused-lines.js";
import { loadFlow, parseFlow } from "../src/flow/load.js";
import { ALLOW_COMMAND_SETS, type ClaudeStep } from "../src/flow/schema.js";
import { buildClaudeArgs, SESSION_DENY_RULES } from "../src/steps/claude.js";

let tmp: string;
let bin: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "command-allow-"));
  bin = join(tmp, "bin");
  mkdirSync(bin);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const tool = (name: string, mode = 0o755) => {
  writeFileSync(join(bin, name), "#!/bin/sh\n");
  chmodSync(join(bin, name), mode);
};

describe("lookupCommand", () => {
  it("takes commands that only read or search", () => {
    const lookups = ["ls", "cat a b", "cd src && grep -rn \"=> x\" . | head -20", "rg -n foo 2>/dev/null", "find . -name '*.ts' | wc -l", "sed -n '1,40p' src/a.ts", "tail -5 log 2>&1"];
    for (const c of lookups) expect(lookupCommand(c), c).toBe(true);
  });
  it("takes nothing that may run, write or need a shell", () => {
    const others = ["", "npm test", "git diff HEAD | head", "ls; npm test", "cat a > b", "grep x $(npm test)", "echo `id`", "find . -delete", "find . -exec rm {} +", "rg --pre sh x", "sed -i 1p f", "sed -n 'w out' f", "sed -n 1p -i f"];
    for (const c of others) expect(lookupCommand(c), c).toBe(false);
  });
  it("judges the words the shell sees, and only a bare program name", () => {
    const others = [
      "find . \"-exec\" npm test \";\"", "find . -ex'ec' npm test +", "find . \\-delete", "find . $ACTION", "find . $'-delete'", "find . {-delete,-print}",
      "rg \"--pre=./generate\" x", "rg '--pre' sh x", "rg --hostname-bin=./generate x", "sed -n 1p \"-i\" f",
      "./scripts/ls", "/tmp/cat a", "\"./grep\" x", "PATH=. ls", "RIPGREP_CONFIG_PATH=rc rg x", "ls 'open",
    ];
    for (const c of others) expect(lookupCommand(c), c).toBe(false);
  });
});

describe("deliberateRefusal", () => {
  // strings only, built from the deny rules; nothing is run
  const keychain = SESSION_DENY_RULES.filter((r) => r.startsWith("Bash(security ")).map((r) => `${r.slice("Bash(".length, -2)} -s x`);
  it("accepts the commands the Foundry always refuses", () => {
    for (const c of ["git push origin main", "cd x && git push", "FOO=1 git push", "/usr/bin/git push --force", ...keychain, ...keychain.map((k) => `/usr/bin/${k}`)]) {
      expect(deliberateRefusal(c), c).toBe(true);
    }
    expect(keychain.length).toBeGreaterThan(0);
  });
  it("rejects other commands and ambiguous ones", () => {
    for (const c of ["npm test", "git status", "echo git push", "security --help", `npm test # ; ${keychain[0]}`, ""]) {
      expect(deliberateRefusal(c), c).toBe(false);
    }
  });
  it("keeps a here-document's body from counting as a command", () => {
    // the body line "git push" is text for cat, not a command that was refused
    expect(deliberateRefusal("cat <<'EOF'\ngit push\nEOF")).toBe(false);
    expect(deliberateRefusal("cat <<<git")).toBe(false);
    expect(deliberateRefusal("echo $(git push)")).toBe(false);
    expect(deliberateRefusal("npm test\ngit push")).toBe(true);
  });
  it("treats a comment right after an operator as ambiguous", () => {
    expect(deliberateRefusal(`npm test;# comment;${keychain[0]}`)).toBe(false);
    expect(deliberateRefusal(`npm test&&#x ${keychain[0]}`)).toBe(false);
  });
});

describe("finding image tools", () => {
  it("finds executable files only, and skips folders", () => {
    tool("magick");
    tool("cwebp", 0o644);
    mkdirSync(join(bin, "sips"));
    expect(findOnPath("magick", bin)).toBeTruthy();
    expect(findOnPath("cwebp", bin)).toBeUndefined();
    expect(findOnPath("sips", bin)).toBeUndefined();
    expect(findOnPath("magick", undefined)).toBeUndefined();
    expect(findOnPath("magick", bin, [bin])).toBeUndefined();
    expect(installedImageTools(bin).map((t) => t.name)).toEqual(["magick"]);
  });

  it("finds a tool whose file is a symlink to a binary with another name, under the tool's own name", () => {
    writeFileSync(join(tmp, "weird-binary"), "#!/bin/sh\n");
    chmodSync(join(tmp, "weird-binary"), 0o755);
    symlinkSync(join(tmp, "weird-binary"), join(bin, "magick"));
    const tools = installedImageTools(bin);
    expect(tools).toHaveLength(1);
    expect(tools[0]!.name).toBe("magick");
    expect(tools[0]!.path).toBe(realpathSync(join(tmp, "weird-binary")));
  });

  it("gives qlmanage a -t rule", () => {
    expect(imageToolRules(["magick", "qlmanage"])).toEqual(["Bash(magick *)", "Bash(qlmanage -t *)"]);
  });
});

describe("projectScriptRules", () => {
  const pkg = (scripts: Record<string, string>) => writeFileSync(join(tmp, "package.json"), JSON.stringify({ scripts }));

  it("allows build and test scripts only", () => {
    pkg({ build: "x", test: "x", "test:unit": "x", "build.ui": "x", lint: "x", deploy: "x", postinstall: "x", "test;rm": "x", "test x": "x", "build(": "x", testing: "x" });
    const rules = projectScriptRules(tmp);
    expect(rules).toEqual(expect.arrayContaining(["Bash(npm run build)", "Bash(npm run test:unit)", "Bash(npm run build.ui *)", "Bash(npm test)", "Bash(npm test *)"]));
    for (const bad of ["lint", "deploy", "postinstall", "test;rm", "test x", "build(", "testing"]) expect(rules.join("\n")).not.toContain(`run ${bad}`);
  });

  it("gives nothing without a usable package.json, and adds pnpm and yarn only with their lock file", () => {
    expect(projectScriptRules(tmp)).toEqual([]);
    writeFileSync(join(tmp, "package.json"), "{bad");
    expect(projectScriptRules(tmp)).toEqual([]);
    writeFileSync(join(tmp, "package.json"), " ".repeat(1_000_001));
    expect(projectScriptRules(tmp)).toEqual([]);
    pkg({ build: "x" });
    expect(projectScriptRules(tmp).join()).not.toContain("pnpm");
    writeFileSync(join(tmp, "pnpm-lock.yaml"), "");
    writeFileSync(join(tmp, "yarn.lock"), "");
    const rules = projectScriptRules(tmp);
    expect(rules).toEqual(expect.arrayContaining(["Bash(pnpm run build)", "Bash(yarn run build)"]));
  });

  it("is capped at 40 rules", () => {
    pkg(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`test:${i}`, "x"])));
    expect(projectScriptRules(tmp)).toHaveLength(40);
  });
});

describe("stepCommands", () => {
  const o = (over: Record<string, unknown> = {}) => ({ runDir: join(tmp, "run"), workdir: join(tmp, "ws"), path: bin, declaredProfile: false, attempt: 1, ...over });
  beforeEach(() => mkdirSync(join(tmp, "ws"), { recursive: true }));

  it("does nothing without allow_commands, or with a declared tool profile", () => {
    expect(stepCommands({ id: "a" }, o()).rules).toEqual([]);
    const c = stepCommands({ id: "a", allow_commands: ["images"] }, o({ declaredProfile: true }));
    expect(c.rules).toEqual([]);
    expect(c.binDir).toBeUndefined();
    expect(c.log).toMatch(/declared tool profile/);
  });

  it("writes read-only wrappers with the paths fixed, and removes its folders", () => {
    tool("magick");
    const c = stepCommands({ id: "a", allow_commands: ["images"] }, o());
    expect(c.rules).toEqual(["Bash(magick *)"]);
    const wrapper = join(c.binDir!, "magick");
    const text = readFileSync(wrapper, "utf8");
    expect(text).toContain("image-gate.mjs");
    expect(text).toContain(c.refusalLog!);
    expect(statSync(wrapper).mode & 0o777).toBe(0o555);
    expect(statSync(c.binDir!).mode & 0o222).toBe(0);
    expect(c.logDir!.startsWith(join(tmp, "ws"))).toBe(false);
    expect(existsSync(c.refusalLog!)).toBe(true);
    c.cleanup();
    expect(existsSync(c.binDir!)).toBe(false);
    expect(existsSync(c.logDir!)).toBe(false);
  });

  it("gives every attempt its own folders", () => {
    tool("magick");
    const a = stepCommands({ id: "a", allow_commands: ["images"] }, o());
    const b = stepCommands({ id: "a", allow_commands: ["images"] }, o());
    expect(a.binDir).not.toBe(b.binDir);
    expect(a.logDir).not.toBe(b.logDir);
    a.cleanup();
    expect(existsSync(b.binDir!)).toBe(true);
    b.cleanup();
  });

  it("adds project script rules and ignores the wrapper folder when it looks for tools", () => {
    writeFileSync(join(tmp, "ws", "package.json"), JSON.stringify({ scripts: { build: "x" } }));
    const c = stepCommands({ id: "a", allow_commands: ["images", "project_scripts"] }, o());
    expect(c.rules).toContain("Bash(npm run build)");
    expect(c.binDir).toBeUndefined();
    expect(c.log).toMatch(/none installed/);
    tool("magick");
    const first = stepCommands({ id: "a", allow_commands: ["images"] }, o());
    const second = stepCommands({ id: "a", allow_commands: ["images"] }, o({ path: `${first.binDir}:${bin}` }));
    expect(readFileSync(join(second.binDir!, "magick"), "utf8")).not.toContain(first.binDir!);
    first.cleanup();
    second.cleanup();
  });
});

describe("rules and writable folders", () => {
  it("adds the extra folder and rules, and changes nothing without them", () => {
    expect(writable({})).toBeUndefined();
    expect(writable({}, undefined, ["/x/log"])).toEqual(["/x/log"]);
    expect(mergeRules(undefined, undefined)).toBeUndefined();
    expect(mergeRules(["A"], undefined)).toEqual(["A"]);
    expect(mergeRules(["A"], ["A", "B"])).toEqual(["A", "B"]);
    expect(mergeRules(undefined, ["B"])).toEqual(["B"]);
  });
});

describe("refusals", () => {
  it("reads the gate's log, cleaned and capped", () => {
    const log = join(tmp, "log");
    expect(readGateRefusals(log)).toEqual([]);
    expect(readGateRefusals(undefined)).toEqual([]);
    const long = `magick ${"a".repeat(200)}`;
    writeFileSync(log, ["magick a b", "magick a b", "cwebp\t\u0001x", "", "1", "2", "3", "4", long].join("\n"));
    const got = readGateRefusals(log);
    expect(got).toHaveLength(7);
    expect(got[0]).toEqual({ tool: "Bash", command: "magick a b", source: "gate" });
    expect(got[1]).toMatchObject({ command: "cwebp x" });
    expect(got[6]!.command).toBe(long);
    rmSync(log);
    writeFileSync(log, Array.from({ length: 300 }, (_, i) => `magick ${i}`).join("\n"));
    expect(readGateRefusals(log)).toHaveLength(200);
  });

  it("shows at most 5 refusals, cut at 80 characters", () => {
    const refusals = [...Array.from({ length: 7 }, (_, i) => `magick ${i} ${"x".repeat(100)}`), "magick 0 " + "x".repeat(100)].map((command) => ({ tool: "Bash", command, source: "gate" as const }));
    const shown = gateDenied(refusals);
    expect(shown).toHaveLength(5);
    for (const s of shown) expect(s.length).toBeLessThanOrEqual(86);
  });

  it("splits a command into its parts, but not inside quotes", () => {
    expect(commandParts("cd x && FOO=1 /usr/bin/npx y | awk z")).toEqual(["cd x", "FOO=1 /usr/bin/npx y", "awk z"]);
    expect(commandParts(`awk 'BEGIN { print "; npx foo" }'`)).toEqual([`awk 'BEGIN { print "; npx foo" }'`]);
    expect(commandParts('echo "a | magick b" \\; ls')).toEqual(['echo "a | magick b" \\; ls']);
    expect(commandParts("a\nb")).toEqual(["a", "b"]);
  });

  it("names the program of a command", () => {
    expect(commandProgram("FOO=1 /usr/bin/curl x")).toBe("curl");
    expect(commandProgram("(magick a b)")).toBe("magick");
    expect(commandProgram("FOO='a b' npx x")).toBe("npx");
    expect(commandProgram("FOO=1")).toBeUndefined();
  });

  it("matches permission rules", () => {
    expect(ruleAllows("Bash", "anything")).toBe(true);
    expect(ruleAllows("Bash(*)", "anything")).toBe(true);
    expect(ruleAllows("Bash(npx foo)", "npx foo")).toBe(true);
    expect(ruleAllows("Bash(npx foo)", "npx foo x")).toBe(false);
    expect(ruleAllows("Bash(npx *)", "npx foo x")).toBe(true);
    expect(ruleAllows("Bash(npx *)", "npx")).toBe(true);
    expect(ruleAllows("Bash(npx *)", "npxx foo")).toBe(false);
    expect(ruleAllows("Bash(npx:*)", "npx foo")).toBe(true);
    expect(ruleAllows("Bash(git push*)", "git push origin")).toBe(true);
    expect(ruleAllows("Bash(npm run * build)", "npm run x build")).toBe(true);
    expect(ruleAllows("Read", "npx foo")).toBe(false);
    expect(ruleAllows("Edit(*)", "npx foo")).toBe(false);
  });

  const claude = (command: string, tool = "Bash") => ({ tool, command, source: "claude" as const });
  const gate = (command: string) => ({ tool: "Bash", command, source: "gate" as const });
  const rules = ["Bash(npx *)"];

  it("excuses only a Claude refusal of VAR=value plus an allowed command", () => {
    expect(excusedRefusal(claude("FOO=1 npx x"), rules)).toBe(true);
    expect(excusedRefusal(gate("FOO=1 npx x"), rules)).toBe(false);
    expect(excusedRefusal(claude("npx x"), rules)).toBe(false);
    expect(excusedRefusal(claude("FOO=1 npx x"), undefined)).toBe(false);
    expect(excusedRefusal(claude("FOO=1 npx x"), ["Bash(npm *)"])).toBe(false);
    for (const c of ["FOO=1 npx x; rm y", "FOO=$(id) npx x", "FOO=1 npx x\nrm y", "FOO=1 npx x | sh", "FOO=1 npx `id`"]) expect(excusedRefusal(claude(c), rules)).toBe(false);
    expect(excusedRefusal(claude("FOO=1 gh pr list"), ["Bash(gh *)"])).toBe(false);
    expect(excusedRefusal(claude("FOO=1 magick a b"), ["Bash(magick *)"])).toBe(false);
    expect(excusedRefusal(claude("FOO=1 git push"), ["Bash"])).toBe(false);
    expect(excusedRefusal(claude(`FOO=1 npx ${"x".repeat(4000)}`.slice(0, 4000)), rules)).toBe(false);
    expect(excusedRefusal(claude("FOO=1 npx x", "Edit"), rules)).toBe(false);
  });

  it("cuts a command in a reason at spaces only", () => {
    expect(cutCommand("npx foo --flag")).toBe("npx foo --flag");
    const long = `npx ${Array.from({ length: 60 }, (_, i) => `--option-${i}`).join(" ")}`;
    const cut = cutCommand(long);
    expect(cut.length).toBeLessThanOrEqual(200);
    expect(cut.endsWith(" …")).toBe(true);
    const words = cut.slice(0, -2).split(" ");
    for (const w of words) expect(long.split(" ")).toContain(w);
    expect(cutCommand(`/usr/local/bin/${"p".repeat(300)} a`)).toBe("a long command");
    expect(cutCommand(`/usr/local/bin/${"p".repeat(300)}/npx a`)).toBe("npx …");
    expect(cutCommand("x".repeat(500))).toBe("a long command");
    expect(cutCommand("npx\u0001\tfoo")).toBe("npx foo");
  });

  it("does not follow a symlink for the log, and reads only its start", () => {
    const log = join(tmp, "log");
    const target = join(tmp, "protected");
    writeFileSync(target, "secret line\n");
    symlinkSync(target, log);
    expect(readGateRefusals(log)).toEqual([]);
    rmSync(log);
    writeFileSync(log, "magick a b\n".repeat(20_000));
    const got = readGateRefusals(log);
    expect(got).toEqual([gate("magick a b")]);
    rmSync(log);
    mkdirSync(log);
    expect(readGateRefusals(log)).toEqual([]);
  });

  it("drops the cut last line of a log longer than 64 KiB", () => {
    const log = join(tmp, "log");
    writeFileSync(log, `magick first\n${"x".repeat(70_000)}`);
    expect(readGateRefusals(log)).toEqual([gate("magick first")]);
  });

  const marked = (output: string, extra: Partial<Parameters<typeof refusedCommand>[0]> = {}) => refusedCommand({ output, agent: "claude", ...extra });

  it("finds the marker only at the start of a line", () => {
    const r = [gate("magick a.jpg a.png"), gate("cwebp a b")];
    expect(marked("done\nREFUSED_COMMAND: magick a.jpg a.png\n", { refusals: r })).toBe("magick a.jpg a.png");
    expect(marked("REFUSED_COMMAND: `cwebp a b`", { refusals: r })).toBe("cwebp a b");
    expect(marked("end your answer with the line `REFUSED_COMMAND: x`", { refusals: [claude("curl x")] })).toBeUndefined();
    expect(marked("REFUSED_COMMAND: <the command>", { refusals: [claude("curl x")] })).toBeUndefined();
    expect(refusedCommand({ output: `REFUSED_COMMAND: ${"x".repeat(300)}`, agent: "codex" })).toHaveLength(300);
  });

  it.each(["", "   ", "none", "NONE", "`none`.", "`none.`", "none .", "n/a", "N/A.", "-", "Nothing.", "none\r\n"])("reads the marker value %j as no refusal", (value) => {
    expect(refusedCommand({ output: `done\nREFUSED_COMMAND: ${value}`, agent: "codex" })).toBeUndefined();
    expect(marked(`done\nREFUSED_COMMAND: ${value}`, { refusals: [claude("curl x")] })).toBeUndefined();
  });

  it("does not take a command that only looks like \"none\" for no refusal", () => {
    expect(refusedCommand({ output: "REFUSED_COMMAND: magick", agent: "codex" })).toBe("magick");
    expect(refusedCommand({ output: "REFUSED_COMMAND: magick -version", agent: "codex", stepOk: true })).toBe("magick -version");
    expect(refusedCommand({ output: "REFUSED_COMMAND: none-tool x", agent: "codex" })).toBe("none-tool x");
    expect(refusedCommand({ output: "REFUSED_COMMAND: nothing-to-do.sh", agent: "codex" })).toBe("nothing-to-do.sh");
  });

  describe("an image tool that was only probed", () => {
    const found = (command: string, stepOk: boolean) => marked("all done", { refusals: [claude(command)], stepOk });
    it.each(["magick -version", "magick -version 2>&1 | head -1", "magick -version 2>/dev/null", "magick -version>out.txt", "sips --help", "cwebp -h", "magick"])("%s is ignored when the step ended ok", (command) => {
      expect(found(command, true)).toBeUndefined();
    });
    it("but counts when the step failed", () => {
      expect(found("magick -version", false)).toBe("magick -version");
      expect(found("magick -version 2>&1", false)).toBe("magick -version 2>&1");
    });
    it("an image operation still counts, also with a redirection", () => {
      expect(found("magick a.png b.webp", true)).toBe("magick a.png b.webp");
      expect(found("magick a.png 2>&1 | head -1", true)).toBe("magick a.png 2>&1 | head -1");
    });
    it("a redirection inside quotes is text, not a redirection: the refusal stands", () => {
      expect(found('magick ">input.png" output.png', true)).toBe('magick ">input.png" output.png');
      expect(imageProbeOnly('magick ">input.png" output.png')).toBe(false);
      expect(imageProbeOnly("magick -version 'a>b'")).toBe(false);
    });
    it("a redirection with a quoted target is removed: the probe still counts", () => {
      expect(found('magick --version >"log.txt"', true)).toBeUndefined();
      expect(imageProbeOnly('magick --version >"log.txt"')).toBe(true);
      expect(imageProbeOnly('magick -version 2>"err log.txt"')).toBe(true);
    });
    it("a redirection without a target is not removed: no probe", () => {
      expect(imageProbeOnly("magick -version >")).toBe(false);
      expect(found("magick -version >", true)).toBe("magick -version >");
    });
    it("a gate record is argv: its > characters are arguments, so the refusal stands", () => {
      const record = (command: string) => ({ tool: "Bash", command, source: "gate" as const });
      // the gate logs the arguments without quotes: `magick ">input.png" ">output.png"` is logged as this
      expect(marked("all done", { refusals: [record("magick >input.png >output.png")], stepOk: true })).toBe("magick >input.png >output.png");
      expect(imageProbeOnly("magick >input.png >output.png", "gate")).toBe(false);
      expect(imageProbeOnly("magick -version", "gate")).toBe(true);
      expect(marked("all done", { refusals: [record("magick -version")], stepOk: true })).toBeUndefined();
    });
    it("a command whose quotes do not close is no probe", () => {
      expect(imageProbeOnly('magick -version "x')).toBe(false);
      expect(found('magick -version "x', true)).toBe('magick -version "x');
    });
    it("imageProbeOnly", () => {
      expect(imageProbeOnly("sips --help")).toBe(true);
      expect(imageProbeOnly("sips -s format png a b")).toBe(false);
      expect(imageProbeOnly("git status")).toBe(false);
      expect(imageProbeOnly("magick -version; magick a b")).toBe(false);
    });
  });

  it("reads only the last marker line", () => {
    const r = [gate("magick a b")];
    expect(marked("Example:\nREFUSED_COMMAND: magick a b\nAll done.\nREFUSED_COMMAND: none")).toBeUndefined();
    expect(marked("REFUSED_COMMAND: none\r\nREFUSED_COMMAND: magick a b\r\n", { refusals: r })).toBe("magick a b");
    expect(marked("REFUSED_COMMAND: none\nREFUSED_COMMAND: magick a b", { refusals: r })).toBe("magick a b");
  });

  it("still stops on an image refusal when the marker names nothing", () => {
    expect(marked("REFUSED_COMMAND: none", { refusals: [gate("magick x y")] })).toBe("magick x y");
    expect(marked("REFUSED_COMMAND: none", { refusals: [claude("curl x")] })).toBeUndefined();
  });

  it("Claude: stops on an image-tool refusal without a marker, and on nothing else", () => {
    expect(marked("ok", { refusals: [gate("magick /etc/hosts out.png")] })).toBe("magick /etc/hosts out.png");
    expect(marked("ok", { refusals: [claude("cd a && magick b c")] })).toBe("cd a && magick b c");
    expect(marked("ok", { refusals: [claude("curl x")] })).toBeUndefined();
    expect(marked("ok", { refusals: [claude("curl x"), claude("curl y")] })).toBeUndefined();
    expect(marked("ok", { refusals: [claude("magick", "Edit")] })).toBeUndefined();
    // a quoted word is not a program
    expect(marked("ok", { refusals: [claude(`awk 'BEGIN { print "; magick x" }'`)] })).toBeUndefined();
  });

  it("Claude: a marker stops only with a real refusal of the same program", () => {
    expect(marked("REFUSED_COMMAND: npx foo", { refusals: [claude("awk x")] })).toBeUndefined();
    expect(marked("REFUSED_COMMAND: npx foo", { refusals: [] })).toBeUndefined();
    expect(marked("REFUSED_COMMAND: npx foo", { refusals: [claude("cd a && npx bar")] })).toBe("cd a && npx bar");
    expect(marked("REFUSED_COMMAND: npx foo", { refusals: [claude(`awk 'BEGIN { print "; npx foo" }'`)] })).toBeUndefined();
    expect(marked("REFUSED_COMMAND: npx foo", { refusals: [claude("npx", "Edit"), claude("npx foo", "Read")] })).toBeUndefined();
  });

  it("Claude: an exact match keeps quoted spaces, so two refusals that differ only in them are told apart", () => {
    const refusals = [claude('npx tool "a  b"'), claude('npx tool "a b"')];
    expect(marked('REFUSED_COMMAND: npx tool "a b"', { refusals })).toBe('npx tool "a b"');
    expect(marked('REFUSED_COMMAND: npx tool "a  b"', { refusals })).toBe('npx tool "a  b"');
    expect(marked('REFUSED_COMMAND: `npx tool "a b"`', { refusals })).toBe('npx tool "a b"');
  });

  it("Claude: prefers the same command, and tells long commands apart", () => {
    expect(marked("REFUSED_COMMAND: npx b", { refusals: [claude("npx a"), claude("npx b")] })).toBe("npx b");
    const prefix = `npx ${"p".repeat(90)}`;
    const six = Array.from({ length: 6 }, (_, i) => claude(`${prefix} ${i}`));
    expect(marked(`REFUSED_COMMAND: ${prefix} 5`, { refusals: six })).toBe(`${prefix} 5`);
  });

  it("Claude: a refusal of VAR=value plus an allowed command is excused, a gate refusal is not", () => {
    const o = { refusals: [claude("FOO=1 npx foo")], allowRules: rules };
    expect(marked("REFUSED_COMMAND: npx foo", o)).toBeUndefined();
    expect(marked("REFUSED_COMMAND: npx foo", { ...o, allowRules: undefined })).toBe("FOO=1 npx foo");
    expect(marked("REFUSED_COMMAND: npx foo", { refusals: [gate("FOO=1 npx foo")], allowRules: rules })).toBe("FOO=1 npx foo");
  });

  it("Codex: the marker alone stops, nothing else does", () => {
    expect(refusedCommand({ output: "REFUSED_COMMAND: npx foo", agent: "codex" })).toBe("npx foo");
    expect(refusedCommand({ output: "REFUSED_COMMAND: npx foo", agent: "codex", refusals: [claude("npx foo --x")] })).toBe("npx foo --x");
    expect(refusedCommand({ output: "ok", agent: "codex", refusals: [gate("magick a b")] })).toBeUndefined();
  });

  it("explains in plain words", () => {
    expect(refusedCommandReason("implement", "magick a b")).toBe('step "implement" is blocked by a refused command: magick a b. Allow it in the flow or install the tool, then resume the run.');
  });

  const step = (allow = true) => ({ id: "s", type: "claude", prompt: "x", ...(allow ? { allow_commands: ["images"] } : {}) }) as unknown as ClaudeStep;
  const engine = () => ({ log: () => {} });
  const ok = { ok: true, output: "done" };

  describe("a story that asks for the refused command (#1088)", () => {
    const story = ["## Goal", "stress the importance of speed", "### Acceptance criteria", "- [ ] `npm test` passes", "- [ ] with `stress --cpu 8` running alongside, the test passes", "### Notes", "- `stress` is not installed"].join("\n");
    const stop = (command: string, text?: string) =>
      refusedCommandStop(step(), engine(), { ...ok, output: `REFUSED_COMMAND: ${command}` }, "codex", text === undefined ? undefined : () => text);

    it("names the line and says to change the story instead of resuming", () => {
      const res = stop("stress --cpu 8", story);
      expect(res.refusedCommand).toBe("stress --cpu 8");
      expect(res.error).toBe('step "s" is blocked by a refused command: stress --cpu 8. The story asks for it: "- [ ] with `stress --cpu 8` running alongside, the test passes". Change the story instead of resuming the run.');
    });

    it("also names a line that has the person mark (the agent should not have tried it)", () => {
      expect(stop("stress --cpu 8", `### Acceptance criteria\n- [ ] run \`stress -c 4\` ${PERSON_MARK}`).error).toContain('The story asks for it: "- [ ] run `stress -c 4`"');
    });

    it("keeps the old note when no line matches, there is no story, or the story cannot be read", () => {
      const old = 'step "s" is blocked by a refused command: stress --cpu 8. Allow it in the flow or install the tool, then resume the run.';
      expect(stop("stress --cpu 8", "### Acceptance criteria\n- [ ] `npm test` passes").error).toBe(old);
      expect(stop("stress --cpu 8", "").error).toBe(old);
      expect(stop("stress --cpu 8").error).toBe(old);
      expect(stop("magick a b", story).error).toBe('step "s" is blocked by a refused command: magick a b. Allow it in the flow or install the tool, then resume the run.');
    });

    it("lineForCommand looks only at the Done when, Acceptance criteria and Tests sections", () => {
      expect(lineForCommand(story, "stress --cpu 8")).toContain("with `stress --cpu 8` running");
      expect(lineForCommand("### Notes\n- `stress` is used", "stress -c 1")).toBeUndefined();
      expect(lineForCommand("## Done when\n- `security dump-keychain` shows nothing", "security dump-keychain")).toContain("dump-keychain");
    });
  });

  it("turns an ok answer with a real refusal into a stop", () => {
    const res = refusedCommandStop(step(), engine(), { ...ok, output: "REFUSED_COMMAND: cwebp a", refusals: [gate("cwebp a")] }, "claude");
    expect(res).toMatchObject({ ok: false, refusedCommand: "cwebp a" });
    expect(res.error).toContain("cwebp a");
    expect(refusedCommandStop(step(), engine(), { ...ok, refusals: [gate("magick /etc/hosts o")] }, "claude").refusedCommand).toBe("magick /etc/hosts o");
    expect(refusedCommandStop(step(), engine(), { ...ok, output: "REFUSED_COMMAND: cwebp a" }, "codex").refusedCommand).toBe("cwebp a");
  });

  it("uses the rules the session was given", () => {
    const res = { ...ok, output: "REFUSED_COMMAND: npx foo", refusals: [claude("FOO=1 npx foo")] };
    expect(refusedCommandStop(step(), engine(), { ...res, allowRules: rules }, "claude")).toEqual({ ...res, allowRules: rules });
    expect(refusedCommandStop(step(), engine(), res, "claude").refusedCommand).toBe("FOO=1 npx foo");
  });

  it("does not stop a finished step that says nothing was refused", () => {
    for (const marker of ["REFUSED_COMMAND: none", "REFUSED_COMMAND:", "REFUSED_COMMAND: `none`."]) {
      const res = { ...ok, output: `done\n${marker}` };
      expect(refusedCommandStop(step(), engine(), res, "codex")).toBe(res);
    }
    expect(refusedCommandStop(step(), engine(), { ...ok, output: "REFUSED_COMMAND: magick" }, "codex")).toMatchObject({ ok: false, refusedCommand: "magick" });
  });

  it("does not stop on a program refused again without a marker", () => {
    const res = { ...ok, refusals: [claude("curl b")] };
    expect(refusedCommandStop(step(), engine(), res, "claude")).toBe(res);
  });

  it("leaves other results alone", () => {
    const res = { ...ok, output: "REFUSED_COMMAND: x", refusals: [gate("x")] };
    expect(refusedCommandStop(step(false), engine(), res, "claude")).toBe(res);
    for (const r of [{ ...res, limited: true }, { ...res, held: "abc" }, { ...res, error: "timed out after 5s" }]) {
      expect(refusedCommandStop(step(), engine(), r, "claude")).toBe(r);
    }
    const aborted = { ...engine(), signal: AbortSignal.abort() };
    expect(refusedCommandStop(step(), aborted, res, "claude")).toBe(res);
  });

  describe("a marker naming an allowed command (#1326)", () => {
    const ro = readOnlyGitRules();
    const named = "REFUSED_COMMAND: git diff HEAD --name-only";

    it("allowedCommand: only a plain command the rules let through", () => {
      expect(allowedCommand("git diff HEAD --name-only", ro)).toBe(true);
      expect(allowedCommand("git status", ro)).toBe(true);
      expect(allowedCommand("git push", ro)).toBe(false);
      expect(allowedCommand("git push", ["Bash"])).toBe(false);
      expect(allowedCommand("cd /w && git diff HEAD", ro)).toBe(false);
      expect(allowedCommand("git diff $(x)", ro)).toBe(false);
      expect(allowedCommand("gh pr view 1", ["Bash(gh *)"])).toBe(false);
      expect(allowedCommand("magick a b", ["Bash(magick *)"])).toBe(false);
      expect(allowedCommand("git status", undefined)).toBe(false);
      expect(allowedCommand("git status", [])).toBe(false);
      expect(allowedCommand(`git diff ${"a".repeat(4000)}`, ro)).toBe(false);
      expect(allowedCommand("git diff ../*", ro)).toBe(false);
      expect(allowedCommand("git diff ~/x", ro)).toBe(false);
    });

    it("a glob or tilde the shell expands is not matched to the gate's expanded words (#1326 review)", () => {
      const o = { agent: "claude" as const, allowRules: ro };
      expect(refusedCommand({ output: "REFUSED_COMMAND: git diff ../*", refusals: [gate("git diff ../file")], ...o })).toBe("git diff ../file");
      expect(refusedCommand({ output: "REFUSED_COMMAND: git diff ~/x", refusals: [gate("git diff /home/u/x")], ...o })).toBe("git diff /home/u/x");
    });

    it("is not matched to a refusal of another form or another git command", () => {
      const o = { allowRules: ro };
      for (const r of [claude("cd /w && git diff HEAD --name-only"), claude("git -C /w diff HEAD --name-only"), claude("git push"), gate("git diff --no-index a b")]) {
        expect(refusedCommand({ output: named, agent: "claude", refusals: [r], ...o })).toBeUndefined();
      }
      expect(refusedCommand({ output: named, agent: "claude", refusals: [], ...o })).toBeUndefined();
    });

    it("still stops when that very command was refused", () => {
      const o = { agent: "claude" as const, allowRules: ro };
      expect(refusedCommand({ output: named, refusals: [claude("git diff HEAD --name-only")], ...o })).toBe("git diff HEAD --name-only");
      expect(refusedCommand({ output: named, refusals: [gate("git diff HEAD --name-only")], ...o })).toBe("git diff HEAD --name-only");
      expect(refusedCommand({ output: "REFUSED_COMMAND: `git log --format='%H %s'`", refusals: [gate("git log --format=%H %s")], ...o })).toBe("git log --format=%H %s");
    });

    it("sees through escapes and quotes the shell removes before the gate logs the command", () => {
      const o = { agent: "claude" as const, allowRules: ro };
      expect(refusedCommand({ output: "REFUSED_COMMAND: git diff --output=out\\ file HEAD", refusals: [gate("git diff --output=out file HEAD")], ...o })).toBe("git diff --output=out file HEAD");
      expect(refusedCommand({ output: 'REFUSED_COMMAND: git diff "--output=a b" HEAD', refusals: [gate("git diff --output=a b HEAD")], ...o })).toBe("git diff --output=a b HEAD");
      expect(refusedCommand({ output: "REFUSED_COMMAND: git diff 'a b", refusals: [gate("git diff a b")], ...o })).toBeUndefined();
    });

    it("keeps the program fallback without the rules or for a command that is not allowed", () => {
      expect(refusedCommand({ output: "REFUSED_COMMAND: git diff y", agent: "claude", refusals: [claude("cd a && git diff x")] })).toBe("cd a && git diff x");
      expect(refusedCommand({ output: "REFUSED_COMMAND: git push origin x", agent: "claude", refusals: [claude("cd a && git push origin x")], allowRules: ro })).toBe("cd a && git push origin x");
    });

    it("refusedCommandStop does not stop a review step on an allowed git diff", () => {
      const s = { id: "address_review_1", type: "claude", prompt: "x", allow_commands: ["images", "project_scripts", "read_only"] } as unknown as ClaudeStep;
      const res = { ok: true, output: `done\n${named}`, refusals: [claude("cd /w && git diff HEAD --name-only")], allowRules: ro };
      expect(refusedCommandStop(s, engine(), res, "claude")).toBe(res);
    });
  });
});

describe("the shipped flows", () => {
  const WITH = ["implement", "fix_guard", "fix_tests", "fix_tests_1", "fix_tests_2", "fix_tests_3", "fix_chain", "address_reliability", "address_security", "fix_tests_security", "fix_fixed_tests", "fix_findings", "address_review_1", "address_review_2", "resolve_conflicts", "resolve_back", "fix_develop", "fix_develop_extra", "fix_back"];
  const MARKER = "REFUSED_COMMAND: <the command>";
  for (const name of ["issue-gitflow", "issue-code-daily"]) {
    it(`${name}: the code steps carry allow_commands, the reviewers and docs do not`, () => {
      const { flow } = loadFlow(name, process.cwd());
      const claude = flow.steps.filter((s): s is ClaudeStep => s.type === "claude");
      for (const s of claude) {
        if (WITH.includes(s.id)) {
          expect(s.allow_commands, s.id).toEqual(["images", "project_scripts", "read_only"]);
          expect(s.prompt.split(MARKER).length - 1, s.id).toBe(1);
          // A line with the person mark is not attempted; it is listed in the answer (#1088).
          expect(s.prompt, s.id).toContain(`ends with \`${PERSON_MARK}\``);
          expect(s.prompt, s.id).toContain("`For a person to check`");
          for (const part of ["Read-only checks are allowed", "only when a refusal keeps you from finishing", "Leave this line out when you found a workaround", "only a check", "go on without it", "never write `REFUSED_COMMAND: none`"]) {
            expect(s.prompt, s.id).toContain(part);
          }
        } else if (/^review_|^docs$/.test(s.id)) {
          expect(s.allow_commands, s.id).toBeUndefined();
          expect(s.prompt, s.id).not.toContain("REFUSED_COMMAND:");
        }
      }
      expect(claude.some((s) => s.id === "implement" && s.allow_commands)).toBe(true);
      for (const s of claude) expect(s.prompt.split(MARKER).length - 1, s.id).toBeLessThanOrEqual(1);
    });

    it(`${name}: the hint itself is not read as a marker`, () => {
      const step = loadFlow(name, process.cwd()).flow.steps.find((s) => s.id === "implement") as ClaudeStep;
      const hint = step.prompt.split("\n\n").find((p) => p.includes(MARKER))!;
      expect(refusedCommand({ output: hint, agent: "codex" })).toBeUndefined();
    });
  }

  it("the conflict prompt mentions the build scripts", () => {
    const step = loadFlow("issue-gitflow", process.cwd()).flow.steps.find((s) => s.id === "resolve_conflicts") as ClaudeStep;
    expect(step.prompt).toContain("npm run build");
  });
});

describe("what the writers are told the agents may run", () => {
  const START = "=== What the coding agents may run ===";
  const END = "=== End of what the coding agents may run ===";
  const TARGETS: Array<[string, string[]]> = [
    ["flows/issue-gitflow.yaml", ["plan", "revise_plan", "force_split"]],
    ["flows/issue-plan.yaml", ["plan", "revise_plan"]],
    ["tests/fixtures/flows/issue-deliver.yaml", ["plan", "revise_plan"]],
    ["flows/issue-code-daily.yaml", ["force_split"]],
    ["flows/refine-round.yaml", ["round"]],
    ["flows/repo-review.yaml", ["verify"]],
  ];
  const flowOf = (file: string) => parseFlow(readFileSync(file, "utf8"), file);
  const promptOf = (file: string, id: string) => (flowOf(file).steps.find((s) => s.id === id) as ClaudeStep).prompt;
  const blockOf = (prompt: string) => prompt.slice(prompt.indexOf(START), prompt.indexOf(END) + END.length);
  const cells = (block: string, label: string) =>
    [...(block.split("\n").find((l) => l.startsWith(`- ${label}:`)) ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const strip = (r: string) => r.replace(/^Bash\((.*)\)$/, "$1").replace(/\*$/, "").trim();
  const generatorTools = () => {
    const src = readFileSync("scripts/build-flows.mjs", "utf8");
    const from = src.indexOf("const CODING_TOOLS = [");
    const body = src.slice(from, src.indexOf("];", from));
    return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  };
  const reference = blockOf(promptOf("flows/issue-gitflow.yaml", "plan"));

  for (const [file, ids] of TARGETS) {
    for (const id of ids) {
      it(`${file} ${id}: holds the block once, and the same block everywhere`, () => {
        const p = promptOf(file, id);
        expect(p.split(START).length - 1).toBe(1);
        expect(p.indexOf(END)).toBeGreaterThan(p.indexOf(START));
        for (const w of ["never make CPU or memory load", "never start long-running background processes", "never touch the system Keychain", "never reach the network", '"Done when" and "Tests" lines only for checks']) {
          expect(p, w).toContain(w);
        }
        expect(blockOf(p)).toBe(reference);
      });
    }
  }

  it("the commands follow the permission rules, in the shipped flow and in the generator", () => {
    // issue-gitflow's coder also gets `factory-check` (#1754); the writers' block lists the other commands only.
    const gateCheck = (r: string) => r.startsWith("factory-check");
    const expected = (flowOf("flows/issue-gitflow.yaml").defaults?.allowed_tools ?? []).map(strip).filter((r) => !gateCheck(r));
    expect(expected.length).toBeGreaterThan(5);
    expect(generatorTools().map(strip)).toEqual(expected);
    const found = [...cells(reference, "Tools"), ...cells(reference, "Build and test tools"), ...cells(reference, "Read-only checks")];
    expect([...found].sort()).toEqual([...expected].sort());
    expect(new Set(found).size).toBe(found.length);
  });

  it("the command sets follow the schema and the code steps", () => {
    const line = reference.split("\n").find((l) => l.startsWith("- Command sets of the code steps:")) ?? "";
    const names = line.split(";").map((part) => /`([^`]+)`/.exec(part)?.[1]);
    expect(names).toEqual([...ALLOW_COMMAND_SETS]);
    for (const f of ["flows/issue-gitflow.yaml", "flows/issue-code-daily.yaml"]) {
      expect((flowOf(f).steps.find((s) => s.id === "implement") as ClaudeStep).allow_commands).toEqual([...ALLOW_COMMAND_SETS]);
    }
    // The image words must name exactly the commands of the real permission rules, in order: a removed or added tool fails.
    const documented = /the installed image tools (.*?), inside the checkout only/.exec(line)?.[1];
    const commands = imageToolRules([...IMAGE_TOOLS]).map((r) => r.replace(/^Bash\((.*)\)$/, "$1").replace(/ \*$/, ""));
    const phrase = commands.length > 1 ? `${commands.slice(0, -1).join(", ")} and ${commands[commands.length - 1]}` : commands.join("");
    expect(documented).toBe(phrase);
    expect(line).toContain("package.json");
  });

  it("every always-refused rule shows up as a never", () => {
    const args = buildClaudeArgs({ prompt: "x", cwd: ".", logFile: "l" });
    const rules = args[args.indexOf("--disallowedTools") + 1].split(",");
    expect(rules.length).toBeGreaterThan(0);
    for (const r of rules) expect(reference).toContain(`never run \`${strip(r)}\``);
  });

  it("a story about a flaky test under load still gets the block in the daily split prompt", () => {
    const raw = promptOf("flows/issue-code-daily.yaml", "force_split");
    const p = raw.replace("{{steps.pull_ticket.output}}", "Flaky test under load: with 16 busy CPU loops running alongside, the suite passes 10 times out of 10");
    expect(p).toContain("never make CPU or memory load");
    expect(p).toContain('"Done when" and "Tests" lines only for checks');
  });

  it("the steps that write the code do not hold the block", () => {
    for (const id of ["implement", "review_1", "docs"]) expect(promptOf("flows/issue-gitflow.yaml", id), id).not.toContain(START);
  });
});

describe("refusedCommandName", () => {
  it("names the program, and the subcommand of some tools", () => {
    const table: [string, string | undefined][] = [
      ["rm -rf dist", "rm"],
      ["/bin/rm x", "rm"],
      ["git rm --cached a", "git rm"],
      ["git -C x mv a b", "git mv"],
      ["git -c user.name=x commit -m y", "git commit"],
      ["git --version", "git"],
      ["CI=1 npm test", "VAR=… npm test"],
      ["cd src && npx tsc", "cd + npx tsc"],
      ["a; b; c; d", "a + b + c"],
      ["gh pr view 3", "gh pr"],
      ["ls -la", "ls"],
      ["", undefined],
      ["\u202erm -rf x", "?"],
    ];
    for (const [command, name] of table) expect(refusedCommandName(command), command).toBe(name);
  });

  it("never holds a quoted path or argument", () => {
    const table: [string, string][] = [
      ['rm -rf "/Users/Jane Roe/secret"', "rm"],
      ['git commit -m "Jane Roe /etc"', "git commit"],
      ['"/Users/Jane Roe/bin/tool" --x', "?"],
      ['npm "/tmp/Jane Roe"', "npm"],
      ['git --git-dir "privateproject" status', "git"],
      ['/Users/Jane" Roe"/bin/tool', "?"],
    ];
    for (const [command, name] of table) {
      const got = refusedCommandName(command);
      expect(got, command).toBe(name);
      expect(got).not.toMatch(/Jane|Roe|secret|Users|tmp|etc|privateproject/);
    }
  });

  it("names the subcommand after flags, and never a quoted word", () => {
    const table: [string, string][] = [
      ["npx --yes tsc", "npx tsc"],
      ["git --no-pager diff", "git diff"],
      ["git --git-dir privateproject status", "git status"],
      ["git --unknown-flag x status", "git"],
      ['npx "private-project"', "npx"],
      ['npx --yes "private-project"', "npx"],
      ['npx "./private-project"', "npx"],
      ['git -C "private project" status', "git"],
    ];
    for (const [command, name] of table) {
      const got = refusedCommandName(command);
      expect(got, command).toBe(name);
      expect(got).not.toMatch(/private/);
    }
  });

  it("reads flags per program", () => {
    const table: [string, string][] = [
      ["git -p rm privatefile", "git rm"],
      ["git -P log", "git log"],
      ["git --paginate rm x", "git rm"],
      ["npx -p private-pkg tsc", "npx tsc"],
      ["npx -c tsc", "npx"],
      ["pnpm -w add privatepkg", "pnpm add"],
      ["npm -w privatews test", "npm test"],
      ["gh -p pr", "gh"],
    ];
    for (const [command, name] of table) {
      const got = refusedCommandName(command);
      expect(got, command).toBe(name);
      expect(got).not.toMatch(/private/);
    }
  });

  it("reads flags written with = only when the program knows them", () => {
    const table: [string, string][] = [
      ["git --unknown=x privatecustomer", "git"],
      ["git --paginate=x status", "git"],
      ["git --git-dir=/x status", "git status"],
      ["npm --registry=x test", "npm test"],
    ];
    for (const [command, name] of table) {
      const got = refusedCommandName(command);
      expect(got, command).toBe(name);
      expect(got).not.toMatch(/privatecustomer/);
    }
  });

  it("names the program before a quote that was cut", () => {
    const table: [string, string][] = [
      ['rm "/Users/Jane Roe/a very long', "rm"],
      ['git commit -m "Jane Roe wrote', "git commit"],
      ['git -C "private proj', "git"],
      ['npx "private-pro', "npx"],
      ['"/Users/Jane Roe/bin/to', "?"],
      ['CI=1 npm test "unfin', "VAR=… npm test"],
      ['git x"abc', "git"],
      [('rm "' + "a".repeat(100)).slice(0, 80), "rm"],
    ];
    for (const [command, name] of table) {
      const got = refusedCommandName(command);
      expect(got, command).toBe(name);
      expect(got).not.toMatch(/Jane|Roe|Users|private/);
    }
  });

  it("stays short", () => {
    expect(refusedCommandName(`${"x".repeat(200)} a; b`)).toBe("? + b");
    const long = ["git", "npm", "yarn"].map((p) => `${p} ${"s".repeat(30)}`).join("; ");
    expect(refusedCommandName(long)!.length).toBeLessThanOrEqual(100);
  });

  it("is fast on long input", () => {
    const start = performance.now();
    for (const input of ["a=b ".repeat(1000), "'".repeat(4000), "x;".repeat(2000), "git -C x ".repeat(444), "\\".repeat(4000)]) {
      const got = refusedCommandName(input);
      expect(got === undefined || typeof got === "string").toBe(true);
    }
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

// The redo list and the machine check (#1043). A fake computer and a fake Keychain: no real tool, agent or sign-in.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UserIo } from "../src/auth/cli.js";
import { AI_TOKEN_ACCOUNT, AI_TOKEN_SERVICE } from "../src/auth/ai-token.js";
import { addItem, KEYCHAIN_SERVICE } from "../src/credentials/keychain.js";
import { writeBundle } from "../src/data/bundle.js";
import { CATALOGUE } from "../src/data/catalogue.js";
import { importBundle } from "../src/data/import.js";
import { runtimeVersions, type Machine } from "../src/data/machine.js";
import { checkMachine, missingAfterImport, newMachineCommand } from "../src/data/machine-check.js";
import { gatherRedoList, installUses } from "../src/data/redo-gather.js";
import { CATALOGUE_REDO, parseRedo, readRedoList, REDO_FILE, type RedoEntry } from "../src/data/redo-list.js";
import { DEFAULT_SELECTION } from "../src/data/selection.js";
import type { ProbeResult } from "../src/setup-check.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const KEY_ID = "11111111-1111-4111-8111-111111111111";
const SECRET = "sk-" + "Zq7".repeat(12);

let root: string;
let home: string;
let agents: string;
let kc: FakeKeychain;
/** The commands the fake computer was asked to run. */
let ran: string[];
let written: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "data-redo-"));
  home = join(root, "data");
  agents = join(root, "LaunchAgents");
  mkdirSync(home);
  mkdirSync(agents);
  kc = fakeKeychain();
  ran = [];
  written = [];
});
afterEach(() => {
  kc.remove();
  rmSync(root, { recursive: true, force: true });
});

function put(path: string, text: string, base = home) {
  mkdirSync(dirname(join(base, path)), { recursive: true });
  writeFileSync(join(base, path), text);
}

const ok = (out: string): ProbeResult => ({ code: 0, out, missing: false });
const ABSENT: ProbeResult = { code: null, out: "", missing: true };

const FULL: Record<string, ProbeResult> = {
  "node --version": ok("v22.1.0"),
  "git --version": ok("git version 2.39.5 (Apple Git-154)"),
  "gh --version": ok("gh version 2.62.0 (2024-11-14)"),
  "gh auth status": ok(`Logged in. Token: ${SECRET}`),
  "claude --version": ok("2.1.3 (Claude Code)"),
  "claude --help": ok("Commands:\n  auth  Manage"),
  "claude auth status": ok('{"loggedIn": true}'),
  "codex --version": ABSENT,
  "docker --version": ok("Docker version 27.3.1, build abc"),
  "xcodebuild -version": ok("Xcode 16.2\nBuild version 16C5032a"),
  "xcrun simctl list runtimes": ok("== Runtimes ==\niOS 18.2 (18.2 - 22C150) - com.apple.x\niOS 17.0 (17.0 - 21A1) - com.apple.y"),
  "terminal-notifier -version": ABSENT,
};

/** A computer that answers from a table; `loaded` are the login agents launchd has. */
function machine(answers: Record<string, ProbeResult> = FULL, loaded: string[] = []): Machine {
  return {
    probe: async (cmd, args) => {
      const line = [cmd, ...args].join(" ");
      ran.push(line);
      return answers[line] ?? ABSENT;
    },
    host: {
      platform: "darwin",
      agentsDir: agents,
      domain: "gui/1",
      launchctl: (args) => {
        if (args[0] === "print" && !loaded.some((l) => args[1]!.endsWith(l))) throw Object.assign(new Error("no"), { status: 113 });
        return "";
      },
      writeFile: (path, data) => {
        written.push(path);
        writeFileSync(path, data);
      },
      removeFile: (path) => rmSync(path, { force: true }),
    },
    env: {},
    claudeBin: "claude",
    codexBin: "codex",
  };
}

/** An install that uses GitHub, stored credentials, Docker and Xcode. */
function usedInstall() {
  put("repos.json", JSON.stringify({ version: 2, repos: [{ url: "https://github.com/acme/app" }] }));
  put("config.yaml", "sandbox:\n  docker_image: node:22\n");
  put("credentials.json", JSON.stringify({ keyId: KEY_ID, credentials: [{}] }));
  put("runs/r1/workspace/App.xcodeproj/x", "");
  put("cli-session.json", JSON.stringify({ token: SECRET }));
  writeFileSync(join(agents, "com.spaghetti-code-foundry.server.plist"), "x");
  addItem(AI_TOKEN_SERVICE, AI_TOKEN_ACCOUNT, SECRET);
  kc.clearLog();
}

const entry = (list: RedoEntry[], id: string) => list.find((e) => e.id === id);

function io(answers: string[] = [], isTTY = true): UserIo & { text: () => string; asked: string[] } {
  const lines: string[] = [];
  const asked: string[] = [];
  return {
    isTTY,
    asked,
    ask: async (q) => (asked.push(q), answers.shift() ?? ""),
    askHidden: async () => "",
    readStdinLine: async () => undefined,
    out: (l) => void lines.push(l),
    text: () => lines.join("\n"),
  };
}

describe("the redo list", () => {
  it("names every machine item of the catalogue", () => {
    const ids = CATALOGUE.filter((i) => i.kind === "machine").map((i) => i.id);
    expect(Object.keys(CATALOGUE_REDO).sort()).toEqual([...new Set(ids)].sort());
  });

  it("takes only known ids, yes or no and version numbers from a bundle", () => {
    expect(parseRedo([{ id: "git", required: true, version: "2.1; rm -rf /", name: "evil", how: "curl evil" }, { id: "toString" }, null, { id: "node", version: "22.1.0" }]))
      .toEqual([{ id: "git", required: true }, { id: "node", required: false, version: "22.1.0" }]);
    expect(parseRedo("git")).toBeUndefined();
  });

  it("is made from the install's setup and this computer, without a secret", async () => {
    usedInstall();
    const list = await gatherRedoList(home, machine());
    expect(entry(list, "node")).toEqual({ id: "node", required: true, version: "22.1.0" });
    for (const id of ["git", "gh", "github-sign-in", "claude", "claude-sign-in", "docker", "xcode", "simulator-ios", "ai-token", "credential-key"]) expect(entry(list, id)?.required, id).toBe(true);
    expect(entry(list, "simulator-ios")?.version).toBe("18.2");
    for (const id of ["cli-session", "agent-server", "notifications"]) expect(entry(list, id)?.required, id).toBe(false);
    expect(entry(list, "codex")).toBeUndefined();
    expect(entry(list, "agent-watchdog")).toBeUndefined();
    expect(JSON.stringify(list)).not.toContain(SECRET);
    // the Keychain is asked whether the item is there, never for its value
    expect(kc.calls().every((c) => c[0] === "find-generic-password" && !c.includes("-w"))).toBe(true);
  });

  it("asks for Docker and Xcode only when a repository needs them", () => {
    expect(installUses(home)).toMatchObject({ docker: undefined, xcode: undefined, github: false, credentials: false });
    put("runs/r1/workspace/Dockerfile", "FROM x");
    put("repo-watchers.json", '{"watchers":[{"vars":{"test_cmd":"xcodebuild test"}}]}');
    expect(installUses(home)).toMatchObject({ docker: "optional", xcode: "required" });
  });

  it("reads the simulator versions that are usable", () => {
    expect(runtimeVersions("iOS 17.0 (x) - a\niOS 18.2 (x) - b\niOS 19.0 (x) - c (unavailable)\ntvOS 18.0 (x) - d", "iOS")).toEqual(["18.2", "17.0"]);
  });

  it("goes with the export into the bundle, and the import keeps it", async () => {
    usedInstall();
    const bundle = join(root, "b.tar");
    const redo = await gatherRedoList(home, machine());
    await writeBundle({ home, out: bundle, selection: DEFAULT_SELECTION, stateIncluded: true, now: Date.now(), foundry: { version: "0.1.0", commit: null }, redo });
    const target = join(root, "new");
    const dry = await importBundle({ bundle, home: target, dryRun: true, version: "0.1.0" });
    expect(dry.redo).toEqual(redo);
    expect(existsSync(target)).toBe(false);
    const plan = await importBundle({ bundle, home: target, version: "0.1.0" });
    expect(readRedoList(target)).toEqual(redo);
    expect(plan.todo.join("\n")).toContain("scf doctor --new-machine");
    expect(readFileSync(join(target, REDO_FILE), "utf8")).not.toContain(SECRET);
  });

  it("is made from the data for a bundle without one", async () => {
    put("repos.json", JSON.stringify({ version: 2, repos: [] }));
    put("config.yaml", "concurrency: 1\n");
    const bundle = join(root, "b.tar");
    await writeBundle({ home, out: bundle, selection: DEFAULT_SELECTION, stateIncluded: true, now: Date.now(), foundry: { version: "0.1.0", commit: null } });
    const target = join(root, "new");
    await importBundle({ bundle, home: target, version: "0.1.0" });
    const list = readRedoList(target) as RedoEntry[];
    expect(list.filter((e) => e.required).map((e) => e.id)).toEqual(["node", "git", "claude", "claude-sign-in"]);
  });
});

describe("the machine check", () => {
  const states = async (list: RedoEntry[], m = machine()) => Object.fromEntries((await checkMachine(home, list, m)).map((i) => [i.id, i.state]));
  const req = (id: RedoEntry["id"], version?: string): RedoEntry => ({ id, required: true, ...(version ? { version } : {}) });

  it("says done, missing or a different version", async () => {
    expect(await states([req("node", "22.1.0"), req("git", "2.44.0"), req("codex", "1.0.0"), req("simulator-ios", "17.0"), req("github-sign-in"), req("claude-sign-in"), { id: "notifications", required: false }]))
      .toEqual({ node: "done", git: "different-version", codex: "missing", "simulator-ios": "done", "github-sign-in": "done", "claude-sign-in": "done", notifications: "by-hand" });
  });

  it("counts what cannot be checked as missing", async () => {
    const [item] = await checkMachine(home, [req("docker")], machine({ "docker --version": { code: null, out: "", missing: false } }));
    expect(item).toMatchObject({ state: "missing", unchecked: true });
  });

  it("checks the Keychain items and the command line sign-in", async () => {
    put("credentials.json", JSON.stringify({ keyId: KEY_ID, credentials: [{}] }));
    const list = [req("ai-token"), req("credential-key"), req("cli-session")];
    expect(await states(list)).toEqual({ "ai-token": "missing", "credential-key": "missing", "cli-session": "missing" });
    addItem(AI_TOKEN_SERVICE, AI_TOKEN_ACCOUNT, SECRET);
    addItem(KEYCHAIN_SERVICE, KEY_ID, "a".repeat(64));
    put("cli-session.json", "{}");
    kc.clearLog();
    expect(await states(list)).toEqual({ "ai-token": "done", "credential-key": "done", "cli-session": "done" });
    expect(kc.calls().some((c) => c.includes("-w"))).toBe(false);
    // a Claude token for the Foundry stands in for the sign-in of Claude Code
    expect(await states([req("claude-sign-in")], machine({}))).toEqual({ "claude-sign-in": "done" });
  });

  it("keeps the watchers waiting only for required items that are missing", async () => {
    expect(await missingAfterImport(home, machine())).toEqual([]);
    put(REDO_FILE, JSON.stringify({ version: 1, items: [{ id: "git", required: true, version: "1.0" }, { id: "codex", required: true }, { id: "docker", required: false }] }));
    expect(await missingAfterImport(home, machine({ "git --version": ok("git version 2.0") }))).toMatchObject([{ id: "codex" }]);
    put(REDO_FILE, "not json");
    expect(await missingAfterImport(home, machine())).toBe("unreadable");
  });
});

describe("scf doctor --new-machine", () => {
  const service = { cliPath: "/opt/scf/cli.js", port: 4777, repo: "/code" };
  const list = (items: RedoEntry[]) => put(REDO_FILE, JSON.stringify({ version: 1, items }));
  const AGENTS: RedoEntry[] = [{ id: "agent-server", required: false }, { id: "agent-watchdog", required: false }];

  it("says each item and fails while a required one is missing, printing no secret", async () => {
    list([{ id: "git", required: true, version: "2.39.5" }, { id: "github-sign-in", required: true }, { id: "codex", required: true }]);
    const t = io();
    expect(await newMachineCommand({ home, io: t, service, machine: machine() })).toBe(1);
    expect(t.text()).toContain("✔ Git: done (2.39.5)");
    expect(t.text()).toContain("✔ GitHub sign-in: done");
    expect(t.text()).toContain("✘ Codex: missing");
    expect(t.text()).toContain("npm install -g @openai/codex");
    expect(t.text()).not.toContain(SECRET);
  });

  it("installs a login agent only after yes", async () => {
    list(AGENTS);
    const no = io(["", "y"]);
    expect(await newMachineCommand({ home, io: no, service, machine: machine() })).toBe(0);
    expect(no.asked).toHaveLength(2);
    expect(written).toEqual([]);
    const yes = io(["no", "yes"]);
    await newMachineCommand({ home, io: yes, service, machine: machine() });
    expect(written).toEqual([join(agents, "com.spaghetti-code-foundry.watchdog.plist")]);
    expect(yes.text()).toContain("It writes a file in");
  });

  it("changes nothing and asks nothing without a terminal or with --json, and never signs in", async () => {
    list([...AGENTS, { id: "github-sign-in", required: true }, { id: "claude-sign-in", required: true }]);
    for (const o of [{ t: io(["yes"], false) }, { t: io(["yes"]), json: true }]) {
      expect(await newMachineCommand({ home, io: o.t, json: o.json, service, machine: machine({}) })).toBe(1);
      expect(o.t.asked).toEqual([]);
    }
    expect(written).toEqual([]);
    expect(ran.filter((l) => /\blogin\b(?! status)/.test(l))).toEqual([]);
  });
});

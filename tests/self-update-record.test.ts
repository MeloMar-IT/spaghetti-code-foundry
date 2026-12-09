import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { UpdateStep } from "../src/self-update-state.js";
import { detectTestCmd, judgeTestCmd, passedBefore, releaseRecord, sameTests, testedDir, testedKey, updaterCmds, watcherTestCmds } from "../src/self-update-tests.js";

const dirs: string[] = [];
const make = (files: Record<string, string> = {}) => {
  const d = mkdtempSync(join(tmpdir(), "scf-rec-"));
  dirs.push(d);
  for (const [k, v] of Object.entries(files)) {
    mkdirSync(dirname(join(d, k)), { recursive: true });
    writeFileSync(join(d, k), v);
  }
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("testedKey", () => {
  it("is what the flows compute with printf and shasum", () => {
    const tree = "0123456789abcdef0123456789abcdef01234567";
    for (const cmd of ["npm ci && npm test", `sh -c 'echo "$HOME"'`]) {
      const sh = execFileSync("sh", ["-c", "printf '%s\\n%s\\n' \"$1\" \"$2\" | shasum -a 256 | cut -c1-64", "sh", tree, cmd], { encoding: "utf8" }).trim();
      expect(testedKey(tree, cmd)).toBe(sh);
      expect(testedKey(tree, cmd)).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("is computed with shasum -a 256 in every flow", () => {
    const keyLine = /"\$tree" "\$\w+" \| shasum/;
    const counts = new Map<string, number>();
    for (const f of readdirSync("flows").filter((n) => n.endsWith(".yaml"))) {
      const text = readFileSync(join("flows", f), "utf8");
      expect(text).not.toContain("shasum | cut -c1-40");
      const lines = text.split("\n").filter((l) => keyLine.test(l));
      for (const l of lines) expect(l).toContain("shasum -a 256 | cut -c1-64");
      counts.set(f, lines.length);
    }
    for (const f of ["issue-code-daily.yaml", "issue-gitflow.yaml", "release-daily.yaml"]) {
      expect(counts.get(f) ?? 0).toBeGreaterThan(0);
    }
    const release = readFileSync(join("flows", "release-daily.yaml"), "utf8");
    expect(release).toContain('"${#key}" -eq 64');
    expect(release).not.toContain('"${#key}" -eq 40');
    expect(release).toContain("(tree|checked) [0-9a-f]{40}");
  });
});

describe("passedBefore", () => {
  const tree = "0123456789abcdef0123456789abcdef01234567";
  const other = "89abcdef0123456789abcdef0123456789abcdef";
  const good = `run r1, 2026-01-01T00:00Z, tree ${tree}`;
  const put = (d: string, content: string, cmd = "npm test") => writeFileSync(join(d, testedKey(tree, cmd)), content);

  it("returns the run and the time of a checked record", () => {
    const d = make();
    put(d, `${good}\n`);
    expect(passedBefore(d, tree, "npm test")).toBe("run r1, 2026-01-01T00:00Z");
    put(d, good);
    expect(passedBefore(d, tree, "npm test")).toBe("run r1, 2026-01-01T00:00Z");
  });

  it("rejects everything else", () => {
    const d = make();
    const bad = ["run X, 2026-01-01T00:00Z\n", `run r1, 2026-01-01T00:00Z, tree ${other}\n`, `${good}\n${good}\n`, ` ${good}\n`, `${good}\r\n`, "",
      `${good}\n${"x".repeat(200)}`, `run a b, 2026-01-01T00:00Z, tree ${tree}\n`, `run $(x), 2026-01-01T00:00Z, tree ${tree}\n`];
    for (const c of bad) {
      put(d, c);
      expect(passedBefore(d, tree, "npm test"), JSON.stringify(c)).toBeUndefined();
    }
  });

  it("rejects a record at the key of another command, a missing file, a folder and a symlink", () => {
    const d = make();
    put(d, `${good}\n`, "npm ci && npm test");
    expect(passedBefore(d, tree, "npm test")).toBeUndefined();
    expect(passedBefore(join(d, "nope"), tree, "npm test")).toBeUndefined();
    mkdirSync(join(d, testedKey(tree, "x")));
    expect(passedBefore(d, tree, "x")).toBeUndefined();
    writeFileSync(join(d, "real"), `${good}\n`);
    symlinkSync(join(d, "real"), join(d, testedKey(tree, "y")));
    expect(passedBefore(d, tree, "y")).toBeUndefined();
  });

  it("rejects a bad tree and an empty command, and never throws", () => {
    const d = make();
    writeFileSync(join(d, testedKey(tree.toUpperCase(), "npm test")), `${good}\n`);
    expect(passedBefore(d, tree.toUpperCase(), "npm test")).toBeUndefined();
    expect(passedBefore(d, tree.slice(1), "npm test")).toBeUndefined();
    put(d, `${good}\n`, "");
    expect(passedBefore(d, tree, "")).toBeUndefined();
    writeFileSync(join(d, "file"), "x");
    expect(passedBefore(join(d, "file"), tree, "npm test")).toBeUndefined();
  });
});

describe("detectTestCmd", () => {
  const pkg = { "package.json": '{"scripts":{"test":"x"}}', "package-lock.json": "{}" };

  it("reads what tools/detect-commands prints", async () => {
    expect(await detectTestCmd(make(pkg))).toBe("npm ci && npm test");
    expect(await detectTestCmd(make({ ...pkg, "node_modules/.keep": "" }))).toBe("npm test");
    expect(await detectTestCmd(make({ ".claude-factory/config.yaml": 'test_cmd: "true"\n' }))).toBe("true");
  });

  it("gives undefined for nothing, a missing tool and more than one line", async () => {
    expect(await detectTestCmd(make())).toBeUndefined();
    expect(await detectTestCmd(make(pkg), join(tmpdir(), "no-such-tool"))).toBeUndefined();
    const tool = join(make({ "t.sh": "echo a\necho b\n" }), "t.sh");
    expect(await detectTestCmd(make(), tool)).toBeUndefined();
  });
});

describe("judgeTestCmd", () => {
  const step: UpdateStep = { name: "test", cmd: "npm", args: ["test"] };
  const OWN = "not the updater's test step nor the project's test command";
  const NOT_FULL = "it does not run the full test suite";

  it("accepts the updater's own step, configured or not", () => {
    for (const c of ["npm test", "npm ci && npm test"]) expect(judgeTestCmd(step, c, []), c).toEqual({ ok: true });
  });

  it("accepts a configured command that only adds an install or a build", () => {
    for (const c of ["npm ci && npm run build && npm test", "npm ci --no-audit --no-fund && npm run build && npm test", "npm install --silent && npm test",
      "npm run build && npm test", "npm ci && npm test && npm run build"]) {
      expect(judgeTestCmd(step, c, [c]), c).toEqual({ ok: true });
    }
  });

  it("refuses every other configured command", () => {
    for (const c of ["true", "exit 0", "npm test -- a.test.ts", "npm test || true", "cd x && npm test", "npm test && npm test", "npm run build",
      "npm ci && npm install && npm run build && npm run build && npm test", "npm ci -- x && npm test", "npm install left-pad && npm test",
      "npm ci --prefix=x && npm test", "npm run lint && npm test", "npm run build; npm test", "npm run build&&npm test", " npm test ", "npm test | cat"]) {
      expect(judgeTestCmd(step, c, [c]), c).toEqual({ ok: false, why: NOT_FULL });
    }
  });

  it("refuses a command that is neither the step nor configured, and an empty one", () => {
    expect(judgeTestCmd(step, "npm run build && npm test", [])).toEqual({ ok: false, why: OWN });
    expect(judgeTestCmd(step, "true", ["npm test -x"])).toEqual({ ok: false, why: OWN });
    expect(judgeTestCmd(step, "", [""])).toEqual({ ok: false, why: "no test command" });
    expect(judgeTestCmd(step, undefined, [])).toEqual({ ok: false, why: "no test command" });
    expect(judgeTestCmd(undefined, "npm test", [])).toEqual({ ok: false, why: "no test command" });
  });

  it("trusts nothing for a step with a part that is not plain text", () => {
    const unsafe: UpdateStep = { name: "test", cmd: "sh", args: ["-c", "npm test"] };
    expect(updaterCmds(unsafe)).toEqual([]);
    expect(judgeTestCmd(unsafe, "sh -c npm test", ["sh -c npm test"])).toEqual({ ok: false, why: NOT_FULL });
    expect(updaterCmds(step)).toEqual(["npm test", "npm ci && npm test"]);
  });
});

describe("releaseRecord", () => {
  const step: UpdateStep = { name: "test", cmd: "npm", args: ["test"] };
  const tree = "0123456789abcdef0123456789abcdef01234567";
  const put = (d: string, cmd: string, content = `run r1, 2026-01-01T00:00Z, tree ${tree}\n`) => writeFileSync(join(d, testedKey(tree, cmd)), content);

  it("gives each reason", () => {
    const d = make();
    expect(releaseRecord(d, "nope", step, ["npm test"], [])).toEqual({ why: "the tree of this commit is not known" });
    expect(releaseRecord(d, tree, step, [], [])).toEqual({ why: "no test command is known for this code" });
    expect(releaseRecord(d, tree, step, ["npm test"], [])).toEqual({ why: "no record for this tree" });
    put(d, "true");
    expect(releaseRecord(d, tree, step, ["npm test", "true"], ["true"]))
      .toEqual({ why: "record made with another command: true (it does not run the full test suite)" });
    expect(releaseRecord(d, tree, step, null as never, [])).toEqual({ why: "the record could not be read" });
  });

  it("takes an accepted record even after a refused one", () => {
    const d = make();
    put(d, "true");
    put(d, "npm ci && npm test");
    expect(releaseRecord(d, tree, step, ["true", "npm ci && npm test"], ["true"])).toEqual({ by: "run r1, 2026-01-01T00:00Z" });
  });

  it("takes neither form of a story record", () => {
    for (const content of ["run s1, 2026-01-01T00:00Z\n", `run s1, 2026-01-01T00:00Z, checked ${tree}\n`]) {
      const d = make();
      put(d, "npm test", content);
      expect(releaseRecord(d, tree, step, ["npm test"], []), content).toEqual({ why: "no record for this tree" });
    }
  });
});

describe("watcherTestCmds and testedDir", () => {
  const w = (github_repo: string, test_cmd?: string) => ({ github_repo, vars: (test_cmd === undefined ? {} : { test_cmd }) as Record<string, string> });

  it("gives the distinct usable test commands of the repository's watchers", () => {
    const watchers = [w("acme/foundry", "npm test"), w("Acme/Foundry.git", "make"), w("acme/foundry", "npm test"), w("acme/other", "no"), w("", "no"),
      w("acme/foundry"), w("acme/foundry", ""), w("acme/foundry", "auto"), w("acme/foundry", "a\nb"), w("acme/foundry", "a\rb"), w("acme/foundry", "x".repeat(1001))];
    expect(watcherTestCmds(watchers, "acme/foundry")).toEqual(["npm test", "make"]);
    expect(watcherTestCmds(watchers, undefined)).toEqual([]);
  });

  it("is tested-v2 in the data folder", () => {
    expect(testedDir()).toBe(join(process.env.FACTORY_HOME!, "tested-v2"));
  });
});

describe("sameTests", () => {
  const step: UpdateStep = { name: "test", cmd: "npm", args: ["test"] };
  it("accepts the step's own command, alone or after npm ci", () => {
    expect(sameTests(step, "npm test")).toBe(true);
    expect(sameTests(step, "npm ci && npm test")).toBe(true);
  });
  it("rejects every other command and unsafe steps", () => {
    for (const c of ["true", "npm test && x", "npm ci && npm ci && npm test", "npm  test", "yarn install && npm test", undefined, ""]) {
      expect(sameTests(step, c), String(c)).toBe(false);
    }
    expect(sameTests(undefined, "npm test")).toBe(false);
    expect(sameTests({ name: "test", cmd: "sh", args: ["-c", "npm test"] }, "sh -c npm test")).toBe(false);
    expect(sameTests({ name: "test", cmd: "sh", args: ["a;b"] }, "sh a;b")).toBe(false);
  });
});

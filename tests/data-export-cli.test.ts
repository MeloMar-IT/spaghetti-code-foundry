// `scf data export` (#1040): the questions with a fake terminal, and the real command on a legacy data folder.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UserIo } from "../src/auth/cli.js";
import { exportCommand, NOT_EXPORTED, type ExportOptions } from "../src/data/export-cli.js";
import { DEFAULT_SELECTION, readSelection } from "../src/data/selection.js";

let root: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "data-export-"));
  home = join(root, "home");
  put("config.yaml", "concurrency: 2\n");
  put("runs/r1/run.json", JSON.stringify({ runId: "r1", status: "succeeded", startedAt: new Date().toISOString() }));
  put("runs/r1/workspace/file", "x".repeat(2048));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(rel: string, text: string, base = home) {
  mkdirSync(join(base, rel, ".."), { recursive: true });
  writeFileSync(join(base, rel), text);
}
const saved = () => join(home, "data-selection.json");

/** Runs the command. `answer` gets each question; by default it presses Enter. A thrown error cancels, as Ctrl-C does. */
async function run(
  over: Partial<ExportOptions> = {},
  answer: (question: string, n: number) => string = () => "",
  isTTY = true,
  secret: { typed?: string[]; line?: string } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const hidden: string[] = [];
  const io: UserIo = {
    isTTY,
    ask: async (q) => (asked.push(q), answer(q, asked.length)),
    askHidden: async (q) => (hidden.push(q), secret.typed?.[hidden.length - 1] ?? ""),
    readStdinLine: async () => secret.line,
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
  };
  const code = await exportCommand({ home, io, ...over });
  return { code, out: out.join("\n"), err: err.join("\n"), asked, hidden };
}

describe("scf data export on a terminal", () => {
  it("asks one question per history type, then state and workspaces, and saves after Enter", async () => {
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.asked.map((q) => q.split(/[:(]/)[0]!.trim())).toEqual([
      "Run records and evidence", "Audit log", "Usage and costs", "Telemetry", "Daily digests", "Monitor findings",
      "Take state along when the Foundry is drained", "Take run workspaces and caches along", expect.stringContaining("Save this choice to"),
    ]);
    expect(r.asked[0]).toMatch(/none 0 \(0 B\) · 7 days 1 \(\d+ B\) · 30 days 1 .* · 90 days 1 .* · all 1 .*\[90 days\]: $/);
    expect(r.out).toMatch(/GROUP +CHOICE +COUNT +SIZE/);
    expect(r.out).toMatch(/\nAudit log +all /);
    expect(r.out).toMatch(/\nTelemetry +none /);
    expect(r.out).toMatch(/\nRun workspaces and caches +not taken +1 +2\.0 KB/);
    expect(r.out).toMatch(/\nTotal: 2 items, \d+ B\n/);
    expect(r.out).toContain("Set up again on the new computer:\n  - ");
    expect(r.out.endsWith(NOT_EXPORTED)).toBe(true);
    expect(readSelection(saved())).toEqual(DEFAULT_SELECTION);
  });

  it("writes nothing after no", async () => {
    const r = await run({}, (q) => (q.includes("Save this choice") ? "n" : ""));
    expect(r.code).toBe(0);
    expect(existsSync(saved())).toBe(false);
  });

  it("takes the answers, and asks again after a bad one", async () => {
    let telemetry = 0;
    const r = await run({}, (q) => {
      if (q.startsWith("Telemetry")) return telemetry++ ? "7" : "14";
      return q.startsWith("Take run workspaces") ? "y" : "";
    });
    expect(r.out).toContain("Type none, 7, 30, 90 or all (Enter keeps none).");
    expect(r.out).toContain("Warning: Run workspaces and caches are rebuilt by the Foundry; taking them adds 2.0 KB.");
    expect(r.out).toMatch(/\nTotal: \d+ items, 2\.\d KB\n/);
    expect(readSelection(saved())).toMatchObject({ history: { telemetry: "7d" }, rebuildable: true });
  });

  it("shows that state is left out while a job is queued", async () => {
    put("queue.json", JSON.stringify([{ runId: "r2" }]));
    const r = await run();
    expect(r.out).toMatch(/\nState +left out \(not drained\)/);
    expect(r.out).toContain("Warning: State is left out until the Foundry is drained: 1 queued, 0 running.");
  });

  it("starts from the saved choice, and from the defaults when it cannot be used", async () => {
    put("data-selection.json", JSON.stringify({ version: 1, history: { runs: "7d" } }));
    expect((await run()).asked[0]).toContain("[7 days]");
    put("data-selection.json", "{");
    const r = await run();
    expect(r.err).toContain("The saved choice cannot be used: the file is not valid JSON. The defaults are used.");
    expect(readSelection(saved())).toEqual(DEFAULT_SELECTION);
  });

  it("ends with 1 and writes nothing when cancelled", async () => {
    const r = await run({}, () => {
      throw new Error("cancelled");
    });
    expect(r).toMatchObject({ code: 1, err: "Cancelled." });
    expect(existsSync(saved())).toBe(false);
  });
});

describe("scf data export without questions", () => {
  it("prints the plan of a selection file, and writes only with --save", async () => {
    put("f.json", JSON.stringify({ version: 1, history: { runs: "none" } }), root);
    const r = await run({ selection: join(root, "f.json") });
    expect(r).toMatchObject({ code: 0, asked: [] });
    expect(r.out).toMatch(/\nRun records and evidence +none /);
    expect(existsSync(saved())).toBe(false);
    const target = join(root, "g.json");
    expect((await run({ selection: join(root, "f.json"), save: target })).asked).toEqual([]);
    expect(readSelection(target)?.history.runs).toBe("none");
    expect(existsSync(saved())).toBe(false);
  });

  it("ends with 1 and a plain message, without a path, for a file that cannot be used or is missing", async () => {
    put("f.json", JSON.stringify({ version: 1, machine: true }), root);
    const bad = await run({ selection: join(root, "f.json") });
    expect(bad).toMatchObject({ code: 1, out: "", err: 'The selection file cannot be used: unknown key "machine": items of this computer are never included' });
    expect(await run({ selection: join(root, "none.json") })).toMatchObject({ code: 1, err: "The selection file cannot be used: no such file" });
  });

  it("asks and writes nothing when the input is not a terminal", async () => {
    const r = await run({}, undefined, false);
    expect(r).toMatchObject({ code: 0, asked: [] });
    expect(r.out).toContain("Total:");
    expect(existsSync(saved())).toBe(false);
  });

  it("prints exactly one JSON document with --json and asks nothing, also on a terminal", async () => {
    const r = await run({ json: true });
    expect(r.asked).toEqual([]);
    const doc = JSON.parse(r.out) as Record<string, unknown>;
    expect(Object.keys(doc)).toEqual(["selection", "choices", "selected"]);
    expect(r.err).toBe(NOT_EXPORTED);
    expect(existsSync(saved())).toBe(false);
    const withSave = await run({ json: true, save: saved() });
    expect(() => JSON.parse(withSave.out)).not.toThrow();
    expect(withSave.err).toContain("Saved the choice to");
    expect(existsSync(saved())).toBe(true);
  });
});

describe("scf data export --out", () => {
  const out = () => join(root, "b.tar");
  const sel = () => {
    put("f.json", JSON.stringify({ version: 1, history: { runs: "all" } }), root);
    return join(root, "f.json");
  };
  const tmps = () => readdirSync(root).filter((n) => n.endsWith(".tmp"));

  it("writes the bundle, names what was left out, and does not print NOT_EXPORTED", async () => {
    const r = await run({ selection: sel(), out: out() });
    expect(r.code).toBe(0);
    expect(existsSync(out())).toBe(true);
    expect(r.out).toContain(`Wrote ${out()}`);
    expect(r.out).toContain("Checked: every file in the bundle matches the manifest.");
    expect(r.out).toMatch(/Left out[^\n]*\n\s+- config\.yaml: /);
    expect(r.out).not.toContain("Nothing was exported");
    expect(tmps()).toEqual([]);
  });

  it("lists referenced old runs apart from secrets, with one line per history type", async () => {
    put("runs-archive/a-old/run.json", JSON.stringify({ startedAt: "2000-01-01T00:00:00Z" }));
    put("audit.jsonl", `${JSON.stringify({ time: new Date().toISOString(), runId: "a-old" })}\n`);
    put("f.json", JSON.stringify({ version: 1, history: { runs: "90d", audit: "30d" } }), root);
    const r = await run({ selection: join(root, "f.json"), out: out() });
    expect(r.out).toContain("Audit log (30 days): 1 of 1 records, 1 of 1 files");
    expect(r.out).toMatch(/secrets are not written[^\n]*\n {2}- config\.yaml: [^\n]*\n\nLeft out, because they are older[^\n]*\n {2}- runs-archive\/a-old/);
  });

  it("prints one JSON document with the manifest summary and the check", async () => {
    const r = await run({ selection: sel(), out: out(), json: true });
    const doc = JSON.parse(r.out) as { bundle: { check: { ok: boolean }; manifest: Record<string, unknown> } };
    expect(Object.keys(doc)).toEqual(["selection", "choices", "selected", "bundle"]);
    expect(doc.bundle.check.ok).toBe(true);
    expect(doc.bundle.manifest).toMatchObject({ encrypted: false, format: 1 });
    expect(doc.bundle.manifest).not.toHaveProperty("files");
    expect(r.err).not.toContain("Nothing was exported");
  });

  it("refuses an out file in the data folder, in a missing folder or a folder, with one JSON document and code 1", async () => {
    for (const target of [join(home, "b.tar"), join(root, "none", "b.tar"), root]) {
      const r = await run({ selection: sel(), out: target, json: true });
      expect(r.code).toBe(1);
      const doc = JSON.parse(r.out) as { bundle: { exported: boolean; error: string } };
      expect(doc.bundle.exported).toBe(false);
      expect(r.err).toContain("The export failed:");
    }
    expect(existsSync(join(home, "b.tar"))).toBe(false);
    expect((await run({ selection: sel(), out: join(home, "b.tar") })).out).not.toContain("Wrote");
  });

  it("decides again whether state is taken, after the questions", async () => {
    put("queue.json", "[]");
    const r = await run({ out: out() }, (q) => {
      if (q.includes("Save this choice")) put("queue.json", JSON.stringify([{ job: "queued-marker" }]));
      return q.includes("Save this choice") ? "n" : "";
    });
    expect(r.code).toBe(0);
    expect(r.err).toContain("no longer drained");
    expect(readFileSync(out()).includes("queued-marker")).toBe(false);
  });
});

describe("scf data export --encrypt", () => {
  const PASS = "correct horse battery";
  const out = () => join(root, "b.scf");
  const sel = () => {
    put("f.json", '{"version":1}', root);
    return join(root, "f.json");
  };
  const nothingWritten = () => {
    expect(readdirSync(root).filter((n) => n !== "home" && n !== "f.json")).toEqual([]);
    expect(existsSync(saved())).toBe(false);
  };

  it("asks twice on a terminal and keeps the passphrase out of everything", async () => {
    const r = await run({ out: out(), encrypt: true }, undefined, true, { typed: [PASS, PASS] });
    expect(r.code, r.err).toBe(0);
    expect(r.hidden).toEqual(["Passphrase for the bundle: ", "Repeat the passphrase: "]);
    expect(r.out).toContain("Encrypted with your passphrase");
    expect(r.out).not.toContain("Left out, because");
    expect(r.out + r.err).not.toContain(PASS);
    expect(readFileSync(out()).includes(PASS)).toBe(false);
    expect(readFileSync(saved(), "utf8")).not.toContain(PASS);
  });

  it("reads one line with --passphrase-stdin, and prints one JSON document", async () => {
    const r = await run({ selection: sel(), out: out(), encrypt: true, passphraseStdin: true, json: true }, undefined, false, { line: PASS });
    expect(r).toMatchObject({ code: 0, hidden: [] });
    expect((JSON.parse(r.out) as { bundle: { manifest: { encrypted: boolean } } }).bundle.manifest.encrypted).toBe(true);
    expect(r.out + r.err).not.toContain(PASS);
  });

  it("writes nothing when the two passphrases differ", async () => {
    const r = await run({ selection: sel(), out: out(), save: saved(), encrypt: true }, undefined, true, { typed: [PASS, `${PASS}!`] });
    expect(r.code).toBe(1);
    expect(r.err).toContain("the two passphrases are not the same");
    expect(r.out + r.err).not.toContain(PASS);
    nothingWritten();
  });

  it("writes nothing without a terminal, or with a missing, empty or short line", async () => {
    const noTty = await run({ selection: sel(), out: out(), save: saved(), encrypt: true }, undefined, false);
    expect(noTty).toMatchObject({ code: 1, hidden: [] });
    expect(noTty.err).toContain("--passphrase-stdin");
    for (const [line, message] of [[undefined, "no passphrase on standard input"], ["", "12 to 1024"], ["elevenchars", "12 to 1024"]] as const) {
      const r = await run({ selection: sel(), out: out(), save: saved(), encrypt: true, passphraseStdin: true }, undefined, false, { line });
      expect(r.code).toBe(1);
      expect(r.err).toContain(message);
    }
    nothingWritten();
    put("b.scf", "old", root);
    await run({ selection: sel(), out: out(), encrypt: true, passphraseStdin: true }, undefined, false, { line: "short" });
    expect(readFileSync(out(), "utf8")).toBe("old");
  });

  it("refuses --encrypt without --out and --passphrase-stdin without --encrypt", async () => {
    expect((await run({ selection: sel(), encrypt: true })).err).toContain("--encrypt needs --out");
    const r = await run({ selection: sel(), out: out(), passphraseStdin: true });
    expect(r.code).toBe(1);
    expect(r.err).toContain("--passphrase-stdin needs --encrypt");
    nothingWritten();
  });

  it("works as a real command, and fails there without a terminal or the stdin option", () => {
    const env: NodeJS.ProcessEnv = { ...process.env, FACTORY_HOME: home };
    const scf = (flags: string[], input: string) =>
      spawnSync(process.execPath, [resolve("dist/cli.js"), "data", "export", "--selection", sel(), "--out", out(), "--encrypt", ...flags], { env, encoding: "utf8", cwd: root, input });
    expect(scf([], "").status).toBe(1);
    expect(existsSync(out())).toBe(false);
    const ok = scf(["--passphrase-stdin"], `${PASS}\n`);
    expect(ok.status, ok.stderr).toBe(0);
    expect(readFileSync(out()).subarray(0, 8).toString()).toBe("SCFCRYPT");
  });
});

describe("the real command on a legacy data folder", () => {
  /** Every path of a folder with its size and time: equal before and after means nothing was written. */
  const snapshot = (dir: string, rel = ""): string[] =>
    readdirSync(join(dir, rel)).sort().flatMap((name) => {
      const path = rel ? `${rel}/${name}` : name;
      const s = lstatSync(join(dir, path));
      return [`${path} ${s.size} ${s.mtimeMs}`, ...(s.isDirectory() ? snapshot(dir, path) : [])];
    });

  // without a terminal there are no questions: this is also what a cancelled choice leaves behind (nothing is saved)
  it.each([[[]], [["--json"]], [["--selection", "f.json"]], [["--selection", "f.json", "--out", "b.tar"]]])("moves and changes nothing with %j", (args) => {
    const user = join(root, "user");
    put(".claude-factory/config.yaml", "concurrency: 2\n", user);
    put("f.json", '{"version":1}', root);
    const before = snapshot(user);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: user };
    delete env.FACTORY_HOME;
    delete env.SCF_HOME;
    const r = spawnSync(process.execPath, [resolve("dist/cli.js"), "data", "export", ...args], { env, encoding: "utf8", cwd: root, input: "" });
    expect(r.status, r.stderr).toBe(0);
    if (args[0] === "--json") expect(JSON.parse(r.stdout)).toHaveProperty("selected");
    else expect(r.stdout).toContain("Total:");
    if (args.includes("--out")) expect(existsSync(join(root, "b.tar"))).toBe(true);
    expect(snapshot(user)).toEqual(before);
    expect(existsSync(join(user, ".spaghetti-code-foundry"))).toBe(false);
    expect(readFileSync(join(user, ".claude-factory", "config.yaml"), "utf8")).toBe("concurrency: 2\n");
  });
});

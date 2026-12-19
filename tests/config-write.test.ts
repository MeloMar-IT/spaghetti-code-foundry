import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, parseConfigText, resetConfigText, saveConfig, writeConfigFile } from "../src/config.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "config-write-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const mode = (p: string) => statSync(p).mode & 0o777;
const tmpFiles = (d = dir) => readdirSync(d).filter((f) => f.endsWith(".tmp"));

describe("writeConfigFile", () => {
  it("writes a new file with mode 0600 and creates the folder", () => {
    const p = join(dir, "sub", "config.yaml");
    writeConfigFile(p, "a: 1\n");
    expect(readFileSync(p, "utf8")).toBe("a: 1\n");
    expect(mode(p)).toBe(0o600);
    expect(tmpFiles(join(dir, "sub"))).toEqual([]);
  });

  it("replaces an existing file and keeps its mode", () => {
    const p = join(dir, "config.yaml");
    writeFileSync(p, "old\n");
    chmodSync(p, 0o640);
    writeConfigFile(p, "new\n");
    expect(readFileSync(p, "utf8")).toBe("new\n");
    expect(mode(p)).toBe(0o640);
    expect(tmpFiles()).toEqual([]);
  });

  it("keeps a link a link and changes its target", () => {
    mkdirSync(join(dir, "real"));
    const target = join(dir, "real", "c.yaml");
    writeFileSync(target, "old\n");
    const link = join(dir, "config.yaml");
    symlinkSync(target, link);
    writeConfigFile(link, "new\n");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("new\n");
    expect(tmpFiles()).toEqual([]);
    expect(tmpFiles(join(dir, "real"))).toEqual([]);
  });

  it("keeps the old content and leaves no temporary file when the rename fails", () => {
    const p = join(dir, "config.yaml");
    writeFileSync(p, "old\n");
    expect(() =>
      writeConfigFile(p, "new\n", {
        rename: () => {
          throw new Error("rename failed");
        },
      }),
    ).toThrow("rename failed");
    expect(readFileSync(p, "utf8")).toBe("old\n");
    expect(tmpFiles()).toEqual([]);
  });

  it("keeps the old content and leaves no temporary file when the write fails", () => {
    const p = join(dir, "config.yaml");
    writeFileSync(p, "old\n");
    expect(() =>
      writeConfigFile(p, "new\n", {
        write: () => {
          throw new Error("disk full");
        },
      }),
    ).toThrow("disk full");
    expect(readFileSync(p, "utf8")).toBe("old\n");
    expect(tmpFiles()).toEqual([]);
    expect(existsSync(p)).toBe(true);
  });

  it("writes every byte when each write takes only a few", () => {
    const p = join(dir, "config.yaml");
    writeFileSync(p, "old\n");
    chmodSync(p, 0o640);
    const text = "name: \u00e4\u20ac\nx: 1\n";
    writeConfigFile(p, text, { write: (fd, data, offset, length) => writeSync(fd, data, offset, Math.min(length, 3)) });
    expect(readFileSync(p, "utf8")).toBe(text);
    expect(mode(p)).toBe(0o640);
    expect(tmpFiles()).toEqual([]);
  });

  const notAll = "not written completely";
  it.each<[string, (length: number) => number, string]>([
    ["reports nothing", () => 0, notAll],
    ["reports a negative count", () => -1, notAll],
    ["reports a fraction", () => 0.5, notAll],
    ["reports more than asked", (length) => length + 1, notAll],
    ["finds the disk full", () => { throw new Error("disk full"); }, "disk full"],
  ])("keeps the old file when a write after a partial one %s", (_name, then, message) => {
    const p = join(dir, "config.yaml");
    writeFileSync(p, "old\n");
    chmodSync(p, 0o640);
    let calls = 0;
    expect(() =>
      writeConfigFile(p, "a longer new text\n", {
        write: (fd, data, offset, length) => (++calls === 1 ? writeSync(fd, data, offset, 3) : then(length)),
      }),
    ).toThrow(message);
    expect(calls).toBe(2);
    expect(readFileSync(p, "utf8")).toBe("old\n");
    expect(mode(p)).toBe(0o640);
    expect(tmpFiles()).toEqual([]);
  });

  // A real process that is killed: no catch or finally runs, as after a power cut or `kill -9`. Needs `npm run build`.
  it("keeps the old content when the process is killed before the rename, and the next save works", () => {
    const p = join(dir, "config.yaml");
    writeFileSync(p, "old\n");
    const script = `
      const { writeConfigFile } = await import(${JSON.stringify(pathToFileURL(resolve("dist/config.js")).href)});
      writeConfigFile(${JSON.stringify(p)}, "new", { rename: () => process.kill(process.pid, "SIGKILL") });
    `;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 15_000 });
    expect([r.signal, r.stderr]).toEqual(["SIGKILL", ""]);
    expect(readFileSync(p, "utf8")).toBe("old\n");
    writeConfigFile(p, "next\n");
    expect(readFileSync(p, "utf8")).toBe("next\n");
  });
});

describe("saveConfig (real chain)", () => {
  it("saves through the safe write: the change is in, the mode is kept and no temporary file is left", () => {
    const p = join(dir, "config.yaml");
    writeFileSync(p, "audit:\n  retention_days: 90\n");
    chmodSync(p, 0o640);
    const out = saveConfig({ audit: { retention_days: 30 } }, p);
    expect(out.audit.retention_days).toBe(30);
    expect(readFileSync(p, "utf8")).toContain("retention_days: 30");
    expect(mode(p)).toBe(0o640);
    expect(tmpFiles()).toEqual([]);
  });
});

describe("going back to an older version", () => {
  const base = "audit:\n  retention_days: 90\n";
  const block = "mail:\n  host: smtp.example.invalid\n  from: foundry@example.invalid\n";

  it("removing the mail block changes no other setting, and putting it back restores the original", () => {
    const original = base + block;
    const out = resetConfigText(original, "mail", join(dir, "config.yaml"));
    expect(out.text).not.toContain("mail:");
    expect(out.text).toContain("retention_days: 90");
    const before = ConfigSchema.parse(parseConfigText(original, join(dir, "x.yaml")));
    const after = parseConfigText(out.text, join(dir, "x.yaml"));
    expect({ ...before, mail: undefined }).toEqual({ ...after, mail: undefined });
    expect(after.mail).toEqual(ConfigSchema.parse({}).mail);
    // the saved block goes back at the end of the file
    expect(out.text + block).toBe(original);
  });
});

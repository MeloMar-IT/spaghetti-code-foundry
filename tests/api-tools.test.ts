import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkPath, listAllowed, readAllowedFile, runTool } from "../src/steps/api-tools.js";

const OUTSIDE = "OUTSIDE-CONTENT";
let base: string;
let cwd: string;
let files: ReadonlySet<string>;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "api-tools-"));
  cwd = join(base, "work");
  const outside = join(base, "outside");
  for (const dir of [cwd, outside, join(cwd, "src"), join(cwd, ".git")]) mkdirSync(dir);
  writeFileSync(join(cwd, "a.txt"), "content of a");
  writeFileSync(join(cwd, "src", "b.ts"), "content of b");
  writeFileSync(join(cwd, "big.txt"), "x".repeat(101));
  writeFileSync(join(cwd, ".git", "config"), "git settings");
  writeFileSync(join(outside, "file.txt"), OUTSIDE);
  symlinkSync(join(outside, "file.txt"), join(cwd, "link.txt"));
  symlinkSync(outside, join(cwd, "linked-dir"));
  symlinkSync(join(cwd, "src", "b.ts"), join(cwd, "inner.txt"));
  symlinkSync(join(cwd, ".git", "config"), join(cwd, "git-link"));
  files = new Set(["a.txt", "src/b.ts", "big.txt", ".git/config", "link.txt", "linked-dir/file.txt", "inner.txt", "git-link", "gone.txt"]);
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("checkPath", () => {
  it.each(["/etc/passwd", "C:\\x", "../x", "src/../../x", ".git/config", "sub/.GIT/x", "other.txt", "", 7, undefined])("refuses %s", (path) => {
    expect(checkPath(path, new Set([...files, "sub/.GIT/x", "../x"])).ok).toBe(false);
  });

  it("accepts a leading ./", () => {
    expect(checkPath("./a.txt", files)).toEqual({ ok: true, rel: "a.txt" });
  });
});

describe("readAllowedFile", () => {
  const read = (path: string, hooks?: Parameters<typeof readAllowedFile>[4]) => readAllowedFile(cwd, files, path, 100, hooks);

  it("reads an allowed file", async () => {
    expect(await read("a.txt")).toEqual({ ok: true, content: "content of a", rel: "a.txt" });
  });

  it.each(["link.txt", "linked-dir/file.txt", "git-link", ".git/config"])("refuses %s without its content", async (path) => {
    const answer = await read(path);
    expect(answer.ok).toBe(false);
    expect(JSON.stringify(answer)).not.toContain(OUTSIDE);
    expect(JSON.stringify(answer)).not.toContain("git settings");
  });

  it("follows an inside link only to an allowed file", async () => {
    expect(await read("inner.txt")).toMatchObject({ ok: true, content: "content of b" });
    expect((await readAllowedFile(cwd, new Set(["inner.txt"]), "inner.txt", 100)).ok).toBe(false);
  });

  it("names the size of a file over the limit", async () => {
    expect(await read("big.txt")).toEqual({ ok: false, error: "big.txt is 101 bytes, over the limit of 100 bytes; it was not read" });
  });

  it("says when a file does not exist", async () => {
    expect(await read("gone.txt")).toEqual({ ok: false, error: "gone.txt does not exist" });
  });

  it("refuses a file replaced by a link to outside before it is opened", async () => {
    const answer = await read("a.txt", {
      beforeOpen: () => {
        unlinkSync(join(cwd, "a.txt"));
        symlinkSync(join(base, "outside", "file.txt"), join(cwd, "a.txt"));
      },
    });
    expect(answer.ok).toBe(false);
    expect(JSON.stringify(answer)).not.toContain(OUTSIDE);
  });

  it("refuses a file replaced after it was opened", async () => {
    const answer = await read("a.txt", {
      afterOpen: () => {
        unlinkSync(join(cwd, "a.txt"));
        writeFileSync(join(cwd, "a.txt"), "content of a");
      },
    });
    expect(answer).toEqual({ ok: false, error: "a.txt changed while it was read; it was not read" });
  });

  it("refuses a file that grew after it was opened", async () => {
    const answer = await read("a.txt", { afterOpen: () => appendFileSync(join(cwd, "a.txt"), " and more") });
    expect(answer).toEqual({ ok: false, error: "a.txt changed while it was read; it was not read" });
  });
});

describe("listAllowed", () => {
  it("lists only the entries that may be read", async () => {
    expect(await listAllowed(cwd, files, "")).toEqual({ ok: true, content: "a.txt\nbig.txt\ninner.txt\nsrc/" });
    expect(await listAllowed(cwd, files, ".")).toEqual({ ok: true, content: "a.txt\nbig.txt\ninner.txt\nsrc/" });
  });

  it("lists a sub-folder", async () => {
    expect(await listAllowed(cwd, files, "src")).toEqual({ ok: true, content: "src/b.ts" });
  });

  it.each(["linked-dir", "../", ".git", "/", "nothing"])("refuses %s", async (dir) => {
    expect((await listAllowed(cwd, files, dir)).ok).toBe(false);
  });
});

describe("cancellation", () => {
  it("stops a listing when the signal is aborted", async () => {
    await expect(listAllowed(cwd, files, "", AbortSignal.abort())).rejects.toThrow();
  });

  it("stops a read when the signal is aborted, and leaves nothing open", async () => {
    await expect(readAllowedFile(cwd, files, "a.txt", 100, undefined, AbortSignal.abort())).rejects.toThrow();
  });
});

describe("runTool", () => {
  it("knows no other tool", async () => {
    const answer = await runTool("write_file", { path: "a.txt" }, { cwd, files, maxFileBytes: 100 });
    expect(answer).toEqual({ ok: false, error: "unknown tool write_file; only read_file and list_files exist" });
  });
});

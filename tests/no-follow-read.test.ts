// The one no-follow reader (#1473): a link the agent planted must not lead the server out of the workspace.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readInside } from "../src/engine/no-follow-read.js";

let tmp: string;
let root: string;
let otherRun: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "scf-nofollow-")));
  root = join(tmp, "run1", "workspace");
  otherRun = join(tmp, "run2", "workspace");
  mkdirSync(join(root, "d"), { recursive: true });
  mkdirSync(otherRun, { recursive: true });
  writeFileSync(join(root, "a.txt"), "hello");
  writeFileSync(join(root, "d", "f.txt"), "inside");
  writeFileSync(join(otherRun, "secret.txt"), "another run");
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const text = (r: ReturnType<typeof readInside>): string | undefined => (r.ok ? r.bytes.toString("utf8") : undefined);

describe("readInside", () => {
  it("reads a plain file and names it", () => {
    const r = readInside(root, "d/f.txt", 100);
    expect(r).toMatchObject({ ok: true, rel: "d/f.txt" });
    expect(text(r)).toBe("inside");
  });

  it("reads a file reached through a link that stays inside the root, and names the real file", () => {
    symlinkSync(join(root, "a.txt"), join(root, "d", "inner"));
    const r = readInside(root, "d/inner", 100);
    expect(text(r)).toBe("hello");
    expect(r.ok && r.rel).toBe("a.txt");
  });

  it("reads a root that is itself reached through a link", () => {
    symlinkSync(root, join(tmp, "alias"));
    expect(text(readInside(join(tmp, "alias"), "a.txt", 100))).toBe("hello");
  });

  it("refuses a link to /etc/hosts", () => {
    symlinkSync("/etc/hosts", join(root, "hosts"));
    expect(readInside(root, "hosts", 1_000_000)).toEqual({ ok: false, why: "outside" });
  });

  it("refuses a folder link to /etc", () => {
    symlinkSync("/etc", join(root, "etc"));
    expect(readInside(root, "etc/hosts", 1_000_000)).toEqual({ ok: false, why: "outside" });
  });

  it("refuses a link into another run's folder, for a file and for a folder", () => {
    symlinkSync(join(otherRun, "secret.txt"), join(root, "x"));
    symlinkSync(otherRun, join(root, "run2"));
    expect(readInside(root, "x", 100).ok).toBe(false);
    expect(readInside(root, "run2/secret.txt", 100)).toEqual({ ok: false, why: "outside" });
  });

  it("refuses a path with .., an absolute path, an empty path and odd parts", () => {
    for (const rel of ["../run2/workspace/secret.txt", "d/../a.txt", "/etc/hosts", "", "./a.txt", "d//f.txt", "a.txt\0x", "d/"]) {
      expect(readInside(root, rel, 100), rel).toEqual({ ok: false, why: "outside" });
    }
  });

  it("refuses a FIFO without waiting for a writer", () => {
    execFileSync("mkfifo", [join(root, "pipe")]);
    expect(readInside(root, "pipe", 100)).toEqual({ ok: false, why: "other" });
  });

  it("refuses a folder and a missing file", () => {
    expect(readInside(root, "d", 100).ok).toBe(false);
    expect(readInside(root, "nothing.txt", 100)).toEqual({ ok: false, why: "other" });
  });

  it("reads exactly max bytes and refuses one more", () => {
    expect(text(readInside(root, "a.txt", 5))).toBe("hello");
    expect(readInside(root, "a.txt", 4)).toEqual({ ok: false, why: "too-large" });
  });

  it("refuses a folder that is swapped for a link to outside before the file is opened, also when it is put back", () => {
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "f.txt"), "outside");
    const r = readInside(root, "d/f.txt", 100, (moment) => {
      if (moment !== "before-open") return;
      renameSync(join(root, "d"), join(root, "d.moved"));
      symlinkSync(outside, join(root, "d"));
    });
    // put back, as an agent would
    rmSync(join(root, "d"), { force: true });
    renameSync(join(root, "d.moved"), join(root, "d"));
    expect(r).toEqual({ ok: false, why: "outside" });
  });

  it("refuses a folder that is swapped for a link to outside during the read", () => {
    const outside = join(tmp, "outside");
    mkdirSync(join(outside), { recursive: true });
    writeFileSync(join(outside, "f.txt"), "inside"); // the same bytes: only the path says it is another file
    const r = readInside(root, "d/f.txt", 100, (moment) => {
      if (moment !== "after-read") return;
      renameSync(join(root, "d"), join(root, "d.moved"));
      symlinkSync(outside, join(root, "d"));
    });
    expect(r).toEqual({ ok: false, why: "outside" });
  });
});

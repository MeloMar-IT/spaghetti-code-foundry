import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitForFile } from "./helpers/wait-for-file.js";

// the helper alone: a temporary folder and a promise the test controls; no process, no repository fixture
let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wait-for-file-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("waitForFile", () => {
  it("resolves when the file is written after the wait has started", async () => {
    const file = join(dir, "written.pid");
    const waiting = waitForFile(file, undefined, dir);
    writeFileSync(file, "42");
    await expect(waiting).resolves.toBeUndefined();
  });

  it("resolves at once when the file already exists, even though the tool has ended", async () => {
    const file = join(dir, "already.pid");
    writeFileSync(file, "7");
    await expect(waitForFile(file, Promise.resolve(0), dir)).resolves.toBeUndefined();
  });

  it("rejects at once with the exit code when the tool ends and the file is still missing", async () => {
    const file = join(dir, "never-written.pid");
    const ended = Promise.resolve(3);
    await expect(waitForFile(file, ended, dir)).rejects.toThrow("the tool ended (exit 3) before its git started");
  });

  it("rejects within its failure bound when nothing writes the file and the tool keeps running", async () => {
    const file = join(dir, "bound.pid");
    await expect(waitForFile(file, new Promise(() => {}), dir, 50)).rejects.toThrow("did not appear within 50 ms");
  });

  it("rejects when the exit promise itself fails", async () => {
    const file = join(dir, "failed-exit.pid");
    const ended = Promise.reject(new Error("spawn failed"));
    await expect(waitForFile(file, ended, dir)).rejects.toThrow("spawn failed");
  });
});

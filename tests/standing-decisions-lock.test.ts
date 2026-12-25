// The lock of the queue of follow-ups (#1758): one numbered file per holder, never removed or renamed by another run.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as tool from "../tools/standing-decisions.mjs";

const TOOL = pathToFileURL(resolve("tools/standing-decisions.mjs")).href;
const GONE = "2000000000:dead-run"; // no process has this id

let dir: string;
let file: string;
const children: ChildProcess[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "standing-lock-"));
  file = join(dir, "queue.json");
});
afterEach(() => {
  for (const c of children.splice(0)) c.kill();
  rmSync(dir, { recursive: true, force: true });
});

const holder = (n: number, text: string) => {
  mkdirSync(`${file}.lock`, { recursive: true });
  writeFileSync(join(`${file}.lock`, String(n)), text);
};
const read = (n: number) => readFileSync(join(`${file}.lock`, String(n)), "utf8");
const take = (waitMs = 200) => tool.withQueueLock(file, { waitMs }, () => "in");

describe("withQueueLock", () => {
  it("waits for a live holder, and takes the next number after a dead or a released one", () => {
    holder(1, `${process.pid}:live-run`);
    expect(() => take()).toThrow("busy");
    holder(1, GONE);
    expect(take()).toBe("in");
    expect(take()).toBe("in");
    expect(read(1)).toBe(GONE);
    expect([read(2), read(3)]).toEqual(["released", "released"]);
  });

  it("is released when the work throws", () => {
    expect(() => tool.withQueueLock(file, {}, () => { throw new Error("boom"); })).toThrow("boom");
    expect(read(1)).toBe("released");
  });

  // Real processes. A sees the dead lock and is paused; B takes it over and works; C tries; then A goes on with its old view.
  it("lets nobody in beside a working holder, also not a waiter that saw the dead lock before it", async () => {
    holder(1, GONE);
    const flag = (name: string) => join(dir, name);
    const run = (name: string, waitMs: number, pause: "claim" | "work" | "none") => {
      const script = `
        import { existsSync, writeSync } from "node:fs";
        import { withQueueLock } from ${JSON.stringify(TOOL)};
        const sleep = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        const stop = (event, go) => { writeSync(1, event + "\\n"); while (!existsSync(go)) sleep(); };
        let paused = false;
        const beforeClaim = () => { if (${pause === "claim"} && !paused) { paused = true; stop("paused", ${JSON.stringify(flag(`${name}.go`))}); } };
        try {
          withQueueLock(${JSON.stringify(file)}, { waitMs: ${waitMs}, beforeClaim }, () => {
            if (${pause === "work"}) stop("working", ${JSON.stringify(flag(`${name}.go`))});
            else writeSync(1, "entered\\n");
          });
          writeSync(1, "done\\n");
        } catch (e) { writeSync(1, e.message + "\\n"); }
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
      children.push(child);
      let out = "";
      child.stdout!.on("data", (d) => (out += d));
      const ended = new Promise<string>((done) => child.on("close", () => done(out)));
      const said = (event: string) =>
        new Promise<void>((done, fail) => {
          const look = () => { if (out.includes(`${event}\n`)) done(); };
          child.stdout!.on("data", look);
          void ended.then(() => fail(new Error(`${name} ended without "${event}": ${out}`)));
          look();
        });
      return { said, ended, go: () => writeFileSync(flag(`${name}.go`), "") };
    };

    const a = run("a", 100, "claim");
    await a.said("paused");
    const b = run("b", 5000, "work");
    await b.said("working");
    expect(await run("c", 100, "none").ended).toBe("the queue of follow-ups is busy\n");
    a.go();
    expect(await a.ended).toBe("paused\nthe queue of follow-ups is busy\n");
    expect(read(2)).toContain(":"); // B still holds it
    expect(existsSync(join(`${file}.lock`, "3"))).toBe(false);
    b.go();
    expect(await b.ended).toBe("working\ndone\n");
    expect(await run("d", 5000, "none").ended).toBe("entered\ndone\n");
  });
});

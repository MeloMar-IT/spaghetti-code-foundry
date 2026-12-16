import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { giveRunFiles, loadState, prepareRunFiles, takeRunFiles, type RunFilesState } from "../src/containers/run-files.js";

const root = mkdtempSync(join(tmpdir(), "run-files-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function run() {
  const dir = join(root, `r${n++}`);
  mkdirSync(dir);
  const box = prepareRunFiles(dir);
  return { dir, box, state: new Map() as RunFilesState };
}
const read = (p: string) => readFileSync(p, "utf8");

describe("the files a container run shares with the server (#1522)", () => {
  it("gives a listed file to the container and takes a change back", () => {
    const r = run();
    writeFileSync(join(r.dir, "issue-body.md"), "one");
    giveRunFiles(r.dir, r.state);
    expect(read(join(r.box, "issue-body.md"))).toBe("one");
    writeFileSync(join(r.box, "issue-body.md"), "changed");
    takeRunFiles(r.dir, r.state);
    expect(read(join(r.dir, "issue-body.md"))).toBe("changed");
  });

  it("removes a file on one side when the other side removed it", () => {
    const r = run();
    writeFileSync(join(r.dir, "hotfix"), "");
    giveRunFiles(r.dir, r.state);
    rmSync(join(r.box, "hotfix"));
    takeRunFiles(r.dir, r.state);
    expect(existsSync(join(r.dir, "hotfix"))).toBe(false);
    writeFileSync(join(r.box, "tests.log"), "x");
    takeRunFiles(r.dir, r.state);
    rmSync(join(r.dir, "tests.log"));
    giveRunFiles(r.dir, r.state);
    expect(existsSync(join(r.box, "tests.log"))).toBe(false);
  });

  it("does not overwrite what a step changed with the server's older copy", () => {
    const r = run();
    writeFileSync(join(r.dir, "tests.log"), "old");
    giveRunFiles(r.dir, r.state);
    writeFileSync(join(r.box, "tests.log"), "newer");
    giveRunFiles(r.dir, r.state);
    expect(read(join(r.box, "tests.log"))).toBe("newer");
  });

  it("forgets no removal when another process of the run takes over", () => {
    const r = run();
    writeFileSync(join(r.dir, "risky-check.json"), "report");
    writeFileSync(join(r.dir, "develop-tested"), "abc");
    giveRunFiles(r.dir, r.state);
    rmSync(join(r.dir, "risky-check.json")); // the server removes one before a resume
    giveRunFiles(r.dir, loadState(r.dir));
    expect(existsSync(join(r.box, "risky-check.json"))).toBe(false);
    rmSync(join(r.box, "develop-tested")); // a step that went on through a restart removes one
    takeRunFiles(r.dir, loadState(r.dir));
    expect(existsSync(join(r.dir, "develop-tested"))).toBe(false);
  });

  it("takes no file over its limit, and sets the mode itself", () => {
    const r = run();
    writeFileSync(join(r.box, "issue.json"), Buffer.alloc(3 * 1024 * 1024));
    writeFileSync(join(r.box, "tests.log"), "x", { mode: 0o666 });
    takeRunFiles(r.dir, r.state);
    expect(existsSync(join(r.dir, "issue.json"))).toBe(false);
    expect(lstatSync(join(r.dir, "tests.log")).mode & 0o777).toBe(0o600);
  });

  it("never gives or takes a file that is not on the list", () => {
    const r = run();
    for (const name of ["run.json", "driver.lock", "evidence.jsonl"]) writeFileSync(join(r.dir, name), "server");
    giveRunFiles(r.dir, r.state);
    for (const name of ["run.json", "driver.lock", "evidence.jsonl"]) {
      expect(existsSync(join(r.box, name)), name).toBe(false);
      writeFileSync(join(r.box, name), "container");
    }
    takeRunFiles(r.dir, r.state);
    for (const name of ["run.json", "driver.lock", "evidence.jsonl"]) expect(read(join(r.dir, name)), name).toBe("server");
  });

  it("follows no link the container made, and reads no folder", () => {
    const r = run();
    const secret = join(root, "secret");
    writeFileSync(secret, "host only");
    symlinkSync(secret, join(r.box, "issue-body.md"));
    mkdirSync(join(r.box, "tests.log"));
    takeRunFiles(r.dir, r.state);
    expect(existsSync(join(r.dir, "issue-body.md"))).toBe(false);
    expect(existsSync(join(r.dir, "tests.log"))).toBe(false);
  });

  it("writes over a link in the container's folder, never through it", () => {
    const r = run();
    const target = join(root, "target");
    writeFileSync(target, "host");
    symlinkSync(target, join(r.box, "issue-body.md"));
    writeFileSync(join(r.dir, "issue-body.md"), "server");
    giveRunFiles(r.dir, r.state);
    expect(read(target)).toBe("host");
    expect(lstatSync(join(r.box, "issue-body.md")).isFile()).toBe(true);
  });

  it("replaces a link at the files folder itself", () => {
    const dir = join(root, `r${n++}`);
    mkdirSync(dir);
    symlinkSync(root, join(dir, "files"));
    expect(lstatSync(prepareRunFiles(dir)).isDirectory()).toBe(true);
  });
});

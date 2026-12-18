// The copies of the context files for a run container (#1574). Unit tests: temp folders only.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { giveContextFiles } from "../src/containers/context-files.js";

const root = mkdtempSync(join(tmpdir(), "scf-context-files-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const A = "s-0123456789abcdef";
const B = "s-fedcba9876543210";
let n = 0;

/** A run folder with two sources and a request folder without `context/`, as a container start leaves it. */
function makeRun() {
  const runDir = join(root, `run${n++}`);
  const requestsDir = join(runDir, "container", "requests");
  mkdirSync(requestsDir, { recursive: true });
  mkdirSync(join(runDir, "context"));
  writeFileSync(join(runDir, "context", A), "alpha");
  writeFileSync(join(runDir, "context", B), "beta");
  return { runDir, requestsDir, dir: join(requestsDir, "context"), c: { runDir, requestsDir } };
}
const both = [{ id: A, bytes: 5 }, { id: B, bytes: 4 }];

describe("giveContextFiles", () => {
  it("copies the sources into a new folder, mode 0600, with the same bytes", () => {
    const { c, dir } = makeRun();
    expect(giveContextFiles(c, both)).toBeUndefined();
    expect(readFileSync(join(dir, A), "utf8")).toBe("alpha");
    expect(readFileSync(join(dir, B), "utf8")).toBe("beta");
    expect(statSync(join(dir, A)).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toHaveLength(2);
  });

  it("restores a changed copy on a second call and keeps the file of another id", () => {
    const { c, dir } = makeRun();
    giveContextFiles(c, both);
    writeFileSync(join(dir, A), "changed");
    expect(giveContextFiles(c, [both[0]!])).toBeUndefined();
    expect(readFileSync(join(dir, A), "utf8")).toBe("alpha");
    expect(readFileSync(join(dir, B), "utf8")).toBe("beta");
  });

  it("names the id of a missing source, without a host path", () => {
    const { c, runDir } = makeRun();
    rmSync(join(runDir, "context", A));
    const why = giveContextFiles(c, both);
    expect(why).toBe(`the context file ${A} could not be given to the run container`);
    expect(why).not.toContain(root);
  });

  it("refuses a source of another size and leaves no copy", () => {
    const { c, dir } = makeRun();
    expect(giveContextFiles(c, [{ id: A, bytes: 6 }])).toContain(A);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses a source that is a link", () => {
    const { c, runDir, dir } = makeRun();
    rmSync(join(runDir, "context", A));
    symlinkSync(join(runDir, "context", B), join(runDir, "context", A));
    expect(giveContextFiles(c, [{ id: A, bytes: 4 }])).toContain(A);
    expect(existsSync(join(dir, A))).toBe(false);
  });

  it.each(["../x", "s-XYZ", ""])("refuses the id %j and writes nothing outside the folder", (id) => {
    const { c, requestsDir, dir } = makeRun();
    expect(giveContextFiles(c, [{ id, bytes: 1 }])).toBe("a context file of the run has a name that is not a source id");
    expect(readdirSync(dir)).toEqual([]);
    expect(readdirSync(requestsDir)).toEqual(["context"]);
  });

  it("replaces a plain file at the folder's name", () => {
    const { c, dir } = makeRun();
    writeFileSync(dir, "x");
    expect(giveContextFiles(c, both)).toBeUndefined();
    expect(lstatSync(dir).isDirectory()).toBe(true);
  });

  it("replaces a link at the folder's name and leaves its target alone", () => {
    const { c, dir, runDir } = makeRun();
    const target = join(runDir, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, dir);
    expect(giveContextFiles(c, both)).toBeUndefined();
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(readdirSync(target)).toEqual([]);
  });
});

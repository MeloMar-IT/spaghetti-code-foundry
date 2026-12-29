import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync as fsWrite } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main, parseConflicts, pickConflicts, revisionOf } from "../tools/conflict-pick.mjs";

const two = ["top", "<<<<<<< HEAD", "o1", "o2", "=======", "t1", ">>>>>>> feature/x", "mid", "<<<<<<< HEAD", "o3", "=======", "t2", "t3", ">>>>>>> feature/x", "end", ""].join("\n");

describe("parseConflicts", () => {
  it("finds blocks with lines, labels and counts", () => {
    const { blocks, error } = parseConflicts(two);
    expect(error).toBeUndefined();
    expect(blocks.map((b) => [b.start, b.end, b.ours.length, b.theirs.length, b.oursLabel, b.theirsLabel])).toEqual([
      [1, 6, 2, 1, "HEAD", "feature/x"],
      [8, 13, 1, 2, "HEAD", "feature/x"],
    ]);
  });

  it("reads a diff3 base section", () => {
    const { blocks } = parseConflicts("<<<<<<< a\no\n||||||| base\nb\n=======\nt\n>>>>>>> b\n");
    expect(blocks[0]?.base).toEqual(["b"]);
  });

  it("gives no block for a file without markers, and treats a plain ======= line as text", () => {
    expect(parseConflicts("a\n=======\nb\n")).toEqual({ blocks: [] });
  });

  it.each([
    ["<<<<<<< a\n<<<<<<< b\n", "line 2: opening marker inside a conflict"],
    ["x\n>>>>>>> b\n", "line 2: closing marker outside a conflict"],
    ["<<<<<<< a\no\n=======\nt\n=======\n>>>>>>> b\n", "line 5: second separator in one conflict"],
    ["<<<<<<< a\n||||||| b\n||||||| c\n=======\n>>>>>>> d\n", "line 3: misplaced or repeated base marker"],
    ["<<<<<<< a\n=======\n||||||| b\n>>>>>>> d\n", "line 3: misplaced or repeated base marker"],
    ["<<<<<<< a\no\n>>>>>>> d\n", "line 3: closing marker before the separator"],
    ["a\n<<<<<<< a\no\n=======\nt\n", "line 2: conflict is not closed"],
    ["||||||| a\n", "line 1: base marker outside a conflict"],
  ])("refuses %j", (text, message) => {
    expect(parseConflicts(text).error).toBe(message);
  });
});

describe("pickConflicts", () => {
  it("keeps ours, theirs or both of one block", () => {
    expect(pickConflicts(two, [1], "ours").text).toBe(two.replace("<<<<<<< HEAD\no1\no2\n=======\nt1\n>>>>>>> feature/x\n", "o1\no2\n"));
    expect(pickConflicts(two, [1], "theirs").text).toContain("top\nt1\nmid\n<<<<<<< HEAD");
    const both = pickConflicts(two, [1], "both");
    expect(both.text).toContain("top\no1\no2\nt1\nmid\n");
    expect([both.picked, both.left]).toEqual([1, 1]);
  });

  it("picks all and several numbers", () => {
    expect(pickConflicts(two, "all", "theirs").text).toBe("top\nt1\nmid\nt2\nt3\nend\n");
    expect(pickConflicts(two, [1, 2], "both").text).toBe("top\no1\no2\nt1\nmid\no3\nt2\nt3\nend\n");
  });

  it("keeps CRLF endings and drops the diff3 base", () => {
    const text = "a\r\n<<<<<<< x\r\no\r\n||||||| b\r\nbase\r\n=======\r\nt\r\n>>>>>>> y\r\nz\r\n";
    expect(pickConflicts(text, "all", "both").text).toBe("a\r\no\r\nt\r\nz\r\n");
  });

  it("resolves a wide conflict of 9 big blocks", () => {
    const chunk = (tag: string) => Array.from({ length: 40 }, (_, i) => `${tag} line ${i}`);
    const parts: string[] = [];
    for (let i = 0; i < 9; i++) parts.push("keep " + i, "<<<<<<< HEAD", ...chunk("ours" + i), "=======", ...chunk("theirs" + i), ">>>>>>> f");
    const text = parts.join("\n") + "\n";
    const ours = pickConflicts(text, "all", "ours");
    expect(ours.left).toBe(0);
    expect(ours.text.split("\n")).toHaveLength(9 * 41 + 1);
    expect(ours.text).not.toContain("<<<<<<<");
    const some = pickConflicts(text, [2, 5], "both");
    expect(some.left).toBe(7);
    expect(some.text.split("\n").filter((l) => l.startsWith("<<<<<<<"))).toHaveLength(7);
    expect(some.text).toContain("theirs1 line 39\nkeep 2");
  });

  it("handles a file of 150,000 short lines without an argument-limit error", () => {
    const lines = ["<<<<<<< a", "x", "=======", "y", ">>>>>>> b"];
    const big = Array.from({ length: 150_000 }, (_, i) => `u${i % 10}`).join("\n") + "\n" + lines.join("\n") + "\n";
    const r = pickConflicts(big, "all", "theirs");
    expect(r.text.endsWith("y\n")).toBe(true);
    expect(r.text).not.toContain("<<<<<<<");
    expect(r.text.split("\n")).toHaveLength(150_000 + 1 + 1);
  });

  it("throws for an unknown number and for broken markers", () => {
    expect(() => pickConflicts(two, [4], "ours")).toThrow("no conflict number 4 (the file has 2)");
    expect(() => pickConflicts("<<<<<<< a\n", "all", "ours")).toThrow("not closed");
  });
});

describe("main", () => {
  let dir: string, outside: string, base: string;
  const file = (name: string, content: string | Buffer, mode = 0o644) => {
    writeFileSync(join(dir, name), content);
    chmodSync(join(dir, name), mode);
  };
  const bytes = (p: string) => readFileSync(p);
  /** The revision `list` prints for a file. */
  const rev = (name: string) => main(["list", name], dir).out.split("\n")[0]!.replace("revision ", "");
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "cpick-"));
    dir = join(base, "work");
    outside = join(base, "outside");
    mkdirSync(dir);
    mkdirSync(outside);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("lists the revision and the blocks", () => {
    file("a.txt", two);
    const r = main(["list", "a.txt"], dir);
    expect(r.code).toBe(0);
    expect(r.out).toBe(
      `revision ${rev("a.txt")}\n1: lines 2-7, ours 2 lines (HEAD), theirs 1 lines (feature/x)\n2: lines 9-14, ours 1 lines (HEAD), theirs 2 lines (feature/x)`,
    );
    file("b.txt", "plain\n");
    expect(main(["list", "b.txt"], dir).out).toContain("no conflicts left in b.txt");
  });

  it("writes the pick, keeps the file mode and names the new revision", () => {
    file("a.txt", two, 0o755);
    const before = rev("a.txt");
    const r = main(["a.txt", "1", "theirs", before], dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain("picked 1 in a.txt (theirs); 1 left");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe(pickConflicts(two, [1], "theirs").text);
    expect(statSync(join(dir, "a.txt")).mode & 0o777).toBe(0o755);
    expect(r.out).toContain(`revision ${rev("a.txt")}`);
    expect(readdirSync(dir)).toEqual(["a.txt"]);
  });

  it("refuses a stale revision, so a retry after a change does not pick the next block", () => {
    file("a.txt", two);
    const first = rev("a.txt");
    expect(main(["a.txt", "1", "ours", first], dir).code).toBe(0);
    const after = readFileSync(join(dir, "a.txt"));
    const retry = main(["a.txt", "1", "ours", first], dir);
    expect(retry.code).toBe(2);
    expect(retry.out).toContain("run list again");
    expect(bytes(join(dir, "a.txt")).equals(after)).toBe(true);
  });

  it("keeps a byte order mark and changes nothing outside the picked block", () => {
    file("a.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(two)]));
    expect(main(["a.txt", "all", "ours", rev("a.txt")], dir).code).toBe(0);
    const out = bytes(join(dir, "a.txt"));
    expect(out.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    expect(out.subarray(3).toString("utf8")).toBe(pickConflicts(two, "all", "ours").text);
    expect(main(["list", "a.txt"], dir).out).toContain("no conflicts left");
  });

  it("resolves a file of over 1 MB through main without an argument-limit error, also with huge conflict sides", () => {
    const N = 400_000;
    const lines = Array.from({ length: N }, (_, i) => `u${i % 10}`);
    const body = lines.join("\n");
    const small = (o: string, t: string) => `<<<<<<< a\n${o}\n=======\n${t}\n>>>>>>> b\n`;
    const text = small("x", "y") + body + "\n" + small("p", "q");
    expect(Buffer.byteLength(text)).toBeGreaterThan(1_000_000);
    file("a.txt", text);
    const r = main(["a.txt", "all", "theirs", rev("a.txt")], dir);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/picked 2 .*0 left/);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("y\n" + body + "\nq\n");
    // one more run: a fresh copy, only block 1 with ours
    file("a.txt", text);
    const one = main(["a.txt", "1", "ours", rev("a.txt")], dir);
    expect(one.code, one.out).toBe(0);
    expect(one.out).toContain("1 left");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("x\n" + body + "\n" + small("p", "q"));
    expect(main(["list", "a.txt"], dir).out).toContain(`1: lines ${N + 2}-${N + 6}, ours 1 lines (a), theirs 1 lines (b)`);

    // conflict sides longer than any argument limit: ours, theirs and both
    const side = (tag: string) => Array.from({ length: N }, (_, i) => `${tag}${i % 10}`);
    const o = side("o"), t = side("t");
    const huge = `<<<<<<< a\n${o.join("\n")}\n=======\n${t.join("\n")}\n>>>>>>> b\ntail\n`;
    const expected: Record<string, string> = { ours: `${o.join("\n")}\ntail\n`, theirs: `${t.join("\n")}\ntail\n`, both: `${o.join("\n")}\n${t.join("\n")}\ntail\n` };
    for (const side of ["ours", "theirs", "both"]) {
      file("h.txt", huge);
      const h = main(["h.txt", "all", side, rev("h.txt")], dir);
      expect(h.code, `${side}: ${h.out}`).toBe(0);
      expect(readFileSync(join(dir, "h.txt"), "utf8") === expected[side], side).toBe(true);
    }
  });

  it("leaves a byte order mark file without conflicts unchanged on all", () => {
    const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("plain\r\nline\n")]);
    file("a.txt", original);
    const r = main(["a.txt", "all", "ours", rev("a.txt")], dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain("no conflicts to pick");
    expect(bytes(join(dir, "a.txt")).equals(original)).toBe(true);
  });

  it("changes no byte outside the picked block of a byte order mark file with CRLF endings", () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const body = two.replaceAll("\n", "\r\n");
    const original = Buffer.concat([bom, Buffer.from(body)]);
    file("a.txt", original);
    // the revision covers every byte, the BOM too
    expect(rev("a.txt")).toBe(revisionOf(original));
    expect(rev("a.txt")).not.toBe(revisionOf(Buffer.from(body)));
    const r = main(["a.txt", "2", "theirs", rev("a.txt")], dir);
    expect(r.code, r.out).toBe(0);
    const expected = Buffer.concat([bom, Buffer.from(pickConflicts(body, [2], "theirs").text)]);
    expect(bytes(join(dir, "a.txt")).equals(expected)).toBe(true);
    expect(main(["list", "a.txt"], dir).out).toContain("1: lines 2-7");
  });

  it("writes every byte when the write returns short counts", () => {
    file("a.txt", two);
    const r = main(["a.txt", "all", "ours", rev("a.txt")], dir, {
      writeSync: (fd, buf, off, len) => fsWrite(fd, buf, off, Math.min(3, len)),
    });
    expect(r.code).toBe(0);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe(pickConflicts(two, "all", "ours").text);
  });

  it("keeps the original and removes its temp file when a write fails part way", () => {
    file("a.txt", two, 0o640);
    let calls = 0;
    const r = main(["a.txt", "all", "ours", rev("a.txt")], dir, {
      writeSync: (fd, buf, off, len) => {
        calls++;
        if (calls > 1) throw new Error("disk full");
        return fsWrite(fd, buf, off, 2);
      },
    });
    expect(r.code).toBe(2);
    expect(r.out).toContain("disk full");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe(two);
    expect(statSync(join(dir, "a.txt")).mode & 0o777).toBe(0o640);
    expect(readdirSync(dir)).toEqual(["a.txt"]);
  });

  it("refuses a write that makes no progress", () => {
    file("a.txt", two);
    const r = main(["a.txt", "all", "ours", rev("a.txt")], dir, { writeSync: () => 0 });
    expect(r.code).toBe(2);
    expect(r.out).toContain("no progress");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe(two);
  });

  it("refuses bad input and leaves the file as it was", () => {
    file("a.txt", two);
    file("bad.txt", "<<<<<<< a\no\n");
    file("utf.txt", Buffer.concat([Buffer.from("<<<<<<< a\no\n=======\nt\n>>>>>>> b\n"), Buffer.from([0xff, 0xfe, 10])]));
    writeFileSync(join(outside, "x.txt"), two);
    symlinkSync(join(outside, "x.txt"), join(dir, "link.txt"));
    symlinkSync(outside, join(dir, "linkdir"));
    const r = rev("a.txt");
    const before = new Map(["a.txt", "bad.txt", "utf.txt"].map((n) => [n, bytes(join(dir, n))]));
    const outsideBefore = bytes(join(outside, "x.txt"));
    const cases: string[][] = [
      ["a.txt", "1", "mine", r],
      ["a.txt", "0", "ours", r],
      ["a.txt", "1,,2", "ours", r],
      ["a.txt", "x", "ours", r],
      ["a.txt", "3", "ours", r],
      ["a.txt", "1", "ours", "0000000000000000"],
      ["a.txt", "1", "ours", "not-a-revision"],
      [join(dir, "a.txt"), "1", "ours", r],
      ["../outside/x.txt", "1", "ours", r],
      ["link.txt", "1", "ours", r],
      ["linkdir/x.txt", "1", "ours", r],
      ["bad.txt", "all", "ours", rev("bad.txt")],
      ["utf.txt", "all", "ours", r],
      ["missing.txt", "all", "ours", r],
      [".", "all", "ours", r],
    ];
    for (const args of cases) expect(main(args, dir).code, args.join(" ")).toBe(2);
    expect(main(["list", "utf.txt"], dir).code).toBe(2);
    for (const [n, b] of before) expect(bytes(join(dir, n)).equals(b), n).toBe(true);
    expect(bytes(join(outside, "x.txt")).equals(outsideBefore)).toBe(true);
  });

  it("refuses a folder swapped for a symlink just before the rename, and writes nothing outside", () => {
    mkdirSync(join(dir, "sub"));
    file("sub/a.txt", two);
    const original = bytes(join(dir, "sub/a.txt"));
    const outsideFile = join(outside, "a.txt");
    writeFileSync(outsideFile, "outside\n");
    const r = main(["sub/a.txt", "all", "ours", rev("sub/a.txt")], dir, {
      beforeRename: () => {
        renameSync(join(dir, "sub"), join(dir, "sub.moved"));
        symlinkSync(outside, join(dir, "sub"));
      },
    });
    expect(r.code).toBe(2);
    expect(r.out).toContain("folder changed");
    expect(readFileSync(outsideFile, "utf8")).toBe("outside\n");
    expect(bytes(join(dir, "sub.moved/a.txt")).equals(original)).toBe(true);
  });

  it("refuses a file over the size limit", () => {
    file("a.txt", two);
    const r = main(["a.txt", "all", "ours", rev("a.txt")], dir, { maxBytes: 10 });
    expect(r.code).toBe(2);
    expect(r.out).toContain("too large");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe(two);
  });

  it("leaves the file and the folder as they were when the rename fails", () => {
    file("a.txt", two, 0o640);
    const r = main(["a.txt", "all", "ours", rev("a.txt")], dir, {
      rename: () => {
        throw new Error("disk full");
      },
    });
    expect(r.code).toBe(2);
    expect(r.out).toContain("disk full");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe(two);
    expect(statSync(join(dir, "a.txt")).mode & 0o777).toBe(0o640);
    expect(readdirSync(dir)).toEqual(["a.txt"]);
  });

  it("runs the list through the wrapper of tools/agent-bin", () => {
    file("a.txt", two);
    const r = spawnSync("sh", [resolve("tools/agent-bin/conflict-pick"), "list", "a.txt"], { cwd: dir, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("1: lines 2-7, ours 2 lines (HEAD)");
    expect(existsSync(join(dir, "a.txt"))).toBe(true);
  });
});

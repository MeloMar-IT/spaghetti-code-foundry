import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type GitResult, MAX_BASES, MAX_FILES, formatName, main, overLimit, parseGrepLines, parseNames, parseRenames,
} from "../tools/merge-markers.mjs";
import { FastImport } from "./helpers/fast-import.js";

const buf = (...parts: (string | number)[]) =>
  Buffer.concat(parts.map((p) => (typeof p === "number" ? Buffer.from([p]) : Buffer.from(p, "latin1"))));
const m = (o: Record<string, number>) => new Map(Object.entries(o));

describe("parseGrepLines", () => {
  it("reads two files and counts equal lines", () => {
    const r = parseGrepLines(buf("a.txt", 0, "<<<<<<< HEAD\n", "a.txt", 0, "<<<<<<< HEAD\n", "b.txt", 0, ">>>>>>> x\n"), "");
    expect(r.get("a.txt")).toEqual(m({ "<<<<<<< HEAD": 2 }));
    expect(r.get("b.txt")).toEqual(m({ ">>>>>>> x": 1 }));
  });
  it("a name with a line feed ends at its NUL, and a line with a NUL ends at its line feed", () => {
    const r = parseGrepLines(buf("a\nb", 0, "<<<<<<< x", 0, "y\n"), "");
    expect([...r.keys()]).toEqual(["a\nb"]);
    expect([...(r.get("a\nb") ?? new Map()).keys()]).toEqual(["<<<<<<< x\u0000y"]);
  });
  it("keeps a carriage return as part of the line", () => {
    const r = parseGrepLines(buf("a", 0, "<<<<<<< HEAD\r\n", "a", 0, "<<<<<<< HEAD\n"), "");
    expect(r.get("a")).toEqual(m({ "<<<<<<< HEAD\r": 1, "<<<<<<< HEAD": 1 }));
  });
  it("strips the prefix of a tree search, and refuses another prefix", () => {
    expect([...parseGrepLines(buf("abc:a.txt", 0, ">>>>>>> x\n"), "abc:").keys()]).toEqual(["a.txt"]);
    expect(() => parseGrepLines(buf("zzz:a.txt", 0, ">>>>>>> x\n"), "abc:")).toThrow(/prefix/);
  });
  it("refuses a name that is not UTF-8", () => {
    expect(() => parseGrepLines(buf(0xff, 0, ">>>>>>> x\n"), "")).toThrow(/UTF-8/);
  });
  it("parses 200000 lines with the right counts", () => {
    const line = "f.txt\u0000<<<<<<< HEAD\n";
    const r = parseGrepLines(Buffer.from(line.repeat(200_000), "latin1"), "");
    expect(r.get("f.txt")?.get("<<<<<<< HEAD")).toBe(200_000);
  });
});

describe("parseNames and parseRenames", () => {
  it("splits NUL separated names and strips the prefix", () => {
    expect(parseNames(buf("o:a", 0, "o:b c", 0), "o:")).toEqual(["a", "b c"]);
    expect(() => parseNames(buf(0xc3, 0x28, 0), "")).toThrow(/UTF-8/);
  });
  it("maps the new name of a rename to the old one and ignores other records", () => {
    const r = parseRenames(buf("R100", 0, "old.md", 0, "new.md", 0, "M", 0, "x", 0, "R086", 0, "a", 0, "b", 0));
    expect([...r]).toEqual([["new.md", "old.md"], ["b", "a"]]);
  });
});

describe("overLimit (the owner's count rule)", () => {
  const L = "<<<<<<< HEAD";
  it.each([
    ["git's leftover against empty versions", { [L]: 1 }, undefined, undefined, [], true],
    ["an unchanged example", { [L]: 1 }, { [L]: 1 }, { [L]: 1 }, [{ [L]: 1 }], false],
    ["added only by theirs", { [L]: 1 }, {}, { [L]: 1 }, [{}], false],
    ["added by both", { [L]: 2 }, { [L]: 1 }, { [L]: 1 }, [{}], false],
    ["one over", { [L]: 2 }, { [L]: 1 }, { [L]: 1 }, [{ [L]: 1 }], true],
    ["two bases use the larger count", { [L]: 1 }, { [L]: 1 }, { [L]: 1 }, [{ [L]: 1 }, { [L]: 2 }], true],
    ["a negative allowance is 0", { [L]: 1 }, { [L]: 0 }, { [L]: 0 }, [{ [L]: 3 }], true],
  ])("%s", (_name, result, ours, theirs, bases, expected) => {
    const mapOf = (o?: Record<string, number>) => (o ? m(o) : undefined);
    expect(overLimit(m(result), mapOf(ours), mapOf(theirs), bases.map(mapOf))).toBe(expected);
  });
  it("an empty result is never over the limit", () => {
    expect(overLimit(new Map(), undefined, undefined, [])).toBe(false);
  });
});

describe("formatName", () => {
  it("leaves a plain name, and quotes the others", () => {
    expect(formatName("my notes.txt")).toBe("my notes.txt");
    expect(formatName("-n")).toBe("-n");
    expect(formatName("a\nb")).toBe('"a\\nb"');
    expect(formatName('a"b')).toBe('"a\\"b"');
    expect(formatName("a\\b")).toBe('"a\\\\b"');
  });
});

// A fake git: every command answers like a clean merge with one marker line in each version, unless a case changes it.
type Fake = Partial<Record<"rev-parse" | "merge-base" | "grep-l" | "grep" | "diff" | "ls-files" | "ls-tree" | "cat-file", (args: string[]) => GitResult>>;
const fakeGit = (over: Fake = {}) => {
  const calls: string[][] = [];
  const git = (args: string[]): GitResult => {
    calls.push(args);
    const key = args[0] === "grep" ? (args.includes("-l") ? "grep-l" : "grep") : (args[0] as keyof Fake);
    const f = over[key];
    if (f) return f(args);
    switch (key) {
      case "rev-parse": return { status: 0, stdout: "c0ffee\n" };
      case "merge-base": return { status: 0, stdout: "c0ffee\n" };
      case "grep-l": return { status: 0, stdout: buf("a.txt", 0) };
      case "grep": return { status: 0, stdout: buf(args.includes("--cached") ? "" : "c0ffee:", "a.txt", 0, "<<<<<<< HEAD\n") };
      default: return { status: 0, stdout: "" };
    }
  };
  return { git, calls };
};
const run = (argv: string[], over: Fake = {}, now?: () => number) => main(argv, ".", { git: fakeGit(over).git, now });
const STAGED = ["staged"];
const ok = (stdout: Buffer | string = ""): GitResult => ({ status: 0, stdout });
const failed = (status: number | null, stdout: Buffer | string = "", error?: { code: string; message: string }): GitResult => ({ status, stdout, error });

describe("main with a fake git: every failure is code 2", () => {
  it("a clean scan is code 0 and prints nothing", () => {
    expect(run(STAGED)).toEqual({ code: 0, out: "" });
  });
  it.each([[["bogus"]], [["staged", "x"]], [["committed", "-x", "y"]], [["committed", "a"]]])("bad usage %j", (argv) => {
    expect(run(argv).code).toBe(2);
  });
  it("staged without a pending merge", () => {
    const r = run(STAGED, { "rev-parse": (a) => (a.join(" ").includes("MERGE_HEAD") ? failed(1) : ok("c0ffee\n")) });
    expect([r.code, r.out]).toEqual([2, expect.stringContaining("unknown revision")]);
  });
  it("git grep exits 128", () => {
    expect(run(STAGED, { "grep-l": () => failed(128, buf("a.txt", 0)) }).code).toBe(2);
  });
  it(`more than ${MAX_FILES} candidate files`, () => {
    const names = Array.from({ length: MAX_FILES + 1 }, (_, i) => `f${i}\u0000`).join("");
    expect(run(STAGED, { "grep-l": () => ok(buf(names)) }).code).toBe(2);
  });
  it.each(["ETIMEDOUT", "ENOBUFS"])("a spawn error %s", (code) => {
    expect(run(STAGED, { "grep-l": () => failed(null, "", { code, message: code }) }).code).toBe(2);
  });
  it("a git call ended by a signal gives code 2, also with output that looks complete", () => {
    const complete = buf("a.txt", 0);
    expect(run(STAGED, { "grep-l": () => failed(null, complete) }).code).toBe(2);
    expect(run(STAGED, { "grep-l": () => failed(null, "") }).code).toBe(2);
    expect(run(STAGED, { grep: (a) => failed(null, buf(a.includes("--cached") ? "" : "c0ffee:", "a.txt", 0, "<<<<<<< HEAD\n")) }).code).toBe(2);
  });
  it("a deadline that has passed", () => {
    let t = 0;
    expect(run(STAGED, {}, () => (t += 400_000)).code).toBe(2);
  });
  it("a failed rename diff", () => {
    expect(run(STAGED, { diff: () => failed(128) }).code).toBe(2);
  });
  it(`more than ${MAX_BASES} merge bases`, () => {
    const bases = Array.from({ length: MAX_BASES + 1 }, (_, i) => `b${i}\n`).join("");
    expect(run(STAGED, { "merge-base": () => ok(bases) }).code).toBe(2);
  });
  it("a name that is not UTF-8", () => {
    expect(run(STAGED, { "grep-l": () => ok(buf(0xff, 0)) }).code).toBe(2);
  });
});

describe("main with a fake git: what is asked", () => {
  it("no candidate file (grep -l exit 1) is code 0 with no output", () => {
    expect(run(STAGED, { "grep-l": () => failed(1) })).toEqual({ code: 0, out: "" });
  });
  it("no merge base (exit 1) means base 0, so the marker of both sides may stay", () => {
    const { git, calls } = fakeGit({ "merge-base": () => failed(1) });
    expect(main(STAGED, ".", { git })).toEqual({ code: 0, out: "" });
    expect(calls.filter((c) => c[0] === "diff")).toHaveLength(2);
  });
  it("a blob over the size limit is refused before any marker is counted", () => {
    const { git, calls } = fakeGit({
      "ls-files": () => ok(buf("100644 aaaa 0\ta.txt", 0)),
      "cat-file": () => ok("aaaa blob 33554433\n"),
    });
    const r = main(STAGED, ".", { git });
    expect(r).toEqual({ code: 2, out: "merge-markers: a file is too large to scan" });
    expect(calls.filter((c) => c[0] === "grep" && !c.includes("-l"))).toHaveLength(0);
  });
  it("a blob at the size limit is read", () => {
    const { git } = fakeGit({
      "ls-files": () => ok(buf("100644 aaaa 0\ta.txt", 0)),
      "cat-file": () => ok(`aaaa blob ${32 * 1024 * 1024}\n`),
    });
    expect(main(STAGED, ".", { git })).toEqual({ code: 0, out: "" });
  });
  it("a leftover that git added (count over the limit) is code 3 and names the file", () => {
    const r = run(STAGED, { grep: (a) => ok(a.includes("--cached") ? buf("a.txt", 0, "<<<<<<< HEAD\n", "a.txt", 0, "<<<<<<< HEAD\n") : buf("c0ffee:a.txt", 0, "<<<<<<< HEAD\n")) });
    expect(r).toEqual({ code: 3, out: "a.txt" });
  });
  it("staged mode reads the index: every result grep has --cached, and every other grep names a commit", () => {
    const { git, calls } = fakeGit();
    main(STAGED, ".", { git });
    const greps = calls.filter((c) => c[0] === "grep");
    expect(greps.length).toBeGreaterThan(2);
    for (const g of greps) expect(g.includes("--cached") || g.includes("c0ffee")).toBe(true);
    expect(greps.filter((g) => g.includes("--cached")).length).toBe(2);
  });
  it("puts the pattern before the revision in a committed scan", () => {
    const { git, calls } = fakeGit();
    main(["committed", "o", "t", "r"], ".", { git });
    const g = calls.find((c) => c[0] === "grep" && c.includes("-l")) ?? [];
    expect(g.indexOf("-e")).toBeLessThan(g.indexOf("c0ffee"));
  });
});

describe("main against a real repository", () => {
  let root = "";
  let repo = "";
  const L = "<<<<<<< HEAD\n";
  const block = `${L}example\n=======\nother\n>>>>>>> branch\n`;
  const guideBody = Array.from({ length: 12 }, (_, i) => `line ${i}\n`).join("");
  const big = (extra?: { at: number; text: string }) =>
    Array.from({ length: 5000 }, (_, i) => (extra && i === extra.at ? extra.text : `l${i}\n`)).join("");
  const scan = (c: string) => main(["committed", `${c}/ours`, `${c}/theirs`, `${c}/result`], repo);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "merge-markers-"));
    repo = join(root, "repo.git");
    const init = spawnSync("git", ["init", "-q", "--bare", repo], { timeout: 10_000 });
    expect(init.status).toBe(0);
    const fi = new FastImport();
    // case(name, base, ours, theirs, result): files of the four commits; result is a merge of ours and theirs.
    const kase = (name: string, base: Record<string, string>, ours: Record<string, string>, theirs: Record<string, string>, result: Record<string, string>) => {
      fi.commit(`${name}/base`, base).commit(`${name}/ours`, ours, [`${name}/base`]).commit(`${name}/theirs`, theirs, [`${name}/base`]);
      fi.commit(`${name}/result`, result, [`${name}/ours`, `${name}/theirs`]);
    };
    const f = (text: string) => ({ "a.txt": text });
    kase("leftover", f("x\n"), f("x\nours\n"), f("x\ntheirs\n"), f(`${L}ours\n=======\ntheirs\n>>>>>>> feature\n`));
    kase("moved", f(`intro\n${block}tail\n`), f(`INTRO\n${block}tail\n`), f(`intro\n${block}TAIL\n`), f(`INTRO\ntail\nTAIL\n${block}`));
    kase("around", f(`a\n${block}b\n`), f(`A\n${block}b\n`), f(`a\n${block}B\n`), f(`A\n${block}B\n`));
    kase("theirs-adds", f("x\n"), f("x\n"), f(`x\n${block}`), f(`x\n${block}`));
    kase("too-many", f(block), f(block), f(block), f(block + L));
    kase("swap", f(`old\n${L}`), f(`old\n${L}`), f(`old\n${L}`), f(`new\n${L}`));
    kase("lone", f("x\n"), f("x\ny\n"), f("x\nz\n"), f("x\n>>>>>>> x\n"));
    kase("rename", { "doc.md": guideBody + block }, { "doc.md": guideBody + block + block }, { "guide.md": guideBody + block }, { "guide.md": guideBody + block + block });
    kase("names", { "m.txt": "x\n" }, { "m.txt": "x\n1\n" }, { "m.txt": "x\n2\n" }, { "my notes.txt": L, "-n": L, "m.txt": "x\n" });
    kase("crlf", f("a\n<<<<<<< HEAD\r\n"), f("A\n<<<<<<< HEAD\r\n"), f("a\n<<<<<<< HEAD\r\nB\n"), f("A\n<<<<<<< HEAD\r\nB\n"));
    kase("crlf-left", f("a\n<<<<<<< HEAD\r\n"), f("A\n<<<<<<< HEAD\r\n"), f("a\n<<<<<<< HEAD\r\nB\n"), f("A\n<<<<<<< HEAD\nB\n"));
    kase("big-ok", f(big()), f(big({ at: 2500, text: "ours\n" })), f(big({ at: 2500, text: "theirs\n" })), f(big({ at: 2500, text: "ours\ntheirs\n" })));
    kase("big-left", f(big()), f(big({ at: 2500, text: "ours\n" })), f(big({ at: 2500, text: "theirs\n" })), f(big({ at: 4000, text: L })));
    // a criss-cross history: ours and theirs have two merge bases, A (one copy of the line) and B (two copies)
    fi.commit("cc/root", f("x\n")).commit("cc/a", f(L), ["cc/root"]).commit("cc/b", f(L + L), ["cc/root"]);
    fi.commit("cc/ours", f(L), ["cc/a", "cc/b"]).commit("cc/theirs", f(L), ["cc/b", "cc/a"]).commit("cc/result", f(L), ["cc/ours", "cc/theirs"]);
    fi.run(repo);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("git's markers in the result are found, and the file is named", () => {
    expect(scan("leftover")).toEqual({ code: 3, out: "a.txt" });
  });
  it("a marker block that only moved is allowed", () => {
    expect(scan("moved")).toEqual({ code: 0, out: "" });
  });
  it("an unchanged example with edits on the lines around it is allowed", () => {
    expect(scan("around")).toEqual({ code: 0, out: "" });
  });
  it("an example added only by theirs is allowed", () => {
    expect(scan("theirs-adds")).toEqual({ code: 0, out: "" });
  });
  it("one copy too many of an example line is found", () => {
    expect(scan("too-many")).toEqual({ code: 3, out: "a.txt" });
  });
  it("a swap with the same text passes the count (pinned: the owner's rule)", () => {
    expect(scan("swap")).toEqual({ code: 0, out: "" });
  });
  it("a lone closing marker line is found", () => {
    expect(scan("lone")).toEqual({ code: 3, out: "a.txt" });
  });
  it("a renamed file is compared under its old path", () => {
    expect(scan("rename")).toEqual({ code: 0, out: "" });
  });
  it("names with a space and a dash are named whole, one per line", () => {
    expect(scan("names")).toEqual({ code: 3, out: "-n\nmy notes.txt" });
  });
  it("a CRLF marker line is its own line: it matches only itself", () => {
    expect(scan("crlf")).toEqual({ code: 0, out: "" });
    expect(scan("crlf-left")).toEqual({ code: 3, out: "a.txt" });
  });
  it("a 5000-line file: both lines kept is clean, a leftover at line 4000 is found", () => {
    expect(scan("big-ok")).toEqual({ code: 0, out: "" });
    expect(scan("big-left")).toEqual({ code: 3, out: "a.txt" });
  });
  it("a real blob over the size limit is refused, not read", () => {
    const r = main(["committed", "leftover/ours", "leftover/theirs", "leftover/result"], repo, { maxBlobBytes: 10 });
    expect(r).toEqual({ code: 2, out: "merge-markers: a file is too large to scan" });
  });
  it("with two merge bases the larger count applies", () => {
    expect(scan("cc")).toEqual({ code: 3, out: "a.txt" });
  });
});

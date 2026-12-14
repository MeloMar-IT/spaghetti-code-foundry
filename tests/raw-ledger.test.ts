// The byte accounting of a step's log (#1467): how many raw bytes of each stream are in the log, with split characters and held text.
import { describe, expect, it } from "vitest";
import { ByteSplitter, RawLedger, incompleteTail } from "../src/steps/raw-ledger.js";

describe("incompleteTail", () => {
  it("counts the bytes of a character that is cut at the end of a chunk", () => {
    const euro = Buffer.from("€"); // 3 bytes
    expect(incompleteTail(Buffer.from("abc"))).toBe(0);
    expect(incompleteTail(euro)).toBe(0);
    expect(incompleteTail(euro.subarray(0, 1))).toBe(1);
    expect(incompleteTail(euro.subarray(0, 2))).toBe(2);
    expect(incompleteTail(Buffer.concat([Buffer.from("a"), euro.subarray(0, 2)]))).toBe(2);
    expect(incompleteTail(Buffer.alloc(0))).toBe(0);
    expect(incompleteTail(Buffer.from("😀").subarray(0, 3))).toBe(3);
  });
});

describe("invalid UTF-8 (#1467)", () => {
  it("counts the bytes ff 0a 41 42 43 exactly, also when the filter holds the end", () => {
    const s = new ByteSplitter();
    const ledger = new RawLedger({ stdout: 0, stderr: 0 });
    const piece = s.push(Buffer.from([0xff, 0x0a, 0x41, 0x42, 0x43]));
    expect(piece.text).toBe("�\nABC");
    ledger.add("stdout", piece);
    ledger.sync(3); // the filter holds "ABC": only "�\n" is in the log
    expect(ledger.committed.stdout).toBe(2);
    ledger.sync(1); // it released "AB"
    expect(ledger.committed.stdout).toBe(4);
  });

  it("gives each stray byte one replacement character and keeps valid characters whole", () => {
    const s = new ByteSplitter();
    const piece = s.push(Buffer.from([0xe2, 0x82, 0x41, 0xf0, 0x9f, 0x98, 0x80, 0xc0, 0xaf]));
    expect(piece.text).toBe("��A😀��");
    const ledger = new RawLedger({ stdout: 0, stderr: 0 });
    ledger.add("stdout", piece);
    ledger.sync(4); // held: "😀" and the two last replacements; released: two replacements and "A" = 3 bytes
    expect(ledger.committed.stdout).toBe(3);
  });
});

describe("ByteSplitter", () => {
  it("passes whole characters at once, and holds a split character until its last byte comes", () => {
    const s = new ByteSplitter();
    const euro = Buffer.from("€!");
    expect(s.push(euro.subarray(0, 1))).toEqual({ text: "", raw: 0 });
    expect(s.push(euro.subarray(1, 2))).toEqual({ text: "", raw: 0 });
    expect(s.push(euro.subarray(2))).toEqual({ text: "€!", raw: 4 });
  });

  it("counts every raw byte it cut, and end() gives what was left", () => {
    const s = new ByteSplitter();
    expect(s.push(Buffer.from([0x61, 0x62, 0xe2]))).toEqual({ text: "ab", raw: 2 }); // "ab" and the first byte of a character
    expect(s.end().raw).toBe(1);
    expect(s.end()).toEqual({ text: "", raw: 0 });
  });
});

describe("RawLedger", () => {
  it("counts all of a piece once nothing is held", () => {
    const l = new RawLedger({ stdout: 0, stderr: 0 });
    l.add("stdout", { text: "ab\n", raw: 3 });
    l.sync(0);
    expect(l.committed).toEqual({ stdout: 3, stderr: 0 });
  });

  it("starts from the counts of an earlier attempt", () => {
    const l = new RawLedger({ stdout: 10, stderr: 4 });
    l.add("stdout", { text: "x\n", raw: 2 });
    l.sync(0);
    expect(l.committed).toEqual({ stdout: 12, stderr: 4 });
  });

  it("leaves the newest held characters pending, and cuts the piece they are in", () => {
    const l = new RawLedger({ stdout: 0, stderr: 0 });
    l.add("stdout", { text: "abc\nxyz", raw: 7 });
    l.sync(3); // "xyz" is held
    expect(l.committed.stdout).toBe(4);
    l.sync(0); // the filter released it
    expect(l.committed.stdout).toBe(7);
  });

  it("counts the streams apart: the held text of one stream is not counted for the other", () => {
    const l = new RawLedger({ stdout: 0, stderr: 0 });
    l.add("stdout", { text: "a\n", raw: 2 });
    l.add("stderr", { text: "err", raw: 3 });
    l.sync(3); // the stderr text is held
    expect(l.committed).toEqual({ stdout: 2, stderr: 0 });
    l.sync(0);
    expect(l.committed).toEqual({ stdout: 2, stderr: 3 });
  });

  it("does not split a surrogate pair's bytes wrongly when the held text starts inside it", () => {
    const l = new RawLedger({ stdout: 0, stderr: 0 });
    l.add("stdout", { text: "😀", raw: 4 }); // two UTF-16 units, four bytes
    l.sync(1); // the second half is held
    expect(l.committed.stdout).toBe(2);
    l.sync(0);
    expect(l.committed.stdout).toBe(4);
  });

  it("keeps a piece that is held in full, and releases the pieces before it", () => {
    const l = new RawLedger({ stdout: 0, stderr: 0 });
    l.add("stdout", { text: "abcd", raw: 4 });
    l.sync(4);
    expect(l.committed.stdout).toBe(0);
    l.add("stdout", { text: "ef", raw: 2 });
    l.sync(2); // the "ef" piece is held; "abcd" is released
    expect(l.committed.stdout).toBe(4);
  });
});

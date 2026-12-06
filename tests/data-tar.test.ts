// The tar writer and reader (#1095), in memory.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readTar, TarError, writeTar, type TarEntry, type TarMember } from "../src/data/tar.js";

async function collect(entries: TarEntry[]): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const b of writeTar(entries)) parts.push(b);
  return Buffer.concat(parts);
}
async function* chunks(b: Buffer, size = 300): AsyncGenerator<Buffer> {
  for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}
async function read(b: Buffer, keep = true): Promise<TarMember[]> {
  const out: TarMember[] = [];
  for await (const m of readTar(chunks(b), { keep: () => keep })) out.push(m);
  return out;
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("tar", () => {
  it("round trips long, nested and non-ASCII names, empty files, folders and several blocks", async () => {
    const long = `${"a".repeat(150)}`;
    const nested = `${"dir/".repeat(75)}file.txt`;
    const big = Buffer.alloc(600, 7);
    const entries: TarEntry[] = [
      { path: long, type: "file", size: 3, content: Buffer.from("abc") },
      { path: nested, type: "file", size: 2, content: Buffer.from("hi") },
      { path: "münchen/ü.txt", type: "file", size: 1, content: Buffer.from("x") },
      { path: "empty", type: "file", size: 0 },
      { path: "folder", type: "dir", size: 0 },
      { path: "big", type: "file", size: big.length, content: async function* () { yield big.subarray(0, 100); yield big.subarray(100); } },
    ];
    const tar = await collect(entries);
    expect(tar.length % 512).toBe(0);
    const members = await read(tar);
    expect(members.map((m) => [m.path, m.type, m.size])).toEqual([
      [long, "file", 3], [nested, "file", 2], ["münchen/ü.txt", "file", 1], ["empty", "file", 0], ["folder", "dir", 0], ["big", "file", 600],
    ]);
    expect(members[0]!.content!.toString()).toBe("abc");
    expect(members[5]!.sha256).toBe(sha(big));
    expect(members[3]!.sha256).toBe(sha(Buffer.alloc(0)));
  });

  it("writes no pax header for a short name", async () => {
    const tar = await collect([{ path: "a.txt", type: "file", size: 5, content: Buffer.from("hello") }]);
    expect(tar.length).toBe(512 + 512 + 1024);
  });

  it("refuses content that is shorter or longer than its size", async () => {
    await expect(collect([{ path: "a", type: "file", size: 5, content: Buffer.from("abc") }])).rejects.toBeInstanceOf(TarError);
    await expect(collect([{ path: "a", type: "file", size: 1, content: async function* () { yield Buffer.from("abc"); } }])).rejects.toBeInstanceOf(TarError);
  });

  it("refuses a bad checksum, a cut-off stream, unsafe paths and unknown types", async () => {
    const good = await collect([{ path: "a", type: "file", size: 3, content: Buffer.from("abc") }]);
    const bad = Buffer.from(good);
    bad[10] = 0x41;
    await expect(read(bad)).rejects.toThrow(/checksum/);
    await expect(read(good.subarray(0, 700))).rejects.toThrow(/cut off/);
    await expect(read(good.subarray(0, 1024))).rejects.toThrow(/cut off/);
    for (const path of ["../x", "/abs", "a/../b"]) await expect(read(await collect([{ path, type: "file", size: 0 }]))).rejects.toThrow(/unsafe/);
    const link = Buffer.from(good);
    link.write("2", 156, 1, "latin1");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : link[i]!;
    link.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
    await expect(read(link)).rejects.toThrow(/unsupported type/);
  });
});

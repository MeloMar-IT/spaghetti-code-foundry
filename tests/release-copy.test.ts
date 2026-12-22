import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { containerReleaseTransport, ReleaseCopyError, unpackRelease, writeAll, type ReleaseTransport } from "../src/containers/release-copy.js";
import { startGitBox, type GitBox } from "./containers-git-box.js";

const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

let base: string;
let box: GitBox;
let transport: ReleaseTransport;
let into: string;
const release = (): string => join(base, "release");

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "scf-rel-copy-"));
  const workspace = join(base, "workspace");
  box = startGitBox(base, {
    roots: [
      { host: workspace, target: "/work" },
      // the box maps only /work back to a folder, so the release folder is mapped to itself
      { host: join(base, "release"), target: join(base, "release") },
    ],
  });
  transport = containerReleaseTransport(box.container, { node: process.execPath });
});
afterAll(async () => {
  await box.stop();
  rmSync(base, { recursive: true, force: true });
});
beforeEach(() => {
  rmSync(release(), { recursive: true, force: true });
  mkdirSync(join(release(), "out"), { recursive: true });
  into = join(base, "into");
  rmSync(into, { recursive: true, force: true });
  mkdirSync(into);
});

describe("through the run container", () => {
  it("copies nested files byte for byte, and leaves no result folder behind", async () => {
    const big = Buffer.alloc(3 * 1024 * 1024 + 17);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) % 256;
    const binary = Buffer.from([0, 255, 10, 13, 0, 1, 10]);
    mkdirSync(join(release(), "out", "cli", "deep"), { recursive: true });
    writeFileSync(join(release(), "out", "big.bin"), big);
    writeFileSync(join(release(), "out", "empty"), "");
    writeFileSync(join(release(), "out", "cli", "deep", "x.bin"), binary);
    const before = box.execs.length;
    await transport.copyOut(into, { timeoutMs: 30_000 });
    expect(box.execs.length).toBeGreaterThan(before);
    expect(sha256(readFileSync(join(into, "big.bin")))).toBe(sha256(big));
    expect(readFileSync(join(into, "empty")).length).toBe(0);
    expect(readFileSync(join(into, "cli", "deep", "x.bin")).equals(binary)).toBe(true);
    expect(readdirSync(box.container.resultsDir).filter((n) => n !== "heartbeat" && n !== "ready")).toEqual([]);
  });

  it("reads the plan, and gives nothing for a missing plan or a link", async () => {
    writeFileSync(join(release(), "plan.json"), '{"sha":"x"}');
    expect(await transport.readPlan()).toBe('{"sha":"x"}');
    rmSync(join(release(), "plan.json"));
    expect(await transport.readPlan()).toBeUndefined();
    writeFileSync(join(base, "elsewhere.json"), "{}");
    symlinkSync(join(base, "elsewhere.json"), join(release(), "plan.json"));
    expect(await transport.readPlan()).toBeUndefined();
  });

  it("refuses a link in release/out and a missing release/out, and writes nothing", async () => {
    writeFileSync(join(release(), "secret.txt"), "private");
    writeFileSync(join(release(), "out", "a"), "a");
    symlinkSync(join(release(), "secret.txt"), join(release(), "out", "link"));
    await expect(transport.copyOut(into, { timeoutMs: 30_000 })).rejects.toBeInstanceOf(ReleaseCopyError);
    expect(readdirSync(into).includes("link")).toBe(false);
    rmSync(join(release(), "out"), { recursive: true });
    await expect(transport.copyOut(into, { timeoutMs: 30_000 })).rejects.toBeInstanceOf(ReleaseCopyError);
  });

  it("puts both files with the exact bytes and removes only them", async () => {
    writeFileSync(join(release(), "out", "keep.tgz"), "keep");
    const text = '{"a":"é\\n"}\n';
    const back = await transport.put({ "provenance.intoto.json": text, "provenance.intoto.json.sig": "sig\n" });
    expect(back).toEqual({ "provenance.intoto.json": sha256(text), "provenance.intoto.json.sig": sha256("sig\n") });
    expect(readFileSync(join(release(), "out", "provenance.intoto.json"), "utf8")).toBe(text);
    expect(readdirSync(join(release(), "out")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(await transport.remove(["provenance.intoto.json", "provenance.intoto.json.sig"])).toBe(true);
    expect(readdirSync(join(release(), "out"))).toEqual(["keep.tgz"]);
  });

  it("a name that is still there after the removal is reported, and the call says so", async () => {
    // a folder at a name is never removed by the tool: the removal is not complete
    mkdirSync(join(release(), "out", "provenance.intoto.json"));
    writeFileSync(join(release(), "out", "provenance.intoto.json.sig"), "sig");
    expect(await transport.remove(["provenance.intoto.json", "provenance.intoto.json.sig"])).toBe(false);
    expect(readdirSync(join(release(), "out")).sort((a, b) => (a < b ? -1 : 1))).toEqual(["provenance.intoto.json"]);
  });

  it("refuses a put of any other name", async () => {
    await expect(transport.put({ "evil.sh": "x" })).rejects.toBeInstanceOf(ReleaseCopyError);
    expect(existsSync(join(release(), "out", "evil.sh"))).toBe(false);
  });
});

describe("writeAll", () => {
  // a sink that takes at most `step` bytes per write, as a full disk or a signal may
  const sinkTaking = (step: number, got: Buffer[]) => ({
    write: async (buf: Buffer, offset: number, length: number) => {
      const n = Math.min(step, length);
      got.push(Buffer.from(buf.subarray(offset, offset + n)));
      return { bytesWritten: n };
    },
  });

  it("writes every byte when each write takes only part of the buffer", async () => {
    const data = Buffer.from("0123456789abcdef", "utf8");
    const got: Buffer[] = [];
    await writeAll(sinkTaking(3, got), data);
    expect(Buffer.concat(got).equals(data)).toBe(true);
    expect(got.length).toBeGreaterThan(1);
  });

  it("a write that makes no progress is a ReleaseCopyError, not a silent truncation", async () => {
    const stuck = { write: async () => ({ bytesWritten: 0 }) };
    await expect(writeAll(stuck, Buffer.from("abc"))).rejects.toBeInstanceOf(ReleaseCopyError);
  });
});

describe("unpackRelease", () => {
  const frame = (path: string, content: string): string => `${JSON.stringify({ path, size: Buffer.byteLength(content) })}\n${content}`;
  const end = (n: number): string => `${JSON.stringify({ end: true, files: n })}\n`;
  const unpack = async (stream: string, o: { maxBytes?: number; maxFiles?: number } = {}): Promise<number> => {
    const file = join(base, "stream");
    writeFileSync(file, stream);
    const fh = await open(file, "r");
    try {
      return await unpackRelease(fh, Buffer.byteLength(stream), into, o);
    } finally {
      await fh.close();
    }
  };

  it("unpacks a good stream", async () => {
    expect(await unpack(frame("a/b.txt", "hi") + frame("c", "") + end(2))).toBe(2);
    expect(readFileSync(join(into, "a", "b.txt"), "utf8")).toBe("hi");
  });

  it.each([
    ["a path that leaves the folder", frame("../x", "1") + end(1)],
    ["an absolute path", frame("/abs", "1") + end(1)],
    ["an empty segment", frame("a//b", "1") + end(1)],
    ["a size past the end", `${JSON.stringify({ path: "a", size: 50 })}\nshort${end(1)}`],
    ["trailing bytes", frame("a", "1") + end(1) + "x"],
    ["a missing end", frame("a", "1")],
    ["a wrong count", frame("a", "1") + end(5)],
    ["a duplicate path", frame("a", "1") + frame("a", "2") + end(2)],
    ["an over-long header", `${"x".repeat(9000)}\n`],
    ["a header with a key it should not have", `${JSON.stringify({ path: "a", size: 0, mode: 1 })}\n${end(1)}`],
  ])("refuses %s", async (_name, stream) => {
    await expect(unpack(stream)).rejects.toBeInstanceOf(ReleaseCopyError);
    expect(existsSync(join(base, "x"))).toBe(false);
    expect(existsSync(join(into, "..", "x"))).toBe(false);
  });

  it("refuses more bytes or more files than the limits", async () => {
    await expect(unpack(frame("a", "12345") + end(1), { maxBytes: 4 })).rejects.toBeInstanceOf(ReleaseCopyError);
    await expect(unpack(frame("a", "1") + frame("b", "1") + end(2), { maxFiles: 1 })).rejects.toBeInstanceOf(ReleaseCopyError);
  });
});

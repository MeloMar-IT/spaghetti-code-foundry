/**
 * A small streaming tar writer and reader (#1095), without a dependency. ustar headers; a pax `x` header carries a path
 * longer than 100 bytes, a path that is not ASCII, and a size over 8 GiB - 1. Only files and folders are written; the
 * reader refuses every other member type, unsafe paths (absolute, `..`) and bad checksums.
 */
import { createHash } from "node:crypto";

export class TarError extends Error {}

export interface TarEntry {
  path: string;
  type: "file" | "dir";
  size: number;
  /** In seconds. */
  mtime?: number;
  mode?: number;
  /** A file's bytes: exactly `size` of them. */
  content?: Buffer | (() => AsyncIterable<Buffer>);
}

export interface TarMember {
  path: string;
  type: "file" | "dir";
  size: number;
  mtime: number;
  sha256: string;
  /** The permission bits the header holds (`0o777` at most). */
  mode: number;
  /** Only for members `keep` asked for. */
  content?: Buffer;
}

const BLOCK = 512;
const MAX_OCTAL_11 = 0o77777777777;
const PAX_BYTES = 1024 * 1024;
/** ASSUMED: the most bytes of one member the reader keeps in memory (the manifest). */
export const KEEP_BYTES = 256 * 1024 * 1024;

const pad = (n: number) => (BLOCK - (n % BLOCK)) % BLOCK;
const ascii = (s: string) => /^[\x20-\x7e]*$/.test(s);

function putString(buf: Buffer, at: number, length: number, text: string) {
  buf.write(text, at, length, "latin1");
}
function putOctal(buf: Buffer, at: number, length: number, n: number) {
  buf.write(`${n.toString(8).padStart(length - 1, "0")}\0`, at, length, "latin1");
}

function header(name: string, type: string, size: number, mtime: number, mode: number): Buffer {
  const b = Buffer.alloc(BLOCK);
  putString(b, 0, 100, name);
  putOctal(b, 100, 8, mode);
  putOctal(b, 108, 8, 0);
  putOctal(b, 116, 8, 0);
  putOctal(b, 124, 12, Math.min(size, MAX_OCTAL_11));
  putOctal(b, 136, 12, Math.max(0, Math.min(mtime, MAX_OCTAL_11)));
  b.fill(0x20, 148, 156);
  b.write(type, 156, 1, "latin1");
  b.write("ustar\0", 257, 6, "latin1");
  b.write("00", 263, 2, "latin1");
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  return b;
}

/** One pax record: "<length> key=value\n", where the length counts itself. */
function paxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`, "utf8");
  let len = body.length + 1;
  while (String(len).length + body.length !== len) len = String(len).length + body.length;
  return Buffer.concat([Buffer.from(String(len), "latin1"), body]);
}

const safeName = (s: string) => s.replace(/[^\x20-\x7e]/g, "_");

function checkPath(path: string) {
  if (!path || path.includes("\0")) throw new TarError("a path is empty or has a NUL byte");
}

export async function* writeTar(entries: Iterable<TarEntry> | AsyncIterable<TarEntry>): AsyncGenerator<Buffer> {
  for await (const e of entries) {
    checkPath(e.path);
    const name = e.type === "dir" && !e.path.endsWith("/") ? `${e.path}/` : e.path;
    const mtime = Math.floor(e.mtime ?? 0);
    const records: Buffer[] = [];
    if (Buffer.byteLength(name) > 100 || !ascii(name)) records.push(paxRecord("path", name));
    if (e.size > MAX_OCTAL_11) records.push(paxRecord("size", String(e.size)));
    if (records.length) {
      const data = Buffer.concat(records);
      yield header(`PaxHeaders/${safeName(name).slice(0, 80)}`, "x", data.length, mtime, 0o644);
      yield data;
      if (pad(data.length)) yield Buffer.alloc(pad(data.length));
    }
    const dir = e.type === "dir";
    yield header(safeName(name).slice(0, 100), dir ? "5" : "0", dir ? 0 : e.size, mtime, e.mode ?? (dir ? 0o755 : 0o644));
    if (dir) continue;
    let written = 0;
    const content = e.content ?? Buffer.alloc(0);
    if (Buffer.isBuffer(content)) {
      written = content.length;
      if (written) yield content;
    } else {
      for await (const chunk of content()) {
        written += chunk.length;
        if (written > e.size) throw new TarError(`${e.path}: more bytes than the size ${e.size}`);
        yield chunk;
      }
    }
    if (written !== e.size) throw new TarError(`${e.path}: ${written} bytes for the size ${e.size}`);
    if (pad(written)) yield Buffer.alloc(pad(written));
  }
  yield Buffer.alloc(BLOCK * 2);
}

/** Bytes from an async iterable, as exact or bounded reads. */
class Source {
  private buf: Buffer = Buffer.alloc(0);
  private readonly it: AsyncIterator<Buffer | Uint8Array>;
  constructor(input: AsyncIterable<Buffer | Uint8Array>) {
    this.it = input[Symbol.asyncIterator]();
  }
  private async fill(): Promise<void> {
    for (;;) {
      const r = await this.it.next();
      if (r.done) throw new TarError("the tar file is cut off");
      const chunk = Buffer.from(r.value.buffer, r.value.byteOffset, r.value.byteLength);
      if (!chunk.length) continue;
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      return;
    }
  }
  async exact(n: number): Promise<Buffer> {
    while (this.buf.length < n) await this.fill();
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  async some(max: number): Promise<Buffer> {
    if (!this.buf.length) await this.fill();
    const out = this.buf.subarray(0, max);
    this.buf = this.buf.subarray(out.length);
    return out;
  }
}

function octal(b: Buffer, at: number, length: number): number {
  const text = b.toString("latin1", at, at + length).replace(/(?<![\0 ])[\0 ]+$/g, "").replace(/^ +/, "");
  if (!/^[0-7]+$/.test(text)) throw new TarError("a header field is not a number");
  return Number.parseInt(text, 8);
}
const cString = (b: Buffer, at: number, length: number) => {
  const slice = b.subarray(at, at + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end < 0 ? length : end).toString("utf8");
};

function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    const len = Number(data.toString("latin1", at, space < 0 ? at : space));
    if (space < 0 || !Number.isInteger(len) || len < 1 || at + len > data.length || data[at + len - 1] !== 0x0a) throw new TarError("a pax header is damaged");
    const record = data.toString("utf8", space + 1, at + len - 1);
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    at += len;
  }
  return out;
}

function safePath(path: string): string {
  const segments = path.replace(/(?<!\/)\/+$/, "").split("/");
  if (!path || path.includes("\0") || path.startsWith("/") || segments.some((s) => s === ".." || s === "")) throw new TarError("a member has an unsafe path");
  return path.replace(/(?<!\/)\/+$/, "");
}

export async function* readTar(
  input: AsyncIterable<Buffer | Uint8Array>,
  o: {
    keep?: (m: { path: string; type: string; size: number }) => boolean;
    keepBytes?: number;
    /** Gets the bytes of a member as they are read (#1042), before the member is yielded. */
    sink?: (m: { path: string; type: string; size: number }) => ((chunk: Buffer) => void) | undefined;
  } = {},
): AsyncGenerator<TarMember> {
  const src = new Source(input);
  const keepBytes = o.keepBytes ?? KEEP_BYTES;
  let pax: Record<string, string> = {};
  for (;;) {
    const h = await src.exact(BLOCK);
    if (h.every((x) => x === 0)) {
      if (!(await src.exact(BLOCK)).every((x) => x === 0)) throw new TarError("a block after the end marker is not empty");
      return;
    }
    const stored = octal(h, 148, 8);
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
    if (sum !== stored) throw new TarError("a header has a bad checksum");
    const flag = h.toString("latin1", 156, 157);
    let size = octal(h, 124, 12);
    const mtime = octal(h, 136, 12);
    const mode = octal(h, 100, 8) & 0o777;
    if (flag === "x") {
      if (size > PAX_BYTES) throw new TarError("a pax header is too large");
      const data = await src.exact(size);
      await src.exact(pad(size));
      pax = parsePax(data);
      continue;
    }
    if (flag !== "0" && flag !== "\0" && flag !== "5") throw new TarError(`a member has an unsupported type "${flag === "\0" ? "NUL" : flag}"`);
    const prefix = cString(h, 345, 155);
    let path = cString(h, 0, 100);
    if (prefix) path = `${prefix}/${path}`;
    if (pax.path !== undefined) path = pax.path;
    if (pax.size !== undefined) {
      size = Number(pax.size);
      if (!Number.isSafeInteger(size) || size < 0) throw new TarError("a pax size is not a number");
    }
    pax = {};
    const type = flag === "5" ? "dir" : "file";
    path = safePath(path);
    if (type === "dir") size = 0;
    const keep = o.keep?.({ path, type, size }) ?? false;
    if (keep && size > keepBytes) throw new TarError(`${path}: too large to read into memory`);
    const hash = createHash("sha256");
    const kept: Buffer[] = [];
    const sink = o.sink?.({ path, type, size });
    for (let left = size; left > 0; ) {
      const chunk = await src.some(Math.min(left, 1 << 20));
      left -= chunk.length;
      hash.update(chunk);
      if (keep) kept.push(Buffer.from(chunk));
      sink?.(chunk);
    }
    await src.exact(pad(size));
    yield { path, type, size, mtime, mode, sha256: hash.digest("hex"), ...(keep ? { content: Buffer.concat(kept) } : {}) };
  }
}

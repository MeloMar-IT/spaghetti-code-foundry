import { mkdir, open, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { containerOutput, openResultFile, readResultFile } from "./run-git.js";
import type { StepContainer } from "./run-steps.js";

/**
 * The release files of a run in a container (#1787). The server never walks `<run>/files/release`: the container can swap a folder
 * for a link there at any time. Everything goes through requests to a small tool in the container (`tools/containers/release-copy.mjs`)
 * and the result files of those requests, which the server reads with the checks of `readResultFile`.
 */

export class ReleaseCopyError extends Error {}

const COPY_MAX_BYTES = 10 * 1024 ** 3;
const COPY_MAX_FILES = 1000;
const FRAMING_BYTES = 64 * 1024 * 1024;
const HEADER_MAX = 8192;
const PLAN_MAX = 1_000_000;
const CHUNK = 1024 * 1024;
const MAX_SEGMENTS = 32;
const MAX_SEGMENT_BYTES = 255;
const REQUEST_MS = 60_000;

const Header = z.union([z.object({ path: z.string(), size: z.number().int().nonnegative() }).strict(), z.object({ end: z.literal(true), files: z.number().int().nonnegative() }).strict()]);
const Digests = z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/));

const fail = (why: string): ReleaseCopyError => new ReleaseCopyError(why);

function cleanPath(p: string): string[] {
  const parts = p.split("/");
  if (parts.length > MAX_SEGMENTS) throw fail("path too deep");
  for (const s of parts) {
    if (s === "" || s === "." || s === ".." || s.includes("\0") || s.includes("\\") || Buffer.byteLength(s) > MAX_SEGMENT_BYTES) throw fail("bad path");
  }
  return parts;
}

/** Writes every byte of `buf`: a write may take fewer bytes (a full disk, a signal), and the rest is written again. No progress is a failure. */
export async function writeAll(sink: { write(buf: Buffer, offset: number, length: number): Promise<{ bytesWritten: number }> }, buf: Buffer): Promise<void> {
  let at = 0;
  while (at < buf.length) {
    const { bytesWritten } = await sink.write(buf, at, buf.length - at);
    if (bytesWritten <= 0) throw fail("the copy could not be written");
    at += bytesWritten;
  }
}

/** Positional reads of the copy stream, with the not yet used bytes in `pending`. */
class StreamReader {
  private pending: Buffer = Buffer.alloc(0);
  private at = 0;
  constructor(private readonly fh: FileHandle, private readonly size: number, private readonly signal: AbortSignal | undefined) {}

  private async fill(): Promise<void> {
    if (this.signal?.aborted) throw fail("cancelled");
    const want = Math.min(CHUNK, this.size - this.at);
    if (want <= 0) throw fail("stream ended early");
    const buf = Buffer.alloc(want);
    const { bytesRead } = await this.fh.read(buf, 0, want, this.at);
    if (bytesRead === 0) throw fail("stream ended early");
    this.at += bytesRead;
    this.pending = this.pending.length === 0 ? buf.subarray(0, bytesRead) : Buffer.concat([this.pending, buf.subarray(0, bytesRead)]);
  }

  async line(): Promise<string> {
    let from = 0;
    for (;;) {
      const nl = this.pending.indexOf(10, from);
      if (nl >= 0) {
        const text = this.pending.subarray(0, nl).toString("utf8");
        this.pending = this.pending.subarray(nl + 1);
        return text;
      }
      if (this.pending.length > HEADER_MAX) throw fail("header too long");
      from = this.pending.length;
      await this.fill();
    }
  }

  async copy(n: number, sink: FileHandle): Promise<void> {
    let left = n;
    while (left > 0) {
      if (this.pending.length === 0) await this.fill();
      const k = Math.min(left, this.pending.length);
      await writeAll(sink, this.pending.subarray(0, k));
      this.pending = this.pending.subarray(k);
      left -= k;
    }
  }

  /** The whole stream was used. */
  done(): boolean {
    return this.pending.length === 0 && this.at >= this.size;
  }
}

/**
 * Unpacks the stream of `release-copy.mjs out` (a JSON line and raw bytes per file, then an end line) into the fresh folder `into`.
 * Returns the number of files. Anything wrong (a path that leaves `into`, a size past the end, trailing bytes, a limit) is a
 * `ReleaseCopyError`. Nothing is written outside `into`.
 */
export async function unpackRelease(fh: FileHandle, size: number, into: string, o?: { signal?: AbortSignal; maxBytes?: number; maxFiles?: number }): Promise<number> {
  const maxBytes = o?.maxBytes ?? COPY_MAX_BYTES;
  const maxFiles = o?.maxFiles ?? COPY_MAX_FILES;
  const reader = new StreamReader(fh, size, o?.signal);
  const seen = new Set<string>();
  let total = 0;
  try {
    for (;;) {
      const raw = await reader.line();
      let parsed: z.infer<typeof Header>;
      try {
        const h = Header.safeParse(JSON.parse(raw));
        if (!h.success) throw fail("bad header");
        parsed = h.data;
      } catch (e) {
        throw e instanceof ReleaseCopyError ? e : fail("bad header");
      }
      if ("end" in parsed) {
        if (parsed.files !== seen.size || !reader.done()) throw fail("bad end");
        return seen.size;
      }
      const parts = cleanPath(parsed.path);
      if (seen.has(parsed.path)) throw fail("duplicate path");
      if (seen.size >= maxFiles) throw fail("too many files");
      total += parsed.size;
      if (total > maxBytes) throw fail("too large");
      seen.add(parsed.path);
      const target = join(into, ...parts);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const sink = await open(target, "wx", 0o600);
      try {
        await reader.copy(parsed.size, sink);
      } finally {
        await sink.close();
      }
    }
  } catch (e) {
    throw e instanceof ReleaseCopyError ? e : fail("the copy could not be unpacked");
  }
}

/** What the hook needs of a run container's release folder. A fake in tests; `containerReleaseTransport` for a real one. */
export interface ReleaseTransport {
  /** The text of `release/plan.json`, or undefined when there is none, it is no plain file or it is too large. */
  readPlan(signal?: AbortSignal): Promise<string | undefined>;
  /** Copies every plain file below `release/out` into the fresh folder `into`. Rejects with `ReleaseCopyError`. */
  copyOut(into: string, o: { signal?: AbortSignal; timeoutMs: number }): Promise<void>;
  /** Writes the files (name -> text) into `release/out` and returns the SHA-256 of each as the container reads it back. */
  put(files: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<Record<string, string>>;
  /** Removes the given provenance names from `release/out`. Never rejects; true when the container confirmed it. */
  remove(names: readonly string[], signal?: AbortSignal): Promise<boolean>;
}

const DEFAULT_TOOL = fileURLToPath(new URL("../../tools/containers/release-copy.mjs", import.meta.url));

export function containerReleaseTransport(container: StepContainer, o?: { node?: string; tool?: string }): ReleaseTransport {
  const node = o?.node ?? "node";
  const tool = o?.tool ?? DEFAULT_TOOL;
  const cwd = join(container.runDir, "workspace");
  // `mapText` of the request turns this folder into its place in the container
  const releaseDir = join(container.runDir, "release");
  const call = <T>(mode: string, dir: string, extra: { maxBytes: number; timeoutMs?: number; signal?: AbortSignal; stdin?: string }, use: (resultsDir: string, id: string, code: number) => Promise<T>) =>
    containerOutput(container, node, [tool, mode, dir], { cwd, timeoutMs: REQUEST_MS, ...extra }, use);

  return {
    async readPlan(signal) {
      const r = await call("plan", releaseDir, { maxBytes: PLAN_MAX, ...(signal ? { signal } : {}) }, async (resultsDir, id, code) => {
        if (code !== 0) return undefined;
        const read = readResultFile(resultsDir, id, "stdout", PLAN_MAX);
        return read.ok && !read.tooLarge ? read.bytes.toString("utf8") : undefined;
      });
      return r.ok ? r.value : undefined;
    },

    async copyOut(into, opts) {
      const r = await call(
        "out",
        releaseDir,
        { maxBytes: COPY_MAX_BYTES + FRAMING_BYTES, timeoutMs: opts.timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) },
        async (resultsDir, id, code) => {
          if (code !== 0) throw fail("the copy ended with an error");
          const f = await openResultFile(resultsDir, id, "stdout");
          if ("why" in f) throw fail(f.why);
          try {
            const n = await unpackRelease(f.fh, f.size, into, { ...(opts.signal ? { signal: opts.signal } : {}) });
            if (!f.same()) throw fail("the result folder changed while it was read");
            return n;
          } finally {
            await f.fh.close();
          }
        },
      );
      if (!r.ok) throw fail(r.why);
    },

    async put(files, signal) {
      const hex: Record<string, string> = {};
      for (const [name, text] of Object.entries(files)) hex[name] = Buffer.from(text, "utf8").toString("hex");
      const r = await call("put", join(releaseDir, "out"), { maxBytes: 4096, stdin: JSON.stringify(hex), ...(signal ? { signal } : {}) }, async (resultsDir, id, code) => {
        if (code !== 0) throw fail("the write ended with an error");
        const read = readResultFile(resultsDir, id, "stdout", 4096);
        if (!read.ok || read.tooLarge) throw fail("the digests cannot be read");
        const parsed = Digests.safeParse(JSON.parse(read.bytes.toString("utf8")));
        if (!parsed.success) throw fail("bad digests");
        return parsed.data;
      });
      if (!r.ok) throw fail(r.why);
      return r.value;
    },

    async remove(names, signal) {
      // the tool removes only its two fixed names; `names` is what the caller expects to be gone
      void names;
      const r = await call("remove", join(releaseDir, "out"), { maxBytes: 4096, ...(signal ? { signal } : {}) }, async (_resultsDir, _id, code) => code === 0).catch(() => undefined);
      return r?.ok === true && r.value;
    },
  };
}

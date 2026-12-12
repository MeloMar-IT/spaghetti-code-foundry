/**
 * The bytes of a step's output that are in its log (#1467). A restart records them, and the next relay starts right after them.
 * A byte counts only once the redaction filter has released its text to the log: the text the filter still holds (an unfinished
 * line, or the tail of a very long one) is pending, so it is read again after a restart and never counted twice.
 *
 * The text and the bytes stay tied together: every UTF-16 unit of a piece has a weight, the raw bytes it stands for, so a cut
 * anywhere in the text (also inside invalid UTF-8) gives an exact byte count.
 */

export type Stream = "stdout" | "stderr";
/** Complete text and the raw bytes it was made of (the bytes the container wrote, which the relay counts). `weights[i]` is the bytes of unit i; absent for valid UTF-8 (counted from the text). */
export interface RawPiece {
  text: string;
  raw: number;
  weights?: Uint8Array;
}

/** How many bytes at the end of `buf` are the start of a UTF-8 character that is not complete yet (0 to 3). */
export function incompleteTail(buf: Buffer): number {
  for (let i = 1; i <= Math.min(3, buf.length); i++) {
    const b = buf[buf.length - i] ?? 0;
    if ((b & 0xc0) === 0x80) continue; // a continuation byte: the start is further back
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return need > i ? i : 0;
  }
  return 0;
}

/** How many bytes the valid UTF-8 sequence that starts at `i` has, or 0 when there is none (invalid, or cut off by the end). */
function sequenceAt(b: Buffer, i: number): number {
  const lead = b[i] ?? 0;
  if (lead < 0x80) return 1;
  const need = lead >= 0xc2 && lead <= 0xdf ? 1 : lead >= 0xe0 && lead <= 0xef ? 2 : lead >= 0xf0 && lead <= 0xf4 ? 3 : -1;
  if (need < 0 || i + need > b.length - 1) return 0;
  for (let k = 1; k <= need; k++) if (((b[i + k] ?? 0) & 0xc0) !== 0x80) return 0;
  const second = b[i + 1] ?? 0;
  if (lead === 0xe0 && second < 0xa0) return 0; // too long
  if (lead === 0xed && second > 0x9f) return 0; // a surrogate
  if (lead === 0xf0 && second < 0x90) return 0; // too long
  if (lead === 0xf4 && second > 0x8f) return 0; // beyond U+10FFFF
  return need + 1;
}

/** Decodes by hand, one U+FFFD for each byte that is not part of a valid character, and gives the bytes of every unit. */
function decodeExact(data: Buffer): RawPiece {
  let text = "";
  const weights = new Uint8Array(data.length);
  let units = 0;
  for (let i = 0; i < data.length; ) {
    const n = sequenceAt(data, i);
    if (n === 0) {
      text += "�";
      weights[units++] = 1;
      i++;
    } else {
      const piece = data.toString("utf8", i, i + n);
      text += piece;
      // a pair of units shares the four bytes of a character outside the first plane
      if (piece.length === 2) weights.set([2, 2], units);
      else weights[units] = n;
      units += piece.length;
      i += n;
    }
  }
  return { text, raw: data.length, weights: weights.slice(0, units) };
}

/** Decodes bytes that are whole characters: the fast path for valid UTF-8, the exact path when something is not. */
function decode(data: Buffer): RawPiece {
  const text = data.toString("utf8");
  return text.includes("�") ? decodeExact(data) : { text, raw: data.length };
}

/** Cuts the bytes of one stream into complete characters: the bytes of a character that is not complete wait for the next chunk. */
export class ByteSplitter {
  private carry: Buffer = Buffer.alloc(0);

  push(buf: Buffer): RawPiece {
    const data = this.carry.length === 0 ? buf : Buffer.concat([this.carry, buf]);
    const cut = data.length - incompleteTail(data);
    this.carry = Buffer.from(data.subarray(cut));
    return decode(data.subarray(0, cut));
  }

  /** What is left at the end of the stream (an incomplete character becomes replacement text). */
  end(): RawPiece {
    const piece = this.carry.length === 0 ? { text: "", raw: 0 } : decodeExact(this.carry);
    this.carry = Buffer.alloc(0);
    return piece;
  }
}

/** The raw bytes of the first `units` units of a piece. Valid text is counted from its UTF-8 length; a cut between the halves of a pair gives the high half 2 bytes. */
function headBytes(p: RawPiece, units: number): number {
  if (p.weights) {
    let sum = 0;
    for (let i = 0; i < units; i++) sum += p.weights[i] ?? 0;
    return sum;
  }
  const head = p.text.slice(0, units);
  const n = Buffer.byteLength(head, "utf8");
  const last = head.charCodeAt(head.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? n - 1 : n;
}

export class RawLedger {
  private held: (RawPiece & { stream: Stream })[] = [];
  /** The bytes of each stream that are in the log, counted from the start of the step's output (an earlier attempt's included). */
  readonly committed: Record<Stream, number>;

  constructor(start: Record<Stream, number>) {
    this.committed = { stdout: start.stdout, stderr: start.stderr };
  }

  /** Text of a stream that goes to the redaction filter now. */
  add(stream: Stream, piece: RawPiece): void {
    if (piece.text !== "" || piece.raw > 0) this.held.push({ stream, ...piece });
  }

  /**
   * The filter holds its newest `chars` characters: everything before them is in the log now. Call it after the filter took
   * the text. A piece the boundary cuts is split; its head is counted, its tail stays pending.
   */
  sync(chars: number): void {
    let left = chars;
    let keep = this.held.length; // pieces from here on are held whole
    while (keep > 0 && this.held[keep - 1]!.text.length <= left) {
      left -= this.held[keep - 1]!.text.length;
      keep--;
    }
    let release = keep; // pieces before this index are in the log
    if (keep > 0 && left > 0) {
      const p = this.held[keep - 1]!;
      const headLen = p.text.length - left;
      const headRaw = Math.min(p.raw, headBytes(p, headLen));
      this.committed[p.stream] += headRaw;
      this.held[keep - 1] = { stream: p.stream, text: p.text.slice(headLen), raw: p.raw - headRaw, ...(p.weights ? { weights: p.weights.subarray(headLen) } : {}) };
      release = keep - 1;
    }
    for (const p of this.held.slice(0, release)) this.committed[p.stream] += p.raw;
    this.held.splice(0, release);
  }
}

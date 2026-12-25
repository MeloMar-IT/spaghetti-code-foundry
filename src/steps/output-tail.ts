/** Bounded handling of process output: what the server holds of it does not grow with how much a process prints. */
import type { Writable } from "node:stream";

/** Characters of an agent's stderr that are kept: the end, for the error message. */
export const AGENT_STDERR_KEEP = 65_536;
/** The longest stdout line handed to `onLine` (characters). A longer one is skipped; the step log still has it. */
export const MAX_LINE = 32 * 1024 * 1024;

// eslint-disable-next-line no-control-regex
const ESCAPE_AT = /\x1b\[[0-9;?]*[ -\/]*[@-~]/y;
/** A colour code is looked for this far in front of a cut. */
const ESCAPE_REACH = 64;

/** Where to cut so that no colour code is left in half: at `at`, or after the code that goes over it. */
function afterEscape(s: string, at: number): number {
  const from = Math.max(0, at - ESCAPE_REACH);
  const esc = s.slice(from, at).lastIndexOf("\x1b");
  if (esc < 0) return at;
  ESCAPE_AT.lastIndex = from + esc;
  return ESCAPE_AT.test(s) ? Math.max(at, ESCAPE_AT.lastIndex) : at;
}

/** The last `max` characters of a text that comes in pieces; holds at most 2 × max while it grows. max = Infinity keeps all. */
export class TailText {
  private pieces: string[] = [];
  private size = 0;
  private dropped = false;

  constructor(private readonly max: number) {}

  add(s: string): void {
    if (!s) return;
    this.pieces.push(s);
    this.size += s.length;
    if (this.size > 2 * this.max) this.compact();
  }

  /** True once anything was dropped. */
  get cut(): boolean {
    return this.dropped || this.size > this.max;
  }

  /** Characters held now (for tests). */
  get held(): number {
    return this.size;
  }

  /** The tail: the last `max` characters (a few less when the cut fell inside a colour code). */
  text(): string {
    if (this.size > this.max) this.compact();
    return this.pieces.join("");
  }

  private compact(): void {
    const all = this.pieces.join("");
    const tail = this.max > 0 ? all.slice(afterEscape(all, all.length - this.max)) : "";
    this.pieces = tail ? [tail] : [];
    this.size = tail.length;
    this.dropped = true;
  }
}

/**
 * Complete lines from pieces; only the new piece is searched for "\n". An unfinished line is held up to `max` characters.
 * Past that: with `overlap` it is handed over in parts, each starting with the last `overlap` characters of the one before
 * (for checks that look for a phrase); without it the whole line is skipped (for lines that only make sense whole).
 */
export class LineSplitter {
  private pieces: string[] = [];
  private size = 0;
  private skipping = false;

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly max = Infinity,
    private readonly overlap?: number,
    /** Called once for each line that is skipped because it is longer than `max` (only without `overlap`). */
    private readonly onSkip?: () => void,
  ) {}

  /** Characters held now (for tests). */
  get held(): number {
    return this.size;
  }

  write(s: string): void {
    let from = 0;
    for (let nl = s.indexOf("\n"); nl >= 0; nl = s.indexOf("\n", from)) {
      this.hold(s.slice(from, nl));
      from = nl + 1;
      this.finish();
    }
    this.hold(s.slice(from));
  }

  /** Hands over the last line without "\n" (if any). */
  end(): void {
    if (this.size) this.finish();
    this.skipping = false;
  }

  private hold(part: string): void {
    if (this.skipping || !part) return;
    this.pieces.push(part);
    this.size += part.length;
    if (this.size <= this.max) return;
    if (this.overlap === undefined) {
      this.pieces = [];
      this.size = 0;
      this.skipping = true;
      try {
        this.onSkip?.();
      } catch {
        // a failing callback does not stop the stream
      }
      return;
    }
    const all = this.pieces.join("");
    const rest = this.overlap > 0 ? all.slice(-this.overlap) : "";
    this.pieces = rest ? [rest] : [];
    this.size = rest.length;
    this.onLine(all);
  }

  private finish(): void {
    if (this.skipping) {
      this.skipping = false;
      return;
    }
    const line = this.pieces.join("");
    this.pieces = [];
    this.size = 0;
    this.onLine(line);
  }
}

/** A colour code without its escape character. */
const CODE = /^\[[0-9;?]*[ -\/]*[@-~]/;

function stripCodes(text: string): string {
  const [first, ...rest] = text.split("\x1b");
  return first + rest.map((part) => (CODE.test(part) ? part.replace(CODE, "") : `\x1b${part}`)).join("");
}
/** A colour code that is still unfinished at the end of a piece: what the next piece may complete. */
const OPEN_CODE = /^(?:\[[0-9;?]*[ -\/]*)?$/;
/** The longest unfinished code held back (characters). A longer one is not held: it is not a colour code in practice. */
const HOLD_ESCAPE = 64;

/** Removes colour codes from text that comes in pieces. A code cut between two pieces is held until the next piece completes it. */
export class AnsiStripper {
  private held = "";

  write(s: string): string {
    const all = this.held + s;
    const from = all.lastIndexOf("\x1b");
    const open = from >= 0 && all.length - from <= HOLD_ESCAPE && OPEN_CODE.test(all.slice(from + 1));
    const at = open ? from : all.length;
    this.held = all.slice(at);
    return stripCodes(all.slice(0, at));
  }

  /** The text held back at the end, with the codes removed (a lone escape character stays as it is). */
  end(): string {
    const rest = this.held;
    this.held = "";
    return stripCodes(rest);
  }
}

/** Where the redacted pieces of one stream go: its tail, the caller's check, and the lines. */
export function outputSink<S extends string>(stream: S, kept: TailText, onText?: (stream: S, text: string) => void, lines?: LineSplitter): (s: string) => void {
  return (s) => {
    kept.add(s);
    try {
      onText?.(stream, s);
    } catch {
      // a check that fails must not break the step
    }
    lines?.write(s);
  };
}

/** The output part of a process result; `cut` names the streams of which something was dropped. */
export function collected(out: TailText, err: TailText): { stdout: string; stderr: string; cut?: { stdout?: true; stderr?: true } } {
  const cut = { ...(out.cut ? { stdout: true as const } : {}), ...(err.cut ? { stderr: true as const } : {}) };
  return { stdout: out.text(), stderr: err.text(), ...(out.cut || err.cut ? { cut } : {}) };
}

/** The part of a line that checks see at once, and what two parts of a very long line share. */
export const SCAN_LINE_MAX = 65_536;
export const SCAN_OVERLAP = 4_096;

/** A splitter for checks that look for a phrase in output: bounded, also for output without a newline. */
export const scanSplitter = (onLine: (line: string) => void): LineSplitter => new LineSplitter(onLine, SCAN_LINE_MAX, SCAN_OVERLAP);

interface Pausable {
  pause(): unknown;
  resume(): unknown;
}

/**
 * Writes to the log; while the log is full, the sources are paused, so output never piles up in memory in front of a slow
 * disk. `release` ends this for good (a kill, a log error): the sources must be read to their end.
 */
export function pacedWriter(log: Writable, sources: Pausable[]): { write: (s: string) => void; release: () => void } {
  let paused = false;
  let released = false;
  const resume = () => {
    if (!paused) return;
    paused = false;
    for (const s of sources) s.resume();
  };
  return {
    write(s) {
      if (log.write(s) || paused || released) return;
      paused = true;
      for (const source of sources) source.pause();
      log.once("drain", resume);
    },
    release() {
      released = true;
      resume();
    },
  };
}

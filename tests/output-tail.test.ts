import { Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { keyRefused, keyRefusedScan, tokenRefused, tokenRefusedScan, type LineScan } from "../src/engine/guards.js";
import { AnsiStripper, LineSplitter, pacedWriter, SCAN_LINE_MAX, scanSplitter, TailText } from "../src/steps/output-tail.js";

const tailOf = (max: number, ...pieces: string[]) => {
  const t = new TailText(max);
  for (const p of pieces) t.add(p);
  return t;
};

describe("TailText", () => {
  it("keeps everything up to max, and everything with Infinity", () => {
    const small = tailOf(10, "abc\n", "def");
    expect([small.text(), small.cut]).toEqual(["abc\ndef", false]);
    const all = tailOf(Infinity, "x".repeat(100_000), "y");
    expect([all.text().length, all.cut]).toEqual([100_001, false]);
  });

  it("keeps exactly the last max characters, also part of a line", () => {
    const t = tailOf(10, "0123456789", "abc\nOK\n");
    expect([t.text(), t.cut]).toEqual(["789abc\nOK\n", true]);
  });

  it("keeps nothing with max 0, and says so", () => {
    expect(tailOf(0).cut).toBe(false);
    const t = tailOf(0, "abc");
    expect([t.text(), t.cut, t.held]).toEqual(["", true, 0]);
  });

  it("never holds more than 2 × max while 10 MB come in", () => {
    const t = new TailText(1000);
    let most = 0;
    for (let i = 0; i < 10_240; i++) {
      t.add("z".repeat(1024));
      most = Math.max(most, t.held);
    }
    expect(most).toBeLessThanOrEqual(2000);
    expect(t.text()).toHaveLength(1000);
  });

  it("does not start with half a colour code", () => {
    expect(tailOf(6, "aaaaaaaa\x1b[31mred").text()).toBe("red"); // the cut falls inside the code
    expect(tailOf(8, "aaaaaaaa\x1b[31mred").text()).toBe("\x1b[31mred");
    expect(tailOf(2, "aaaaaaaa\x1b[31mred").text()).toBe("ed");
  });
});

describe("AnsiStripper", () => {
  it("removes a colour code that is cut between pieces", () => {
    const s = new AnsiStripper();
    expect(s.write("a\x1b[3")).toBe("a");
    expect(s.write("1mred\x1b")).toBe("red");
    expect(s.write("[0m!")).toBe("!");
    expect(s.end()).toBe("");
  });

  it("gives back a lone escape character at the end, as the whole text does", () => {
    const s = new AnsiStripper();
    expect(s.write("x\x1b")).toBe("x");
    expect(s.end()).toBe("\x1b");
  });

  it("keeps an escape character that does not start a colour code", () => {
    const s = new AnsiStripper();
    expect(s.write("a\x1b\x1b[1mb\x1bzc") + s.end()).toBe("a\x1bb\x1bzc");
  });

  it("gives the same text however the pieces are cut", () => {
    const text = "x\x1b[1;31mred\x1b[0m done\x1b";
    for (let at = 0; at <= text.length; at++) {
      const s = new AnsiStripper();
      expect(s.write(text.slice(0, at)) + s.write(text.slice(at)) + s.end(), `cut at ${at}`).toBe("xred done\x1b");
    }
  });
});

describe("LineSplitter", () => {
  const split = (max?: number, overlap?: number) => {
    const lines: string[] = [];
    return { lines, s: new LineSplitter((l) => lines.push(l), max, overlap) };
  };

  it("hands over whole lines, in order, also over many pieces", () => {
    const { lines, s } = split();
    for (let i = 0; i < 1000; i++) s.write("ab");
    expect(lines).toEqual([]);
    s.write("\none\ntwo\nrest");
    expect(lines).toEqual(["ab".repeat(1000), "one", "two"]);
    s.end();
    s.end();
    expect(lines.slice(3)).toEqual(["rest"]);
  });

  it("skips a line that is too long, and only that line", () => {
    const { lines, s } = split(10);
    s.write("short\n" + "x".repeat(8));
    s.write("x".repeat(8));
    expect(s.held).toBe(0);
    s.write("tail of the long line\nafter\n" + "y".repeat(11) + "\nlast");
    s.end();
    expect(lines).toEqual(["short", "after", "last"]);
  });

  it("holds a bounded part of output without a newline", () => {
    let most = 0;
    let parts = 0;
    const s = scanSplitter(() => parts++);
    for (let i = 0; i < 10_240; i++) {
      s.write("x".repeat(1024));
      most = Math.max(most, s.held);
    }
    expect(most).toBeLessThanOrEqual(SCAN_LINE_MAX);
    expect(parts).toBeGreaterThan(100);
  });
});

describe("the line checks", () => {
  const scan = (make: () => LineScan, text: string) => {
    const c = make();
    const s = new LineSplitter((l) => c.line(l));
    s.write(text);
    s.end();
    return c.found();
  };

  it.each([
    "HTTP 401",
    "HTTP 401\nmore\nAPI rate limit exceeded\n",
    "abuse detection\nBad credentials\n",
    "all fine\n",
    "git@github.com: Permission denied (publickey).\n",
    "remote: Repository not found.\nfatal\n",
  ])("answer like the check of the whole text: %j", (text) => {
    expect(scan(tokenRefusedScan, text)).toBe(tokenRefused(text));
    expect(scan(keyRefusedScan, text)).toBe(keyRefused(text));
  });

  it("find a phrase in output without a newline, wherever the pieces and parts end", () => {
    for (const before of [0, SCAN_LINE_MAX - 5, SCAN_LINE_MAX, 3 * SCAN_LINE_MAX - 7]) {
      const c = tokenRefusedScan();
      const s = scanSplitter((l) => c.line(l));
      const text = "x".repeat(before) + "Bad credentials" + "y".repeat(200_000);
      for (let i = 0; i < text.length; i += 1021) s.write(text.slice(i, i + 1021));
      s.end();
      expect(c.found(), `after ${before} characters`).toBe(true);
    }
  });
});

describe("pacedWriter", () => {
  const setup = () => {
    const held: (() => void)[] = [];
    const log = new Writable({ highWaterMark: 4, write: (_c, _e, cb) => void held.push(() => cb()) });
    const source = { pause: vi.fn(), resume: vi.fn() };
    return { held, log, source, pace: pacedWriter(log, [source]) };
  };

  it("pauses the sources while the log is full and resumes them at drain", async () => {
    const t = setup();
    t.pace.write("12345678");
    t.pace.write("more");
    expect(t.source.pause).toHaveBeenCalledTimes(1);
    expect(t.source.resume).not.toHaveBeenCalled();
    const drained = new Promise((done) => t.log.once("drain", done));
    const release = setInterval(() => t.held.shift()?.(), 1);
    await drained;
    clearInterval(release);
    expect(t.source.resume).toHaveBeenCalledTimes(1);
  });

  it("resumes at release and never pauses again", () => {
    const t = setup();
    t.pace.write("12345678");
    t.pace.release();
    expect(t.source.resume).toHaveBeenCalledTimes(1);
    t.pace.write("12345678");
    expect(t.source.pause).toHaveBeenCalledTimes(1);
  });
});

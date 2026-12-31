import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { CONFIG_NOT_DURABLE, ConfigSchema, parseConfigText, storedConfigTree } from "../src/config.js";
import { SIZE_DOWNGRADE_USAGE, sizeDowngradeCommand, sizeDowngradeText } from "../src/story-size-downgrade.js";
import { OldConfigReader, PRE_1821_TOP_KEYS, olderVersionReads } from "./fixtures/config-schema-before-1821.js";

const FILE = [
  "# my settings",
  "concurrency: 3",
  "size:",
  "  small_files: 5",
  "  normal_lines: 500",
  "watchdog:",
  "  pump_minutes: 40",
  "",
].join("\n");

const lastLine = (t: string) => t.trimEnd().split("\n").at(-1);
const uncomment = (t: string) => t.replace("\n# size: ", "\nsize: ");
const effective = (t: string) => JSON.parse(JSON.stringify(parseConfigText(t, "config.yaml"))) as unknown;

describe("sizeDowngradeText", () => {
  it("takes size out, keeps the other settings and comments, and keeps the values as the last line", () => {
    const r = sizeDowngradeText(FILE);
    expect(r.removed).toEqual({ small_files: 5, normal_lines: 500 });
    expect(Object.hasOwn(storedConfigTree(r.text), "size")).toBe(false);
    expect(r.text).toContain("# my settings");
    expect(storedConfigTree(r.text)).toEqual({ concurrency: 3, watchdog: { pump_minutes: 40 } });
    expect(lastLine(r.text)).toBe('# size: {"small_files":5,"normal_lines":500}');
  });

  it("the frozen pre-#1821 key list is today's settings keys without size (fails when a key is added later)", () => {
    const today = Object.keys(ConfigSchema.shape).filter((k) => k !== "size").sort();
    expect(Object.keys(PRE_1821_TOP_KEYS).sort()).toEqual(today);
    expect(Object.keys(ConfigSchema.shape)).toContain("size");
  });

  it("the older strict reader refuses the file before the downgrade and accepts it after, for representative files", () => {
    const samples = [
      FILE,
      "size: {small_files: 2}\n",
      "concurrency: 2\nsize: {}\n",
      "# only comments\nconcurrency: 3\nsize:\n  normal_files: 9\n",
    ];
    for (const text of samples) {
      expect(olderVersionReads(parse(text) ?? {}), text).toBe(false);
      const out = sizeDowngradeText(text).text;
      expect(OldConfigReader.safeParse(parse(out) ?? {}).success, out).toBe(true);
    }
  });

  it("the older reader still refuses a file that is downgraded wrongly: a size key left in", () => {
    expect(olderVersionReads({ concurrency: 3, size: { small_files: 5 } })).toBe(false);
    expect(olderVersionReads({ concurrency: 3 })).toBe(true);
  });

  it("gives the defaults for size on this version, and the same effective settings otherwise", () => {
    const out = sizeDowngradeText(FILE).text;
    const now = effective(out) as Record<string, unknown>;
    expect(now.size).toEqual({ small_files: 3, small_lines: 150, normal_files: 8, normal_lines: 400 });
    expect({ ...now, size: undefined }).toEqual({ ...(effective(FILE) as Record<string, unknown>), size: undefined });
  });

  it("round trip: removing the '# ' of the last line gives back the original settings", () => {
    expect(effective(uncomment(sizeDowngradeText(FILE).text))).toEqual(effective(FILE));
  });

  it("handles a file whose only key is size, and an empty size", () => {
    const only = sizeDowngradeText("size: {small_files: 2}\n");
    expect(storedConfigTree(only.text)).toEqual({});
    expect(lastLine(only.text)).toBe('# size: {"small_files":2}');
    expect(effective(uncomment(only.text))).toEqual(effective("size: {small_files: 2}\n"));
    const empty = sizeDowngradeText("concurrency: 2\nsize: {}\n");
    expect(lastLine(empty.text)).toBe("# size: {}");
    expect(empty.removed).toEqual({});
  });

  it("returns the text unchanged when there is no size key", () => {
    for (const text of ["", "concurrency: 3 # x\n", "# only a comment\n"]) {
      expect(sizeDowngradeText(text)).toEqual({ text });
    }
  });

  it("refuses an invalid file", () => {
    expect(() => sizeDowngradeText("size: {small_files: 0}\n")).toThrow(/invalid config/);
    expect(() => sizeDowngradeText("concurrency: nope\n")).toThrow(/invalid config/);
  });

  it("does not quote a malformed file in its error", () => {
    const secret = "fake-test-value";
    let message = "";
    try {
      sizeDowngradeText(`key: [${secret}\nsize: {small_files: 5}\n`);
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(secret);
  });

  it("keeps a comment written above the size key", () => {
    const out = sizeDowngradeText("concurrency: 3\n# about sizes\nsize: {small_files: 5}\n").text;
    expect(out).toContain("# about sizes");
    expect(storedConfigTree(out)).toEqual({ concurrency: 3 });
  });

  it("refuses layouts where the note could not be put back (flow style root, document end, inline comment on size)", () => {
    expect(() => sizeDowngradeText("{concurrency: 3, size: {small_files: 5}}\n")).toThrow(/by hand/);
    expect(() => sizeDowngradeText("concurrency: 3\nsize: {small_files: 5}\n...\n")).toThrow(/by hand/);
    expect(() => sizeDowngradeText("concurrency: 3\nsize:\n  small_files: 5 # note\n")).toThrow(/by hand/);
  });
});

describe("sizeDowngradeCommand", () => {
  const make = (reads: string[], write: (t: string) => boolean = () => true) => {
    const written: string[] = [];
    const lines: string[] = [];
    let n = 0;
    const deps = { read: () => reads[Math.min(n++, reads.length - 1)]!, write: (t: string) => (written.push(t), write(t)) };
    return { deps, written, lines, out: (l: string) => void lines.push(l) };
  };

  it("takes extra words as a usage error", () => {
    const m = make([FILE]);
    expect(() => sizeDowngradeCommand(["extra"], m.deps, m.out)).toThrow(SIZE_DOWNGRADE_USAGE);
    expect(m.written).toEqual([]);
  });

  it("writes nothing and exits 0 when there is no size", () => {
    const m = make(["concurrency: 3\n"]);
    expect(sizeDowngradeCommand([], m.deps, m.out)).toBe(0);
    expect(m.written).toEqual([]);
    expect(m.lines.join("\n")).toContain("nothing was changed");
  });

  it("writes the new text and prints what was taken out", () => {
    const m = make([FILE]);
    expect(sizeDowngradeCommand([], m.deps, m.out)).toBe(0);
    expect(m.written).toEqual([sizeDowngradeText(FILE).text]);
    expect(m.lines[0]).toContain('{"small_files":5,"normal_lines":500}');
  });

  it("stops without a write when the file changed while it ran", () => {
    const m = make([FILE, FILE + "concurrency: 4\n"]);
    expect(() => sizeDowngradeCommand([], m.deps, m.out)).toThrow(/changed while the command ran/);
    expect(m.written).toEqual([]);
  });

  it("exits 1 and says so when the new file is not confirmed on disk", () => {
    const m = make([FILE], () => false);
    expect(sizeDowngradeCommand([], m.deps, m.out)).toBe(1);
    expect(m.lines.join("\n")).toContain(CONFIG_NOT_DURABLE);
  });

  it("lets a failed write go up", () => {
    const m = make([FILE], () => {
      throw new Error("disk full");
    });
    expect(() => sizeDowngradeCommand([], m.deps, m.out)).toThrow("disk full");
  });

  it("stops on an invalid file without a write", () => {
    const m = make(["size: {small_files: 0}\n"]);
    expect(() => sizeDowngradeCommand([], m.deps, m.out)).toThrow(/invalid config/);
    expect(m.written).toEqual([]);
  });
});

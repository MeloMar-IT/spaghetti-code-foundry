// Cutting history by time (#1096): pure functions, no files.
import { describe, expect, it } from "vitest";
import { CATALOGUE } from "../src/data/catalogue.js";
import { cutDocument, cutKindOf, cutLines, cutTimeOf, dayNameInRange, inRange, MAX_LINE_BYTES, runFolderOf, type CutCount } from "../src/data/cut.js";

const CUT = Date.parse("2026-05-02T12:00:00Z");
const at = (ms: number) => new Date(CUT + ms).toISOString();
const line = (r: unknown) => `${JSON.stringify(r)}\n`;

async function cut(text: string, size = Infinity, when: number | null = CUT) {
  const bytes = Buffer.from(text);
  async function* chunks() {
    for (let n = 0; n < bytes.length; n += size) yield bytes.subarray(n, n + Math.min(size, bytes.length));
  }
  const count: CutCount = { kept: 0, dropped: 0, runIds: new Set() };
  const parts: Buffer[] = [];
  for await (const b of cutLines(chunks(), "time", when, count)) parts.push(b);
  return { text: Buffer.concat(parts).toString(), kept: count.kept, dropped: count.dropped, runIds: [...count.runIds!] };
}

describe("cutLines", () => {
  const old = line({ time: at(-1), runId: "gone" });
  const rest = [line({ time: at(0), runId: "a" }), line({ time: at(1), runId: 7 }), line({ other: 1 }), "not json\n", "null\n", "\n", '{"time":"nonsense"}'];

  it("keeps records at or after the cut and records without a time, for any chunking", async () => {
    const want = { text: rest.join(""), kept: 6, dropped: 1, runIds: ["a"] };
    expect(await cut(old + rest.join(""))).toEqual(want);
    expect(await cut(old + rest.join(""), 1)).toEqual(want);
  });

  it("keeps every byte without a cut", async () => {
    expect((await cut(old + rest.join(""), 3, null)).text).toBe(old + rest.join(""));
  });

  it("fails on a line too long to parse when there is a cut, and passes it through without one", async () => {
    const long = line({ time: at(-1), pad: "x".repeat(MAX_LINE_BYTES) });
    await expect(cut(long, 65536)).rejects.toThrow(/too long/);
    const r = await cut(long + old, 65536, null);
    expect(r.text.length).toBe(long.length + old.length);
    expect(r).toMatchObject({ kept: 2, dropped: 0 });
  });
});

describe("cutDocument", () => {
  const run = (doc: unknown) => {
    const bytes = Buffer.from(JSON.stringify(doc));
    const count: CutCount = { kept: 0, dropped: 0, runIds: new Set() };
    return { bytes, count, out: cutDocument(bytes, "lastSeen", CUT, count) };
  };

  it("keeps the findings in range and the other keys", () => {
    const r = run({ version: 1, findings: [{ lastSeen: at(-1), runId: "gone" }, { lastSeen: at(1), runId: "a" }, { id: 3 }] });
    expect(JSON.parse(r.out!.toString())).toEqual({ version: 1, findings: [{ lastSeen: at(1), runId: "a" }, { id: 3 }] });
    expect(r.count).toMatchObject({ kept: 2, dropped: 1 });
    expect([...r.count.runIds!]).toEqual(["a"]);
  });

  it("keeps the same bytes when nothing is dropped, and gives nothing for a document it cannot cut", () => {
    const r = run({ findings: [{ lastSeen: at(0) }] });
    expect(r.out).toBe(r.bytes);
    expect(run({ version: 1 }).out).toBeUndefined();
    expect(cutDocument(Buffer.from("{"), "lastSeen", CUT, { kept: 0, dropped: 0 })).toBeUndefined();
  });
});

describe("ranges", () => {
  it("compares days with the UTC day of the cut", () => {
    expect(inRange("2026-05-02", CUT)).toBe(true);
    expect(inRange("2026-05-01", CUT)).toBe(false);
    expect([inRange("nonsense", CUT), inRange(5, CUT), inRange("2000-01-01", null)]).toEqual([true, true, true]);
    expect([dayNameInRange("digest/2026-05-02.md", CUT), dayNameInRange("digest/2026-05-01.md", CUT), dayNameInRange("digest/a-b-c.md", CUT)]).toEqual([true, false, true]);
    expect([cutTimeOf("all", CUT), cutTimeOf("none", CUT), cutTimeOf("7d", CUT)]).toEqual([null, null, CUT - 7 * 86_400_000]);
  });

  it("finds the run folder of a path", () => {
    expect(["runs/a/logs/x", "workspaces/w/runs/a/tests-1.log", "runs-archive/a", "runs", "usage/x"].map(runFolderOf)).toEqual(["runs/a", "workspaces/w/runs/a", "runs-archive/a", undefined, undefined]);
  });

  it("gives every history item of the catalogue a kind", () => {
    const history = CATALOGUE.filter((i) => i.history);
    expect(history.every((i) => cutKindOf(i))).toBe(true);
    expect(history.filter((i) => cutKindOf(i) === "lines").map((i) => i.path)).toEqual(["audit.jsonl", "usage/usage-*.jsonl", "telemetry/events-*.jsonl", "monitor-log*.jsonl", "monitor-repairs*.jsonl", "step-stats*.jsonl"]);
  });
});

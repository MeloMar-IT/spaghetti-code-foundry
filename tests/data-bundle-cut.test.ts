// The export bundle with history cut by time (#1096). Temporary folders only.
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeBundle, type BundleOptions } from "../src/data/bundle.js";
import { MAX_LINE_BYTES } from "../src/data/cut.js";
import type { Selection } from "../src/data/selection.js";
import { readTar } from "../src/data/tar.js";

const NOW = Date.parse("2026-06-01T00:00:00Z");
const ago = (days: number, ms = 0) => new Date(NOW - days * 86_400_000 + ms).toISOString();
const line = (r: unknown) => `${JSON.stringify(r)}\n`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

let root: string;
let home: string;
let out: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "data-bundle-cut-"));
  home = join(root, "home");
  out = join(root, "bundle.tar");
  mkdirSync(home);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(rel: string, text: string) {
  mkdirSync(join(home, rel, ".."), { recursive: true });
  writeFileSync(join(home, rel), text);
}
const run = (folder: string, days: number) => put(`${folder}/run.json`, JSON.stringify({ startedAt: ago(days) }));
const SEL: Selection = { version: 1, history: { runs: "90d", audit: "30d", usage: "30d", telemetry: "none", digests: "30d", findings: "30d" }, state: true, rebuildable: false };
const bundle = (over: Partial<BundleOptions> = {}) =>
  writeBundle({ home, out, selection: SEL, stateIncluded: true, now: NOW, foundry: { version: "1", commit: null }, host: "box", ...over });

async function contents() {
  const found: Record<string, string> = {};
  for await (const m of readTar(createReadStream(out), { keep: () => true })) {
    if (m.path.startsWith("data/")) found[m.path.slice(5)] = m.content?.toString() ?? "";
  }
  return found;
}

describe("writeBundle cuts history", () => {
  it("writes the lines, findings and digests in range, with their hash and counts", async () => {
    const kept = line({ time: ago(30) }) + line({ time: ago(30, 1) }) + line({ a: 1 }) + "not json\n";
    put("audit.jsonl", line({ time: ago(30, -1) }) + kept);
    put("usage/usage-old.jsonl", line({ time: ago(31) }));
    put("telemetry/events-a.jsonl", line({ time: ago(1) }));
    put("monitor-findings.json", JSON.stringify({ version: 1, findings: [{ id: "old", lastSeen: ago(40) }, { id: "new", lastSeen: ago(2) }] }));
    put("digest/2026-05-02.md", "in");
    put("digest/2026-05-01.md", "out");
    const r = await bundle();
    const files = await contents();
    expect(Object.keys(files)).toEqual(["audit.jsonl", "digest/2026-05-02.md", "monitor-findings.json"]);
    expect(files["audit.jsonl"]).toBe(kept);
    expect(r.manifest.files.find((f) => f.path === "audit.jsonl")).toEqual({ path: "audit.jsonl", size: kept.length, sha256: sha(kept) });
    expect(JSON.parse(files["monitor-findings.json"]!).findings.map((f: { id: string }) => f.id)).toEqual(["new"]);
    expect(r.check.ok).toBe(true);
    expect(r.manifest.history).toMatchObject({
      audit: { keep: "30d", cut: ago(30), records: { kept: 4, dropped: 1 }, files: { kept: 1, dropped: 0 } },
      usage: { records: { kept: 0, dropped: 1 }, files: { kept: 0, dropped: 1 } },
      telemetry: { keep: "none", cut: null, records: null, files: { kept: 0, dropped: 1 } },
      digests: { records: { kept: 1, dropped: 1 }, files: { kept: 1, dropped: 1 } },
      findings: { records: { kept: 1, dropped: 1 }, files: { kept: 1, dropped: 0 } },
    });

    await bundle({ selection: { ...SEL, history: { ...SEL.history, audit: "all" } } });
    expect((await contents())["audit.jsonl"]).toBe(line({ time: ago(30, -1) }) + kept);
  });

  it("takes a run whole or not at all, by startedAt", async () => {
    run("runs/new", 1);
    put("runs/new/evidence.jsonl", line({ time: ago(900) }));
    put("runs/new/logs/s.log", "log");
    put("runs/new/tests-1.log", "tests");
    put("runs/new/workspace/f", "w");
    for (const f of ["runs/new/logs/s.log", "runs/new/tests-1.log"]) utimesSync(join(home, f), new Date(ago(200)), new Date(ago(200)));
    run("runs/old", 91);
    put("runs/old/logs/fresh.log", "log");
    run("workspaces/w/runs/n", 90);
    put("runs/nostart/run.json", "{}");
    const r = await bundle();
    const files = await contents();
    expect(Object.keys(files)).toEqual(["runs/new/evidence.jsonl", "runs/new/logs/s.log", "runs/new/run.json", "runs/new/tests-1.log", "runs/nostart/run.json", "workspaces/w/runs/n/run.json"]);
    expect(files["runs/new/evidence.jsonl"]).toBe(line({ time: ago(900) }));
    expect(r.manifest.history!.runs).toEqual({ keep: "90d", cut: ago(90), records: { kept: 3, dropped: 1 }, files: { kept: 6, dropped: 2 } });
    expect(r.manifest.leftOut).toEqual([]);
    await bundle({ selection: { ...SEL, rebuildable: true } });
    expect(await contents()).toHaveProperty(["runs/new/workspace/f"]);
    expect(Object.keys(await contents())).not.toContain("runs/old/workspace/f");
  });

  it("does not take the workspace or caches of a run that is left out, even with rebuildable", async () => {
    run("runs/new", 1);
    put("runs/new/workspace/f", "w");
    run("runs/old", 200);
    put("runs/old/workspace/f", "w");
    put("runs/old/tmp/t", "t");
    put("runs/old/reference/r", "r");
    put("workspaces/w/runs/n/workspace/g", "g");
    run("workspaces/w/runs/n", 200);
    await bundle({ selection: { ...SEL, rebuildable: true } });
    const paths = Object.keys(await contents());
    expect(paths).toContain("runs/new/workspace/f");
    expect(paths.filter((p) => p.startsWith("runs/old/") || p.startsWith("workspaces/w/runs/n/"))).toEqual([]);
  });

  it("takes no run files with rebuildable when runs are not taken", async () => {
    run("runs/new", 1);
    put("runs/new/workspace/f", "w");
    await bundle({ selection: { ...SEL, rebuildable: true, history: { ...SEL.history, runs: "none" } } });
    expect(Object.keys(await contents()).filter((p) => p.startsWith("runs/"))).toEqual([]);
  });

  it("lists out-of-range runs that the queue or a kept record names", async () => {
    for (const name of ["queued", "used", "repaired", "dropped-ref", "lone"]) run(`runs-archive/${name}`, 200);
    run("runs-archive/recent", 1);
    const resume = (runId: string) => ({ runId, job: { kind: "resume", runId } });
    put("queue.json", JSON.stringify([resume("queued"), resume("recent")]));
    put("usage/usage-a.jsonl", line({ time: ago(1), runId: "used" }) + line({ time: ago(60), runId: "dropped-ref" }));
    put("monitor-repairs.jsonl", line({ at: ago(1), runId: "repaired" }));
    const listed = (path: string) => ({ id: "archived-runs-archive/*", path, reason: "out-of-range" });
    expect((await bundle()).manifest.leftOut).toEqual(["queued", "repaired", "used"].map((n) => listed(`runs-archive/${n}`)));
    expect(Object.keys(await contents()).filter((p) => p.startsWith("runs-archive/"))).toEqual(["runs-archive/recent/run.json"]);
    expect((await bundle({ stateIncluded: false })).manifest.leftOut.map((l) => l.path)).toEqual(["runs-archive/repaired", "runs-archive/used"]);
  });

  it.each([
    ["a run that becomes old", 1, 200],
    ["a run that becomes recent", 200, 1],
  ])("fails for %s after the decision", async (_name, before, after) => {
    run("runs/r", before);
    await expect(bundle({ hook: (stage) => {
      if (stage === "collected") run("runs/r", after);
    } })).rejects.toThrow(/runs\/r\/run\.json changed/);
  });

  it.each([
    ["a cut file", 1, "hashed"],
    ["a file left out as empty", 60, "written"],
  ] as const)("fails when %s changes", async (_name, days, stage) => {
    put("audit.jsonl", line({ time: ago(days) }));
    await expect(bundle({ hook: (s) => {
      if (s === stage) appendFileSync(join(home, "audit.jsonl"), line({ time: ago(0) }));
    } })).rejects.toThrow(/audit\.jsonl changed while it was exported/);
  });

  it("fails, and does not keep old records, for a line that is too long to cut", async () => {
    put("audit.jsonl", line({ time: ago(60), pad: "x".repeat(MAX_LINE_BYTES) }));
    await expect(bundle()).rejects.toThrow(/audit\.jsonl: a line is too long/);
  });
});

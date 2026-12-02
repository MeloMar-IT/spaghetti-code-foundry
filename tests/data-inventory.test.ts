// `scf data inventory` and GET /api/admin/data/inventory (#1039).
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CATALOGUE } from "../src/data/catalogue.js";
import { dataCommand, dataInventory, sharedInventory, type Inventory, type InventoryOps } from "../src/data/inventory.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs } from "./helpers/session.js";

const REAL: InventoryOps = { readdir: (p) => readdir(p, { withFileTypes: true }), lstat, open };
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "data-inventory-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(rel: string, text = "x", when?: string, base = root): void {
  mkdirSync(join(base, rel, ".."), { recursive: true });
  writeFileSync(join(base, rel), text);
  if (when) utimesSync(join(base, rel), new Date(when), new Date(when));
}
const touch = (rel: string, when: string) => utimesSync(join(root, rel), new Date(when), new Date(when));
const row = (i: Inventory, id: string) => i.items.find((r) => r.id === id)!;
/** Every path of a folder with its size and time: equal before and after means nothing was written. */
function snapshot(dir: string, rel = ""): string[] {
  return readdirSync(join(dir, rel)).sort().flatMap((name) => {
    const path = rel ? `${rel}/${name}` : name;
    const s = lstatSync(join(dir, path));
    return [`${path} ${s.size} ${s.mtimeMs}`, ...(s.isDirectory() ? snapshot(dir, path) : [])];
  });
}
const failure = (code: string, path: string) => Object.assign(new Error(`${code}: secret words, ${path}`), { code });

describe("the numbers", () => {
  it("counts items, sizes and dates, and lists items with nothing", async () => {
    put("runs/r1/run.json", "12345");
    put("runs/r1/workspace/deep/file.bin", "1234567");
    put("runs/r2/run.json", "123");
    touch("runs/r1", "2026-01-02T00:00:00Z");
    touch("runs/r2", "2026-03-04T00:00:00Z");
    const audit = `${JSON.stringify({ time: "2025-05-06T07:08:09.000Z" })}\n{}\n`;
    put("audit.jsonl", audit, "2026-02-01T00:00:00Z");
    put("usage/usage-2026-01.jsonl", "not json\n", "2026-01-31T00:00:00Z");
    const before = snapshot(root);
    const i = await dataInventory(root);
    expect(row(i, "runs/*")).toMatchObject({ count: 2, bytes: 8, oldest: "2026-01-02T00:00:00.000Z", newest: "2026-03-04T00:00:00.000Z" });
    expect(row(i, "runs/*/workspace")).toMatchObject({ count: 1, bytes: 7 });
    expect(row(i, "audit.jsonl")).toMatchObject({ count: 1, bytes: audit.length, oldest: "2025-05-06T07:08:09.000Z", newest: "2026-02-01T00:00:00.000Z" });
    expect(row(i, "usage/usage-*.jsonl").oldest).toBe("2026-01-31T00:00:00.000Z");
    expect(row(i, "credentials.json")).toMatchObject({ count: 0, bytes: 0, sensitivity: "secret" });
    expect(row(i, "credentials.json").oldest).toBeUndefined();
    expect(i.items).toHaveLength(CATALOGUE.length);
    expect(i).toMatchObject({ totalBytes: 15 + audit.length + 9, complete: true, errors: [], unknown: [] });
    expect(snapshot(root)).toEqual(before);
  });

  it("gives every topmost unknown path, with its size, without a limit, and follows no link", async () => {
    for (let n = 0; n < 600; n++) put(`stray-${n}.txt`, "ab");
    put("odd/a/b.txt", "abc");
    put("odd/c.txt", "abc");
    const outside = mkdtempSync(join(tmpdir(), "data-outside-"));
    put("big.bin", "x".repeat(100), undefined, outside);
    symlinkSync(outside, join(root, "flows"));
    const i = await dataInventory(root);
    expect(i.unknown).toHaveLength(602);
    expect(i.unknown.find((u) => u.path === "odd")).toEqual({ path: "odd", type: "dir", bytes: 6 });
    expect(i.unknown.find((u) => u.path === "flows")).toMatchObject({ type: "link" });
    expect(i.unknown.find((u) => u.path === "flows")!.bytes).toBe(lstatSync(join(root, "flows")).size);
    rmSync(outside, { recursive: true, force: true });
    rmSync(join(root, "flows"));
  });

  it("is empty and complete for a missing folder", async () => {
    expect(await dataInventory(join(root, "missing"))).toMatchObject({ totalBytes: 0, complete: true, unknown: [] });
  });
});

describe("the time of each history item", () => {
  it("takes a run's dates from its startedAt, not from the folder's mtime", async () => {
    put("runs/r1/run.json", JSON.stringify({ runId: "r1", startedAt: "2025-03-04T05:06:07.000Z" }));
    put("runs/r2/run.json", JSON.stringify({ runId: "r2", startedAt: "2025-09-10T11:12:13.000Z" }));
    touch("runs/r1", "2026-11-01T00:00:00Z");
    touch("runs/r2", "2026-11-02T00:00:00Z");
    const i = await dataInventory(root);
    expect(row(i, "runs/*")).toMatchObject({ count: 2, oldest: "2025-03-04T05:06:07.000Z", newest: "2025-09-10T11:12:13.000Z" });
  });

  it("falls back to the folder's mtime for a run without a usable startedAt", async () => {
    put("runs/r1/run.json", "{ not json");
    touch("runs/r1", "2026-01-02T00:00:00Z");
    expect(row(await dataInventory(root), "runs/*")).toMatchObject({ oldest: "2026-01-02T00:00:00.000Z", newest: "2026-01-02T00:00:00.000Z" });
  });

  it("takes a digest's dates from its file name", async () => {
    put("digest/2026-01-02.md", "x", "2026-11-30T00:00:00Z");
    put("digest/2026-01-05.md", "x", "2026-11-30T00:00:00Z");
    expect(row(await dataInventory(root), "digest/*-*-*.md")).toMatchObject({ count: 2, oldest: "2026-01-02T00:00:00.000Z", newest: "2026-01-05T00:00:00.000Z" });
  });

  it("takes the findings' dates from their lastSeen", async () => {
    const findings = [{ lastSeen: "2026-03-01T10:00:00.000Z" }, { lastSeen: "2026-05-09T08:00:00.000Z" }, { nothing: true }];
    put("monitor-findings.json", JSON.stringify({ version: 1, findings }), "2026-11-30T00:00:00Z");
    expect(row(await dataInventory(root), "monitor-findings.json")).toMatchObject({ count: 1, oldest: "2026-03-01T10:00:00.000Z", newest: "2026-05-09T08:00:00.000Z" });
  });

  it("reads the newest time of a .jsonl file from its last line, even far down a long file", async () => {
    const first = { time: "2026-02-01T00:00:00.000Z" };
    const last = { time: "2026-02-20T12:00:00.000Z" };
    const filler = `${JSON.stringify({ time: "2026-02-10T00:00:00.000Z", note: "x".repeat(200) })}\n`;
    put("audit.jsonl", `${JSON.stringify(first)}\n${filler.repeat(600)}${JSON.stringify(last)}\n`, "2026-11-30T00:00:00Z");
    expect(row(await dataInventory(root), "audit.jsonl")).toMatchObject({ oldest: "2026-02-01T00:00:00.000Z", newest: "2026-02-20T12:00:00.000Z" });
  });

  it("keeps the file time of test records, which carry no time of their own", async () => {
    put("runs/r1/tests.log", "x", "2026-04-05T06:07:08Z");
    expect(row(await dataInventory(root), "runs/*/tests*.log")).toMatchObject({ count: 1, oldest: "2026-04-05T06:07:08.000Z", newest: "2026-04-05T06:07:08.000Z" });
  });
});

describe("the history entries (only when asked for)", () => {
  it("gives one entry per matched history entry, without the bytes of items of their own", async () => {
    const startedAt = "2025-03-04T05:06:07.000Z";
    const record = JSON.stringify({ runId: "r1", startedAt });
    put("runs/r1/run.json", record);
    put("runs/r1/evidence/a", "1234");
    put("runs/r1/workspace/deep/file.bin", "1234567");
    put("runs/r1/logs/step.log", "12", "2026-01-02T00:00:00Z");
    put("usage/usage-2026-10.jsonl", "{}\n");
    put("usage/usage-2026-11.jsonl", "{}\n");
    const i = await dataInventory(root, undefined, { entries: true });
    expect(i.entries!.filter((e) => e.id === "runs/*")).toEqual([{ id: "runs/*", bytes: record.length + 4, oldest: startedAt, newest: startedAt }]);
    expect(i.entries!.filter((e) => e.id === "runs/*/logs").map((e) => e.bytes)).toEqual([2]);
    expect(i.entries!.filter((e) => e.id === "usage/usage-*.jsonl")).toHaveLength(2);
    const plain = await dataInventory(root);
    expect(plain).not.toHaveProperty("entries");
    expect({ ...i, entries: undefined }).toEqual({ ...plain, entries: undefined });
  });
});

describe("parts that cannot be read", () => {
  it("skips an entry that vanishes during the walk", async () => {
    put("queue.json");
    put("feed.json");
    const i = await dataInventory(root, {
      ...REAL,
      lstat: (async (p: string) => {
        if (p.endsWith("queue.json")) rmSync(p);
        return lstat(p);
      }) as InventoryOps["lstat"],
    });
    expect(i.complete).toBe(true);
    expect(row(i, "queue.json").count).toBe(0);
    expect(row(i, "feed.json").count).toBe(1);
  });

  it("lists an unreadable part by path and code, and goes on", async () => {
    put("flows/a.yaml");
    put("queue.json", "123");
    const i = await dataInventory(root, {
      ...REAL,
      readdir: async (p) => {
        if (p.endsWith("flows")) throw failure("EACCES", p);
        return REAL.readdir(p);
      },
    });
    expect(i).toMatchObject({ complete: false, errors: [{ path: "flows", code: "EACCES" }] });
    expect(row(i, "queue.json").bytes).toBe(3);
    expect(JSON.stringify(i)).not.toContain("secret words");
    expect(JSON.stringify(i)).not.toContain(root);
  });

  it("keeps the files below the items it is asked for, with their history entry, and the owner of an error", async () => {
    put("runs/r1/run.json", JSON.stringify({ startedAt: "2026-01-01T00:00:00Z" }));
    put("runs/r1/workspace/f");
    put("repos.json", "[]");
    symlinkSync(join(root, "repos.json"), join(root, "flows-link"));
    put("audit.jsonl", "{}\n");
    const plain = await dataInventory(root, REAL, { entries: true });
    expect(plain).not.toHaveProperty("files");
    const i = await dataInventory(root, {
      ...REAL,
      open: (async (...args: Parameters<typeof open>) => {
        if (String(args[0]).endsWith("audit.jsonl")) throw failure("EACCES", String(args[0]));
        return open(...args);
      }) as unknown as InventoryOps["open"],
    }, { entries: true, files: () => true });
    const run = i.files!.find((f) => f.path === "runs/r1/run.json");
    expect(run).toMatchObject({ id: "runs/*", type: "file", entry: { id: "runs/*" } });
    expect(i.files!.find((f) => f.path === "runs/r1/workspace/f")).toMatchObject({ id: "runs/*/workspace" });
    expect(i.files!.find((f) => f.path === "runs/r1/workspace/f")).not.toHaveProperty("entry");
    expect(i.files!.map((f) => f.path)).toEqual([...i.files!.map((f) => f.path)].sort());
    expect(i.fileErrors).toEqual([{ path: "audit.jsonl", code: "EACCES", id: "audit.jsonl" }]);
    const none = await dataInventory(root, REAL, { files: (item) => item.id === "repos.json" });
    expect(none.files!.map((f) => f.path)).toEqual(["repos.json"]);
  });

  it.each(["open", "read"])("closes the file when its first line fails at %s", async (at) => {
    put("audit.jsonl", "{}\n");
    let opened = 0;
    let closed = 0;
    const i = await dataInventory(root, {
      ...REAL,
      open: (async (...args: Parameters<typeof open>) => {
        if (at === "open") throw failure("EACCES", String(args[0]));
        const h = await open(...args);
        opened++;
        return {
          stat: () => h.stat(),
          read: async () => Promise.reject(failure("EIO", String(args[0]))),
          close: () => (closed++, h.close()),
        };
      }) as unknown as InventoryOps["open"],
    });
    expect(i.errors).toEqual([{ path: "audit.jsonl", code: at === "open" ? "EACCES" : "EIO" }]);
    expect(closed).toBe(opened);
    expect(row(i, "audit.jsonl")).toMatchObject({ count: 1 });
    expect(row(i, "audit.jsonl").oldest).toBeDefined();
  });

  it("shares a walk that runs, and walks again after one that failed", async () => {
    const broken: InventoryOps = { ...REAL, readdir: async () => null as never };
    const first = sharedInventory(root, broken);
    expect(sharedInventory(root)).toBe(first);
    await expect(first).rejects.toThrow();
    await expect(sharedInventory(root)).resolves.toMatchObject({ complete: true });
  });
});

describe("scf data inventory", () => {
  const run = async (args: string[], json = false) => {
    const lines: string[] = [];
    const code = await dataCommand(args, { home: root, json }, (l) => void lines.push(l));
    return { code, text: lines.join("\n") };
  };

  it("prints a row per item and then what the catalogue does not know", async () => {
    put("credentials.json");
    const clean = await run(["inventory"]);
    expect(clean.code).toBe(0);
    expect(clean.text).toMatch(/PATH +KIND +SCOPE +SENSITIVITY +COUNT +SIZE +OLDEST +NEWEST/);
    expect(clean.text).toMatch(/\ncredentials\.json +essential +install +secret +1 +1 B +\d{4}-\d\d-\d\d/);
    expect(clean.text).toMatch(/\nqueue\.json +state +install +personal +0 +0 B/);
    expect(clean.text).toContain("Not in the catalogue:\n  Everything in the data folder is in the catalogue.");
    put("stray.txt", "abcd");
    expect((await run(["inventory"])).text).toContain("Not in the catalogue:\n  stray.txt  4 B");
    const json = JSON.parse((await run(["inventory"], true)).text) as Inventory;
    expect(json).toEqual(await dataInventory(root));
    rmSync(join(root, "stray.txt"));
  });

  it.skipIf(process.getuid?.() === 0)("says that the result is partial", async () => {
    mkdirSync(join(root, "flows"), { mode: 0o000 });
    const { text } = await run(["inventory"]);
    expect(text).toContain("Partial result: some parts could not be read:\n  flows  EACCES");
    expect(text).not.toContain("Everything in the data folder is in the catalogue");
    rmdirSync(join(root, "flows")); // empty: it can be removed without the right to read it
  });

  it("prints its usage for other words", async () => {
    for (const args of [[], ["other"], ["inventory", "more"]]) {
      expect(await run(args)).toMatchObject({ code: 1, text: expect.stringContaining("usage: scf data inventory") });
    }
  });

  it("lists a legacy data folder without moving or changing anything", () => {
    const legacy = join(root, ".claude-factory");
    put(".claude-factory/config.yaml", "concurrency: 2\n");
    put(".claude-factory/runs/r1/run.json", JSON.stringify({ runId: "r1", status: "succeeded", runDir: join(legacy, "runs", "r1") }));
    const before = snapshot(root);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root };
    delete env.FACTORY_HOME;
    delete env.SCF_HOME;
    const r = spawnSync(process.execPath, [resolve("dist/cli.js"), "data", "inventory", "--json"], { env, encoding: "utf8", cwd: root });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const i = JSON.parse(r.stdout) as Inventory;
    expect(row(i, "config.yaml").count).toBe(1);
    expect(row(i, "runs/*").count).toBe(1);
    expect(existsSync(join(root, ".spaghetti-code-foundry"))).toBe(false);
    expect(snapshot(root)).toEqual(before);
    expect(readFileSync(join(legacy, "config.yaml"), "utf8")).toBe("concurrency: 2\n");
  });
});

describe("GET /api/admin/data/inventory", () => {
  it("answers an admin with relative paths only", async () => {
    const saved = process.env.FACTORY_HOME;
    const home = join(root, "home");
    process.env.FACTORY_HOME = home;
    mkdirSync(join(root, "repo"));
    const { close, base } = await startTestServer({ repo: join(root, "repo"), runsDir: join(home, "runs"), watchers: false, log: () => {} });
    try {
      const admin = await signInAs(base);
      put("home/stray.txt", "abc");
      const res = await fetch(`${base}/api/admin/data/inventory`, { headers: admin.headers() });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(root);
      const i = JSON.parse(text) as Inventory;
      expect(i.unknown).toContainEqual({ path: "stray.txt", type: "file", bytes: 3 });
      expect(row(i, "users.json")).toMatchObject({ count: 1, sensitivity: "secret" });
      rmSync(join(home, "stray.txt"));
    } finally {
      close();
      process.env.FACTORY_HOME = saved;
    }
  });
});

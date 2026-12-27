// The import of a bundle (#1042): version check, upgrades, new paths, dry run, all or nothing. Temporary folders only.
// test-budget: most cases export a whole sample data folder as an encrypted bundle and import it; that work is about 21 s alone, and the cases themselves are the point.
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UserIo } from "../src/auth/cli.js";
import { ConfigSchema } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { writeBundle } from "../src/data/bundle.js";
import { CATALOGUE } from "../src/data/catalogue.js";
import { encryptStream } from "../src/data/crypt.js";
import { importCommand } from "../src/data/import-cli.js";
import { confirmImport, importPause, IMPORT_PAUSE_FILE, isImportPaused } from "../src/data/import-pause.js";
import { mapPath, parseMap, type PathContext } from "../src/data/import-paths.js";
import { switchJournalPath, writeSwitchJournal } from "../src/data/import-switch.js";
import { checkPaths, compareVersions, importBundle, type ImportOptions } from "../src/data/import.js";
import { buildManifest, DATA_PREFIX, MANIFEST_NAME } from "../src/data/manifest.js";
import { FOLDER_MIGRATORS, SCHEMA_MIGRATORS, upgradeFile } from "../src/data/migrators.js";
import { DEFAULT_SELECTION } from "../src/data/selection.js";
import { writeTar, type TarEntry } from "../src/data/tar.js";

const NOW = Date.parse("2026-06-01T00:00:00Z");
const USER = "11111111-1111-4111-8111-111111111111";
const R1 = "22222222-2222-4222-8222-222222222222";
const R2 = "33333333-3333-4333-8333-333333333333";
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
/** Settings and accounts are secrets: only an encrypted bundle holds them. */
const PASS = "correct horse battery";

let root: string;
let oldUser: string;
let oldData: string;
let newUser: string;
let target: string;
let bundle: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "data-import-"));
  oldUser = join(root, "old");
  oldData = join(oldUser, ".spaghetti-code-foundry");
  newUser = join(root, "new");
  target = join(newUser, ".spaghetti-code-foundry");
  bundle = join(root, "bundle.tar");
  mkdirSync(newUser, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(path: string, text: string, base = oldData) {
  mkdirSync(dirname(join(base, path)), { recursive: true });
  writeFileSync(join(base, path), text);
}
const read = (path: string) => readFileSync(join(target, path), "utf8");
const json = (path: string) => JSON.parse(read(path));
const leftovers = () => readdirSync(newUser).filter((n) => n.includes("importing") || n.includes("import-switch") || n.endsWith(".lock"));

const record = (id: string, url: string) => ({ id, owner: USER, url, method: "local", added: "2026-01-01T00:00:00.000Z" });

/** An old install, exported: one checkout that is also on the new computer, and one that is not. */
async function exported(o: { plain?: boolean } = {}) {
  put("config.yaml", [
    "# my settings",
    "concurrency: 3",
    "sandbox:",
    `  user_read: [${join(oldUser, "tools")}, ${join(oldUser, "gone")}]`,
    "notify:",
    `  command: ${join(oldUser, "bin/tell")} --token SECRETWORD`,
    "",
  ].join("\n"));
  put("users.json", '{"version":1,"users":[]}');
  put("repos.json", JSON.stringify({ version: 2, repos: [record(R1, join(oldUser, "code/app")), record(R2, join(oldUser, "code/lost"))] }));
  put("repo-watchers.json", JSON.stringify({ version: 1, watchers: [{ repoId: R1, id: "a" }, { repoId: R2, id: "b" }] }));
  put("repo-watchers-downgrade.json", JSON.stringify({ version: 1, prepared: "2026-12-26T00:00:00.000Z", watchers: [{ repoId: R1, id: "p1" }, { repoId: R2, id: "p2" }], options: [{ repoId: R1, id: "a", base: {}, values: {} }, { repoId: R2, id: "b", base: {}, values: {} }] }));
  const run = (id: string, repo: string) => JSON.stringify({ runId: id, status: "stopped", startedAt: new Date(NOW).toISOString(), repo, runDir: join(oldData, "runs", id), workdir: join(oldData, "runs", id, "workspace") });
  put("runs/r1/run.json", run("r1", join(oldUser, "code/app")));
  put("runs/r2/run.json", run("r2", join(oldUser, "code/lost")));
  put("runs/r1/logs/step.log", `ran in ${oldData}\n`);
  put("queue.json", JSON.stringify([
    { runId: "r1", job: { kind: "resume", runId: "r1" } },
    { runId: "r2", job: { kind: "resume", runId: "r2" } },
    { runId: "q3", job: { kind: "run", repo: join(oldUser, "code/lost") } },
  ]));
  put("heartbeat.json", "{}");
  await writeBundle({
    home: oldData, out: bundle, selection: DEFAULT_SELECTION, stateIncluded: true, now: NOW, userHome: oldUser, host: "oldmac",
    foundry: { version: "0.1.0", commit: null }, passphrase: o.plain ? undefined : PASS,
  });
  mkdirSync(join(newUser, "code/app"), { recursive: true });
  mkdirSync(join(newUser, "tools"), { recursive: true });
}

const run = (o: Partial<ImportOptions> = {}) => importBundle({ bundle, home: target, userHome: newUser, version: "0.1.0", now: NOW, passphrase: PASS, ...o });

/** A hand-made bundle, for what an export never writes. */
async function craft(files: Record<string, string>, o: { encrypted?: boolean; version?: string | null; manifest?: (m: Record<string, any>) => void; schema?: Record<string, number> } = {}) {
  const listed = Object.entries(files).map(([path, text]) => {
    const item = CATALOGUE.find((i) => i.id === path);
    return { path, size: Buffer.byteLength(text), sha256: sha(text), id: item?.id ?? "flows", schema: o.schema?.[path] ?? item?.schema.version ?? 1, group: "essential" as const };
  });
  const manifest = buildManifest({
    createdAt: new Date(NOW).toISOString(), foundry: { version: o.version === undefined ? "0.1.0" : o.version, commit: null },
    source: { host: "oldmac", dataFolder: oldData, home: oldUser }, selection: DEFAULT_SELECTION, files: listed, leftOut: [], encrypted: o.encrypted,
  }) as unknown as Record<string, any>;
  o.manifest?.(manifest);
  const bytes = Buffer.from(JSON.stringify(manifest));
  const entries: TarEntry[] = [
    { path: MANIFEST_NAME, type: "file", size: bytes.length, content: bytes },
    ...Object.entries(files).map(([path, text]): TarEntry => ({ path: DATA_PREFIX + path, type: "file", size: Buffer.byteLength(text), content: Buffer.from(text) })),
  ];
  const tar = writeTar(entries);
  await pipeline(Readable.from(o.encrypted ? encryptStream(tar, PASS) : tar), createWriteStream(bundle));
}

describe("Ask Foundry's amounts", () => {
  it("moves the reservations and the spending per day as they are", async () => {
    const hold = { id: R1, owner: USER, message: R2, usd: 0.5, at: "2026-05-31T10:00:00.000Z", until: "2026-05-31T10:03:00.000Z" };
    const holds = JSON.stringify({ version: 1, holds: [hold] });
    const spend = JSON.stringify({ version: 1, entries: { "r1|a": { days: [{ day: "2026-05-31", usd: 1 }], pendingUsd: 0.2 } } });
    await craft({ "help-holds.json": holds, "help-self-heal-spend.json": spend });
    await run();
    expect([read("help-holds.json"), read("help-self-heal-spend.json")]).toEqual([holds, spend]);
  });
});

describe("an unfinished change of the release hold", () => {
  const reposText = (url: string) => JSON.stringify({ version: 2, repos: [record(R1, url)] });
  const holdText = (on: string[]) => JSON.stringify({ version: 1, on });
  /** A record of a save that was turning the hold on for R1 and off for R2. */
  const pendingText = (o: { reposBefore?: string; reposAfter?: string; copyOf?: string }) =>
    JSON.stringify({ version: 1, before: [R2], union: [R1, R2], after: [R1], reposBefore: sha("before"), reposAfter: sha("after"), reposFileBefore: "x", reposFileAfter: "y", ...o });
  const kept = () => readdirSync(target).filter((n) => n.startsWith("sonar-hold.unresolved."));

  it.each([
    ["finishes it", "reposAfter", "after", [R1]],
    ["undoes it", "reposBefore", "before", [R2]],
  ])("%s when repos.json matches, although its paths get new places", async (_name, field, copyOf, on) => {
    mkdirSync(join(newUser, "code/app"), { recursive: true });
    const repos = reposText(join(oldUser, "code/app"));
    await craft({ "repos.json": repos, "sonar-hold.json": holdText([R1, R2]), "sonar-hold.pending.json": pendingText({ [field]: sha(repos), copyOf }) });
    const plan = await run();
    expect(json("repos.json").repos[0].url).toBe(join(newUser, "code/app"));
    expect(json("sonar-hold.json").on).toEqual(on);
    expect(existsSync(join(target, "sonar-hold.pending.json"))).toBe(false);
    expect(kept()).toEqual([]);
    expect(plan.todo.join("\n")).not.toContain("sonar-hold");
  });

  it.each([
    ["before", ["sonar-hold.pending.json", "sonar-hold.json", "repos.json"]],
    ["after", ["repos.json", "sonar-hold.json", "sonar-hold.pending.json"]],
  ])("keeps a record aside that does not match, listed %s repos.json", async (_name, order) => {
    const texts: Record<string, string> = { "repos.json": reposText("acme/app"), "sonar-hold.json": holdText([R1, R2]), "sonar-hold.pending.json": pendingText({}) };
    await craft(Object.fromEntries(order.map((p) => [p, texts[p]!])));
    const dry = await run({ dryRun: true });
    expect(existsSync(target)).toBe(false);
    const plan = await run();
    expect(kept()).toHaveLength(1);
    expect(read(kept()[0]!)).toBe(texts["sonar-hold.pending.json"]);
    expect(read("sonar-hold.json")).toBe(texts["sonar-hold.json"]);
    expect(existsSync(join(target, "sonar-hold.pending.json"))).toBe(false);
    for (const p of [dry, plan]) expect(p.todo.join("\n")).toMatch(/Check by hand: .*sonar-hold\.unresolved\./);
  });

  it("keeps a record of an unknown older version aside, and refuses a newer one", async () => {
    await craft({ "sonar-hold.pending.json": '{"version":0}' });
    await run();
    expect(kept()).toHaveLength(1);
    await craft({ "sonar-hold.pending.json": '{"version":2}' });
    await expect(run({ replace: true })).rejects.toThrow(/sonar-hold\.pending\.json: it was written by a newer Foundry/);
  });

  it("imports, exports and imports again a kept record of an unknown version, unchanged", async () => {
    const text = '{"version":0,"note":"kept"}';
    await craft({ "sonar-hold.pending.json": text });
    await run();
    const name = kept()[0]!;
    expect(read(name)).toBe(text);
    const again = join(root, "again.tar");
    await writeBundle({ home: target, out: again, selection: DEFAULT_SELECTION, stateIncluded: true, now: NOW, userHome: newUser, host: "newmac", foundry: { version: "0.1.0", commit: null } });
    const home2 = join(newUser, "second", ".spaghetti-code-foundry");
    await importBundle({ bundle: again, home: home2, userHome: newUser, version: "0.1.0", now: NOW });
    expect(readFileSync(join(home2, name), "utf8")).toBe(text);
  });

  it("copies the kept-aside records byte for byte, also through a third data folder (#1674)", async () => {
    const archived = `sonar-hold.unresolved.${R1}.json`;
    const text = (data: string) => JSON.stringify({ version: 0, seen: [join(data, "x")] });
    const files = { [archived]: text(oldData), "sonar-hold.unresolved.json": text(oldData) };
    await craft(files);
    await run();
    expect([read(archived), read("sonar-hold.unresolved.json")]).toEqual([files[archived], files["sonar-hold.unresolved.json"]]);

    // the second bundle holds paths of its own data folder (`target`): a rewrite to home2 would change them
    const again = join(root, "again.tar");
    put("sonar-hold.unresolved.json", text(target), target);
    put(archived, text(target), target);
    await writeBundle({ home: target, out: again, selection: DEFAULT_SELECTION, stateIncluded: true, now: NOW, userHome: newUser, host: "newmac", foundry: { version: "0.1.0", commit: null } });
    const home2 = join(newUser, "second", ".spaghetti-code-foundry");
    await importBundle({ bundle: again, home: home2, userHome: newUser, version: "0.1.0", now: NOW });
    expect(readFileSync(join(home2, archived), "utf8")).toBe(text(target));
    expect(readFileSync(join(home2, "sonar-hold.unresolved.json"), "utf8")).toBe(text(target));
  });
});

describe("dry run", () => {
  it("shows what is added, which paths change and what is left to do, and writes nothing", async () => {
    await exported();
    const plan = await run({ dryRun: true });
    expect(plan.written).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(newUser).sort()).toEqual(["code", "tools"]);
    expect(plan.added.files).toBeGreaterThan(5);
    expect(plan.paths).toContainEqual(expect.objectContaining({ where: "local repository", from: join(oldUser, "code/app"), to: join(newUser, "code/app") }));
    expect(plan.paths).toContainEqual(expect.objectContaining({ where: "the data folder", to: target }));
    expect(plan.unmapped.map((u) => u.path)).toContain(join(oldUser, "code/lost"));
    expect(plan.todo.join("\n")).toMatch(/confirm the import/);
    // paths are named, other contents of a file are not
    expect(JSON.stringify(plan)).not.toContain("SECRETWORD");
  });

  it("names the upgraded schemas", async () => {
    await craft({ "repos.json": JSON.stringify({ version: 1, repos: { [USER]: ["acme/app"] } }) }, { schema: { "repos.json": 1 } });
    expect((await run({ dryRun: true })).upgraded).toEqual([{ item: "repos.json", from: 1, to: 2, files: 1 }]);
  });
});

describe("version check", () => {
  it("compares versions", () => {
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("dev", "1.0.0")).toBeUndefined();
  });

  it.each([
    ["a newer version", { version: "0.2.0" }, /newer Foundry/],
    ["no version", { version: null }, /cannot be checked/],
    ["a newer format", { manifest: (m: Record<string, any>) => void (m.format = 2) }, /newer Foundry/],
    ["a newer schema", { schema: { "repos.json": 3 } }, /newer Foundry/],
    ["an unknown item of the same version", { manifest: (m: Record<string, any>) => void m.items.push({ id: "future.json", schema: 1 }) }, /newer Foundry/],
  ])("refuses a bundle with %s, and changes nothing", async (_name, o, message) => {
    await craft({ "repos.json": '{"version":2,"repos":[]}' }, o);
    await expect(run()).rejects.toThrow(message);
    expect(existsSync(target)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it.each([
    ["manifest.json that is not first", [["data/repos.json", "{}"]], /manifest.json is not first/],
    ["manifest.json that is not JSON", [[MANIFEST_NAME, "{ not json"]], /manifest.json is not valid JSON/],
    ["nothing in it", [], /there is no manifest/],
  ] as [string, [string, string][], RegExp][])("refuses a bundle with %s", async (_name, members, message) => {
    const entries = members.map(([path, text]): TarEntry => ({ path, type: "file", size: Buffer.byteLength(text), content: Buffer.from(text) }));
    await pipeline(Readable.from(writeTar(entries)), createWriteStream(bundle));
    await expect(run({ passphrase: undefined })).rejects.toThrow(message);
    expect(existsSync(target)).toBe(false);
  });

  it("refuses a file that is newer than the manifest says", async () => {
    await craft({ "repos.json": '{"version":3,"repos":[]}' });
    await expect(run()).rejects.toThrow(/newer Foundry/);
    expect(existsSync(target)).toBe(false);
  });
});

describe("migrators", () => {
  it("has one for every older version of every item", () => {
    for (const item of CATALOGUE) {
      for (let v = 1; v < item.schema.version; v++) expect(SCHEMA_MIGRATORS[item.id]?.[v], `${item.id} from ${v}`).toBeTypeOf("function");
    }
    expect(FOLDER_MIGRATORS.map((m) => m.id)).toEqual(["home-move"]);
  });

  it("upgrades forward, line by line for a log, and never backward", () => {
    const item = CATALOGUE.find((i) => i.id === "telemetry/events-*.jsonl")!;
    const ctx = { mtime: new Date(NOW).toISOString() };
    const up = upgradeFile(item, "telemetry/events-2026-01-01.jsonl", Buffer.from('{"version":1,"id":"a"}\n{"version":2,"id":"b"}\nbroken\n'), 2, ctx);
    expect(up.from).toBe(1);
    expect(up.bytes.toString()).toBe('{"version":2,"id":"a"}\n{"version":2,"id":"b"}\nbroken\n');
    expect(() => upgradeFile(item, "telemetry/events-2026-01-01.jsonl", Buffer.from('{"version":3}\n'), 2, ctx)).toThrow(/newer/);
  });
});

describe("new paths", () => {
  const ctx = (exists: string[]): PathContext => ({
    source: { dataFolder: "/old/u/.scf", home: "/old/u", runsDir: "/old/runs" },
    target: { dataFolder: "/new/u/.scf", home: "/new/u", runsDir: "/new/u/.scf/runs" },
    maps: [["/old/u/code", "/new/src"]],
    exists: (p) => exists.includes(p),
  });

  it("moves the data and runs folders, and other paths only when they are there", () => {
    const c = ctx(["/new/u/tools", "/new/src/app", "/opt/tool"]);
    expect(mapPath(c, "/old/u/.scf/runs/a")).toBe("/new/u/.scf/runs/a");
    expect(mapPath(c, "/old/runs/a")).toBe("/new/u/.scf/runs/a");
    expect(mapPath(c, "/old/u/tools")).toBe("/new/u/tools");
    expect(mapPath(c, "/old/u/code/app")).toBe("/new/src/app");
    expect(mapPath(c, "/opt/tool")).toBe("/opt/tool");
    expect(mapPath(c, "/old/u/other")).toBeUndefined();
    expect(mapPath(c, "/elsewhere")).toBeUndefined();
    expect(mapPath(c, "/old/u/.scf/../../etc")).toBeUndefined();
    expect(() => parseMap("a=b")).toThrow();
    expect(parseMap("/a=/b")).toEqual(["/a", "/b"]);
  });

  it("rewrites the files, and leaves out what cannot be mapped", async () => {
    await exported();
    const plan = await run();
    expect(plan.written).toBe(true);
    expect(read("config.yaml")).toContain("# my settings");
    expect(read("config.yaml")).toContain(join(newUser, "tools"));
    expect(read("config.yaml")).not.toContain(join(oldUser, "gone"));
    expect(json("repos.json").repos.map((r: any) => r.url)).toEqual([join(newUser, "code/app")]);
    expect(json("repo-watchers.json").watchers.map((w: any) => w.id)).toEqual(["a"]);
    // the entries of the dropped repository leave the side file of `scf watchers downgrade` too
    expect(json("repo-watchers-downgrade.json").watchers.map((w: any) => w.id)).toEqual(["p1"]);
    expect(json("repo-watchers-downgrade.json").options.map((w: any) => w.id)).toEqual(["a"]);
    expect(json("queue.json").map((q: any) => q.runId)).toEqual(["r1"]);
    expect(json("runs/r1/run.json")).toMatchObject({ repo: join(newUser, "code/app"), runDir: join(target, "runs/r1"), workdir: join(target, "runs/r1/workspace") });
    expect(json("runs/r2/run.json").repo).toBe("");
    // a log is a record: it is not rewritten
    expect(read("runs/r1/logs/step.log")).toBe(`ran in ${oldData}\n`);
    expect(existsSync(join(target, "heartbeat.json"))).toBe(false);
    expect(plan.todo.join("\n")).toMatch(/notify\.command/);
  });

  it("takes a --map for a checkout that moved", async () => {
    await exported();
    mkdirSync(join(root, "elsewhere"));
    await run({ maps: [[join(oldUser, "code/lost"), join(root, "elsewhere")]] });
    expect(json("repos.json").repos).toHaveLength(2);
    expect(json("queue.json")).toHaveLength(3);
  });
});

describe("all or nothing", () => {
  it("goes into an empty folder", async () => {
    await exported();
    mkdirSync(target);
    expect((await run()).target.state).toBe("empty");
    expect(existsSync(join(target, "config.yaml"))).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it("refuses a folder with data, unless it may be replaced; the old data is kept", async () => {
    await exported();
    put("config.yaml", "concurrency: 9\n", target);
    await expect(run()).rejects.toThrow(/not empty/);
    expect(read("config.yaml")).toBe("concurrency: 9\n");
    const plan = await run({ replace: true });
    expect(readFileSync(join(plan.target.keptAs!, "config.yaml"), "utf8")).toBe("concurrency: 9\n");
    expect(read("config.yaml")).toContain("concurrency: 3");
  });

  /** What a stop right after the old data was renamed away leaves: no data folder, the old data aside, the new folder, the journal. */
  function interrupted() {
    put("config.yaml", "concurrency: 9\n", target);
    const kept = `${target}.before-import-20260101T000000Z`;
    const staging = `${target}.importing-99999999`;
    renameSync(target, kept);
    mkdirSync(staging);
    writeSwitchJournal(target, { version: 1, staging, stagingDev: 1, stagingIno: 1, was: "data", keptAs: kept, pid: 99999999, at: "2026-01-01T00:00:00.000Z" });
    return { kept, staging };
  }

  it("puts an interrupted switch right first, and then refuses a folder with data without --replace (#1674)", async () => {
    await exported();
    interrupted();
    await expect(run()).rejects.toThrow(/not empty/);
    expect(read("config.yaml")).toBe("concurrency: 9\n");
    expect(leftovers()).toEqual([]);
  });

  it("a dry run refuses while a switch was interrupted, and changes nothing (#1674)", async () => {
    await exported();
    const { kept, staging } = interrupted();
    await expect(run({ dryRun: true })).rejects.toThrow(/stopped halfway/);
    expect([existsSync(target), existsSync(kept), existsSync(staging), existsSync(switchJournalPath(target))]).toEqual([false, true, true, true]);
  });

  it("refuses while a server runs on the data folder", async () => {
    await exported();
    put("heartbeat.json", JSON.stringify({ version: 1, pid: process.pid, at: new Date().toISOString(), startedAt: new Date().toISOString(), watchers: 0, ready: 0, pending: 0, active: 0, draining: false }), target);
    await expect(run({ replace: true })).rejects.toThrow(/server runs/);
  });

  it("changes nothing when something fails before the switch", async () => {
    await exported();
    put("config.yaml", "concurrency: 9\n", target);
    await expect(run({ replace: true, beforeSwitch: () => { throw new Error("disk"); } })).rejects.toThrow(/import failed/);
    expect(read("config.yaml")).toBe("concurrency: 9\n");
    expect(leftovers()).toEqual([]);
  });

  it("refuses a bundle with a changed byte", async () => {
    await exported({ plain: true });
    const bytes = readFileSync(bundle);
    bytes[bytes.indexOf("ran in ")] = "R".charCodeAt(0);
    writeFileSync(bundle, bytes);
    await expect(run()).rejects.toThrow(/does not match its manifest/);
    expect(existsSync(target)).toBe(false);
  });

  it("refuses settings this Foundry cannot use, without quoting them", async () => {
    await craft({ "config.yaml": "concurrency: SECRETWORD\n" }, { encrypted: true });
    const error = await run().then(() => undefined, (e) => e);
    expect(error.message).toMatch(/not valid for this Foundry/);
    expect(`${error.message} ${error.problems}`).not.toContain("SECRETWORD");
    expect(existsSync(target)).toBe(false);
  });
});

describe("an untrusted bundle", () => {
  it("refuses paths that leave the folder or name one file twice", () => {
    for (const bad of [["../x"], ["a/./b"], ["a//b"], ["/etc/x"], ["flows/A", "flows/a"], ["flows", "flows/a"], ["flows/a", "flows"], ["F/a", "f/b"]]) {
      expect(() => checkPaths(bad), bad.join()).toThrow();
    }
    expect(() => checkPaths(["flows/a", "flows/b", "runs/x/run.json"])).not.toThrow();
  });

  it("refuses a traversal path in the manifest", async () => {
    await craft({ "flows/../../evil": "x" });
    await expect(run()).rejects.toThrow();
    expect(existsSync(join(root, "evil"))).toBe(false);
    expect(existsSync(target)).toBe(false);
  });

  it("leaves out unknown files, files of the old computer, and secrets that are not encrypted", async () => {
    await craft(
      { "stray.sh": "x", "heartbeat.json": "{}", "cli-session.json": "{}", "users.json": "{}", "hooks/pre-push": "#!/bin/sh", "flows/a.yaml": "name: a" },
      { version: "0.0.9" },
    );
    const plan = await run();
    expect(plan.leftOut.map((l) => l.path).sort()).toEqual(["cli-session.json", "heartbeat.json", "hooks/pre-push", "stray.sh", "users.json"]);
    expect(readdirSync(target).sort()).toEqual(["flows", IMPORT_PAUSE_FILE, "redo-list.json"]);
  });
});

describe("the pause after an import", () => {
  it("is written with the data, and ends when the owner confirms", async () => {
    await exported();
    await run();
    expect(importPause(target)).toMatchObject({ host: "oldmac", version: "0.1.0", at: new Date(NOW).toISOString() });
    expect(confirmImport(target)).toBe(true);
    expect(isImportPaused(target)).toBe(false);
    expect(confirmImport(target)).toBe(false);
  });

  it("holds when the file cannot be read", () => {
    put(IMPORT_PAUSE_FILE, "{broken", target);
    expect(importPause(target)).toMatchObject({ host: "", todo: [] });
  });
});

describe("a bundle that is not encrypted", () => {
  it("brings no settings or accounts, and says to set them up again", async () => {
    await exported({ plain: true });
    const plan = await run();
    expect(existsSync(join(target, "config.yaml"))).toBe(false);
    expect(plan.todo.join("\n")).toMatch(/it was not in the bundle[\s\S]*scf user create --admin/);
  });
});

describe("scf data import", () => {
  const io = (o: { passphrase?: string } = {}) => {
    const lines: string[] = [];
    const say = (l: string) => void lines.push(l);
    const user = { out: say, err: say, isTTY: true, ask: async () => "", askHidden: async () => o.passphrase ?? "", readStdinLine: async () => o.passphrase } as unknown as UserIo;
    return { lines, user };
  };

  it("prints the plan of a dry run", async () => {
    await craft({ "flows/a.yaml": "name: a" });
    const t = io();
    // the installed Foundry is newer than the bundle
    expect(await importCommand({ bundle, home: target, userHome: newUser, dryRun: true, io: t.user })).toBe(0);
    expect(t.lines.join("\n")).toMatch(/To be added: 1 files[\s\S]*Still to do[\s\S]*Dry run: nothing was written/);
    expect(existsSync(target)).toBe(false);
  });

  it("asks the passphrase of an encrypted bundle and brings the secrets along", async () => {
    await exported();
    const wrong = io({ passphrase: "not the right one!" });
    expect(await importCommand({ bundle, home: target, userHome: newUser, io: wrong.user })).toBe(1);
    expect(wrong.lines.join("\n")).toMatch(/cannot be decrypted[\s\S]*Nothing was changed/);
    expect(existsSync(target)).toBe(false);

    const right = io({ passphrase: PASS });
    expect(await importCommand({ bundle, home: target, userHome: newUser, passphraseStdin: true, io: right.user })).toBe(0);
    expect(existsSync(join(target, "users.json"))).toBe(true);
    const said = right.lines.join("\n");
    expect(said).not.toContain("correct horse");
    expect(said).not.toContain("SECRETWORD");
  });
});

describe("the queue of an imported install", () => {
  it("starts nothing while the import waits", async () => {
    let waits = true;
    const scheduler = new Scheduler({ runsDir: join(root, "runs"), config: () => ConfigSchema.parse({}), queueFile: join(root, "queue.json"), importPaused: () => waits, claudeBin: resolve("tests/fixtures/fake-claude.mjs") });
    const flow = parseFlow("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: echo one}\n");
    const id = scheduler.submit({ kind: "run", flow, task: "", repo: root, vars: {} });
    expect(scheduler.queue().pending.map((p) => p.runId)).toEqual([id]);
    // the heartbeat then counts no ready work, so the watchdog does not restart a queue that waits on purpose
    expect(scheduler.draining).toBe(true);
    // the queue's own watchdog (#913) does not call it a stall either
    expect(scheduler.onPurpose).toBe(true);
    waits = false;
    scheduler.kick();
    expect(scheduler.queue().pending).toEqual([]);
    await scheduler.wait(id);
    scheduler.close();
  });
});

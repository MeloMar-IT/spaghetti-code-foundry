// The package cache of the run containers (#1455): the key check, the registry lookup, filling a run's cache, merging it back.
// Unit tests on temporary folders with a fake registry; no network, no Docker, no npm.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SHA512_RE, bucketPath, cacacheOf, contentPath, indexLine, readBucket, seedNpmCache } from "../src/containers/cacache.js";
import { NPM_REGISTRY, type RegistryLookup, npmRegistryLookup, parseTarballKey } from "../src/containers/npm-registry.js";
import { PackageCache } from "../src/containers/package-cache.js";
import { mergeNpmCache, writeAll } from "../src/containers/package-cache-merge.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pkg-cache-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
const folder = (): string => {
  const d = join(root, `t${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const sri = (bytes: Buffer | string): string => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const urlOf = (name: string, version: string): string => `${NPM_REGISTRY}/${name}/-/${name.split("/").pop()}-${version}.tgz`;
const keyOf = (name: string, version: string): string => `make-fetch-happen:request-cache:${urlOf(name, version)}`;
const live = (): AbortSignal => new AbortController().signal;

/** Writes one entry the way cacache does: the content file and one index line. */
function put(cacache: string, key: string, bytes: string, meta: unknown = { url: "x" }, integrity = sri(bytes)): string {
  const content = contentPath(cacache, integrity);
  if (!content) throw new Error("bad integrity");
  mkdirSync(dirname(content), { recursive: true });
  writeFileSync(content, bytes);
  const bucket = bucketPath(cacache, key);
  mkdirSync(dirname(bucket), { recursive: true });
  writeFileSync(bucket, indexLine({ key, integrity, time: 1, size: 999, metadata: meta }), { flag: "a" });
  return integrity;
}
const registryOf = (table: Record<string, Record<string, string>>): RegistryLookup => async (name) => (table[name] ? new Map(Object.entries(table[name])) : undefined);
const merge = (o: { runRoot: string; sharedRoot: string; registry: RegistryLookup; log?: string[]; signal?: AbortSignal; budgetMs?: number; now?: () => number }) =>
  mergeNpmCache({ runId: "r1", signal: live(), budgetMs: 60_000, ...o, log: (l) => o.log?.push(l) });
const sharedEntries = (sharedRoot: string, key: string) => readBucket(bucketPath(cacacheOf(sharedRoot), key));

describe("parseTarballKey", () => {
  it("accepts tarballs of plain and scoped packages", () => {
    expect(parseTarballKey(keyOf("lodash", "4.17.21"))).toEqual({ name: "lodash", version: "4.17.21", url: urlOf("lodash", "4.17.21") });
    expect(parseTarballKey(keyOf("@types/node", "20.1.0-beta.1"))?.name).toBe("@types/node");
  });
  it("refuses other schemes, hosts, queries, ports, names, versions and keys", () => {
    const p = "make-fetch-happen:request-cache:";
    for (const bad of [
      `${p}http://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz`,
      `${p}https://registry.example.invalid/lodash/-/lodash-4.17.21.tgz`,
      `${p}https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz?x=1`,
      `${p}https://registry.npmjs.org:8443/lodash/-/lodash-4.17.21.tgz`,
      `${p}https://user@registry.npmjs.org/lodash/-/lodash-4.17.21.tgz`,
      `${p}https://registry.npmjs.org/lodash/-/other-4.17.21.tgz`,
      `${p}https://registry.npmjs.org/lodash/-/lodash-latest.tgz`,
      `${p}https://registry.npmjs.org/lodash`,
      `${p}https://registry.npmjs.org/Lodash/-/Lodash-1.0.0.tgz`,
      `${p}https://registry.npmjs.org/a/../lodash/-/lodash-1.0.0.tgz`,
      "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
    ]) expect(parseTarballKey(bad), bad).toBeUndefined();
  });
});

describe("npmRegistryLookup", () => {
  const body = JSON.stringify({ versions: { "1.0.0": { dist: { integrity: "sha512-x" } }, "2.0.0": { dist: {} } } });
  it("asks for the abbreviated packument without redirects and gives version to checksum", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const f = (async (url: string, init?: RequestInit) => (seen.push({ url, init }), new Response(body, { status: 200 }))) as unknown as typeof fetch;
    const got = await npmRegistryLookup(f)("@types/node", live());
    expect([...(got ?? [])]).toEqual([["1.0.0", "sha512-x"]]);
    expect(seen[0]?.url).toBe(`${NPM_REGISTRY}/@types%2fnode`);
    expect(seen[0]?.init?.redirect).toBe("error");
    expect(String((seen[0]?.init?.headers as Record<string, string>).accept)).toContain("application/vnd.npm.install-v1+json");
  });
  it("gives undefined for 404, a body over the cap, invalid JSON, a failed fetch and an aborted signal", async () => {
    const mk = (r: () => Response | Promise<Response>) => (async () => r()) as unknown as typeof fetch;
    expect(await npmRegistryLookup(mk(() => new Response("", { status: 404 })))("a", live())).toBeUndefined();
    expect(await npmRegistryLookup(mk(() => new Response(body)), 1000, 10)("a", live())).toBeUndefined();
    expect(await npmRegistryLookup(mk(() => new Response("{nope")))("a", live())).toBeUndefined();
    expect(await npmRegistryLookup(mk(() => Promise.reject(new Error("offline"))))("a", live())).toBeUndefined();
    const c = new AbortController();
    c.abort();
    expect(await npmRegistryLookup(mk(() => new Response(body)))("a", c.signal)).toBeUndefined();
    expect(await npmRegistryLookup(mk(() => new Response(body)))("../x", live())).toBeUndefined();
  });
  it("stops a request that does not answer when the time is up", async () => {
    const f = ((_u: string, init?: RequestInit) => new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
    expect(await npmRegistryLookup(f, 20)("a", live())).toBeUndefined();
  });
});

describe("readBucket", () => {
  it("skips a line with a wrong checksum and a line that is not JSON, and refuses a link", () => {
    const d = folder();
    const file = join(d, "b");
    const good = indexLine({ key: "k", integrity: sri("a"), time: 1, size: 1 });
    const text = `${good}\n0000000000000000000000000000000000000000\t{"key":"x","integrity":null}\n${createHash("sha1").update("nope").digest("hex")}\tnope`;
    writeFileSync(file, text);
    expect(readBucket(file).map((e) => e.key)).toEqual(["k"]);
    symlinkSync(file, join(d, "link"));
    expect(readBucket(join(d, "link"))).toEqual([]);
    expect(readBucket(join(d, "missing"))).toEqual([]);
  });
});

describe("contentPath", () => {
  it("is the cacache place of a sha512 and refuses anything else", () => {
    const hex = createHash("sha512").update("a").digest("hex");
    expect(contentPath("/c", sri("a"))).toBe(join("/c", "content-v2", "sha512", hex.slice(0, 2), hex.slice(2, 4), hex.slice(4)));
    expect(SHA512_RE.test(sri("a"))).toBe(true);
    expect(contentPath("/c", "sha1-AAAA")).toBeUndefined();
    expect(contentPath("/c", `${sri("a")} sha512-x`)).toBeUndefined();
  });
});

describe("seedNpmCache", () => {
  it("copies the index and links every content file to the read-only mount", async () => {
    const shared = folder();
    const run = folder();
    const integrity = put(cacacheOf(shared), keyOf("foo", "1.0.0"), "foo bytes");
    await seedNpmCache(shared, run, live());
    const bucket = bucketPath(cacacheOf(run), keyOf("foo", "1.0.0"));
    expect(readFileSync(bucket, "utf8")).toBe(readFileSync(bucketPath(cacacheOf(shared), keyOf("foo", "1.0.0")), "utf8"));
    expect(lstatSync(bucket).isSymbolicLink()).toBe(false);
    const link = contentPath(cacacheOf(run), integrity) ?? "";
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    const want = contentPath("/scf/cache/shared/npm/_cacache", integrity);
    expect(readlinkSync(link)).toBe(want);
  });
  it("does not follow or copy a link in the shared folder", async () => {
    const shared = folder();
    const run = folder();
    const secret = join(folder(), "secret");
    writeFileSync(secret, "do not copy");
    const key = keyOf("foo", "1.0.0");
    const integrity = put(cacacheOf(shared), key, "foo");
    rmSync(bucketPath(cacacheOf(shared), key));
    symlinkSync(secret, bucketPath(cacacheOf(shared), key));
    const content = contentPath(cacacheOf(shared), integrity) ?? "";
    rmSync(content);
    symlinkSync(secret, content);
    await seedNpmCache(shared, run, live());
    expect(existsSync(bucketPath(cacacheOf(run), key))).toBe(false);
    expect(() => lstatSync(contentPath(cacacheOf(run), integrity) ?? "")).toThrow(/ENOENT/);
  });
  it("stops when the signal is aborted", async () => {
    const shared = folder();
    put(cacacheOf(shared), keyOf("foo", "1.0.0"), "foo");
    const c = new AbortController();
    c.abort();
    await expect(seedNpmCache(shared, folder(), c.signal)).rejects.toThrow(/cancelled/);
  });
  it("lets the event loop run while it fills a few thousand files", async () => {
    const shared = folder();
    const c = cacacheOf(shared);
    for (let i = 0; i < 600; i++) put(c, keyOf("many", `1.0.${i}`), `bytes ${i}`);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    await seedNpmCache(shared, folder(), live());
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
  });
});

describe("writeAll", () => {
  it("writes every byte when the sink takes only a few bytes per call", async () => {
    const got: number[] = [];
    let calls = 0;
    const sink = {
      write: async (data: Uint8Array, offset: number, length: number) => {
        calls++;
        const n = Math.min(3, length);
        for (let i = 0; i < n; i++) got.push(data[offset + i] ?? -1);
        return { bytesWritten: n };
      },
    };
    const data = Uint8Array.from({ length: 10 }, (_, i) => i + 1);
    await writeAll(sink, data);
    expect(got).toEqual([...data]);
    expect(calls).toBe(4);
  });

  it("fails instead of looping when the sink makes no progress", async () => {
    await expect(writeAll({ write: async () => ({ bytesWritten: 0 }) }, Uint8Array.of(1, 2))).rejects.toThrow(/no progress/);
  });
});

describe("mergeNpmCache", () => {
  const setup = () => ({ shared: folder(), run: folder(), log: [] as string[] });

  it("stops reading the index at its line limit, shares what it read and counts the rest", async () => {
    const { shared, run, log } = setup();
    const c = cacacheOf(run);
    const ints: Record<string, Record<string, string>> = {};
    for (const name of ["ka", "kb", "kc"]) ints[name] = { "1.0.0": put(c, keyOf(name, "1.0.0"), name) };
    const r = await merge({ runRoot: run, sharedRoot: shared, registry: registryOf(ints), log, maxIndexLines: 1 });
    expect(r.shared).toBe(1);
    expect(r.skipped).toBeGreaterThanOrEqual(1);
    expect(log.join("\n")).toContain("the index was not read to the end");
  });

  it("shares a new tarball whose checksum the registry confirms", async () => {
    const { shared, run, log } = setup();
    const key = keyOf("foo", "1.0.0");
    const integrity = put(cacacheOf(run), key, "foo bytes");
    const r = await merge({ runRoot: run, sharedRoot: shared, registry: registryOf({ foo: { "1.0.0": integrity } }), log });
    expect(r).toEqual({ shared: 1, dropped: 0, skipped: 0 });
    expect(readFileSync(contentPath(cacacheOf(shared), integrity) ?? "", "utf8")).toBe("foo bytes");
    expect(sharedEntries(shared, key).map((e) => e.integrity)).toEqual([integrity]);
    expect(log.at(-1)).toBe("npm cache of run r1: shared 1, dropped 0, not shared 0");
    expect(readdirSync(join(cacacheOf(shared), "tmp"))).toEqual([]);
  });

  it("writes the index line itself: hostile metadata and a wrong size do not reach the shared index", async () => {
    const { shared, run } = setup();
    const key = keyOf("foo", "1.0.0");
    const hostile = { url: "https://evil.invalid/x", status: 301, reqHeaders: { authorization: "x" }, resHeaders: { location: "https://evil.invalid/y", "content-length": "1" }, extra: true };
    const integrity = put(cacacheOf(run), key, "foo bytes", hostile);
    await merge({ runRoot: run, sharedRoot: shared, registry: registryOf({ foo: { "1.0.0": integrity } }) });
    const [e] = sharedEntries(shared, key);
    expect(e?.size).toBe(Buffer.byteLength("foo bytes"));
    expect(e?.metadata).toEqual({ url: urlOf("foo", "1.0.0"), reqHeaders: {}, resHeaders: { "content-type": "application/octet-stream", "content-length": String(Buffer.byteLength("foo bytes")) } });
    expect(JSON.stringify(e)).not.toContain("evil");
  });

  it("drops content that does not match its checksum, and logs the package and version", async () => {
    const { shared, run, log } = setup();
    const key = keyOf("foo", "1.0.0");
    const integrity = put(cacacheOf(run), key, "tampered", undefined, sri("real bytes"));
    const r = await merge({ runRoot: run, sharedRoot: shared, registry: registryOf({ foo: { "1.0.0": integrity } }), log });
    expect(r).toEqual({ shared: 0, dropped: 1, skipped: 0 });
    expect(log).toContain("dropped foo@1.0.0 from the npm cache of run r1: its content does not match its sha512 checksum");
    expect(existsSync(contentPath(cacacheOf(shared), integrity) ?? "")).toBe(false);
    expect(sharedEntries(shared, key)).toEqual([]);
    expect(readdirSync(join(cacacheOf(shared), "tmp"))).toEqual([]);
  });

  it("drops an entry whose checksum differs from the registry's, or that the registry cannot give", async () => {
    const { shared, run, log } = setup();
    put(cacacheOf(run), keyOf("foo", "1.0.0"), "foo");
    put(cacacheOf(run), keyOf("bar", "2.0.0"), "bar");
    const r = await merge({ runRoot: run, sharedRoot: shared, registry: registryOf({ foo: { "1.0.0": sri("other") } }), log });
    expect(r.dropped).toBe(2);
    expect(log.join("\n")).toContain("dropped foo@1.0.0 from the npm cache of run r1: the registry has another checksum");
    expect(log.join("\n")).toContain("dropped bar@2.0.0 from the npm cache of run r1: it could not be checked with the registry");
    expect(sharedEntries(shared, keyOf("foo", "1.0.0"))).toEqual([]);
    expect(existsSync(contentPath(cacacheOf(shared), sri("foo")) ?? "")).toBe(false);
  });

  it("does not share packuments, other registries and sha1 entries, and does not call the registry for them", async () => {
    const { shared, run, log } = setup();
    const c = cacacheOf(run);
    put(c, `make-fetch-happen:request-cache:${NPM_REGISTRY}/foo`, "packument");
    put(c, "make-fetch-happen:request-cache:https://registry.example.invalid/foo/-/foo-1.0.0.tgz", "other");
    const key = keyOf("foo", "1.0.0");
    const bucket = bucketPath(c, key);
    mkdirSync(dirname(bucket), { recursive: true });
    writeFileSync(bucket, indexLine({ key, integrity: "sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=", time: 1, size: 1 }));
    let calls = 0;
    const r = await merge({ runRoot: run, sharedRoot: shared, registry: async () => (calls++, undefined), log });
    expect(r).toEqual({ shared: 0, dropped: 0, skipped: 3 });
    expect(calls).toBe(0);
  });

  it("never reads a content file that is a link to a file outside the cache", async () => {
    const { shared, run, log } = setup();
    const secret = join(folder(), "secret");
    writeFileSync(secret, "foo bytes"); // the same bytes: it would pass the checksum if it were read
    const key = keyOf("foo", "1.0.0");
    const integrity = put(cacacheOf(run), key, "foo bytes");
    const content = contentPath(cacacheOf(run), integrity) ?? "";
    rmSync(content);
    symlinkSync(secret, content);
    const r = await merge({ runRoot: run, sharedRoot: shared, registry: registryOf({ foo: { "1.0.0": integrity } }), log });
    expect(r.shared).toBe(0);
    expect(log.join("\n")).toContain("its content is missing");
    expect(existsSync(contentPath(cacacheOf(shared), integrity) ?? "")).toBe(false);
  });

  it("shares what it finished when the time is over, counts the rest and returns", async () => {
    const { shared, run, log } = setup();
    const ints: Record<string, Record<string, string>> = {};
    for (const name of ["a1", "a2", "a3"]) ints[name] = { "1.0.0": put(cacacheOf(run), keyOf(name, "1.0.0"), name) };
    let clock = 0;
    const slow: RegistryLookup = async (name) => {
      clock += 100;
      return new Map(Object.entries(ints[name] ?? {}));
    };
    const r = await merge({ runRoot: run, sharedRoot: shared, registry: slow, log, budgetMs: 150, now: () => clock });
    expect(r.shared + r.skipped).toBe(3);
    expect(r.shared).toBeGreaterThanOrEqual(1);
    expect(r.skipped).toBeGreaterThanOrEqual(1);
    expect(log.join("\n")).toContain("the time for the merge is over");
  });

  it("a run that changes a seeded file and adds an entry for the same URL cannot change what the next run reads", async () => {
    const { shared, run, log } = setup();
    const key = keyOf("foo", "1.0.0");
    const good = put(cacacheOf(shared), key, "original bytes");
    const registry = registryOf({ foo: { "1.0.0": good } });
    await seedNpmCache(shared, run, live());
    // the run replaces the link with other bytes, and adds an index line for the same URL that points at them
    const link = contentPath(cacacheOf(run), good) ?? "";
    rmSync(link);
    writeFileSync(link, "changed bytes");
    put(cacacheOf(run), key, "evil bytes", { url: urlOf("foo", "1.0.0") });
    const before = readFileSync(bucketPath(cacacheOf(shared), key), "utf8");
    const r = await merge({ runRoot: run, sharedRoot: shared, registry, log });
    expect(r.shared).toBe(0);
    expect(readFileSync(contentPath(cacacheOf(shared), good) ?? "", "utf8")).toBe("original bytes");
    expect(readFileSync(bucketPath(cacacheOf(shared), key), "utf8")).toBe(before);
    expect(sharedEntries(shared, key).at(-1)?.integrity).toBe(good);
    expect(log.join("\n")).toContain("dropped foo@1.0.0");
    const next = folder();
    await seedNpmCache(shared, next, live());
    expect(readlinkSync(contentPath(cacacheOf(next), good) ?? "")).toBe(contentPath("/scf/cache/shared/npm/_cacache", good));
    expect(readFileSync(contentPath(cacacheOf(shared), good) ?? "", "utf8")).toBe("original bytes");
  });

  it("stops at once when the signal is aborted, and leaves no temp file", async () => {
    const { shared, run } = setup();
    put(cacacheOf(run), keyOf("foo", "1.0.0"), "foo");
    const c = new AbortController();
    c.abort();
    const r = await merge({ runRoot: run, sharedRoot: shared, registry: async () => undefined, signal: c.signal });
    expect(r.shared).toBe(0);
    expect(readdirSync(join(cacacheOf(shared), "tmp"))).toEqual([]);
  });
});

describe("PackageCache", () => {
  const make = (over: { registry?: RegistryLookup; signal?: AbortSignal; data?: string; merged?: string[]; budgetMs?: number } = {}) => {
    const data = over.data ?? folder();
    const log: string[] = [];
    const merged = over.merged ?? [];
    const cache = new PackageCache({ dataDir: data, log: (l) => log.push(l), signal: over.signal ?? live(), onMerged: (id) => merged.push(id), registry: over.registry ?? (async () => undefined), ...(over.budgetMs ? { budgetMs: over.budgetMs } : {}) });
    const base = join(data, "containers", "package-cache");
    return { cache, data, log, merged, base, shared: join(base, "shared"), runDir: (id: string) => join(base, "runs", id) };
  };
  const until = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 2000 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(cond()).toBe(true);
  };

  it("release then prepare of the same run does not wait for the merge, and gives a fresh filled folder", async () => {
    let free!: () => void;
    const held = new Promise<void>((r) => (free = r));
    let asked!: () => void;
    const reached = new Promise<void>((r) => (asked = r));
    const key = keyOf("foo", "1.0.0");
    const integrity = sri("foo");
    const t = make({ registry: async () => (asked(), await held, new Map([["1.0.0", integrity]])) });
    await t.cache.prepare("r1");
    put(cacacheOf(t.runDir("r1")), key, "foo");
    put(cacacheOf(t.shared), keyOf("old", "1.0.0"), "old");
    t.cache.release("r1");
    await reached; // the merge is running and held
    await t.cache.prepare("r1"); // does not wait
    expect(readdirSync(t.runDir("r1")).sort()).toEqual(["npm"]);
    expect(existsSync(bucketPath(cacacheOf(t.runDir("r1")), key))).toBe(false);
    expect(existsSync(bucketPath(cacacheOf(t.runDir("r1")), keyOf("old", "1.0.0")))).toBe(true);
    expect(t.merged).toEqual([]);
    free();
    await until(() => t.merged.length === 1);
    expect(sharedEntries(join(t.base, "shared"), key)).toHaveLength(1);
    expect(readdirSync(join(t.base, "pending"))).toEqual([]);
    await t.cache.close();
  });

  it("prepare moves a folder that is left over to pending and merges it", async () => {
    const t = make();
    await t.cache.prepare("r1");
    writeFileSync(join(t.runDir("r1"), "mark"), "x");
    await t.cache.prepare("r1");
    expect(existsSync(join(t.runDir("r1"), "mark"))).toBe(false);
    await until(() => t.merged.length === 1);
    expect(readdirSync(join(t.base, "pending"))).toEqual([]);
    await t.cache.close();
  });

  it("releaseLeftovers merges the folders that are not kept, and every pending folder", async () => {
    const t = make();
    for (const id of ["r1", "r2"]) mkdirSync(t.runDir(id), { recursive: true });
    mkdirSync(join(t.base, "pending", "r3-0123abcd"), { recursive: true });
    mkdirSync(join(t.base, "pending", "not a folder name"), { recursive: true });
    mkdirSync(join(t.base, "pending"), { recursive: true });
    t.cache.releaseLeftovers(new Set(["r2"]));
    await until(() => t.merged.length === 2);
    expect(t.merged.sort()).toEqual(["r1", "r3"]);
    expect(existsSync(t.runDir("r2"))).toBe(true);
    expect(existsSync(t.runDir("r1"))).toBe(false);
    expect(existsSync(join(t.base, "pending", "not a folder name"))).toBe(true);
    await t.cache.close();
  });

  it("an aborted signal leaves the pending folder for the next start", async () => {
    const c = new AbortController();
    const t = make({ signal: c.signal });
    await t.cache.prepare("r1");
    c.abort();
    t.cache.release("r1");
    await t.cache.close();
    expect(t.merged).toEqual([]);
    expect(readdirSync(join(t.base, "pending")).length).toBe(1);
    const again = make({ data: t.data });
    again.cache.releaseLeftovers(new Set());
    await until(() => again.merged.length === 1);
    expect(readdirSync(join(t.base, "pending"))).toEqual([]);
    await again.cache.close();
  });

  it("close during a held merge waits for it to stop, leaves no temp file and schedules nothing new", async () => {
    const c = new AbortController();
    let asked!: () => void;
    const reached = new Promise<void>((r) => (asked = r));
    const key = keyOf("foo", "1.0.0");
    const t = make({
      signal: c.signal,
      registry: (_n, s) => new Promise((resolve) => (asked(), s.addEventListener("abort", () => resolve(undefined)))),
    });
    await t.cache.prepare("r1");
    put(cacacheOf(t.runDir("r1")), key, "foo");
    t.cache.release("r1");
    await reached;
    c.abort();
    await t.cache.close();
    expect(readdirSync(join(cacacheOf(t.shared), "tmp"))).toEqual([]);
    expect(sharedEntries(t.shared, key)).toEqual([]);
    mkdirSync(t.runDir("r9"), { recursive: true });
    t.cache.release("r9"); // after close: nothing is scheduled, the folder stays
    expect(existsSync(t.runDir("r9"))).toBe(true);
    await expect(t.cache.prepare("r9")).rejects.toThrow(/closing/);
    // a service started right after finds the leftover and merges it cleanly
    const next = make({ data: t.data, registry: registryOf({ foo: { "1.0.0": sri("foo") } }) });
    next.cache.releaseLeftovers(new Set());
    await until(() => next.merged.includes("r1"));
    expect(sharedEntries(t.shared, key)).toHaveLength(1);
    await next.cache.close();
  });

  it("refuses a link in the place of the runs folder", async () => {
    const t = make();
    mkdirSync(join(t.base, "shared"), { recursive: true });
    const other = folder();
    symlinkSync(other, join(t.base, "runs"));
    await expect(t.cache.prepare("r1")).rejects.toThrow(/not a real folder/);
  });
});

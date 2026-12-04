// The export bundle (#1095): what goes in, the manifest, the read-back check and the failure paths. Temporary folders only.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BundleError, writeBundle, type BundleOptions } from "../src/data/bundle.js";
import { CATALOGUE } from "../src/data/catalogue.js";
import { CHUNK, DECRYPT_FAILED, decryptStream, encryptStream } from "../src/data/crypt.js";
import { buildManifest, checkBundle, DATA_PREFIX, MANIFEST_NAME, parseManifest, type Manifest } from "../src/data/manifest.js";
import { DEFAULT_SELECTION, type Selection } from "../src/data/selection.js";
import { readTar, writeTar, type TarEntry } from "../src/data/tar.js";
import { createReadStream } from "node:fs";

// a pass-through that records when a decryption generator has finished or was closed
const decryption = vi.hoisted(() => ({ opened: 0, closed: 0 }));
vi.mock("../src/data/crypt.js", async (original) => {
  const real = await original<typeof import("../src/data/crypt.js")>();
  return {
    ...real,
    async *decryptStream(...args: Parameters<typeof real.decryptStream>) {
      decryption.opened++;
      try {
        yield* real.decryptStream(...args);
      } finally {
        decryption.closed++;
      }
    },
  };
});

const NOW = Date.parse("2026-06-01T00:00:00Z");
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const FOUNDRY = { version: "1.2.3", commit: null };

let root: string;
let home: string;
let out: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "data-bundle-"));
  home = join(root, "home");
  out = join(root, "bundle.tar");
  put("config.yaml", "token: secret\n");
  put("users.json", "[]");
  put("repos.json", "[]");
  put("flows/a.yaml", "name: a\n");
  put("queue.json", "[]");
  put("heartbeat.json", "{}");
  put("stray.txt", "unknown");
  put("audit.jsonl", `${JSON.stringify({ time: ago(100) })}\n`);
  put("usage/usage-x.jsonl", `${JSON.stringify({ time: ago(2) })}\n`);
  put("runs/old/run.json", JSON.stringify({ startedAt: ago(120) }));
  put("runs/new/run.json", JSON.stringify({ startedAt: ago(1) }));
  put("runs/new/workspace/f", "w");
  put("outside.txt", "outside", root);
  symlinkSync(join(root, "outside.txt"), join(home, "flows/link"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(rel: string, text: string, base = home) {
  mkdirSync(join(base, rel, ".."), { recursive: true });
  writeFileSync(join(base, rel), text);
}
const SEL: Selection = { version: 1, history: { runs: "90d", audit: "30d", usage: "7d", telemetry: "none", digests: "none", findings: "none" }, state: true, rebuildable: false };
const options = (over: Partial<BundleOptions> = {}): BundleOptions => ({ home, out, selection: SEL, stateIncluded: true, now: NOW, foundry: FOUNDRY, host: "box", ...over });

async function members(file: string) {
  const list = [];
  for await (const m of readTar(createReadStream(file), { keep: (x) => x.path === MANIFEST_NAME })) list.push(m);
  return list;
}
const leftovers = () => readdirSync(root).filter((n) => n.endsWith(".tmp"));

describe("writeBundle", () => {
  it("takes essentials, drained state and history in range, and leaves the rest out", async () => {
    const r = await writeBundle(options());
    const list = await members(out);
    expect(list.map((m) => m.path)).toEqual([
      "manifest.json", "data/flows/a.yaml", "data/queue.json", "data/repos.json", "data/runs/new/run.json", "data/usage/usage-x.jsonl",
    ]);
    expect(r.check.ok).toBe(true);
    expect(leftovers()).toEqual([]);
    const m = JSON.parse(list[0]!.content!.toString()) as Manifest;
    expect(m).toMatchObject({ format: 1, encrypted: false, foundry: FOUNDRY, source: { host: "box", dataFolder: resolve(home) }, selection: SEL });
    expect(m.items).toContainEqual(expect.objectContaining({ id: "repos.json", schema: CATALOGUE.find((i) => i.id === "repos.json")!.schema.version }));
    expect(m.groups.essential.count).toBe(2);
    expect(m.files.find((f) => f.path === "repos.json")).toEqual({ path: "repos.json", size: 2, sha256: sha("[]") });
    expect(m.leftOut.map((l) => [l.path, l.reason])).toEqual([["config.yaml", "secret-not-encrypted"], ["users.json", "secret-not-encrypted"]]);
    expect(readFileSync(out).includes("token: secret")).toBe(false);
  });

  it("takes state only when it is included, workspaces only with rebuildable, and all or none of a history type", async () => {
    await writeBundle(options({ stateIncluded: false }));
    expect((await members(out)).map((m) => m.path)).not.toContain("data/queue.json");
    await writeBundle(options({ selection: { ...SEL, rebuildable: true } }));
    expect((await members(out)).map((m) => m.path)).toContain("data/runs/new/workspace/f");
    await writeBundle(options({ selection: { ...SEL, history: { ...SEL.history, audit: "all", runs: "none" } } }));
    const paths = (await members(out)).map((m) => m.path);
    expect(paths).toContain("data/audit.jsonl");
    expect(paths.some((p) => p.startsWith("data/runs/"))).toBe(false);
  });

  it("keeps the permission bits of executable and private files", async () => {
    chmodSync(join(home, "flows/a.yaml"), 0o755);
    chmodSync(join(home, "repos.json"), 0o600);
    await writeBundle(options());
    const modes = Object.fromEntries((await members(out)).map((m) => [m.path, m.mode]));
    expect(modes["data/flows/a.yaml"]).toBe(0o755);
    expect(modes["data/repos.json"]).toBe(0o600);
  });

  it("fails with the path when a selected file disappears before it is hashed", async () => {
    await expect(
      writeBundle(options({ hook: (stage) => {
        if (stage === "collected") rmSync(join(home, "flows/a.yaml"));
      } })),
    ).rejects.toThrow(/flows\/a\.yaml disappeared/);
    expect(existsSync(out)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("writes empty files", async () => {
    put("flows/empty.yaml", "");
    await writeBundle(options());
    const m = (await members(out)).find((x) => x.path === "data/flows/empty.yaml");
    expect(m).toMatchObject({ size: 0, sha256: sha("") });
  });

  it("fails and leaves nothing when a byte of the finished bundle is changed", async () => {
    await expect(
      writeBundle(options({ hook: (stage, tmp) => {
        if (stage !== "written") return;
        const b = readFileSync(tmp);
        b[b.indexOf(Buffer.from("name: a")) + 1] ^= 1;
        writeFileSync(tmp, b);
      } })),
    ).rejects.toMatchObject({ message: "the check of the bundle failed", problems: [expect.stringContaining("flows/a.yaml: SHA-256 differs")] });
    expect(existsSync(out)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("fails when a file grows, shrinks or is replaced between the two passes, and keeps an existing bundle", async () => {
    writeFileSync(out, "old bundle");
    for (const change of [() => writeFileSync(join(home, "flows/a.yaml"), "name: a\nmore\n"), () => writeFileSync(join(home, "flows/a.yaml"), "n"), () => { rmSync(join(home, "flows/a.yaml")); put("flows/a.yaml", "name: b\n"); }]) {
      await expect(writeBundle(options({ hook: (stage) => { if (stage === "hashed") change(); } }))).rejects.toThrow(/changed while it was exported/);
      expect(readFileSync(out, "utf8")).toBe("old bundle");
      expect(leftovers()).toEqual([]);
      put("flows/a.yaml", "name: a\n");
    }
  });

  it("does not follow a folder swapped for a link, and does not export what it points to", async () => {
    const elsewhere = join(root, "elsewhere");
    put("a.yaml", "stolen", elsewhere);
    await expect(
      writeBundle(options({ hook: (stage) => {
        if (stage !== "collected") return;
        renameSync(join(home, "flows"), join(root, "flows-moved"));
        symlinkSync(elsewhere, join(home, "flows"));
      } })),
    ).rejects.toThrow(/folder above it changed/);
    expect(existsSync(out)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("removes only a temporary file it made itself", async () => {
    const tmp = `${out}.${process.pid}.tmp`;
    writeFileSync(tmp, "not mine");
    await expect(writeBundle(options())).rejects.toThrow(/cannot be created/);
    expect(readFileSync(tmp, "utf8")).toBe("not mine");
  });

});

describe("the drain, cancel and the last confirmation (#1098)", () => {
  const drain = { server: true, at: ago(0), drained: true, waitMinutes: 10, finished: ["r1"], stopped: ["r2"] };

  it("records the drain in the manifest, and refuses a bad one when read", async () => {
    const r = await writeBundle(options({ drain }));
    expect(r.manifest.drain).toEqual(drain);
    expect(r.check.ok).toBe(true);
    expect(parseManifest(JSON.parse(JSON.stringify(r.manifest))).drain).toEqual(drain);
    expect(() => parseManifest({ ...r.manifest, drain: { ...drain, stopped: [1] } })).toThrow('"drain" is not valid');
  });

  it("leaves nothing new when the confirmation fails, and keeps an existing file", async () => {
    writeFileSync(out, "old");
    const lost = async () => {
      throw new Error("the hold was lost");
    };
    await expect(writeBundle(options({ beforeRename: lost }))).rejects.toThrow("the hold was lost");
    expect(readFileSync(out, "utf8")).toBe("old");
    expect(leftovers()).toEqual([]);
  });

  it.each(["hashed", "written", "confirm"])("keeps an existing file when it is cancelled at %s", async (at) => {
    writeFileSync(out, "old");
    const aborter = new AbortController();
    const abortAt = (stage: string) => {
      if (stage === at) aborter.abort();
    };
    const promise = writeBundle(options({ signal: aborter.signal, hook: abortAt, beforeRename: async () => abortAt("confirm") }));
    await expect(promise).rejects.toThrow("cancelled");
    expect(readFileSync(out, "utf8")).toBe("old");
    expect(leftovers()).toEqual([]);
  });
});

describe("checkBundle", () => {
  const file = (path: string, text: string): TarEntry => ({ path, type: "file", size: Buffer.byteLength(text), content: Buffer.from(text) });
  const manifestFor = (files: Record<string, string>): { entry: TarEntry; manifest: Manifest } => {
    const manifest = buildManifest({
      createdAt: ago(0), foundry: FOUNDRY, source: { host: "h", dataFolder: "/x" }, selection: DEFAULT_SELECTION as Selection, leftOut: [],
      files: Object.entries(files).map(([path, text]) => ({ path, size: Buffer.byteLength(text), sha256: sha(text), id: path, schema: 1, group: "essential" as const })),
    });
    return { manifest, entry: file(MANIFEST_NAME, JSON.stringify(manifest)) };
  };
  async function bundle(entries: TarEntry[]): Promise<string> {
    const target = join(root, "x.tar");
    const parts: Buffer[] = [];
    for await (const b of writeTar(entries)) parts.push(b);
    writeFileSync(target, Buffer.concat(parts));
    return target;
  }

  it("accepts a bundle that matches", async () => {
    const { entry } = manifestFor({ "a": "one" });
    expect(await checkBundle(await bundle([entry, file(`${DATA_PREFIX}a`, "one")]))).toMatchObject({ ok: true, files: 1, bytes: 3, problems: [] });
  });

  it("reports a changed byte, a missing member, an extra member, a duplicate and a manifest that is not first", async () => {
    const { entry } = manifestFor({ a: "one", b: "two" });
    expect((await checkBundle(await bundle([entry, file("data/a", "ONE"), file("data/b", "two")]))).problems).toEqual(["a: SHA-256 differs from the manifest"]);
    expect((await checkBundle(await bundle([entry, file("data/a", "one")]))).problems).toEqual(["b: in the manifest but not in the bundle"]);
    expect((await checkBundle(await bundle([entry, file("data/a", "one"), file("data/b", "two"), file("data/c", "x")]))).problems).toEqual(["data/c: in the bundle but not in the manifest"]);
    expect((await checkBundle(await bundle([entry, file("data/a", "one"), file("data/a", "one"), file("data/b", "two")]))).problems).toEqual(["data/a: twice in the bundle"]);
    expect((await checkBundle(await bundle([file("data/a", "one"), file("data/b", "two"), entry]))).problems).toEqual(["manifest.json is not the first member"]);
    expect((await checkBundle(await bundle([entry, file("data/a", "on"), file("data/b", "two")]))).problems[0]).toBe("a: size differs (manifest 3, bundle 2)");
  });

  it("reports a cut-off file and a missing file as one problem", async () => {
    const { entry } = manifestFor({ a: "one" });
    const target = await bundle([entry, file("data/a", "one")]);
    writeFileSync(target, readFileSync(target).subarray(0, 900));
    const r = await checkBundle(target);
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatch(/^the bundle cannot be read/);
    expect((await checkBundle(join(root, "none.tar"))).problems[0]).toBe("the bundle cannot be read: ENOENT");
  });
});

const PASS = "a long test passphrase";
const KDF = { logN: 14, r: 8, p: 1 };

async function collect(parts: AsyncIterable<Buffer>): Promise<Buffer> {
  const all: Buffer[] = [];
  for await (const p of parts) all.push(p);
  return Buffer.concat(all);
}
async function* one(b: Buffer) {
  yield b;
}

describe("an encrypted bundle", () => {
  const encrypted = (clear: Buffer) => collect(encryptStream(one(clear), PASS, { kdf: KDF }));
  const problemsOf = async (bytes: Buffer) => {
    writeFileSync(out, bytes);
    decryption.opened = decryption.closed = 0;
    const r = await checkBundle(out, { passphrase: PASS });
    expect([decryption.opened, decryption.closed]).toEqual([1, 1]);
    return r.problems;
  };

  it("takes the secrets, hides them, and is checked with the passphrase only", async () => {
    const r = await writeBundle(options({ passphrase: PASS }));
    expect(r.check.ok).toBe(true);
    const bytes = readFileSync(out);
    expect(bytes.subarray(0, 8).toString()).toBe("SCFCRYPT");
    expect(bytes.includes("token: secret")).toBe(false);
    expect(bytes.includes(PASS)).toBe(false);
    const list = [];
    for await (const m of readTar(decryptStream(createReadStream(out), PASS), { keep: (x) => x.path === MANIFEST_NAME })) list.push(m);
    expect(list.map((m) => m.path)).toEqual(expect.arrayContaining(["data/config.yaml", "data/users.json"]));
    const m = parseManifest(JSON.parse(list[0]!.content!.toString()));
    expect(m).toMatchObject({ encrypted: true, encryption: { cipher: "aes-256-gcm", kdf: "scrypt" }, leftOut: [] });

    expect((await checkBundle(out, { passphrase: "another passphrase" })).problems).toEqual([DECRYPT_FAILED]);
    expect((await checkBundle(out)).ok).toBe(false);
    await writeBundle(options());
    expect((await checkBundle(out, { passphrase: PASS })).problems).toEqual([DECRYPT_FAILED]);
  });

  it("authenticates what comes after the tar end marker, and closes the decryption on every path", async () => {
    await writeBundle(options({ passphrase: PASS }));
    const tar = await collect(decryptStream(createReadStream(out), PASS));
    const longer = Buffer.concat([tar, Buffer.alloc(2 * CHUNK + 100)]);
    const good = await encrypted(longer);
    expect(await problemsOf(good)).toEqual([]);
    const flipped = Buffer.from(good);
    flipped[flipped.length - 20]! ^= 1;
    expect(await problemsOf(flipped)).toEqual([DECRYPT_FAILED]);
    const lastChunk = (longer.length % CHUNK) + 16;
    expect(await problemsOf(good.subarray(0, good.length - lastChunk))).toEqual([DECRYPT_FAILED]);
    expect(await problemsOf(good.subarray(0, good.length - 1))).toEqual([DECRYPT_FAILED]);
    // an authentic file that holds a damaged tar, with chunks still unread
    expect((await problemsOf(await encrypted(Buffer.alloc(3 * CHUNK, 1))))[0]).toMatch(/^the bundle cannot be read/);
  });
});

describe("parseManifest and encryption", () => {
  it("wants the encryption names exactly when the bundle is encrypted", () => {
    const m = buildManifest({ createdAt: ago(0), foundry: FOUNDRY, source: { host: "h", dataFolder: "/x" }, selection: DEFAULT_SELECTION as Selection, files: [], leftOut: [] });
    const encryption = { cipher: "aes-256-gcm", kdf: "scrypt" };
    expect(m).not.toHaveProperty("encryption");
    expect(parseManifest({ ...m, encrypted: true, encryption }).encrypted).toBe(true);
    expect(() => parseManifest({ ...m, encrypted: true })).toThrow(/encryption/);
    expect(() => parseManifest({ ...m, encryption })).toThrow(/encryption/);
  });
});

// Writes one bundle fixture for the round-trip tests (#1046): tests/fixtures/bundles/<version>-<name>.tar[.enc].
// Add one for every release; never change or remove an old one (the tests import them all, so the migrators are tested
// forward). The data is made up (tests/data-samples.ts) and the folders of this computer are replaced by /Users/example.
//
//   npx tsx scripts/make-bundle-fixture.ts <name> [--encrypt]
//   npx tsx scripts/make-bundle-fixture.ts <name> --from <checkout of an older release> [--encrypt] [--old-schemas]
//
// `--old-schemas`: the data of a long-used install, with files that still have their first schema version.
// An older release: `git archive <tag> package.json src | tar -x -C <folder>`, then link node_modules into <folder>.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { ago, NOW, USER_ID, writeSamples } from "../tests/data-samples.js";

/** A made-up value for made-up data: it protects nothing. */
const PASSPHRASE = "fixture bundle passphrase";
const NEUTRAL = "/Users/example";
const OUT = resolve(import.meta.dirname, "../tests/fixtures/bundles");

const args = process.argv.slice(2);
const name = args[0];
const encrypt = args.includes("--encrypt");
const oldSchemas = args.includes("--old-schemas");
const from = args.includes("--from") ? resolve(args[args.indexOf("--from") + 1]!) : resolve(import.meta.dirname, "..");
if (!name || !/^[a-z0-9.-]+$/.test(name)) throw new Error("usage: make-bundle-fixture.ts <name> [--from <checkout>] [--encrypt] [--old-schemas]");

const load = (file: string) => import(pathToFileURL(join(from, "src/data", file)).href);
const [{ writeBundle }, { writeTar, readTar }] = await Promise.all([load("bundle.ts"), load("tar.ts")]);
const crypt = encrypt ? await load("crypt.ts") : undefined;
const version = JSON.parse(readFileSync(join(from, "package.json"), "utf8")).version as string;
const out = join(OUT, `${version}-${name}.tar${encrypt ? ".enc" : ""}`);
if (existsSync(out)) throw new Error(`${out} is there already: a fixture is never changed`);

const root = realpathSync(mkdtempSync(join(tmpdir(), "bundle-fixture-")));
try {
  const folders = { user: join(root, "home"), data: join(root, "home", ".spaghetti-code-foundry") };
  writeSamples(folders);
  if (oldSchemas) {
    writeFileSync(join(folders.data, "repos.json"), `${JSON.stringify({ version: 1, repos: { [USER_ID]: ["example/app"] } })}\n`);
    writeFileSync(join(folders.data, "telemetry/events-2026-05-31.jsonl"), `${JSON.stringify({ version: 1, time: ago(1) })}\n`);
  }
  const whole = join(root, "bundle.tar");
  await writeBundle({
    home: folders.data, out: whole, now: NOW, stateIncluded: true, host: "oldmac", userHome: folders.user,
    selection: { version: 1, history: { runs: "all", audit: "all", usage: "all", telemetry: "all", digests: "all", findings: "all" }, state: true, rebuildable: true },
    foundry: { version, commit: null }, ...(encrypt ? { passphrase: PASSPHRASE } : {}),
  });

  // the folders of this computer never reach the repository
  const neutral = (text: string) => text.replaceAll(folders.user, NEUTRAL).replaceAll(root, NEUTRAL);
  const stream = createReadStream(whole);
  const members: { path: string; bytes: Buffer; mode: number; mtime: number }[] = [];
  const plain = encrypt ? crypt.decryptStream(stream, PASSPHRASE) : stream;
  for await (const m of readTar(plain, { keep: () => true })) {
    members.push({ path: m.path, bytes: Buffer.from(neutral(m.content.toString("utf8"))), mode: m.mode, mtime: m.mtime });
  }
  stream.destroy();
  const manifest = JSON.parse(members[0]!.bytes.toString("utf8"));
  for (const file of manifest.files) {
    const bytes = members.find((m) => m.path === `data/${file.path}`)!.bytes;
    file.size = bytes.length;
    file.sha256 = createHash("sha256").update(bytes).digest("hex");
  }
  members[0]!.bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);

  mkdirSync(OUT, { recursive: true });
  const tar = writeTar(members.map((m) => ({ path: m.path, type: "file", size: m.bytes.length, content: m.bytes, mode: m.mode, mtime: m.mtime })));
  await pipeline(Readable.from(encrypt ? crypt.encryptStream(tar, PASSPHRASE) : tar), createWriteStream(out, { flags: "wx" }));
  console.log(`${out}: ${manifest.files.length} files`);
} finally {
  rmSync(root, { recursive: true, force: true });
}

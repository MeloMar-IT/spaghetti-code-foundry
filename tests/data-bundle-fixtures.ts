// The bundle fixtures of earlier Foundry versions (#1046), and the check of one import of each. Used by
// tests/data-roundtrip-rules.test.ts and tests/large/data-roundtrip.test.ts.
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect } from "vitest";
import { decryptStream } from "../src/data/crypt.js";
import { CATALOGUE, matchItem } from "../src/data/catalogue.js";
import { importBundle, type ImportPlan } from "../src/data/import.js";
import { isImportPaused } from "../src/data/import-pause.js";
import { parseManifest, type Manifest } from "../src/data/manifest.js";
import { readTar } from "../src/data/tar.js";
import { readFindings } from "../src/monitor/findings.js";
import { readIncidents } from "../src/monitor/incidents.js";
import { AGES } from "./data-samples.js";

export const FIXTURE_DIR = resolve(import.meta.dirname, "fixtures/bundles");
/** As in scripts/make-bundle-fixture.ts: it protects made-up data only. */
export const FIXTURE_PASSPHRASE = "fixture bundle passphrase";
const OLD_HOME = "/Users/example";
/** Records of an unfinished change: the import completes or undoes the change and keeps no file (#1663, #1818). */
const SETTLED = new Set(["sonar-hold.pending.json", "repo-signing.pending.json"]);

export const fixtureNames = (): string[] => readdirSync(FIXTURE_DIR).filter((n) => /\.tar(\.enc)?$/.test(n)).sort();

/** The fixtures among `names` that are made for `version`: the rule that every release keeps one (#1046, #2083). */
export const fixturesOfVersion = (names: string[], version: string): string[] => names.filter((n) => n.startsWith(`${version}-`) && /\.tar(\.enc)?$/.test(n));

/** The manifest and the files of a fixture, as they are in the bundle. */
export async function fixtureContents(name: string): Promise<{ manifest: Manifest; files: Map<string, Buffer> }> {
  const stream = createReadStream(join(FIXTURE_DIR, name));
  const files = new Map<string, Buffer>();
  let manifest: Manifest | undefined;
  for await (const m of readTar(name.endsWith(".enc") ? decryptStream(stream, FIXTURE_PASSPHRASE) : stream, { keep: () => true })) {
    if (m.path === "manifest.json") manifest = parseManifest(JSON.parse(m.content!.toString("utf8")));
    else files.set(m.path.slice("data/".length), m.content!);
  }
  stream.destroy();
  return { manifest: manifest!, files };
}

/** Imports one fixture into an empty folder and checks that all of it arrives in the shape of this version. */
export async function checkFixtureImport(name: string, version: string): Promise<ImportPlan> {
  const root = mkdtempSync(join(tmpdir(), "bundle-fixture-import-"));
  try {
    const user = join(root, "new-user");
    const home = join(root, "elsewhere", "foundry");
    // the checkout that is on the new computer; the others of the fixture are not
    mkdirSync(join(user, "code/app"), { recursive: true });
    const { manifest, files } = await fixtureContents(name);
    const plan = await importBundle({ bundle: join(FIXTURE_DIR, name), home, userHome: user, version, passphrase: FIXTURE_PASSPHRASE });

    // everything arrives; a file this Foundry no longer knows would be listed here
    expect(plan.leftOut.filter((l) => !/^(hooks|tested-v2)\//.test(l.path))).toEqual([]);
    const left = new Set(plan.leftOut.map((l) => l.path));
    const gone = manifest.files.map((f) => f.path).filter((p) => !left.has(p) && !existsSync(join(home, p)));
    // only a settled record may be gone; any other file that is missing is a failure
    expect(gone.filter((p) => !SETTLED.has(p))).toEqual([]);
    expect(plan.added.files).toBe(manifest.files.length - left.size);
    expect(isImportPaused(home)).toBe(true);

    for (const [path, bytes] of files) {
      if (left.has(path) || (SETTLED.has(path) && !existsSync(join(home, path)))) continue;
      const item = matchItem(path, "file")!;
      const now = readFileSync(join(home, path));
      // only the files that name paths or have an older schema change
      const mayChange = path === "config.yaml" || path.endsWith("/run.json") || (!path.includes("/") && path.endsWith(".json")) || item.schema.version > 1;
      if (!mayChange) expect(now.equals(bytes), path).toBe(true);
      if (item.schema.field === "version" && path.endsWith(".json")) expect(JSON.parse(now.toString("utf8")).version, path).toBe(item.schema.version);
      if (path.startsWith("telemetry/")) {
        for (const line of now.toString("utf8").split("\n").filter(Boolean)) expect(JSON.parse(line).version, path).toBe(CATALOGUE.find((i) => i.id === item.id)!.schema.version);
      }
      if (path.endsWith("/run.json")) {
        const run = JSON.parse(now.toString("utf8")) as { runDir: string; workdir: string };
        expect(run.runDir, path).toBe(join(home, path.slice(0, -"/run.json".length)));
        expect(run.workdir, path).toBe(join(run.runDir, "workspace"));
      }
    }
    const repos = JSON.parse(readFileSync(join(home, "repos.json"), "utf8")) as { repos: { url: string }[] };
    expect(repos.repos.length).toBeGreaterThan(0);
    for (const r of repos.repos) expect(r.url.startsWith(OLD_HOME), r.url).toBe(false);

    // today's readers read what the old version wrote
    // (a version from before such a file existed has none in its bundle)
    const findings = readFindings(join(home, "monitor-findings.json"));
    const incidents = readIncidents(join(home, "monitor-incidents.json"));
    expect([findings.broken, findings.findings.length]).toEqual([false, files.has("monitor-findings.json") ? AGES.length : 0]);
    expect([incidents.broken, incidents.file.incidents.length]).toEqual([false, files.has("monitor-incidents.json") ? AGES.length : 0]);
    return plan;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

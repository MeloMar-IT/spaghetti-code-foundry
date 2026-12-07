// The round trip of a move or backup (#1046): a data folder with every item of the catalogue is exported with each kind
// of selection, imported into a folder on other paths, and compared with the source. The bundle fixtures of earlier
// versions are imported too. In the large lane, so `npm run test:large` and the update rehearsal run it. Temporary
// folders only: no real data folder, Keychain or GitHub.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeBundle } from "../../src/data/bundle.js";
import type { CatalogueItem, HistoryType } from "../../src/data/catalogue.js";
import { importBundle } from "../../src/data/import.js";
import { importPause } from "../../src/data/import-pause.js";
import { readInstall } from "../../src/data/install.js";
import { readRedoList } from "../../src/data/redo-list.js";
import { DEFAULT_SELECTION, HISTORY_TYPES, type Keep, type Selection } from "../../src/data/selection.js";
import { VERBATIM_FILES } from "../../src/home-migrate.js";
import { checkFixtureImport, fixtureNames } from "../data-bundle-fixtures.js";
import { AGES, APP, dataSamples, INSTALL_ID, LOST, MAPPED, NOW, runName, RUN_ROOTS, writeSamples, type Sample } from "../data-samples.js";

const PASS = "correct horse battery";
const version = (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string }).version;

const every = (keep: Keep) => Object.fromEntries(HISTORY_TYPES.map((t) => [t, keep])) as Record<HistoryType, Keep>;
const selection = (keep: Keep, o: Partial<Selection> = {}): Selection => ({ version: 1, history: every(keep), state: true, rebuildable: true, ...o });

interface Case {
  name: string;
  selection: Selection;
  plain?: true;
}
const CASES: Case[] = [
  { name: "everything", selection: selection("all") },
  { name: "everything, not encrypted", selection: selection("all"), plain: true },
  { name: "the default choice", selection: { ...DEFAULT_SELECTION } },
  { name: "7 days", selection: selection("7d") },
  { name: "30 days", selection: selection("30d") },
  { name: "90 days", selection: selection("90d") },
  { name: "no history, no state, no workspaces", selection: selection("none", { state: false, rebuildable: false }) },
  { name: "no state", selection: selection("all", { state: false }) },
  { name: "no workspaces and caches", selection: selection("all", { rebuildable: false }) },
  { name: "a choice per type", selection: { version: 1, history: { runs: "30d", audit: "7d", usage: "90d", telemetry: "all", digests: "none", findings: "7d" }, state: true, rebuildable: true } },
];

// ---- what must arrive, said again here so that a change of the export or import rules is noticed ----

const DAYS: Record<Keep, number> = { none: -1, "7d": 7, "30d": 30, "90d": 90, all: Infinity };
const inRange = (s: Selection, type: HistoryType, age: number) => age <= DAYS[s.history[type]];
const temporary = (i: CatalogueItem) => i.path.startsWith("**/") || /\.tmp($|-)/.test(i.path);

function chosen(s: Selection, i: CatalogueItem): boolean {
  switch (i.kind) {
    case "essential":
      return true;
    case "state":
      return s.state;
    case "history":
      return s.history[i.history!.type] !== "none";
    case "cache":
      return s.rebuildable && !temporary(i);
    case "machine":
      return s.rebuildable && /\/workspace$/.test(i.id);
    case "lock":
      return false;
  }
}

/** The field that holds the time of each record of a log or document. */
function recordField(sample: Sample): string | undefined {
  const h = sample.item.history;
  return h && !sample.run && h.time !== "file-name" ? h.time : undefined;
}

type Rec = Record<string, unknown>;
function recordsOf(sample: Sample): Rec[] {
  if (sample.path.endsWith(".jsonl")) return sample.text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Rec);
  return Object.values(JSON.parse(sample.text) as Rec).find(Array.isArray) as Rec[];
}
const ageOf = (r: Rec) => r.n as number;

/** In the bundle: chosen, not a secret in the open, and with something in range. */
function bundled(s: Selection, sample: Sample, plain: boolean): boolean {
  const i = sample.item;
  if (sample.link || !chosen(s, i) || (plain && i.sensitivity === "secret")) return false;
  if (sample.run && !inRange(s, "runs", sample.age!)) return false;
  if (recordField(sample)) return recordsOf(sample).some((r) => inRange(s, i.history!.type, ageOf(r))) || s.history[i.history!.type] === "all";
  if (i.history?.time === "file-name") return inRange(s, i.history.type, sample.age!);
  return true;
}
const arrives = (s: Selection, sample: Sample, plain: boolean) => bundled(s, sample, plain) && !/^(hooks|tested-v2)\//.test(sample.path);

// ---- the two computers ----

const root = realpathSync(mkdtempSync(join(tmpdir(), "data-roundtrip-")));
const source = { user: join(root, "old-mac/alex"), data: join(root, "old-mac/alex/.spaghetti-code-foundry") };
const target = { user: join(root, "new-mac/sam"), tool: join(root, "new-mac/disk/tool") };
const samples = dataSamples(source);
const trapped = join(root, "outside-calls");
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  writeSamples(source, samples);
  mkdirSync(join(target.user, "code/app"), { recursive: true });
  mkdirSync(join(target.user, "tools"), { recursive: true });
  mkdirSync(target.tool, { recursive: true });
  // a `gh` or `security` that would be called leaves a trace
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const tool of ["gh", "security"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\necho ${tool} >> '${trapped}'\nexit 1\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  const env = { HOME: join(root, "user-home"), FACTORY_HOME: join(root, "factory-home"), FACTORY_GH_BIN: join(bin, "gh"), SCF_SECURITY_BIN: join(bin, "security"), PATH: `${bin}:${process.env.PATH}` };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join("/"))
    .sort();
}

describe("round trip", () => {
  it.each(CASES)("$name", async ({ name, selection: s, plain }) => {
    const at = join(root, "cases", name.replace(/\W+/g, "-"));
    const bundle = join(at, "bundle.tar");
    const home = join(at, "foundry-data");
    mkdirSync(at, { recursive: true });
    const redo = [{ id: "git" as const, required: true, version: "2.50.0" }];
    const { manifest } = await writeBundle({
      home: source.data, out: bundle, selection: s, stateIncluded: s.state, now: NOW, userHome: source.user, host: "oldmac",
      foundry: { version, commit: null }, redo, ...(plain ? {} : { passphrase: PASS }),
    });
    const plan = await importBundle({ bundle, home, userHome: target.user, maps: [[join(source.user, "work/tool"), target.tool]], passphrase: PASS, version, now: NOW });

    // ---- counts
    const inBundle = samples.filter((x) => bundled(s, x, !!plain));
    const expected = samples.filter((x) => arrives(s, x, !!plain));
    expect(manifest.files.map((f) => f.path).sort()).toEqual(inBundle.map((x) => x.path).sort());
    const perItem = new Map<string, number>();
    for (const x of inBundle) perItem.set(x.item.id, (perItem.get(x.item.id) ?? 0) + 1);
    expect(Object.fromEntries(manifest.items.map((i) => [i.id, i.count]))).toEqual(Object.fromEntries(perItem));
    expect(plan.added.files).toBe(expected.length);
    expect(plan.leftOut.length).toBe(inBundle.length - expected.length);
    expect(filesIn(home)).toEqual([...expected.map((x) => x.path), "import-pause.json", "install.json", "redo-list.json"].sort());

    // ---- ranges
    for (const type of HISTORY_TYPES) {
      const of = samples.filter((x) => x.item.history?.type === type && !(plain && x.item.sensitivity === "secret"));
      const ages = type === "runs"
        ? RUN_ROOTS.flatMap(() => [...AGES])
        : of.flatMap((x) => (recordField(x) ? recordsOf(x).map(ageOf) : [x.age!]));
      const kept = ages.filter((age) => inRange(s, type, age)).length;
      expect(manifest.history![type].keep, type).toBe(s.history[type]);
      expect(manifest.history![type].records, type).toEqual(s.history[type] === "none" ? null : { kept, dropped: ages.length - kept });
    }

    // ---- contents and rewritten paths
    const moved = (text: string) => text.replaceAll(source.data, home);
    for (const x of expected) {
      const got = readFileSync(join(home, x.path), "utf8");
      if (x.path === "config.yaml") {
        expect(got).toContain("# my settings");
        expect(got).toContain(join(target.user, "tools"));
        expect(got).not.toContain(source.user);
      } else if (x.path === "repos.json") {
        const urls = Object.fromEntries((JSON.parse(got) as { repos: { id: string; url: string }[] }).repos.map((r) => [r.id, r.url]));
        expect(urls).toEqual({ [APP]: join(target.user, "code/app"), [MAPPED]: target.tool });
      } else if (x.path === "repo-watchers.json") {
        expect((JSON.parse(got) as { watchers: { repoId: string }[] }).watchers.map((w) => w.repoId)).toEqual([APP, MAPPED]);
      } else if (x.path === "queue.json") {
        const jobs = JSON.parse(got) as { runId: string; job: { repo?: string }; repoLock?: string }[];
        // a resume job stays only when its run came along
        const resumes = [...AGES.map((age) => ["run", age] as const), ["team", 1] as const].filter(([, age]) => inRange(s, "runs", age)).map(([n, age]) => runName(n, age));
        expect(jobs.map((j) => j.runId)).toEqual([...resumes, "q-app"]);
        expect(jobs.at(-1)).toMatchObject({ job: { repo: join(target.user, "code/app") }, repoLock: `code:${join(target.user, "code/app")}` });
      } else if (x.path.endsWith("/run.json")) {
        const run = JSON.parse(got) as { runDir: string; workdir: string; repo: string };
        const before = JSON.parse(x.text) as { repo: string };
        expect(run).toMatchObject({
          ...(JSON.parse(x.text) as object),
          runDir: join(home, x.run!),
          workdir: join(home, x.run!, "workspace"),
          repo: before.repo.endsWith("work/tool") ? target.tool : join(target.user, "code/app"),
        });
      } else if (recordField(x)) {
        const records = recordsOf(x);
        const kept = records.filter((r) => inRange(s, x.item.history!.type, ageOf(r)));
        if (x.path.endsWith(".jsonl")) {
          // the kept lines are the same bytes
          expect(got, x.path).toBe(x.text.split("\n").filter((l) => l && inRange(s, x.item.history!.type, ageOf(JSON.parse(l) as Rec))).map((l) => `${l}\n`).join(""));
        } else {
          const whole = JSON.parse(moved(x.text)) as Rec;
          const key = Object.keys(whole).find((k) => Array.isArray(whole[k]))!;
          whole[key] = (whole[key] as Rec[]).filter((r) => kept.some((k) => k.n === r.n));
          expect(JSON.parse(got), x.path).toEqual(whole);
        }
      } else if (!x.path.includes("/") && x.path.endsWith(".json") && !VERBATIM_FILES.includes(x.path)) {
        expect(got, x.path).toBe(moved(x.text));
      } else {
        expect(got, x.path).toBe(x.text);
      }
    }

    // ---- what the import adds, and what it reports
    expect(importPause(home)).toMatchObject({ host: "oldmac", version });
    expect(readRedoList(home)).toEqual(redo);
    const install = readInstall(home)!;
    expect(install.id).not.toBe(INSTALL_ID);
    expect(install.from).toEqual({ id: INSTALL_ID, name: "oldmac" });
    expect(plan.paths).toContainEqual(expect.objectContaining({ where: "the data folder", from: source.data, to: home }));
    expect(plan.unmapped.map((u) => u.path)).toContain(join(source.user, "code/lost"));
    expect(plan.unmapped.map((u) => u.path)).not.toContain(join(source.user, "work/tool"));
    expect(readFileSync(join(home, "repos.json"), "utf8")).not.toContain(LOST);
  });

  it("leaves the source as it was", () => {
    for (const x of samples) if (!x.link) expect(readFileSync(join(source.data, x.path), "utf8"), x.path).toBe(x.text);
    expect(filesIn(source.data)).toEqual(samples.map((x) => x.path).sort());
  });
});

describe("bundle fixtures of earlier versions", () => {
  it.each(fixtureNames())("imports %s", async (name) => {
    await checkFixtureImport(name, version);
  });
});

describe("the real computer", () => {
  it("is not touched: temporary home and data folder, and no call to gh or the Keychain", () => {
    for (const name of ["HOME", "FACTORY_HOME"]) expect(process.env[name]!.startsWith(root + sep), name).toBe(true);
    expect(process.env.SCF_HOME).toBeUndefined();
    expect(existsSync(trapped)).toBe(false);
  });
});

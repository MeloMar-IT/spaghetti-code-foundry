// A data folder with something of every item of the catalogue, for the round-trip tests (#1046) and for the bundle
// fixtures that `scripts/make-bundle-fixture.ts` writes. Made-up data only. A new catalogue item gets a sample by itself;
// when its content matters to the export or the import, give it one in `textOf`.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CATALOGUE, type CatalogueItem } from "../src/data/catalogue.js";

export const NOW = Date.parse("2026-06-01T12:00:00Z");
/** How old the history records are, in days: inside 7 days, 30 days, 90 days and only inside "all". */
export const AGES = [1, 20, 60, 200] as const;

export const USER_ID = "11111111-1111-4111-8111-111111111111";
/** Local repositories: one found under the new home folder, one under `--map`, one that is not on the new computer. */
export const APP = "22222222-2222-4222-8222-222222222222";
export const MAPPED = "33333333-3333-4333-8333-333333333333";
export const LOST = "44444444-4444-4444-8444-444444444444";
export const INSTALL_ID = "0123456789abcdef0123456789abcdef";

export interface Folders {
  /** The home folder of the old computer. */
  user: string;
  /** The data folder. */
  data: string;
}

export interface Sample {
  item: CatalogueItem;
  /** Relative to the data folder. */
  path: string;
  text: string;
  /** The age in days of a whole file (a day file, or a file of a run folder). */
  age?: number;
  /** The run folder it is in. */
  run?: string;
  /** A symbolic link, not a file. */
  link?: true;
}

export const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
export const dayAgo = (days: number) => ago(days).slice(0, 10);

const byId = (id: string) => {
  const item = CATALOGUE.find((i) => i.id === id);
  if (!item) throw new Error(`no catalogue item ${id}`);
  return item;
};

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
const lines = (records: unknown[]) => records.map((r) => `${JSON.stringify(r)}\n`).join("");

/** The records of a log or a document, one per age. */
const records = (field: string, extra: (age: number) => object = () => ({}), ages: readonly number[] = AGES) =>
  ages.map((age) => ({ [field]: field === "day" ? dayAgo(age) : ago(age), n: age, ...extra(age) }));

export const repoRecords = (user: string) =>
  ([[APP, "code/app"], [MAPPED, "work/tool"], [LOST, "code/lost"]] as const).map(([id, rel]) => ({ id, owner: USER_ID, url: join(user, rel), method: "local", added: "2026-01-01T00:00:00.000Z" }));

/** The run folders, one per age in each place a run can be. */
export const RUN_ROOTS = [
  { prefix: "", root: "runs", name: "run" },
  { prefix: "", root: "workspaces/team-a/runs", name: "team" },
  { prefix: "archived-", root: "runs-archive", name: "old" },
] as const;

export const runName = (name: string, age: number) => `${name}-${age}d`;

function configText(f: Folders): string {
  return [
    "# my settings",
    "concurrency: 3",
    "sandbox:",
    `  user_read: [${join(f.user, "tools")}, ${join(f.user, "gone")}]`,
    "",
  ].join("\n");
}

function queueJobs(f: Folders) {
  return [
    ...AGES.map((age) => ({ runId: runName("run", age), job: { kind: "resume", runId: runName("run", age) } })),
    { runId: runName("team", 1), job: { kind: "resume", runId: runName("team", 1) } },
    { runId: "q-app", job: { kind: "run", repo: join(f.user, "code/app") }, repoLock: `code:${join(f.user, "code/app")}` },
    { runId: "q-lost", job: { kind: "run", repo: join(f.user, "code/lost") } },
  ];
}

/** The text of one named file. Anything else says which item it is; a JSON file also names a path in the data folder. */
function textOf(item: CatalogueItem, path: string, f: Folders): string {
  switch (item.id) {
    case "config.yaml":
      return configText(f);
    case "repos.json":
      return json({ version: 2, repos: repoRecords(f.user) });
    case "repo-watchers.json":
      return json({ version: 1, watchers: [APP, MAPPED, LOST].map((repoId) => ({ id: `w-${repoId.slice(0, 2)}`, repoId })) });
    case "queue.json":
      return json(queueJobs(f));
    case "users.json":
      return json({ version: 1, users: [], note: join(f.data, "kept-as-it-is") });
    case "install.json":
      return json({ version: 1, id: INSTALL_ID, quiet: {} });
    case "data-selection.json":
      return json({ version: 1, history: {}, state: true, rebuildable: false });
    case "audit.jsonl":
      return lines(records("time", () => ({ userId: USER_ID, by: "cli", action: "sign-in" })));
    case "monitor-log*.jsonl":
    case "monitor-repairs*.jsonl":
    case "step-stats*.jsonl":
      return lines(records("at"));
    case "monitor-findings.json":
      return json({ version: 1, findings: records("lastSeen", (age) => ({ detector: "sample", fingerprint: `f${age}`, severity: "minor", summary: "A made-up finding", firstSeen: ago(age), count: 1, gone: false, evidence: { file: join(f.data, "runs") } })) });
    case "monitor-incidents.json":
      return json({ version: 1, incidents: records("start", (age) => ({ id: String(age).padStart(12, "0"), kind: "self-update", subject: "sample", key: `i${age}`, summary: "A made-up incident", seenAt: ago(age), evidence: {} })), droppedBefore: ago(400) });
    case "monitor-incidents.product-faults.json":
      // a file of version 1 with a list of incidents (none), so today's reader does not call it broken
      return json({ version: 1, incidents: [] });
    case "monitor-incidents.recovery.json":
      // a file of version 1 with a list of entries (none), so today's reader does not call it broken
      return json({ version: 1, entries: [] });
    case "help-stats.json":
      return json({ version: 1, days: records("day") });
    default:
      break;
  }
  const key = item.schema.field ?? "version";
  if (path.endsWith(".json")) return json({ [key]: item.schema.version, of: item.id, folder: join(f.data, "somewhere") });
  return `a sample of ${item.id}\n`;
}

/** Names for the `*` of a pattern, where "x" would not do. */
const NAMES: Readonly<Record<string, string>> = {
  "config.yaml.before-watcher-move-*": "config.yaml.before-watcher-move-20260101",
  "codex-logins/*.json": "codex-logins/me.json",
};

const concrete = (pattern: string) => NAMES[pattern] ?? pattern.replace(/^\*\*\//, "").replaceAll("*", "x");

function runSamples(prefix: string, root: string, name: string, age: number, f: Folders): Sample[] {
  const id = runName(name, age);
  const run = `${root}/${id}`;
  const folder = join(f.data, run);
  const pattern = prefix ? "runs-archive/*" : "runs/*";
  const record = byId(`${prefix}${pattern}`);
  const repo = join(f.user, age === 20 ? "work/tool" : "code/app");
  const out: Sample[] = [
    { item: record, path: `${run}/run.json`, text: json({ runId: id, status: "stopped", startedAt: ago(age), repo, runDir: folder, workdir: join(folder, "workspace") }), age, run },
    { item: record, path: `${run}/evidence/summary.txt`, text: `made in ${f.data}\n`, age, run },
  ];
  for (const item of CATALOGUE) {
    const rel = item.id.startsWith(`${prefix}${pattern}/`) ? item.path.slice(pattern.length + 1) : undefined;
    if (rel === undefined) continue;
    const at = `${run}/${concrete(rel)}`;
    const path = item.type === "tree" ? `${at}/sample.txt` : at;
    out.push({ item, path, text: textOf(item, path, f), age, run });
  }
  return out;
}

const isRunItem = (i: CatalogueItem) => /^(archived-)?runs(-archive)?\/\*/.test(i.id);

/** What one history item holds, over several files. Undefined for any other item. */
function historySamples(item: CatalogueItem): Sample[] | undefined {
  const day = (path: (day: string) => string) => AGES.map((age): Sample => ({ item, path: path(dayAgo(age)), text: `${item.id} of ${dayAgo(age)}\n`, age }));
  switch (item.id) {
    case "digest/*-*-*.md":
      return day((d) => `digest/${d}.md`);
    case "docs/postmortems/*-*-*.md":
      return day((d) => `docs/postmortems/${d}-self-update-0123456789ab.md`);
    case "usage/usage-*.jsonl":
      return [
        { item, path: "usage/usage-2026-05.jsonl", text: lines(records("time")) },
        // nothing in this file is in a range of days
        { item, path: "usage/usage-2025-11.jsonl", text: lines(records("time", () => ({}), [200])) },
      ];
    case "telemetry/events-*.jsonl":
      return [{ item, path: "telemetry/events-2026-05-31.jsonl", text: lines(records("time", () => ({ version: 2 }))) }];
    default:
      return undefined;
  }
}

/**
 * Temporary copies of a file whose pattern has a `*`: a shorter pattern of the catalogue matches every name they could
 * have, so no file belongs to them.
 */
export const SHADOWED: readonly string[] = ["config.yaml.before-watcher-move-*", "monitor-guard.json.broken*", "notices.json.broken-*"].flatMap((source) => [
  `${source}.*.tmp`,
  `${source}.tmp-*`,
  `.${source}.*.tmp`,
]);

/** Every sample of a data folder: at least one for every item of the catalogue that a file can belong to. */
export function dataSamples(f: Folders): Sample[] {
  const out: Sample[] = [];
  for (const item of CATALOGUE) {
    if (isRunItem(item) || SHADOWED.includes(item.id)) continue;
    const history = historySamples(item);
    if (history) {
      out.push(...history);
      continue;
    }
    // a workspace's own folders are in the data folder and in every workspace
    for (const base of item.scope === "workspace" ? ["", "workspaces/team-a/"] : [""]) {
      const at = base + concrete(item.path);
      if (item.id === "workspace-test-slots-link") {
        out.push({ item, path: at, text: "", link: true });
        continue;
      }
      const path = item.type === "tree" ? `${at}/sample.txt` : at;
      out.push({ item, path, text: textOf(item, path, f) });
    }
  }
  for (const { prefix, root, name } of RUN_ROOTS) for (const age of AGES) out.push(...runSamples(prefix, root, name, age, f));
  return out;
}

export function writeSamples(f: Folders, samples: readonly Sample[] = dataSamples(f)): void {
  for (const s of samples) {
    const full = join(f.data, s.path);
    mkdirSync(dirname(full), { recursive: true });
    if (s.link) symlinkSync("../../not-there", full);
    else writeFileSync(full, s.text);
  }
}

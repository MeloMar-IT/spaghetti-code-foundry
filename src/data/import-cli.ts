/** `scf data import <bundle>` (#1042): shows the plan, and without `--dry-run` brings the bundle in (see import.ts). */
import type { UserIo } from "../auth/cli.js";
import { table } from "../remote/render.js";
import { importBundle, ImportError, isEncrypted, type ImportOptions, type ImportPlan } from "./import.js";
import { parseMap } from "./import-paths.js";
import { sizeText } from "./inventory.js";
import { printable } from "./manifest.js";
import { redoLine } from "./redo-list.js";

export interface ImportCliOptions {
  bundle: string;
  home: string;
  userHome?: string;
  dryRun?: boolean;
  replace?: boolean;
  json?: boolean;
  /** `--map old=new`, once per folder. */
  map?: string[];
  passphraseStdin?: boolean;
  io: UserIo;
  signal?: AbortSignal;
}

const MAX_LISTED = 50;

function listed<T>(title: string, rows: T[], line: (row: T) => string): string[] {
  if (!rows.length) return [];
  const more = rows.length > MAX_LISTED ? [`  … and ${rows.length - MAX_LISTED} more (see --json)`] : [];
  return ["", title, ...rows.slice(0, MAX_LISTED).map((r) => `  - ${printable(line(r))}`), ...more];
}

export function planText(p: ImportPlan): string[] {
  const where = { missing: "a new data folder", empty: "an empty data folder", data: "a data folder that holds data" }[p.target.state];
  return [
    `Bundle of ${p.bundle.host}, Foundry ${p.bundle.version}, made ${p.bundle.createdAt}${p.bundle.encrypted ? ", encrypted" : ""}.`,
    `Into ${p.target.folder} (${where}).`,
    ...(p.target.keptAs ? [`What is there now is kept as ${p.target.keptAs} (only with --replace).`] : []),
    "",
    `${p.written ? "Added" : "To be added"}: ${p.added.files} files, ${sizeText(p.added.bytes)}`,
    ...(p.added.items.length ? [table(p.added.items.map((i) => ({ what: i.what, files: i.files, size: sizeText(i.bytes) })), ["what", "files", "size"].map((key) => ({ key })))] : []),
    ...listed("Schemas upgraded:", p.upgraded, (u) => `${u.item}: version ${u.from} to ${u.to} (${u.files} files)`),
    ...listed("Paths that change:", p.paths, (c) => `${c.where}: ${c.from} -> ${c.to}${c.count > 1 ? ` (${c.count} times)` : ""}`),
    ...listed("Paths that cannot be mapped:", p.unmapped, (u) => `${u.where}: ${u.path} (${u.effect})`),
    ...listed("Files of the bundle that are left out:", p.leftOut, (l) => `${l.path}: ${l.why}`),
    ...listed("Redo list (what the bundle cannot carry):", p.redo ?? [], redoLine),
    "",
    "Still to do:",
    ...p.todo.map((t) => `  - ${printable(t)}`),
  ];
}

export async function importCommand(o: ImportCliOptions): Promise<number> {
  const { io } = o;
  const note = (line: string) => (io.err ?? io.out)(line);
  const failOut = (error: string, problems: string[] = []): number => {
    note(`The import failed: ${printable(error)}`);
    for (const p of problems.slice(0, 20)) note(`  ${printable(p)}`);
    note("Nothing was changed.");
    if (o.json) io.out(JSON.stringify({ imported: false, error, problems: problems.slice(0, 20) }, null, 2));
    return 1;
  };

  let maps: ImportOptions["maps"];
  try {
    maps = (o.map ?? []).map(parseMap);
  } catch (e) {
    return failOut((e as Error).message);
  }

  let passphrase: string | undefined;
  try {
    if (isEncrypted(o.bundle)) {
      if (o.passphraseStdin) passphrase = await io.readStdinLine();
      else if (io.isTTY) passphrase = await io.askHidden("Passphrase of the bundle: ");
      if (passphrase === undefined) return failOut("the bundle is encrypted: type its passphrase in a terminal, or use --passphrase-stdin");
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return failOut(code ? `the bundle cannot be read (${code})` : (e as Error).message);
  }

  try {
    const plan = await importBundle({ bundle: o.bundle, home: o.home, userHome: o.userHome, maps, passphrase, dryRun: o.dryRun, replace: o.replace, signal: o.signal });
    if (o.json) io.out(JSON.stringify({ imported: plan.written, plan }, null, 2));
    else {
      for (const line of planText(plan)) io.out(line);
      io.out("");
      io.out(plan.written ? `Imported into ${plan.target.folder}. Watchers and schedules are paused until you confirm.` : "Dry run: nothing was written.");
    }
    return 0;
  } catch (e) {
    return failOut((e as Error).message, e instanceof ImportError ? e.problems : []);
  }
}

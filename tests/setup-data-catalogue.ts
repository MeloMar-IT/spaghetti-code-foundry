// Fails a test file that leaves a path in a test data folder which the catalogue (src/data/catalogue.ts) does not know
// (#1039). A data folder is every value FACTORY_HOME gets in this process. Before a path in one is removed or renamed
// away (`rm`, `rmSync`, `unlink`, `rmdir`, `rename`, and their sync and promise forms), the folder is looked at, so a
// file that code makes and removes within a test is seen too; what is left at the end of the file is looked at then.
// Not seen: a folder that is only a function argument or only in a child process's environment.
// Runs after tests/setup.ts (`sequence` in vitest.config.ts).
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect } from "vitest";
import { unknownDataPaths } from "../src/data/inventory.js";
import { MADE_BY_TEST } from "./data-catalogue-fixtures.js";

export interface Violation {
  folder: string;
  path: string;
}

interface Guard {
  folders: Set<string>;
  skipped: Set<string>;
  /** Paths this test file makes up on purpose (`madeByTest`). */
  made: Set<string>;
  found: Map<string, Violation>;
}

function check(g: Guard, folder: string): void {
  if (g.skipped.has(folder)) return;
  let paths: string[];
  try {
    paths = unknownDataPaths(folder);
  } catch (e) {
    paths = [`(could not be read: ${(e as NodeJS.ErrnoException).code ?? "error"})`];
  }
  // Kept, not thrown: the removal that asked for this check must still happen.
  for (const path of paths) g.found.set(`${folder}\0${path}`, { folder, path });
}
/**
 * Looks at each data folder that the path overlaps before the path is removed or renamed away: the folder itself, a
 * folder inside it, or a folder that holds it. So a file made and removed inside a test is seen before it goes.
 */
function beforeRemoval(g: Guard, target: unknown): void {
  const removed = resolve(target instanceof URL ? fileURLToPath(target) : String(target));
  for (const folder of g.folders) {
    if (folder === removed || folder.startsWith(removed + sep) || removed.startsWith(folder + sep)) check(g, folder);
  }
}

function install(): Guard {
  const g: Guard = { folders: new Set(), skipped: new Set(), made: new Set(), found: new Map() };
  // Records every folder a test switches to.
  process.env = new Proxy(process.env, {
    set(env, key, value) {
      if (key === "FACTORY_HOME" && typeof value === "string" && value) g.folders.add(resolve(value));
      return Reflect.set(env, key, value);
    },
  });
  const wrap = <F extends (...args: never[]) => unknown>(real: F): F =>
    ((...args: Parameters<F>) => {
      beforeRemoval(g, args[0]);
      return real(...args);
    }) as unknown as F;
  fs.rmSync = wrap(fs.rmSync);
  fs.rm = Object.assign(wrap(fs.rm), { __promisify__: fs.rm.__promisify__ });
  fs.promises.rm = wrap(fs.promises.rm);
  // A file that code makes and removes again is seen too: each way of removing or moving a path is looked at first.
  fs.unlinkSync = wrap(fs.unlinkSync);
  fs.rmdirSync = wrap(fs.rmdirSync);
  fs.renameSync = wrap(fs.renameSync);
  fs.promises.unlink = wrap(fs.promises.unlink);
  fs.promises.rmdir = wrap(fs.promises.rmdir);
  fs.promises.rename = wrap(fs.promises.rename);
  syncBuiltinESMExports();
  return g;
}

const holder = globalThis as { __dataCatalogueGuard?: Guard };
const guard = (holder.__dataCatalogueGuard ??= install());
if (process.env.FACTORY_HOME) guard.folders.add(resolve(process.env.FACTORY_HOME));

/** Looks at every data folder that still exists. */
export function checkDataFolders(): void {
  for (const folder of guard.folders) check(guard, folder);
}

/** What was found so far; it is forgotten, so the file does not fail for it (for the tests of this check). */
export function takeViolations(): Violation[] {
  const out = [...guard.found.values()].filter((v) => !guard.skipped.has(v.folder) && !guard.made.has(v.path));
  guard.found.clear();
  return out;
}

/** For a test whose FACTORY_HOME is not a real data folder (made-up files, e.g. to test a move). */
export function notADataFolder(dir: string): void {
  guard.skipped.add(resolve(dir));
}

/**
 * For paths a test file puts in a data folder itself, which the Foundry never writes. Exact paths, for this file
 * only. Existing files are listed in tests/data-catalogue-fixtures.ts, which has the rules.
 */
export function madeByTest(...paths: string[]): void {
  for (const path of paths) guard.made.add(path);
}

afterAll(() => {
  const file = basename(expect.getState().testPath ?? "", ".test.ts");
  if (Object.hasOwn(MADE_BY_TEST, file)) madeByTest(...MADE_BY_TEST[file]!);
  checkDataFolders();  const found = takeViolations();
  guard.folders.clear();
  guard.made.clear();
  expect(
    found.map((v) => `${v.path}  (in ${v.folder})`),
    `paths in a test data folder that the data catalogue does not know: ${[...new Set(found.map((v) => v.path))].join(", ")}. Add an item for them in src/data/catalogue.ts`,
  ).toEqual([]);
});

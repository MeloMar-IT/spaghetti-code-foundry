/**
 * After an import (#1042) the watchers, the schedules and the queue wait until the owner confirms, so that two installs
 * never act on the same repositories at once. The wait is the file `import-pause.json`: as long as it is there, nothing
 * starts, also when its content cannot be read.
 */
import { lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const IMPORT_PAUSE_FILE = "import-pause.json";

export interface ImportPause {
  /** When the bundle was imported; "" when the file cannot be read. */
  at: string;
  host: string;
  version: string;
  /** What the owner still has to do. */
  todo: string[];
}

export function isImportPaused(home: string): boolean {
  try {
    lstatSync(join(home, IMPORT_PAUSE_FILE));
    return true;
  } catch (e) {
    // anything but "not there" keeps the pause
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export function importPause(home: string): ImportPause | undefined {
  if (!isImportPaused(home)) return undefined;
  const none: ImportPause = { at: "", host: "", version: "", todo: [] };
  try {
    const d = JSON.parse(readFileSync(join(home, IMPORT_PAUSE_FILE), "utf8")) as { at?: unknown; host?: unknown; foundry?: unknown; todo?: unknown };
    const text = (v: unknown) => (typeof v === "string" ? v : "");
    return { at: text(d.at), host: text(d.host), version: text(d.foundry), todo: Array.isArray(d.todo) ? d.todo.filter((t): t is string => typeof t === "string") : [] };
  } catch {
    return none;
  }
}

export function writeImportPause(home: string, pause: ImportPause): void {
  writeFileSync(join(home, IMPORT_PAUSE_FILE), `${JSON.stringify({ version: 1, at: pause.at, host: pause.host, foundry: pause.version, todo: pause.todo }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
}

/** The owner confirms. False when nothing waited. */
export function confirmImport(home: string): boolean {
  if (!isImportPaused(home)) return false;
  rmSync(join(home, IMPORT_PAUSE_FILE), { recursive: true, force: true });
  return true;
}

/** The answers of `GET` and `PUT /api/admin/data/selection` (#1040): counts, sizes and fixed text, never a path. */
import { join } from "node:path";
import { drainState } from "../data/drain.js";
import { sharedInventory } from "../data/inventory.js";
import { dataChoices, DEFAULT_SELECTION, parseSelection, readSelection, SELECTION_FILE, SelectionError, writeSelection, type Selection } from "../data/selection.js";
import { claimHomeWrite } from "../home.js";
import { HttpError } from "./http.js";

export async function selectionView(home: string, runsDir?: string) {
  let saved: Selection | undefined;
  let problem: string | undefined;
  try {
    saved = readSelection(join(home, SELECTION_FILE));
  } catch (e) {
    if (!(e instanceof SelectionError)) throw e;
    problem = `the saved choice cannot be used: ${e.message}`;
  }
  const [inventory, drain] = await Promise.all([sharedInventory(home, undefined, { entries: true }), drainState(home, { runsDir })]);
  return {
    selection: saved ?? DEFAULT_SELECTION,
    saved: saved !== undefined,
    choices: dataChoices(inventory, { now: Date.now(), drain }),
    ...(problem ? { problem } : {}),
  };
}

export function saveSelection(home: string, value: unknown) {
  let selection: Selection;
  try {
    selection = parseSelection(value);
  } catch (e) {
    if (e instanceof SelectionError) throw new HttpError(400, e.message);
    throw e;
  }
  const file = join(home, SELECTION_FILE);
  try {
    claimHomeWrite(file, () => writeSelection(file, selection), 5000, () => new Error("busy or moved"));
  } catch {
    throw new HttpError(500, "the choice could not be saved");
  }
  return { selection, saved: true };
}

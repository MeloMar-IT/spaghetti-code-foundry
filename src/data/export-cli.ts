/**
 * `scf data export` (#1040): choose what a move or backup takes along, see the count and size of every option, and save
 * the choice as a selection file. With `--out` (#1095) it also writes the bundle: one checked tar file (see bundle.ts).
 * With `--encrypt` (#1097) the bundle is encrypted with a passphrase. Without `--out` it writes nothing else.
 */
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { UserIo } from "../auth/cli.js";
import { claimHomeWrite } from "../home.js";
import { table } from "../remote/render.js";
import { BundleError, writeBundle } from "./bundle.js";
import { CATALOGUE } from "./catalogue.js";
import { checkPassphrase } from "./crypt.js";
import { drainState } from "./drain.js";
import { dataInventory, sizeText } from "./inventory.js";
import { manifestSummary, printable, type Manifest } from "./manifest.js";
import {
  DEFAULT_SELECTION, drainText, HISTORY_LABELS, HISTORY_TYPES, KEEPS, readSelection, SELECTION_FILE, SelectionError, selectedSize, writeSelection, dataChoices,
  type DataChoices, type Keep, type Selection, type Sizes,
} from "./selection.js";

export const NOT_EXPORTED = "Nothing was exported: writing the export comes in a later version.";

export interface ExportOptions {
  home: string;
  json?: boolean;
  /** Use this selection file and ask nothing. */
  selection?: string;
  /** Save the choice in this file. */
  save?: string;
  /** Write a checked tar bundle to this file (secrets left out unless `encrypt`). */
  out?: string;
  /** Encrypt the bundle with a passphrase, and take secrets along. */
  encrypt?: boolean;
  /** Read the passphrase from the first line of standard input. */
  passphraseStdin?: boolean;
  /** The runs folder of the server (`--runs-dir`); default `<home>/runs`. */
  runsDir?: string;
  io: UserIo;
  now?: number;
}

const KEEP_NAMES: Record<Keep, string> = { none: "none", "7d": "7 days", "30d": "30 days", "90d": "90 days", all: "all" };
const ANSWERS: Record<string, Keep> = { none: "none", "0": "none", "7": "7d", "7d": "7d", "30": "30d", "30d": "30d", "90": "90d", "90d": "90d", all: "all" };

const amount = (s: Sizes) => `${s.estimated ? "about " : ""}${sizeText(s.bytes)}`;
const option = (keep: Keep, s: Sizes) => `${KEEP_NAMES[keep]} ${s.count} (${amount(s)})`;

async function yesNo(io: UserIo, question: string, current: boolean): Promise<boolean> {
  for (;;) {
    const answer = (await io.ask(`${question} [${current ? "Y/n" : "y/N"}] `)).trim().toLowerCase();
    if (!answer) return current;
    if (answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
    io.out("Type y or n.");
  }
}

async function askSelection(io: UserIo, c: DataChoices, start: Selection): Promise<Selection> {
  const history = { ...start.history };
  for (const h of c.history) {
    const current = history[h.type];
    const options = KEEPS.map((k) => option(k, h.options[k])).join(" · ");
    for (;;) {
      const answer = (await io.ask(`${h.label}: ${options}  [${KEEP_NAMES[current]}]: `)).trim().toLowerCase().replace(/\s*days?$/, "");
      if (!answer) break;
      if (Object.hasOwn(ANSWERS, answer)) {
        history[h.type] = ANSWERS[answer]!;
        break;
      }
      io.out(`Type none, 7, 30, 90 or all (Enter keeps ${KEEP_NAMES[current]}).`);
    }
  }
  const drain = c.state.drained ? "the Foundry is drained" : drainText(c.state).replace(/\.$/, "");
  const state = await yesNo(io, `Take state along when the Foundry is drained (${c.state.count} items, ${sizeText(c.state.bytes)}; ${drain})?`, start.state);
  const rebuildable = await yesNo(io, `Take run workspaces and caches along (${c.rebuildable.count} items, ${sizeText(c.rebuildable.bytes)}, rebuilt anyway)?`, start.rebuildable);
  return { version: 1, history, state, rebuildable };
}

function plan(c: DataChoices, s: Selection): string[] {
  const total = selectedSize(c, s);
  const row = (group: string, choice: string, x: Sizes) => ({ group, choice, count: x.count, size: amount(x) });
  const rows = [
    row("Essentials", "always", c.essentials),
    row("State", total.stateIncluded ? "taken" : s.state ? "left out (not drained)" : "not taken", c.state),
    ...c.history.map((h) => row(h.label, KEEP_NAMES[s.history[h.type]], h.options[s.history[h.type]])),
    row("Run workspaces and caches", s.rebuildable ? "taken" : "not taken", c.rebuildable),
    row("This computer, locks, temporary and unknown files", "never taken", { count: c.never.count + c.unknown.count, bytes: c.never.bytes + c.unknown.bytes }),
  ];
  return [
    table(rows, ["group", "choice", "count", "size"].map((key) => ({ key }))),
    "",
    `Total: ${total.count} items, ${amount(total)}`,
    ...total.warnings.map((w) => `Warning: ${w}`),
    "",
    "Set up again on the new computer:",
    ...c.redo.map((line) => `  - ${line}`),
    ...(c.complete ? [] : ["", "Partial result: some parts of the data folder could not be read; the real sizes may be larger."]),
  ];
}

/** What the bundle holds of each history type, and what was left out. */
function bundleReport(m: Manifest): string[] {
  const secrets = m.leftOut.filter((l) => l.reason === "secret-not-encrypted");
  const old = m.leftOut.filter((l) => l.reason === "out-of-range");
  const lines = [""];
  for (const type of HISTORY_TYPES) {
    const h = m.history?.[type];
    if (!h) continue;
    const records = h.records ? `${h.records.kept} of ${h.records.kept + h.records.dropped} records, ` : "";
    lines.push(`${HISTORY_LABELS[type]} (${KEEP_NAMES[h.keep]}): ${records}${h.files.kept} of ${h.files.kept + h.files.dropped} files`);
  }
  if (secrets.length) {
    lines.push("", "Left out, because secrets are not written without encryption (set them up again on the new computer):");
    for (const l of secrets) lines.push(`  - ${l.path}: ${CATALOGUE.find((i) => i.id === l.id)?.what ?? l.id}`);
  }
  if (old.length) {
    lines.push("", "Left out, because they are older than the chosen range (kept records refer to them):");
    for (const l of old) lines.push(`  - ${printable(l.path)}`);
  }
  return lines;
}

/** Why `--out` cannot be used; undefined when it can. */
function checkDestination(out: string, home: string): string | undefined {
  const file = resolve(out);
  let parent: string;
  try {
    parent = realpathSync(dirname(file));
  } catch {
    return "the folder of --out does not exist";
  }
  try {
    if (lstatSync(file).isDirectory()) return "--out is a folder";
  } catch {
    // no file yet: fine
  }
  let root: string;
  try {
    root = realpathSync(home);
  } catch {
    root = resolve(home);
  }
  if (parent === root || parent.startsWith(root + sep)) return "the bundle cannot be written into the data folder";
  return undefined;
}

/** The passphrase of the bundle: one line of standard input, or typed twice. No error message holds it. */
async function askPassphrase(io: UserIo, fromStdin: boolean): Promise<string> {
  if (fromStdin) {
    const line = await io.readStdinLine();
    if (line === undefined) throw new Error("no passphrase on standard input: give it as the first line");
    checkPassphrase(line);
    return line;
  }
  const first = await io.askHidden("Passphrase for the bundle: ");
  checkPassphrase(first);
  if ((await io.askHidden("Repeat the passphrase: ")) !== first) throw new Error("the two passphrases are not the same");
  return first;
}

export async function exportCommand(o: ExportOptions): Promise<number> {
  const { io } = o;
  const note = (line: string) => (io.err ?? io.out)(line);
  const fallback = join(o.home, SELECTION_FILE);

  let given: Selection | undefined;
  if (o.selection !== undefined) {
    try {
      given = readSelection(o.selection);
    } catch (e) {
      if (!(e instanceof SelectionError)) throw e;
      note(`The selection file cannot be used: ${e.message}`);
      return 1;
    }
    if (!given) {
      note("The selection file cannot be used: no such file");
      return 1;
    }
  }

  const [inventory, drain] = await Promise.all([dataInventory(o.home, undefined, { entries: true }), drainState(o.home, { runsDir: o.runsDir })]);
  const now = o.now ?? Date.now();
  let choices = dataChoices(inventory, { now, drain });

  let selection: Selection = given ?? DEFAULT_SELECTION;
  if (!given) {
    try {
      selection = readSelection(fallback) ?? DEFAULT_SELECTION;
    } catch (e) {
      if (!(e instanceof SelectionError)) throw e;
      note(`The saved choice cannot be used: ${e.message}. The defaults are used.`);
    }
  }

  /** A failed export: one JSON document with --json, and always a note. */
  const failOut = (error: string, problems: string[] = []): number => {
    note(`The export failed: ${error}`);
    for (const p of problems.slice(0, 20)) note(`  ${p}`);
    if (o.json) io.out(JSON.stringify({ selection, choices, selected: selectedSize(choices, selection), bundle: { exported: false, error, problems: problems.slice(0, 20) } }, null, 2));
    return 1;
  };
  if (o.passphraseStdin && !o.encrypt) return failOut("--passphrase-stdin needs --encrypt");
  if (o.encrypt && !o.out) return failOut("--encrypt needs --out");
  if (o.out !== undefined) {
    const refused = checkDestination(o.out, o.home);
    if (refused) return failOut(refused);
  }
  if (o.encrypt && !o.passphraseStdin && !io.isTTY) return failOut("--encrypt needs a terminal to ask for the passphrase, or --passphrase-stdin");

  // with --json, standard output holds exactly one JSON document: nothing is asked and notes go to standard error
  const interactive = !o.json && !given && io.isTTY;
  const target = resolve(o.save ?? fallback);
  let save = o.save !== undefined;
  try {
    if (interactive) selection = await askSelection(io, choices, selection);
    if (!o.json) for (const line of ["", ...plan(choices, selection)]) io.out(line);
    if (interactive) save = await yesNo(io, `\nSave this choice to ${target}?`, true);
  } catch (e) {
    if ((e as Error).message !== "cancelled") throw e;
    note("Cancelled.");
    return 1;
  }

  // asked before anything is written, the selection file included
  let passphrase: string | undefined;
  if (o.encrypt) {
    try {
      passphrase = await askPassphrase(io, o.passphraseStdin === true);
    } catch (e) {
      if ((e as Error).message !== "cancelled") return failOut((e as Error).message);
      note("Cancelled.");
      return 1;
    }
  }

  if (save) {
    try {
      claimHomeWrite(target, () => writeSelection(target, selection), 5000, (kind) => new Error(kind === "busy" ? "another scf process is at work" : "the data folder was moved"));
    } catch (e) {
      note(`The choice could not be saved: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
      return 1;
    }
    (o.json ? note : io.out)(`Saved the choice to ${target}`);
  }

  if (!o.out) {
    if (o.json) {
      io.out(JSON.stringify({ selection, choices, selected: selectedSize(choices, selection) }, null, 2));
      note(NOT_EXPORTED);
    } else io.out(NOT_EXPORTED);
    return 0;
  }

  // the Foundry may have started work during the questions: whether state is taken is decided again, right before writing
  const before = selectedSize(choices, selection).stateIncluded;
  choices = dataChoices(inventory, { now, drain: await drainState(o.home, { runsDir: o.runsDir }) });
  const selected = selectedSize(choices, selection);
  if (selected.stateIncluded !== before) note(`The Foundry is no longer drained: state is left out of the bundle.`);
  try {
    const result = await writeBundle({ home: o.home, out: o.out, selection, stateIncluded: selected.stateIncluded, now, passphrase });
    const m = result.manifest;
    if (o.json) io.out(JSON.stringify({ selection, choices, selected, bundle: { file: result.file, bytes: result.bytes, manifest: manifestSummary(m), check: result.check } }, null, 2));
    else {
      io.out(`\nWrote ${result.file}: ${m.files.length} files, ${sizeText(result.bytes)}.`);
      io.out("Checked: every file in the bundle matches the manifest.");
      if (m.encrypted) io.out("Encrypted with your passphrase (AES-256-GCM, key from scrypt). Keep the passphrase safe: without it the bundle cannot be read.");
      for (const line of bundleReport(m)) io.out(line);
    }
    return 0;
  } catch (e) {
    return failOut(e instanceof BundleError ? e.message : `${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`, e instanceof BundleError ? e.problems : []);
  }
}

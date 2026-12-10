/**
 * Checks the redo list on this computer (#1043): `scf doctor --new-machine`, and the confirmation of an import. Per
 * item: done, missing, or a different version. Sign-ins are always done by the owner. A login agent is installed only
 * after the owner typed yes.
 */
import type { UserIo } from "../auth/cli.js";
import { installAnalyst } from "../analyst/cli.js";
import { JOBS } from "../ops/cli.js";
import { installJob } from "../ops/schedule.js";
import { hasPart } from "../platform/setup.js";
import { installService } from "../service.js";
import { agentLoaded, agentName, cliSignedIn, findTool, hasAiToken, hasCredentialKey, signedIn, thisMachine, type Machine } from "./machine.js";
import { listFromData } from "./redo-gather.js";
import { readRedoList, REDO_DEFS, type RedoEntry, type RedoId } from "./redo-list.js";

/** `by-hand`: the Foundry cannot see it. */
export type CheckState = "done" | "missing" | "different-version" | "by-hand";

export interface CheckedItem {
  id: RedoId;
  name: string;
  required: boolean;
  state: CheckState;
  /** The version here, and on the old computer. */
  version?: string;
  wanted?: string;
  /** What to do, for an item that is not done. */
  how?: string;
  /** It could not be checked: it counts as missing. */
  unchecked?: true;
}

async function stateOf(home: string, m: Machine, e: RedoEntry): Promise<Pick<CheckedItem, "state" | "version" | "unchecked">> {
  const from = (ok: boolean | undefined) => (ok ? { state: "done" as const } : { state: "missing" as const, ...(ok === undefined ? { unchecked: true as const } : {}) });
  switch (REDO_DEFS[e.id].kind) {
    case "tool": {
      const t = await findTool(m, e.id, e.version);
      if (!t.found) return from(t.found);
      const different = e.version !== undefined && t.version !== undefined && t.version !== e.version;
      return { state: different ? "different-version" : "done", version: t.version };
    }
    case "sign-in":
      // a Claude token for the Foundry works without a sign-in of Claude Code
      if (e.id === "claude-sign-in" && hasAiToken(m)) return from(true);
      return from(await signedIn(m, e.id));
    case "keychain":
      return from(e.id === "ai-token" ? hasAiToken(m) : hasCredentialKey(home));
    case "cli-session":
      return from(cliSignedIn(home));
    case "agent":
      return hasPart(m.host.platform, "services") ? from(agentLoaded(m, e.id)) : { state: "by-hand" };
    case "notifications":
      return { state: "by-hand" };
  }
}

export async function checkMachine(home: string, entries: RedoEntry[], m: Machine): Promise<CheckedItem[]> {
  const items: CheckedItem[] = [];
  for (const e of entries) {
    const s = await stateOf(home, m, e);
    items.push({
      id: e.id,
      name: REDO_DEFS[e.id].name,
      required: e.required,
      ...s,
      ...(e.version ? { wanted: e.version } : {}),
      ...(s.state === "done" ? {} : { how: REDO_DEFS[e.id].how }),
    });
  }
  return items;
}

/** The required items of an import's list that are missing; the watchers wait for them. */
export async function missingAfterImport(home: string, m: Machine = thisMachine()): Promise<CheckedItem[] | "unreadable"> {
  const list = readRedoList(home);
  if (list === "none") return [];
  if (list === "unreadable") return "unreadable";
  return (await checkMachine(home, list.filter((e) => e.required), m)).filter((i) => i.state === "missing");
}

const MARKS: Record<CheckState, string> = { done: "✔", missing: "✘", "different-version": "≠", "by-hand": "?" };
const WORDS: Record<CheckState, string> = { done: "done", missing: "missing", "different-version": "a different version", "by-hand": "check yourself" };

export function itemLines(i: CheckedItem): string[] {
  const versions = i.state === "different-version" ? ` (here ${i.version}, old computer ${i.wanted})` : i.version ? ` (${i.version})` : "";
  const lines = [`${MARKS[i.state]} ${i.name}${i.required ? "" : " (optional)"}: ${WORDS[i.state]}${versions}${i.unchecked ? " (could not be checked)" : ""}`];
  if (i.how && i.state !== "different-version") lines.push(`    ${i.how}`);
  return lines;
}

export interface NewMachineOptions {
  home: string;
  io: UserIo;
  json?: boolean;
  machine?: Machine;
  /** What the login agent of the server runs. */
  service: { cliPath: string; port: number; repo: string };
}

function install(id: RedoId, o: NewMachineOptions, m: Machine): string {
  const name = agentName(id);
  if (name === "server") return installService(o.service, m.host);
  if (name === "analyst") return installAnalyst(o.service.cliPath, m.host);
  return installJob(JOBS[name]!, o.service.cliPath, m.host);
}

function whatInstalls(id: RedoId, o: NewMachineOptions, m: Machine): string {
  const what = agentName(id) === "server" ? `\`scf serve --port ${o.service.port} --repo ${o.service.repo}\`` : `\`scf ${agentName(id)} run\``;
  return `It writes a file in ${m.host.agentsDir} and macOS then runs ${what} by itself.`;
}

export async function newMachineCommand(o: NewMachineOptions): Promise<number> {
  const { io } = o;
  const m = o.machine ?? thisMachine();
  const stored = readRedoList(o.home);
  if (stored === "unreadable") {
    (io.err ?? io.out)("The redo list of the import cannot be read (redo-list.json in the data folder).");
    return 1;
  }
  const entries = stored === "none" ? listFromData(o.home) : stored;
  const items = await checkMachine(o.home, entries, m);
  const result = () => (items.some((i) => i.required && i.state === "missing") ? 1 : 0);
  if (o.json) {
    io.out(JSON.stringify({ list: stored === "none" ? "this data folder" : "import", items, ready: result() === 0 }, null, 2));
    return result();
  }
  io.out(stored === "none" ? "No bundle was imported here: this checks what the data folder asks for." : "The redo list of the imported bundle:");
  for (const i of items) for (const line of itemLines(i)) io.out(line);

  const agents = items.filter((i) => REDO_DEFS[i.id].kind === "agent" && i.state === "missing");
  if (agents.length && io.isTTY) {
    for (const i of agents) {
      io.out("");
      io.out(`${i.name}. ${whatInstalls(i.id, o, m)}`);
      let answer: string;
      try {
        answer = (await io.ask("Install it now? Type yes to install: ")).trim().toLowerCase();
      } catch {
        break;
      }
      if (answer !== "yes") {
        io.out("Not installed.");
        continue;
      }
      try {
        io.out(install(i.id, o, m));
        i.state = "done";
      } catch (e) {
        (io.err ?? io.out)((e as Error).message);
      }
    }
  }
  const missing = items.filter((i) => i.required && i.state === "missing").length;
  io.out("");
  io.out(missing ? `${missing} required ${missing === 1 ? "item is" : "items are"} missing.` : "Everything required is there.");
  return result();
}

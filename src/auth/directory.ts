import { z } from "zod";
import type { Resolution } from "./identity.js";

/**
 * The directory (#1708): the slot for the one plugin that checks a user name and password against a company directory
 * (LDAP, Active Directory) and says which groups the person is in. It knows nothing about HTTP or files. It imports only zod
 * and a type, so plugins/load.ts can use it without an import cycle. Nothing the directory says (an error, a value) is ever
 * passed on as text: only the fixed reasons below.
 */

export const DIRECTORY_TIMEOUT_MS = 10_000;
export const MAX_DIRECTORY_CALLS = 8;
export const MAX_DIRECTORY_GROUPS = 1000;
const USERNAME_MAX = 256;
const PASSWORD_MAX = 200;

/** What `signIn` gets: the user name as typed (trimmed, case kept) and the password. Frozen. */
export interface DirectoryCredentials {
  readonly username: string;
  readonly password: string;
}
export interface DirectoryAnswer {
  id: string;
  name: string;
  /** The groups of the person, as the directory names them (full DNs for LDAP). */
  groups: string[];
}
/** What a plugin gives `api.directory`. Both functions may be synchronous or return a promise. */
export interface Directory {
  /** Checks the password. null when the person is unknown or the password is wrong; throws when the directory cannot say. */
  signIn(credentials: DirectoryCredentials, signal: AbortSignal): DirectoryAnswer | null | PromiseLike<DirectoryAnswer | null>;
  /** Reads a person again by the id `signIn` gave. null when they are gone or disabled. */
  lookup(id: string, signal: AbortSignal): DirectoryAnswer | null | PromiseLike<DirectoryAnswer | null>;
}

export const DIRECTORY_THREW = "directory call failed; nobody is signed in through it";
export const DIRECTORY_TIMEOUT = "directory did not answer within 10 s; nobody is signed in through it";
export const DIRECTORY_BAD = "directory gave an answer that is not valid; nobody is signed in through it";
export const DIRECTORY_BUSY = "directory has 8 calls waiting; nobody is signed in through it";
export const DIRECTORY_TAKEN = "directory named a local account; nobody is signed in through it";
export const DIRECTORY_GROUPS = "directory groups give more than 20 roles; nobody is signed in through it";
export const DIRECTORY_AMBIGUOUS = "directory matched more than one person; nobody is signed in through it";

interface Supplier {
  owner: string;
  plugin: string;
  directory: Directory;
  report: (reason: string) => void;
}
interface Slot extends Supplier {
  reported: Set<string>;
  pending: number;
}
let slot: Slot | undefined;

/** Takes the one supplier slot. */
export function supplyDirectory(s: Supplier): "ok" | { taken: string } {
  if (slot) return { taken: slot.plugin };
  slot = { ...s, reported: new Set(), pending: 0 };
  return "ok";
}

export function disposeDirectory(owner: string): void {
  if (slot?.owner === owner) slot = undefined;
}

export const hasDirectory = (): boolean => slot !== undefined;

function problem(s: Slot, reason: string): void {
  if (s.reported.has(reason)) return;
  s.reported.add(reason);
  try {
    s.report(reason);
  } catch {
    /* a failing report must not reach the caller */
  }
}

/** Reports a fixed reason once per supplier. A throwing report is swallowed. */
export function reportDirectoryProblem(reason: string): void {
  if (slot) problem(slot, reason);
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const noControl = (s: string) => !CONTROL.test(s);

const AnswerSchema = z
  .object({
    id: z.uuid(),
    name: z.string().trim().min(1).max(100).refine(noControl, { message: "has a control character" }),
    groups: z
      .array(z.string().trim().min(1).max(1024).refine(noControl, { message: "has a control character" }))
      .max(MAX_DIRECTORY_GROUPS),
  })
  .strict();

/** null is "nobody"; a valid answer is a user (id lower-cased, name trimmed, groups without doubles, role "user"); else an error. Never throws. */
export function readDirectoryAnswer(value: unknown): Resolution {
  if (value === null) return { kind: "none" };
  try {
    const p = AnswerSchema.safeParse(value);
    if (!p.success) return { kind: "error" };
    const a = p.data;
    return { kind: "user", id: a.id.toLowerCase(), name: a.name, role: "user", groups: [...new Set(a.groups)] };
  } catch {
    return { kind: "error" };
  }
}

export type DirectoryCall = { kind: "sign-in"; username: string; password: string } | { kind: "lookup"; id: string };

/**
 * Asks the directory. Never throws or rejects. No supplier gives an error. A sign-in with an empty or over-long user name or
 * password is "none" and never reaches the plugin. The deadline starts before the call; a synchronous answer that took longer is
 * refused too. A slot is freed only when the call settles.
 */
export async function askDirectory(call: DirectoryCall, o: { timeoutMs?: number } = {}): Promise<Resolution> {
  const s = slot;
  if (!s) return { kind: "error" };
  if (call.kind === "sign-in") {
    const { username, password } = call;
    if (username === "" || username.length > USERNAME_MAX || CONTROL.test(username) || password === "" || password.length > PASSWORD_MAX) return { kind: "none" };
  }
  if (s.pending >= MAX_DIRECTORY_CALLS) {
    problem(s, DIRECTORY_BUSY);
    return { kind: "error" };
  }
  const timeoutMs = o.timeoutMs ?? DIRECTORY_TIMEOUT_MS;
  const controller = new AbortController();
  s.pending++;
  let timer: NodeJS.Timeout | undefined;
  const started = performance.now();
  const limit = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, timeoutMs);
    timer.unref();
  });
  let run: Promise<unknown>;
  try {
    run =
      call.kind === "sign-in"
        ? Promise.resolve(s.directory.signIn(Object.freeze({ username: call.username, password: call.password }), controller.signal))
        : Promise.resolve(s.directory.lookup(call.id, controller.signal));
  } catch (e) {
    run = Promise.reject(e);
  }
  // the call keeps counting as pending until it settles, even after the deadline; the handlers also mark a late rejection as handled
  void run.then(
    () => void s.pending--,
    () => void s.pending--,
  );
  try {
    const r = await Promise.race([run.then((v) => ({ v })), limit]);
    if (r === "timeout" || performance.now() - started > timeoutMs) {
      problem(s, DIRECTORY_TIMEOUT);
      return { kind: "error" };
    }
    const a = readDirectoryAnswer(r.v);
    if (a.kind === "error") problem(s, DIRECTORY_BAD);
    return a;
  } catch {
    problem(s, DIRECTORY_THREW);
    return { kind: "error" };
  } finally {
    clearTimeout(timer);
  }
}

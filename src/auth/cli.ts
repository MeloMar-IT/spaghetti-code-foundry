import { createInterface } from "node:readline";
import { clearScimToken, setScimToken } from "./scim-store.js";
import { listServiceAccounts, tokenState } from "./service-accounts.js";
import { discardEntry, prepareDowngrade, undoDowngrade } from "./users-downgrade.js";
import { AI_ASSIGNMENT_NOT_AUDITED, checkEmail, checkName, checkPassword, createUser, deleteUser, findUserByEmail, hasAdmin, listUsers, setBreakGlass, setPassword, setStatus, updateUser, type User } from "./users.js";

/** Everything the commands need from the terminal; tests pass a fake. */
export interface UserIo {
  isTTY: boolean;
  /** Asks with echo on. */
  ask(prompt: string): Promise<string>;
  /** Asks with echo off. */
  askHidden(prompt: string): Promise<string>;
  /** The next line of stdin: the first call gives the first line, the next call the second; undefined when there is none left. */
  readStdinLine(): Promise<string | undefined>;
  out(line: string): void;
  /** A line for standard error; where it is missing, `out` is used. */
  err?(line: string): void;
}

export const USER_USAGE = `usage: scf user create [--admin] [--name n] [--email e]   Create an account (the first one: --admin)
       scf user list                                      List accounts
       scf user password <e-mail>                         Set a new password
       scf user role <e-mail> admin|user                  Change the role of an account
       scf user break-glass <e-mail> on|off               Mark the one local admin that may sign in with a password while an identity provider is active
       scf user scim token | scf user scim off            Make (or replace) or remove the token of the directory (SCIM, /api/scim/v2)
       scf user block <e-mail> [--stop-work] | scf user unblock <e-mail>
                                                          --stop-work also cancels its running runs and runs that wait for approval
       scf user delete <e-mail>                           Delete an account and wipe its stored credentials
       scf user downgrade                                 Prepare users.json for the version before grants; blocks the accounts that have grants
       scf user downgrade-undo [--discard <id>]           Put the grants back after the downgrade (accounts stay blocked); --discard drops one entry that cannot be restored
The password is asked twice on a terminal, or read from the first line of stdin.`;

const ALLOWED: Record<string, string[]> = { create: ["admin", "name", "email"], list: [], password: [], role: [], "break-glass": [], scim: [], block: ["stop-work"], unblock: [], delete: [], downgrade: [], "downgrade-undo": ["discard"] };

export function terminalIo(stdin: NodeJS.ReadStream = process.stdin, stderr: NodeJS.WriteStream = process.stderr): UserIo {
  const cancelled = () => new Error("cancelled");
  // what was read from a pipe and not handed out yet, and whether the pipe has ended
  let piped = "";
  let pipeEnded = false;
  let pipeWired = false;
  let pipeWaiting: (() => void) | undefined;
  return {
    isTTY: Boolean(stdin.isTTY),
    ask: (prompt) =>
      new Promise((resolve, reject) => {
        const rl = createInterface({ input: stdin, output: stderr, terminal: true });
        let answered = false;
        rl.on("SIGINT", () => {
          rl.close();
          reject(cancelled());
        });
        rl.on("close", () => {
          if (!answered) reject(cancelled());
        });
        rl.question(prompt, (a) => {
          answered = true;
          rl.close();
          resolve(a);
        });
      }),
    askHidden: (prompt) =>
      new Promise((resolve, reject) => {
        // raw mode first, so nothing typed before the prompt shows is echoed
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding("utf8");
        stderr.write(prompt);
        let chars: string[] = [];
        const finish = (fn: () => void) => {
          stdin.off("data", onData);
          stdin.setRawMode(false);
          stdin.pause();
          stderr.write("\n");
          fn();
        };
        const onData = (chunk: string) => {
          for (const ch of chunk) {
            if (ch === "\r" || ch === "\n") return finish(() => resolve(chars.join("")));
            if (ch === "\x03" || (ch === "\x04" && chars.length === 0)) return finish(() => reject(cancelled()));
            if (ch === "\x7f" || ch === "\b") chars = chars.slice(0, -1);
            else if (ch >= " ") chars.push(ch);
          }
        };
        stdin.on("data", onData);
      }),
    readStdinLine: () =>
      new Promise((resolve) => {
        stdin.setEncoding("utf8");
        // the end can come while no read waits (with the last data): it is listened for once, for all reads
        if (!pipeWired) {
          pipeWired = true;
          stdin.on("end", () => {
            pipeEnded = true;
            pipeWaiting?.();
          });
        }
        if (stdin.readableEnded) pipeEnded = true;
        // one line per call; what was read beyond it is kept for the next call
        const take = (): boolean => {
          const nl = piped.indexOf("\n");
          if (nl < 0 && !pipeEnded && piped.length <= 4096) return false;
          const none = nl < 0 && piped === "";
          const line = nl < 0 ? piped : piped.slice(0, nl);
          piped = nl < 0 ? "" : piped.slice(nl + 1);
          stdin.off("data", onData);
          pipeWaiting = undefined;
          stdin.pause();
          resolve(none ? undefined : line.replace(/\r$/, ""));
          return true;
        };
        const onData = (c: string) => {
          piped += c;
          take();
        };
        if (take()) return;
        pipeWaiting = () => void take();
        stdin.on("data", onData);
        stdin.resume();
      }),
    out: (line) => void process.stdout.write(line + "\n"),
    err: (line) => void stderr.write(line + "\n"),
  };
}

const BY = { by: "cli" } as const;

const syntax = (why: string) => new Error(`${why}\n${USER_USAGE}`);

async function newPassword(io: UserIo): Promise<string> {
  if (!io.isTTY) {
    const line = await io.readStdinLine();
    if (!line) throw new Error("no password on stdin: give it as the first line");
    checkPassword(line);
    return line;
  }
  const first = await io.askHidden("Password: ");
  checkPassword(first);
  const second = await io.askHidden("Repeat password: ");
  if (first !== second) throw new Error("the two passwords are not the same");
  return first;
}

function accountByEmail(email: string): User {
  const u = findUserByEmail(email);
  if (!u) throw new Error(`no account with the e-mail ${email.trim().toLowerCase()}`);
  return u;
}

/** `scf user …`. `values` holds the options that were given; the syntax is checked before any read or prompt. */
export async function userCommand(args: { positionals: string[]; values: Record<string, unknown> }, io: UserIo): Promise<number> {
  const [sub, ...operands] = args.positionals;
  const allowed = sub && Object.hasOwn(ALLOWED, sub) ? ALLOWED[sub] : undefined;
  if (!sub || !allowed) throw new Error(USER_USAGE);
  for (const [k, v] of Object.entries(args.values)) {
    if (v !== undefined && !allowed.includes(k)) throw syntax(`scf user ${sub}: unexpected option --${k}`);
  }
  const need = sub === "create" || sub === "list" || sub === "downgrade" || sub === "downgrade-undo" ? 0 : sub === "role" || sub === "break-glass" ? 2 : 1;
  if (operands.length !== need) {
    const two = sub === "role" ? "an e-mail address and a role (admin or user)" : "an e-mail address and on or off";
    throw syntax(`scf user ${sub}: ${need === 2 ? `expects ${two}` : need ? (sub === "scim" ? "expects token or off" : "expects one e-mail address") : "takes no operands"}`);
  }
  if (sub === "role" && operands[1] !== "admin" && operands[1] !== "user") throw syntax("scf user role: the role must be admin or user");
  if (sub === "break-glass" && operands[1] !== "on" && operands[1] !== "off") throw syntax("scf user break-glass: the second operand must be on or off");
  if (sub === "scim" && operands[0] !== "token" && operands[0] !== "off") throw syntax("scf user scim: the operand must be token or off");

  switch (sub) {
    case "create": {
      const role = args.values.admin === true ? "admin" : "user";
      let name = args.values.name as string | undefined;
      let email = args.values.email as string | undefined;
      if (name === undefined || email === undefined) {
        if (!io.isTTY) throw syntax(`scf user create: ${name === undefined ? "--name" : "--email"} is needed when the input is not a terminal`);
        name ??= await io.ask("Name: ");
        email ??= await io.ask("E-mail: ");
      }
      checkName(name);
      checkEmail(email);
      const password = await newPassword(io);
      const u = await createUser({ name, email, password, role }, BY);
      io.out(`created ${u.role} ${u.email}`);
      return 0;
    }
    case "list": {
      const all = listUsers();
      const users = all.filter((u) => u.kind !== "service");
      if (!all.length) io.out("no accounts");
      for (const u of users) io.out(`${u.email}  ${u.name}  ${u.role}  ${u.status}  last sign-in: ${u.lastSignIn ?? "never"}${u.source === "provider" ? "  provider" : u.passwordHash === undefined ? "  no password yet" : ""}${u.breakGlass ? "  break-glass" : ""}`);
      const services = listServiceAccounts();
      if (services.length) {
        io.out("service accounts:");
        for (const s of services) io.out(`${s.name}  ${s.status}  token: ${tokenState(s)}  last use: ${s.token?.used ?? "never"}  scope: ${s.scope.length ? s.scope.join(", ") : "none"}`);
      }
      return 0;
    }
    case "password": {
      const u = accountByEmail(operands[0]!);
      const password = await newPassword(io);
      await setPassword(u.id, password, BY);
      io.out(`password changed for ${u.email}`);
      return 0;
    }
    case "role": {
      const u = accountByEmail(operands[0]!);
      const now = await updateUser(u.id, { role: operands[1] as "admin" | "user" }, BY);
      io.out(`${now.email} is now ${now.role}`);
      return 0;
    }
    case "break-glass": {
      const u = accountByEmail(operands[0]!);
      const r = setBreakGlass(u.id, operands[1] === "on", BY);
      if (!r.changed) {
        io.out(`${u.email}: nothing changed`);
        return 0;
      }
      io.out(`break-glass ${operands[1]} for ${u.email}`);
      for (const o of r.cleared) io.out(`break-glass off for ${o.email}`);
      return 0;
    }
    case "scim": {
      if (operands[0] === "token") {
        io.out(`SCIM token: ${setScimToken("cli")}`);
        io.out("the directory calls /api/scim/v2 on this server's public address (HTTPS) with this token as its bearer token");
        io.out("it is not shown again; a new token replaces the old one");
      } else io.out(clearScimToken("cli") ? "SCIM is off" : "SCIM was not set up");
      return 0;
    }
    case "block":
    case "unblock": {
      const u = accountByEmail(operands[0]!);
      const status = sub === "block" ? "blocked" : "active";
      const stopWork = args.values["stop-work"] === true;
      await setStatus(u.id, status, { ...BY, stopWork });
      io.out(`${status === "blocked" ? "blocked" : "unblocked"} ${u.email}${stopWork ? " and asked the server to stop its work" : ""}`);
      return 0;
    }
    case "delete": {
      const u = accountByEmail(operands[0]!);
      const r = deleteUser(u.id, BY);
      io.out(`deleted ${r.email} (${r.credentials} credential(s) wiped)`);
      if (r.oldKeysLeft) io.out(`an old credential key is still in the Keychain; run: scf credential rotate-key`);
      if (r.aiAssignmentNotAudited) io.out(`the account was deleted, but ${AI_ASSIGNMENT_NOT_AUDITED}`);
      return r.oldKeysLeft || r.aiAssignmentNotAudited ? 1 : 0;
    }
    case "downgrade": {
      const r = prepareDowngrade();
      if (!r.stripped.length) {
        io.out("no account has grants or group access: users.json is already readable by the older version; nothing was changed");
        return 0;
      }
      for (const a of r.blocked) io.out(`blocked ${a.email}`);
      const kept = r.stripped.filter((a) => !r.blocked.some((b) => b.id === a.id));
      for (const a of kept) io.out(`took out the grants of ${a.email} (the account was not active, so its status is unchanged)`);
      io.out("users.json can be read by the older version now. Do not unblock the blocked accounts on the older version: it does not know their grants and would give them the full role.");
      io.out("When back on this version, run: scf user downgrade-undo, then unblock each account you have checked with: scf user unblock <e-mail>");
      return 0;
    }
    case "downgrade-undo": {
      const discard = args.values.discard;
      if (discard !== undefined) {
        if (typeof discard !== "string" || discard === "") throw syntax("scf user downgrade-undo: --discard needs an account id");
        discardEntry(discard);
        io.out(`discarded the entry of ${discard}`);
        return 0;
      }
      const r = undoDowngrade();
      if (r.none) {
        io.out("no downgrade is prepared: nothing to undo");
        return 0;
      }
      for (const a of r.restored) io.out(`restored the grants of ${a.email}`);
      if (r.stillBlocked.length) {
        io.out("still blocked (check each account, then unblock it):");
        for (const a of r.stillBlocked) io.out(`  scf user unblock ${a.email}`);
      }
      for (const s of r.skipped) io.out(`skipped ${s.email ?? s.id}: ${s.why} (to give up this entry: scf user downgrade-undo --discard ${s.id})`);
      return r.skipped.length || r.stillBlocked.length ? 1 : 0;
    }
    default:
      throw new Error(USER_USAGE);
  }
}

/** The hint `scf serve` prints while there is no admin account; undefined when there is one (or the file cannot be read). */
export function adminHint(): string | undefined {
  try {
    return hasAdmin() ? undefined : "no admin account yet — open the UI to create one, or run: scf user create --admin";
  } catch {
    return undefined;
  }
}

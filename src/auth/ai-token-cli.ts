import { secretStoreName } from "../credentials/keychain.js";
import { inheritedEnv } from "../steps/process.js";
import { aiTokenSource, clearAiToken, envAiTokenVar, setAiToken } from "./ai-token.js";
import type { UserIo } from "./cli.js";
import { clearCopilotToken, hasCopilotToken, setCopilotToken } from "./copilot-token.js";
import { clearDeployToken, hasDeployToken, setDeployToken } from "./deploy-token.js";

export const AUTH_USAGE = `usage: scf auth set-token             Store the Claude token in the secret store (the macOS Keychain, or an encrypted file); takes no operand or option.
                                      The token is asked on a terminal, or read from the first line of stdin
       scf auth status                Show which sign-in is used (environment, keychain or none), when the token was set,
                                      and whether a Copilot token is stored
       scf auth clear-token           Remove the token from the secret store
       scf auth set-copilot-token     Store the GitHub Copilot token (a fine-grained token with only Copilot Requests); takes no operand or option.
                                      The token is asked on a terminal, or read from the first line of stdin
       scf auth clear-copilot-token   Remove the Copilot token from the secret store
       scf auth set-deploy-token      Store the GitHub deploy token (no step of a flow ever gets it); takes no operand or option.
                                      The token is asked on a terminal, or read from the first line of stdin
       scf auth clear-deploy-token    Remove the deploy token from the secret store`;

const SUBCOMMANDS = ["set-token", "status", "clear-token", "set-copilot-token", "clear-copilot-token", "set-deploy-token", "clear-deploy-token"];

/** A token typed on a terminal, or the first line of stdin. */
async function askToken(io: UserIo, prompt: string): Promise<string> {
  const token = io.isTTY ? await io.askHidden(prompt) : await io.readStdinLine();
  if (!token) throw new Error(io.isTTY ? "no token given" : "no token on stdin: give it as the first line");
  return token;
}

/** `scf auth …`. The syntax is checked before anything is read or asked. No line ever holds the token. */
export async function aiTokenCommand(args: { positionals: string[]; values: Record<string, unknown> }, io: UserIo): Promise<number> {
  const [sub, ...operands] = args.positionals;
  if (!sub || !SUBCOMMANDS.includes(sub) || operands.length || Object.values(args.values).some((v) => v !== undefined)) throw new Error(AUTH_USAGE);

  if (sub === "set-token") {
    setAiToken(await askToken(io, "Claude token: "));
    io.out(`the token is stored in the ${secretStoreName()}`);
    const variable = envAiTokenVar(inheritedEnv());
    if (variable) io.out(`note: ${variable} is set here, and a variable wins over the ${secretStoreName()}`);
    return 0;
  }
  if (sub === "clear-token") {
    io.out(clearAiToken() ? `the token was removed from the ${secretStoreName()}` : `there is no token in the ${secretStoreName()}`);
    return 0;
  }
  if (sub === "set-copilot-token") {
    setCopilotToken(await askToken(io, "GitHub Copilot token: "));
    io.out(`the Copilot token is stored in the ${secretStoreName()}`);
    return 0;
  }
  if (sub === "clear-copilot-token") {
    io.out(clearCopilotToken() ? `the Copilot token was removed from the ${secretStoreName()}` : `there is no Copilot token in the ${secretStoreName()}`);
    return 0;
  }
  if (sub === "set-deploy-token") {
    setDeployToken(await askToken(io, "Deploy token: "));
    io.out(`the deploy token is stored in the ${secretStoreName()}`);
    return 0;
  }
  if (sub === "clear-deploy-token") {
    io.out(clearDeployToken() ? `the deploy token was removed from the ${secretStoreName()}` : `there is no deploy token in the ${secretStoreName()}`);
    return 0;
  }
  return status(io);
}

function status(io: UserIo): number {
  const err = (line: string) => (io.err ?? io.out)(line);
  const s = aiTokenSource(err);
  io.out(`source: ${s.source}${s.variable ? ` (${s.variable})` : ""}`);
  if (s.source === "keychain") io.out(`set: ${s.setAt ?? "unknown"}`);
  if (s.source === "environment" && s.setAt) io.out(`set: ${s.setAt} (the stored token, which is not used while a variable is set)`);
  try {
    if (hasCopilotToken()) io.out("copilot token: stored");
  } catch {
    err("Copilot sign-in: the secret store could not be read");
    return 1;
  }
  try {
    if (hasDeployToken()) io.out("deploy token: stored");
  } catch {
    err("Deploy token: the secret store could not be read");
    return 1;
  }
  return s.unreadable ? 1 : 0;
}

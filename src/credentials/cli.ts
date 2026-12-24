import { withAuthLock } from "../auth/store.js";
import { secretBackend, secretStoreName } from "./keychain.js";
import { rewrapSecretFile } from "./secret-file.js";
import { checkSecretStore, rotateKey } from "./store.js";

export const CREDENTIAL_USAGE = `usage: scf credential rotate-key   Re-encrypt every stored credential under a new key (and, without the Keychain, the secret file under the current key)
       scf credential check        Check the secret store: the macOS Keychain, or the credential key and the encrypted file
       scf credential connector-set <name>     Store the secret of an approved connector (the \`credential\` of a connector in config.yaml); asked on a terminal, or the first line of stdin
       scf credential connector-list           List the stored connector credentials (name, fingerprint, last use; never the secret)
       scf credential connector-remove <name>  Remove a connector credential`;

/** `scf credential …`. Prints through `out`; returns the exit code. */
export function credentialCommand(positionals: string[], out: (line: string) => void): number {
  const [sub, ...rest] = positionals;
  if ((sub !== "rotate-key" && sub !== "check") || rest.length) throw new Error(CREDENTIAL_USAGE);
  if (sub === "check") {
    const r = checkSecretStore();
    for (const line of r.lines) out(line);
    return r.ok ? 0 : 1;
  }
  if (secretBackend() === "file") {
    const w = withAuthLock(() => rewrapSecretFile());
    if (w.from === "old") out(`the secret file (${w.count} item(s)) now uses the current credential key`);
  }
  const r = rotateKey();
  if (!r.rotated && !r.oldKeysLeft) out("no credential key yet");
  else if (r.rotated) out(`re-encrypted ${r.count} credential(s) under a new key`);
  if (r.oldKeysLeft) {
    out(`${r.oldKeysLeft} old key(s) are still in the ${secretStoreName()}; run this command again once the ${secretStoreName()} works`);
    return 1;
  }
  return 0;
}

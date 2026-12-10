// The error of the credential key code. A leaf module (no imports), so keychain.ts can use it without loading the data folder code.

export type KeyErrorCode = "missing" | "failed" | "unsupported" | "wrong-key" | "no-key";

/** A problem with the master key. The message never holds the key or a secret. */
export class KeyError extends Error {
  constructor(
    public code: KeyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "KeyError";
  }
}

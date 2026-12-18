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

/** A write that may have reached the store although it was not confirmed. Same code and message as a plain failure. */
export class KeyWriteUnconfirmed extends KeyError {
  constructor(message: string) {
    super("failed", message);
    this.name = "KeyWriteUnconfirmed";
  }
}

/** A removal that may have happened although it was not confirmed. Same code and message as a plain failure. */
export class KeyRemoveUnconfirmed extends KeyError {
  constructor(message: string) {
    super("failed", message);
    this.name = "KeyRemoveUnconfirmed";
  }
}

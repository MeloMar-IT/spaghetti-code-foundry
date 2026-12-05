// Passphrase encryption of the export bundle (#1097). Cheap scrypt settings; the header carries them.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkPassphrase, CHUNK, CryptError, DECRYPT_FAILED, decryptStream, encryptStream, HEADER_BYTES } from "../src/data/crypt.js";

const PASS = "a long test passphrase";
const KDF = { logN: 14, r: 8, p: 1 };
const SEALED = CHUNK + 16;

async function* pieces(b: Buffer, size: number) {
  for (let at = 0; at < b.length; at += size) yield b.subarray(at, at + size);
}
async function collect(parts: AsyncIterable<Buffer>): Promise<Buffer> {
  const all: Buffer[] = [];
  for await (const p of parts) all.push(p);
  return Buffer.concat(all);
}
const seal = (clear: Buffer) => collect(encryptStream(pieces(clear, 7001), PASS, { kdf: KDF }));
const open = (sealed: Buffer, pass = PASS) => collect(decryptStream(pieces(sealed, 9973), pass));
async function fails(sealed: Buffer, pass = PASS) {
  const e = await open(sealed, pass).then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(CryptError);
  expect((e as Error).message).toBe(DECRYPT_FAILED);
}
const flipped = (b: Buffer, at: number) => {
  const copy = Buffer.from(b);
  copy[at]! ^= 1;
  return copy;
};

describe("encryptStream and decryptStream", () => {
  it("gives the same bytes back for several sizes", async () => {
    for (const size of [0, 1, 2 * CHUNK, 200 * 1024]) {
      const clear = randomBytes(size);
      const sealed = await seal(clear);
      expect(sealed.length).toBe(HEADER_BYTES + size + 16 * Math.max(1, Math.ceil(size / CHUNK)));
      expect((await open(sealed)).equals(clear)).toBe(true);
    }
  });

  it("fails with one message for a wrong passphrase and for every change to the file", async () => {
    const sealed = await seal(randomBytes(2 * CHUNK + 500));
    expect(sealed.includes(PASS)).toBe(false);
    await fails(sealed, "a wrong passphrase");
    // magic, format, log2 N, salt, nonce prefix, chunk size, a middle chunk, the last tag
    for (const at of [0, 8, 10, 14, 30, 40, HEADER_BYTES + SEALED + 5, sealed.length - 1]) await fails(flipped(sealed, at));
    const header = sealed.subarray(0, HEADER_BYTES);
    const first = sealed.subarray(HEADER_BYTES, HEADER_BYTES + SEALED);
    const second = sealed.subarray(HEADER_BYTES + SEALED, HEADER_BYTES + 2 * SEALED);
    await fails(Buffer.concat([header, second, first, sealed.subarray(HEADER_BYTES + 2 * SEALED)]));
    await fails(Buffer.concat([sealed, randomBytes(16)]));
    for (const length of [sealed.length - 1, HEADER_BYTES + 2 * SEALED, HEADER_BYTES, HEADER_BYTES - 1, 0]) await fails(sealed.subarray(0, length));
    const costly = Buffer.from(sealed);
    costly[10] = 30;
    await fails(costly);
  });
});

describe("checkPassphrase", () => {
  it("takes 12 to 1024 characters", () => {
    expect(() => checkPassphrase("x".repeat(11))).toThrow("the passphrase must be 12 to 1024 characters");
    expect(() => checkPassphrase("x".repeat(12))).not.toThrow();
    expect(() => checkPassphrase("x".repeat(1024))).not.toThrow();
    expect(() => checkPassphrase("x".repeat(1025))).toThrow(/12 to 1024/);
  });
});

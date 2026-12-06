/**
 * Passphrase encryption of an export bundle (#1097), with `node:crypto` only. The file is a clear header and then
 * AES-256-GCM chunks (`ciphertext || tag`) of CHUNK clear bytes; the last one holds 0 to CHUNK bytes.
 *
 * Header (41 bytes): magic "SCFCRYPT", format 1, kdf 1 (scrypt), log2 N, r, p, salt length, salt (16),
 * nonce prefix (7), chunk size (uint32). It is the AAD of every chunk. The nonce is the prefix, the chunk number
 * (uint32) and a last-chunk flag, so a cut, reordered or extended file does not authenticate.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";

export const CIPHER = "aes-256-gcm";
export const KDF = "scrypt";
export const MAGIC = "SCFCRYPT";
export const CHUNK = 64 * 1024;
export const HEADER_BYTES = 41;
export const PASSPHRASE_MIN = 12;
export const PASSPHRASE_MAX = 1024;
export const DECRYPT_FAILED = "the bundle cannot be decrypted (wrong passphrase, or the file was changed)";

export class CryptError extends Error {}

export interface KdfParams {
  logN: number;
  r: number;
  p: number;
}
export const DEFAULT_KDF: KdfParams = { logN: 15, r: 8, p: 3 };

const FORMAT = 1;
const KDF_SCRYPT = 1;
const SALT_BYTES = 16;
const PREFIX_BYTES = 7;
const KEY_BYTES = 32;
const TAG_BYTES = 16;
const SEALED = CHUNK + TAG_BYTES;
const MAX_CHUNK_NUMBER = 0xffffffff;
/** The most memory a header may ask scrypt for. */
const MAX_KDF_BYTES = 256 * 1024 * 1024;

/** Throws when the passphrase is too short or too long. The message never holds the passphrase. */
export function checkPassphrase(passphrase: string): void {
  const length = passphrase.normalize("NFC").length;
  if (length < PASSPHRASE_MIN || length > PASSPHRASE_MAX) throw new Error(`the passphrase must be ${PASSPHRASE_MIN} to ${PASSPHRASE_MAX} characters`);
}

const derive = (passphrase: string, salt: Buffer, { logN, r, p }: KdfParams) =>
  new Promise<Buffer>((resolve, reject) => {
    const N = 2 ** logN;
    // NFC: the same typed text gives the same key on another computer
    scrypt(passphrase.normalize("NFC"), salt, KEY_BYTES, { N, r, p, maxmem: 128 * N * r * 2 }, (e, key) => (e ? reject(e) : resolve(key)));
  });

function nonceOf(prefix: Buffer, number: number, last: boolean): Buffer {
  if (number > MAX_CHUNK_NUMBER) throw new Error("too many chunks to encrypt");
  const nonce = Buffer.alloc(PREFIX_BYTES + 5);
  prefix.copy(nonce);
  nonce.writeUInt32BE(number, PREFIX_BYTES);
  nonce[PREFIX_BYTES + 4] = last ? 1 : 0;
  return nonce;
}

export async function* encryptStream(input: AsyncIterable<Buffer>, passphrase: string, o: { kdf?: KdfParams } = {}): AsyncGenerator<Buffer> {
  const kdf = o.kdf ?? DEFAULT_KDF;
  const salt = randomBytes(SALT_BYTES);
  const prefix = randomBytes(PREFIX_BYTES);
  const header = Buffer.alloc(HEADER_BYTES);
  header.write(MAGIC, 0, "latin1");
  header.set([FORMAT, KDF_SCRYPT, kdf.logN, kdf.r, kdf.p, SALT_BYTES], 8);
  salt.copy(header, 14);
  prefix.copy(header, 30);
  header.writeUInt32BE(CHUNK, 37);

  const key = await derive(passphrase, salt, kdf);
  try {
    let number = 0;
    const seal = (clear: Buffer, last: boolean): Buffer => {
      const cipher = createCipheriv(CIPHER, key, nonceOf(prefix, number++, last));
      cipher.setAAD(header);
      return Buffer.concat([cipher.update(clear), cipher.final(), cipher.getAuthTag()]);
    };
    yield header;
    const piece = Buffer.alloc(CHUNK);
    let filled = 0;
    for await (const bytes of input) {
      for (let at = 0; at < bytes.length; ) {
        // a full piece goes out only now that more bytes are known to follow it
        if (filled === CHUNK) {
          yield seal(piece, false);
          filled = 0;
        }
        const n = bytes.copy(piece, filled, at);
        filled += n;
        at += n;
      }
    }
    yield seal(piece.subarray(0, filled), true);
  } finally {
    key.fill(0);
  }
}

function parseHeader(h: Buffer): { kdf: KdfParams; salt: Buffer; prefix: Buffer } {
  const kdf = { logN: h[10]!, r: h[11]!, p: h[12]! };
  const known = h.toString("latin1", 0, 8) === MAGIC && h[8] === FORMAT && h[9] === KDF_SCRYPT && h[13] === SALT_BYTES && h.readUInt32BE(37) === CHUNK;
  // the header is not trusted yet: its cost is bounded before scrypt runs
  const bounded = kdf.logN >= 14 && kdf.logN <= 20 && kdf.r >= 1 && kdf.r <= 16 && kdf.p >= 1 && kdf.p <= 16 && 128 * 2 ** kdf.logN * kdf.r <= MAX_KDF_BYTES;
  if (!known || !bounded) throw new CryptError(DECRYPT_FAILED);
  return { kdf, salt: h.subarray(14, 30), prefix: h.subarray(30, 37) };
}

/**
 * The clear bytes of an encrypted file. A chunk is yielded only after its tag was checked. The file as a whole is
 * authentic only when this generator has ended: a reader that stops earlier (`readTar` stops at the tar end marker)
 * must drain the same generator to its end, and call `return()` on it on every path.
 * Every format or decryption failure is a `CryptError`; errors of `input` pass through.
 */
export async function* decryptStream(input: AsyncIterable<Buffer | Uint8Array>, passphrase: string): AsyncGenerator<Buffer> {
  let buf: Buffer = Buffer.alloc(0);
  let key: Buffer | undefined;
  let header: Buffer | undefined;
  let prefix: Buffer = Buffer.alloc(0);
  let number = 0;
  const open = (sealed: Buffer, last: boolean): Buffer => {
    try {
      const d = createDecipheriv(CIPHER, key!, nonceOf(prefix, number++, last), { authTagLength: TAG_BYTES });
      d.setAAD(header!);
      d.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
      return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG_BYTES)), d.final()]);
    } catch {
      throw new CryptError(DECRYPT_FAILED);
    }
  };
  try {
    for await (const bytes of input) {
      buf = Buffer.concat([buf, bytes]);
      if (!header) {
        if (buf.length < HEADER_BYTES) continue;
        header = Buffer.from(buf.subarray(0, HEADER_BYTES));
        buf = buf.subarray(HEADER_BYTES);
        const parsed = parseHeader(header);
        prefix = parsed.prefix;
        try {
          key = await derive(passphrase, parsed.salt, parsed.kdf);
        } catch {
          throw new CryptError(DECRYPT_FAILED);
        }
      }
      while (buf.length > SEALED) {
        yield open(buf.subarray(0, SEALED), false);
        buf = buf.subarray(SEALED);
      }
    }
    if (!header || buf.length < TAG_BYTES) throw new CryptError(DECRYPT_FAILED);
    const rest = open(buf, true);
    if (rest.length) yield rest;
  } finally {
    key?.fill(0);
  }
}
